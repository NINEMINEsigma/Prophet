import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { activeReviewUri } from "./review-editor";
import type { ModelManager } from "./model-manager";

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
  private lastReport = 0;

  constructor(private readonly models: ModelManager) {}

  dispose() {
    for (const request of this.requests) request.abort();
    this.output.dispose();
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
    if (!vscode.workspace.isTrusted ||
        !vscode.workspace.getWorkspaceFolder(document.uri) ||
        !vscode.workspace.getConfiguration("prophet").get<boolean>("inline.enabled") ||
        context.selectedCompletionInfo) return;
    const model = this.models.selected("inline");
    if (!model) return;
    const version = document.version;
    const offset = document.offsetAt(position);
    const prefix = document.getText(new vscode.Range(document.positionAt(Math.max(0, offset - 5500)), position));
    const suffix = document.getText(new vscode.Range(position, document.positionAt(offset + 1800)));
    if (!prefix.trim() && !suffix.trim()) return;
    const request = this.cancellation(token);
    try {
      if (context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic) {
        await delay(350, undefined, { signal: request.signal });
      }
      if (document.version !== version) return;
      const raw = await this.models.run("inline", model, [{
        role: "user",
        content: JSON.stringify({ language: document.languageId, prefix, suffix }),
      }], "Complete code at the position between prefix and suffix. Output only the exact text to insert, including indentation. Do not repeat the surrounding code or add explanations or Markdown fences.", {
        signal: request.signal,
      });
      if (request.signal.aborted || document.isClosed || document.version !== version) return;
      const unwrapped = /^\s*```[^\r\n]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/.exec(raw)?.[1] ?? raw;
      const completion = unwrapped;
      if (completion && !suffix.startsWith(completion)) {
        return [new vscode.InlineCompletionItem(completion, new vscode.Range(position, position))];
      }
    } catch (error) {
      if (!request.signal.aborted && Date.now() - this.lastReport > 30_000) {
        this.lastReport = Date.now();
        this.output.appendLine(`Inline: ${error instanceof Error ? error.message : "Request failed."}`);
      }
    } finally {
      request.done();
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
