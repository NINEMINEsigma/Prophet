import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { t } from "./i18n";
import { activeReviewUri } from "./review-editor";
import type { ModelManager } from "./model-manager";

export const inlineDocumentSelector = [{ scheme: "file" }, { scheme: "vscode-remote" }];

const inlineStatusIcons = {
  idle: "sparkle",
  waiting: "clock",
  generating: "loading~spin",
  ready: "check",
  empty: "circle-slash",
  cancelled: "circle-slash",
  failed: "warning",
};

type InlineStatus = keyof typeof inlineStatusIcons;

interface InlineAttempt {
  document: vscode.TextDocument;
  status: InlineStatus;
}

interface Repository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: { value: string };
  diff(cached: boolean): Promise<string>;
}

interface GitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): {
    readonly repositories: readonly Repository[];
    getRepository(uri: vscode.Uri): Repository | null;
  };
}

export class EditorFeatures implements vscode.Disposable {
  private readonly requests = new Set<AbortController>();
  private readonly output = vscode.window.createOutputChannel("Prophet");
  private readonly inlineStatus = vscode.window.createStatusBarItem("prophet.smartTab", vscode.StatusBarAlignment.Right, 50);
  private inlineAttempt?: InlineAttempt;
  private lastReport = 0;

  constructor(private readonly models: ModelManager, private readonly extensionId: string) {
    this.inlineStatus.command = "prophet.triggerInlineCompletion";
    this.refreshInlineStatus();
  }

  dispose() {
    this.inlineAttempt = undefined;
    for (const request of this.requests) request.abort();
    this.inlineStatus.dispose();
    this.output.dispose();
  }

  private supportsInline(document: vscode.TextDocument) {
    return vscode.workspace.isTrusted && vscode.languages.match(inlineDocumentSelector, document) > 0 &&
      Boolean(vscode.workspace.getWorkspaceFolder(document.uri));
  }

  refreshInlineStatus() {
    const document = vscode.window.activeTextEditor?.document;
    if (this.inlineAttempt?.document !== document) this.inlineAttempt = undefined;
    if (!document || !this.supportsInline(document)) {
      this.inlineStatus.hide();
      return;
    }
    const name = t("inline.name");
    const status = this.inlineAttempt?.status ?? "idle";
    const label = status === "idle" ? name : `${name} · ${t(`inline.status.${status}`)}`;
    this.inlineStatus.name = name;
    this.inlineStatus.text = `$(${inlineStatusIcons[status]}) ${label}`;
    this.inlineStatus.accessibilityInformation = { label, role: "button" };
    this.inlineStatus.tooltip = status === "failed"
      ? `${t("inline.failedHint")}\n${t("inline.triggerHint")}`
      : t("inline.triggerHint");
    this.inlineStatus.show();
  }

  private setInlineStatus(attempt: InlineAttempt, status: InlineStatus) {
    if (this.inlineAttempt !== attempt) return;
    attempt.status = status;
    this.refreshInlineStatus();
  }

  async triggerInline() {
    const editor = vscode.window.activeTextEditor;
    if (!vscode.workspace.isTrusted) throw new Error(t("inline.trustRequired"));
    if (!editor || !this.supportsInline(editor.document)) throw new Error(t("inline.fileRequired"));
    if (!this.models.selected("inline")) throw new Error(t("inline.modelRequired"));
    await vscode.commands.executeCommand("hideSuggestWidget");
    if (vscode.window.activeTextEditor !== editor) return;
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger", { providerId: `${this.extensionId.toLowerCase()}:*` });
  }

  private cancellation(token: vscode.CancellationToken) {
    const abort = new AbortController();
    this.requests.add(abort);
    const listener = token.onCancellationRequested(() => abort.abort());
    if (token.isCancellationRequested) abort.abort();
    return {
      signal: abort.signal,
      done: () => {
        listener.dispose();
        this.requests.delete(abort);
      },
    };
  }

  async inline(document: vscode.TextDocument, position: vscode.Position, context: vscode.InlineCompletionContext, token: vscode.CancellationToken) {
    const automatic = context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic;
    if (token.isCancellationRequested || !this.supportsInline(document) || context.selectedCompletionInfo ||
        (automatic && !vscode.workspace.getConfiguration("prophet").get<boolean>("inline.enabled"))) return;
    const model = this.models.selected("inline");
    if (!model) return;
    const version = document.version;
    const offset = document.offsetAt(position);
    const prefix = document.getText(new vscode.Range(document.positionAt(Math.max(0, offset - 5500)), position));
    const suffix = document.getText(new vscode.Range(position, document.positionAt(offset + 1800)));
    const hasContext = Boolean(prefix.trim() || suffix.trim());
    if (automatic && !hasContext) return;
    const attempt: InlineAttempt = { document, status: hasContext ? (automatic ? "waiting" : "generating") : "empty" };
    if (vscode.window.activeTextEditor?.document === document) {
      this.inlineAttempt = attempt;
      this.refreshInlineStatus();
    }
    if (!hasContext) return;
    const request = this.cancellation(token);
    const cancelStatus = () => this.setInlineStatus(attempt, "cancelled");
    request.signal.addEventListener("abort", cancelStatus, { once: true });
    let status: InlineStatus = "cancelled";
    try {
      if (automatic) {
        await delay(350, undefined, { signal: request.signal });
      }
      if (request.signal.aborted || document.isClosed || document.version !== version) return;
      this.setInlineStatus(attempt, "generating");
      const raw = await this.models.run("inline", model, [{
        role: "user",
        content: JSON.stringify({ language: document.languageId, prefix, suffix }),
      }], "Complete code at the position between prefix and suffix. Output only the exact text to insert, including indentation. Do not repeat the surrounding code or add explanations or Markdown fences.", {
        signal: request.signal,
      });
      if (request.signal.aborted || document.isClosed || document.version !== version) return;
      const completion = /^\s*```[^\r\n]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/.exec(raw)?.[1] ?? raw;
      if (completion && !suffix.startsWith(completion)) {
        status = "ready";
        return [new vscode.InlineCompletionItem(completion, new vscode.Range(position, position))];
      }
      status = "empty";
    } catch (error) {
      status = "failed";
      if (!request.signal.aborted && Date.now() - this.lastReport > 30_000) {
        this.lastReport = Date.now();
        this.output.appendLine(`Inline: ${error instanceof Error ? error.message : "Request failed."}`);
      }
    } finally {
      request.signal.removeEventListener("abort", cancelStatus);
      request.done();
      this.setInlineStatus(attempt, request.signal.aborted ? "cancelled" : status);
    }
  }

  async generateCommit() {
    if (!vscode.workspace.isTrusted) throw new Error("Drafting commit messages requires a trusted workspace.");
    const model = this.models.selected("chat");
    if (!model) throw new Error("Add a model in Prophet: Manage Models.");
    const extension = vscode.extensions.getExtension<GitExtension>("vscode.git");
    const integration = await extension?.activate();
    if (!integration?.enabled) throw new Error("Enable VS Code’s built-in Git extension.");
    const git = integration.getAPI(1);
    const activeUri = activeReviewUri() ?? vscode.window.activeTextEditor?.document.uri;
    let repo = activeUri ? git.getRepository(activeUri) : undefined;
    if (!repo && git.repositories.length === 1) repo = git.repositories[0];
    if (!repo && git.repositories.length > 1) {
      const choice = await vscode.window.showQuickPick(git.repositories.map(repository => ({
        label: vscode.workspace.asRelativePath(repository.rootUri, true), description: repository.rootUri.fsPath, repository,
      })), { title: "Choose a Git repository" });
      if (!choice) return;
      repo = choice.repository;
    }
    if (!repo) throw new Error("Open a Git repository in VS Code.");
    const diff = await repo.diff(true);
    if (!diff.trim()) throw new Error("Stage changes before drafting a commit message.");
    const previous = repo.inputBox.value;
    const draft = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, title: "Prophet is drafting a commit message", cancellable: true,
    }, async (_, token) => {
      const request = this.cancellation(token);
      try {
        return await this.models.run("commit", model, [{
          role: "user", content: diff,
        }], "Write a concise one-line Git commit subject for this staged diff. Use the imperative mood and return only the subject.", {
          signal: request.signal,
        });
      } catch (error) {
        if (!request.signal.aborted) throw error;
      } finally {
        request.done();
      }
    });
    if (!draft) return;
    const subject = draft.trim().split(/\r?\n/)[0];
    const accepted = await vscode.window.showInputBox({
      title: "Review commit message", value: subject,
      prompt: "Press Enter to place this message in the Source Control input.",
      validateInput: value => value.trim() ? undefined : "Enter a commit subject.",
    });
    if (!accepted?.trim()) return;
    if (repo.inputBox.value && repo.inputBox.value !== accepted.trim()) {
      const detail = repo.inputBox.value !== previous ? "The input changed while Prophet drafted the message." : "The Source Control input already has a message.";
      const overwrite = await vscode.window.showWarningMessage("Replace the existing commit message?", { modal: true, detail }, "Replace");
      if (!overwrite) return;
    }
    repo.inputBox.value = accepted.trim();
  }
}
