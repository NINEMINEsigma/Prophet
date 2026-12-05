import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import * as vscode from "vscode";
import { language, t } from "./i18n";
import { asObject } from "./models";
import type { ReviewBlock } from "./review-diff";

const viewType = "prophet.inlineReview";
type Preview = { revision: number; blocks: ReviewBlock[]; created?: true };
type Session = {
  document: vscode.TextDocument;
  panel: vscode.WebviewPanel;
  ready: boolean;
  busy: boolean;
  sent?: { version: number; revision?: number };
  selection?: { version: number; range: vscode.Selection };
  viewport?: { version: number; text: string; truncated: boolean };
};

export function activeReviewUri() {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  return input instanceof vscode.TabInputCustom && input.viewType === viewType ? input.uri : undefined;
}

function position(document: vscode.TextDocument, value: unknown) {
  if (!Array.isArray(value) || value.length !== 2) throw new Error(t("review.error.invalidPosition"));
  const [line, character] = value;
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(character) || line < 0 || line >= document.lineCount
    || character < 0 || character > document.lineAt(line).text.length) throw new Error("Invalid editor position.");
  return new vscode.Position(line, character);
}

export class ReviewEditor implements vscode.CustomTextEditorProvider, vscode.Disposable {
  private readonly sessions = new Set<Session>();
  private readonly reveals = new Map<string, number>();
  private readonly registration: vscode.Disposable;

  constructor(private readonly extensionUri: vscode.Uri, private readonly preview: (document: vscode.TextDocument) => Preview | undefined,
    private readonly action: (uri: vscode.Uri, revision: number, undo: boolean, index?: number) => Promise<void>,
    private readonly openDiff: (uri: vscode.Uri) => Promise<void>) {
    this.registration = vscode.window.registerCustomEditorProvider(viewType, this, { webviewOptions: { retainContextWhenHidden: true } });
  }

  dispose() {
    this.registration.dispose();
    for (const { panel } of this.sessions) panel.dispose();
  }

  async show(document: vscode.TextDocument, preserveFocus: boolean, line?: number) {
    if (!this.preview(document)) return;
    const { uri } = document;
    const id = uri.toString();
    if (line !== undefined) this.reveals.set(id, line);
    try {
      await vscode.commands.executeCommand("vscode.openWith", uri, viewType, { preview: preserveFocus, preserveFocus });
      for (const session of this.sessions) {
        if (session.document === document && session.panel.visible) this.reveal(session);
      }
    } catch (error) {
      this.reveals.delete(id);
      throw error;
    }
  }

  close(uri: vscode.Uri) {
    this.reveals.delete(uri.toString());
    for (const session of this.sessions) {
      if (session.document.uri.toString() === uri.toString()) session.panel.dispose();
    }
  }

  reload() {
    for (const session of this.sessions) this.post(session, { type: "language", language: language() });
  }

  refresh(uri: vscode.Uri) {
    for (const session of this.sessions) {
      if (session.document.uri.toString() === uri.toString()) this.postState(session);
    }
  }

  activeSelection() {
    const uri = activeReviewUri();
    if (!uri) return;
    const session = Array.from(this.sessions).find(session => session.panel.visible && session.document.uri.toString() === uri.toString());
    if (!session || session.selection?.version !== session.document.version) return;
    const { range } = session.selection;
    return { range, text: session.document.getText(range) };
  }

  activeViewport() {
    const uri = activeReviewUri();
    const group = vscode.window.tabGroups.activeTabGroup;
    const session = uri && Array.from(this.sessions).find(item => item.panel.visible && item.panel.viewColumn === group.viewColumn
      && item.document.uri.toString() === uri.toString());
    if (!session?.viewport || session.viewport.version !== session.document.version) return;
    const cursorLine = session.selection?.version === session.document.version ? session.selection.range.active.line + 1 : undefined;
    return { text: session.viewport.text, truncated: session.viewport.truncated, cursorLine };
  }

  resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel) {
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const dist = vscode.Uri.joinPath(this.extensionUri, "dist");
    const { webview } = panel;
    const nonce = randomBytes(16).toString("hex");
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "review.css"));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, "review-webview.js"));
    webview.options = { enableScripts: true, localResourceRoots: [media, dist] };
    const session: Session = { document, panel, ready: false, busy: false };
    this.sessions.add(session);
    const messages = webview.onDidReceiveMessage(value => {
      void this.receive(session, value).catch(error => {
        this.post(session, { type: "notice", text: error instanceof Error ? error.message : t("review.error.failed") });
        this.postState(session);
      });
    });
    const changes = vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document === document && event.contentChanges.length) this.postState(session);
    });
    const trust = vscode.workspace.onDidGrantWorkspaceTrust(() => this.postState(session, true));
    const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => this.postState(session, true));
    panel.onDidDispose(() => {
      this.sessions.delete(session);
      this.reveals.delete(document.uri.toString());
      messages.dispose();
      changes.dispose();
      trust.dispose();
      folders.dispose();
    });
    const ui = language();
    webview.html = `<!doctype html>
      <html lang="${ui === "en" ? "en" : "zh-CN"}" data-prophet-lang="${ui}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <meta name="prophet-style-nonce" content="${nonce}">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
      <link rel="stylesheet" href="${style}"><script defer nonce="${nonce}" src="${script}"></script>
      <title>${t("review.page.title")}</title></head><body>
      <header class="review-toolbar" aria-label="${t("review.toolbar.label")}" data-i18n-aria="review.toolbar.label">
        <strong id="filename"></strong><span id="summary" aria-live="polite"></span>
        <button id="previous" type="button" title="${t("review.previous")}" data-i18n-title="review.previous" data-i18n-aria="review.previous">↑</button>
        <button id="next" type="button" title="${t("review.next")}" data-i18n-title="review.next" data-i18n-aria="review.next">↓</button>
        <button id="keep" type="button" title="${t("review.keepFile")}" data-i18n-title="review.keepFile" data-i18n-aria="review.keepFile">✓</button>
        <button id="undo" type="button" title="${t("review.undoFile")}" data-i18n-title="review.undoFile" data-i18n-aria="review.undoFile">×</button>
        <button id="source" type="button" data-i18n="review.textEditor">${t("review.textEditor")}</button>
        <button id="native-diff" type="button" data-i18n="review.diff">${t("review.diff")}</button>
      </header>
      <div id="status" hidden><span id="notice" role="status"></span><button id="copy-draft" type="button" hidden data-i18n="review.copyDraft">${t("review.copyDraft")}</button></div>
      <main id="editor" aria-label="${t("review.editor.label")}" data-i18n-aria="review.editor.label"></main>
      </body></html>`;
  }

  private post(session: Session, message: unknown) {
    if (this.sessions.has(session)) void session.panel.webview.postMessage(message);
  }

  private state({ document }: Session) {
    const { uri, version, languageId } = document;
    const preview = this.preview(document);
    const writable = vscode.workspace.isTrusted && Boolean(vscode.workspace.getWorkspaceFolder(uri))
      && vscode.workspace.fs.isWritableFileSystem(uri.scheme) !== false;
    const tabSize = vscode.workspace.getConfiguration("editor", document).get<number>("tabSize", 4);
    return { type: "state", version, text: document.getText().replaceAll("\r\n", "\n"), languageId, tabSize, writable,
      name: basename(uri.path), blocks: preview?.blocks ?? [], revision: preview?.revision, created: preview?.created };
  }

  private postState(session: Session, force = false) {
    if (!session.ready || session.busy) return;
    const version = session.document.version;
    const revision = this.preview(session.document)?.revision;
    if (!force && session.sent?.version === version && session.sent.revision === revision) return;
    session.sent = { version, revision };
    this.post(session, this.state(session));
  }

  private reveal(session: Session) {
    if (!session.ready) return;
    const id = session.document.uri.toString();
    const line = this.reveals.get(id);
    if (line === undefined) return;
    this.reveals.delete(id);
    this.post(session, { type: "reveal", line });
  }

  private async receive(session: Session, value: unknown) {
    const message = asObject(value);
    if (message.type === "ready") {
      session.ready = true;
      this.postState(session, true);
      this.reveal(session);
      return;
    }
    if (!session.ready || !this.sessions.has(session)) return;
    const { document } = session;
    const { uri } = document;
    if (message.type === "open-text-editor") {
      const selection = session.selection?.version === document.version ? session.selection.range : undefined;
      await vscode.commands.executeCommand("vscode.openWith", uri, "default", { selection });
    } else if (message.type === "viewport" && message.version === document.version && typeof message.text === "string") {
      session.viewport = { version: document.version, text: message.text.slice(0, 8000), truncated: message.truncated === true || message.text.length > 8000 };
    } else if (message.type === "selection" && message.version === document.version) {
      const anchor = position(document, message.anchor);
      const head = position(document, message.head);
      session.selection = { version: document.version, range: new vscode.Selection(anchor, head) };
    } else if (message.type === "copy-draft" && typeof message.text === "string") {
      await vscode.env.clipboard.writeText(message.text);
    } else if (message.type === "open-diff") {
      await this.openDiff(uri);
    } else if (message.type === "edit" && typeof message.request === "number") {
      await this.apply(session, message, message.request);
    } else if (message.type === "save") {
      if (document.isClosed) throw new Error(t("review.error.closed"));
      if (session.busy || message.version !== document.version) {
        throw new Error(t("review.error.changedBeforeSave"));
      }
      if (document.isDirty && !await vscode.workspace.save(uri) && document.isDirty) {
        throw new Error(t("review.error.saveFailed", { name: basename(uri.path) }));
      }
      this.post(session, { type: "notice", text: "" });
    } else if (message.type === "review" && typeof message.revision === "number" && typeof message.undo === "boolean") {
      await this.action(uri, message.revision, message.undo, typeof message.index === "number" ? message.index : undefined);
    }
  }

  private async apply(session: Session, message: Record<string, unknown>, request: number) {
    const { document } = session;
    const { uri } = document;
    if (session.busy) return;
    let failure: string | undefined;
    session.busy = true;
    try {
      if (!vscode.workspace.isTrusted || !vscode.workspace.getWorkspaceFolder(uri) || document.isClosed
        || vscode.workspace.fs.isWritableFileSystem(uri.scheme) === false) throw new Error(t("review.error.notEditable"));
      if (message.version !== document.version) throw new Error(t("review.error.changedBeforeEdit"));
      if (!Array.isArray(message.changes) || !message.changes.length) throw new Error(t("review.error.invalidChanges"));
      const edit = new vscode.WorkspaceEdit();
      const newline = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
      let end: vscode.Position | undefined;
      for (const value of message.changes) {
        const { from, to, text } = asObject(value);
        const start = position(document, from);
        const nextEnd = position(document, to);
        if (typeof text !== "string" || nextEnd.isBefore(start) || end?.isAfter(start)) throw new Error(t("review.error.invalidChanges"));
        edit.replace(uri, new vscode.Range(start, nextEnd), text.replace(/\r\n?|\n/g, newline));
        end = nextEnd;
      }
      if (!await vscode.workspace.applyEdit(edit)) throw new Error(t("review.error.rejected"));
    } catch (error) {
      failure = error instanceof Error ? error.message : t("review.error.applyFailed");
    } finally {
      session.busy = false;
      const state = this.state(session);
      session.sent = { version: state.version, revision: state.revision };
      this.post(session, { type: "edit-result", request, failure, state });
    }
  }
}
