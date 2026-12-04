import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { activeFolder, agentPrompt, editorContext } from "./agent/prompt";
import { addUsage, runAgent, type AgentTrace, type SummaryCache } from "./agent/run";
import { loadSubagents, subagentModel } from "./agent/subagents";
import { inFolder, uriFor, WorkspaceTools } from "./agent/tools";
import { workspacePromptInstructions, type WorkspacePrompts } from "./agent/workspace-prompts";
import { discoverWorkspaceSkills, workspaceSkillInstructions } from "./agent/workspace-skills";
import { previewContext, requireContext, type ContextUsage } from "./context";
import { asObject } from "./models";
import { providerTimeouts, type ModelManager } from "./model-manager";
import type { Usage } from "./provider";
import { activeReviewUri } from "./review-editor";
import type { ChangeReview } from "./review";
import type { SettingsPanel } from "./settings-panel";
import { builtinCommands, commandCatalog, expandCommand, slashInvocation } from "./slash-commands";
import { promptText, type Attachment, type Store, type Turn, type TurnTarget } from "./store";

const pageSize = 20;

function icon(shape: string) {
  return `<svg class="glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shape}</svg>`;
}

export class Chat implements vscode.WebviewViewProvider, vscode.Disposable {
  private sidebar?: vscode.WebviewView;
  private readonly tabs = new Map<string, Chat>();
  private selected?: Chat;

  private get view(): vscode.WebviewView | undefined { return (this.owner ?? this).sidebar; }
  private active?: AbortController;
  private attachment?: Attachment;
  private edit?: { target: TurnTarget; attachment?: Attachment };
  private activeTurn?: string;
  private activeContext?: ContextUsage;
  private contextVersion = 0;
  private limit = pageSize;
  private conversation: string;
  private readonly workspace: string;
  private summaryCache?: SummaryCache;
  private busy = false;
  private disposed = false;

  constructor(private readonly context: vscode.ExtensionContext, private readonly store: Store, private readonly models: ModelManager,
    private readonly review: ChangeReview, private readonly prompts: WorkspacePrompts, private readonly settings: SettingsPanel,
    private readonly owner?: Chat, conversation?: string) {
    const root = vscode.workspace.workspaceFile ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    this.workspace = root?.toString() ?? "no-workspace";
    this.conversation = conversation ?? randomUUID();
    if (!owner) {
      const saved = context.workspaceState.get<{ ids: string[]; selected: string }>("prophet.tabs");
      const previous = context.workspaceState.get<string>("prophet.conversation");
      const initial = previous && store.conversations(this.workspace).some(item => item.id === previous) ? previous : this.conversation;
      for (const id of saved?.ids.length ? saved.ids : [initial]) this.addTab(id);
      this.selected = this.tabs.get(saved?.selected ?? initial) ?? this.tabs.values().next().value;
    }
  }

  private addTab(id: string) {
    const tab = new Chat(this.context, this.store, this.models, this.review, this.prompts, this.settings, this, id);
    this.tabs.set(id, tab);
    return tab;
  }

  private openTab(id: string) {
    const root = this.owner ?? this;
    root.selected = root.tabs.get(id) ?? root.addTab(id);
    root.saveTabs();
    root.refreshAll();
  }

  private closeTab(id: string) {
    const root = this.owner ?? this;
    const tab = root.tabs.get(id);
    if (!tab || tab.busy) return;
    const ids = [...root.tabs.keys()];
    const next = ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1];
    tab.dispose();
    root.tabs.delete(id);
    if (root.selected === tab) root.selected = root.tabs.get(next) ?? root.addTab(randomUUID());
    root.saveTabs();
    root.refreshAll();
  }

  private saveTabs() {
    void this.context.workspaceState.update("prophet.tabs", { ids: [...this.tabs.keys()], selected: this.selected?.conversation });
  }

  refreshAll() {
    this.selected?.refresh();
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.sidebar = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    const markdownAssets = vscode.Uri.joinPath(this.context.extensionUri, "node_modules", "markdown-it", "dist", "browser");
    const style = view.webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.css"));
    const markdown = view.webview.asWebviewUri(vscode.Uri.joinPath(markdownAssets, "markdown-it.umd.min.js"));
    const script = view.webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.js"));
    view.webview.options = { enableScripts: true, localResourceRoots: [media, markdownAssets] };
    view.webview.html = `<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src ${view.webview.cspSource};">
          <link rel="stylesheet" href="${style}">
          <script defer src="${markdown}"></script>
          <script defer src="${script}"></script>
          <title>Prophet Chat</title>
        </head>
        <body>
          <header class="chat-header">
            <div id="chat-tabs" aria-label="Open conversations" role="group"></div>
            <nav aria-label="Conversation actions">
              <button type="button" id="new" class="icon" title="New conversation tab" aria-label="New conversation tab">
                ${icon('<path d="M8 3v10M3 8h10"/>')}
              </button>
              <button type="button" id="history" class="icon" title="Conversation history" aria-label="Conversation history">
                ${icon('<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/>')}
              </button>
              <button type="button" id="options" class="icon" title="Conversation options" aria-label="Conversation options">
                ${icon('<path d="M3 8h.01M8 8h.01M13 8h.01" stroke-width="2"/>')}
              </button>
            </nav>
          </header>
          <main id="scroller" tabindex="0" aria-label="Conversation messages">
            <button type="button" id="earlier" class="subtle" hidden>Load earlier messages</button>
            <section id="empty" hidden>
              <h2 id="welcome"></h2>
              <p id="hint"></p>
              <button type="button" id="setup" hidden>Add a model</button>
            </section>
            <section id="turns"></section>
          </main>
          <section id="context-details" aria-labelledby="context-heading" hidden>
            <div class="context-header">
              <h2 id="context-heading">Context Usage</h2>
              <button type="button" id="context-close" class="icon" title="Collapse context usage" aria-label="Collapse context usage">
                ${icon('<path d="M4 8h8"/>')}
              </button>
            </div>
            <div id="context-summary" class="context-summary" hidden>
              <span id="context-percent"></span>
              <span id="context-total"></span>
            </div>
            <div id="context-bar" aria-hidden="true" hidden>
              <span class="context-system"></span>
              <span class="context-tools"></span>
              <span class="context-conversation"></span>
            </div>
            <dl id="context-breakdown" hidden>
              <dt class="context-system">System prompt</dt><dd id="context-system"></dd>
              <dt class="context-tools">Tool definitions</dt><dd id="context-tools"></dd>
              <dt class="context-conversation">Conversation</dt><dd id="context-conversation"></dd>
            </dl>
            <fieldset class="overflow-policy">
              <legend>Context overflow</legend>
              <div id="overflow">
                <button type="button" data-value="window" aria-pressed="false">Sliding window</button>
                <button type="button" data-value="summary" aria-pressed="false">Conversation summary</button>
              </div>
            </fieldset>
            <p id="context-note" role="status" hidden></p>
          </section>
          <section id="pending-review" aria-labelledby="pending-review-label" hidden>
            <div class="pending-review-header">
              <button type="button" id="pending-review-toggle" aria-expanded="true" aria-controls="pending-review-files">
                ${icon('<path d="m6 4 4 4-4 4"/>')}<span id="pending-review-label">Pending changes</span>
              </button>
              <button type="button" id="keep-all" class="icon pending-keep" title="Keep all files" aria-label="Keep all files">
                ${icon('<path d="m3.5 8 3 3 6-6"/>')}
              </button>
              <button type="button" id="undo-all" class="icon pending-undo" title="Undo all files" aria-label="Undo all files">
                ${icon('<path d="m4.5 4.5 7 7m0-7-7 7"/>')}
              </button>
            </div>
            <ul id="pending-review-files" aria-label="Files with pending Agent changes"></ul>
          </section>
          <form class="composer" aria-label="Chat composer" novalidate>
            <div id="editing" class="composer-context" hidden>
              <span>Editing a message</span>
              <button type="button" id="cancel-edit" class="subtle">Cancel</button>
            </div>
            <div id="attachment" class="attachment" hidden>
              <span></span>
              <button type="button" id="detach" class="icon" title="Remove selection" aria-label="Remove selection">
                ${icon('<path d="m4.5 4.5 7 7m0-7-7 7"/>')}
              </button>
            </div>
            <div class="question-editor">
              <div id="question-format" aria-hidden="true" hidden></div>
              <textarea id="question" rows="1" aria-label="Message" placeholder="Ask about your code…"
                aria-autocomplete="list" aria-controls="skill-options" aria-haspopup="listbox"></textarea>
              <div id="skill-suggestions" hidden>
                <div id="skill-status" role="status" hidden></div>
                <div id="skill-options" role="listbox" aria-label="Workspace skills and actions">
                  <div id="skill-matches" role="presentation" hidden></div>
                  <button type="button" role="option" id="manage-skills" tabindex="-1" aria-selected="false">
                    ${icon('<path d="M8 3v10M3 8h10"/>')}<span>Manage Skills</span>
                  </button>
                </div>
              </div>
            </div>
            <div class="composer-toolbar">
              <span id="yolo-status" class="status" title="Terminal commands run without approval in this chat" hidden>YOLO</span>
              <div id="model-picker" class="model-picker">
                <button type="button" id="model" aria-label="Chat model" aria-haspopup="listbox"
                  aria-controls="model-options" aria-expanded="false" disabled>
                  <span id="model-label">Choose a model</span>
                  ${icon('<path d="m5 6.5 3 3 3-3"/>')}
                </button>
                <div id="model-options" role="listbox" aria-label="Chat model" hidden></div>
              </div>
              <button type="button" id="configure" class="icon" title="Prophet Settings" aria-label="Prophet Settings">
                ${icon('<path d="M2.5 4h3m4 0h4M2.5 8h7m4 0h0M2.5 12h1m4 0h6"/><circle cx="7.5" cy="4" r="2"/><circle cx="11.5" cy="8" r="2"/><circle cx="5.5" cy="12" r="2"/>')}
              </button>
              <button type="button" id="context-toggle" class="icon" title="Context usage" aria-label="Context usage"
                aria-controls="context-details" aria-expanded="false" hidden>
                ${icon('<circle class="context-ring-track" cx="8" cy="8" r="5.5"/><circle id="context-ring" cx="8" cy="8" r="5.5" pathLength="100" stroke-dasharray="0 100"/>')}
              </button>
              <button type="button" id="attach" class="icon" title="Attach editor selection" aria-label="Attach editor selection">
                ${icon('<path d="m6 9 4.6-4.6a1.75 1.75 0 0 1 2.5 2.5l-5.5 5.5a3 3 0 0 1-4.2-4.2l5.1-5.1"/>')}
              </button>
              <button type="button" id="stop" class="icon primary-action" title="Stop response" aria-label="Stop response" hidden>
                ${icon('<rect x="5" y="5" width="6" height="6" rx="1" fill="currentColor"/>')}
              </button>
              <button type="submit" id="send" class="icon primary-action" title="Send message (Enter)" aria-label="Send message">
                ${icon('<path d="M8 12.5v-9m-3.5 3.5L8 3.5 11.5 7"/>')}
              </button>
            </div>
            <div id="notice" role="status"></div>
          </form>
        </body>
      </html>`;
    const messages = view.webview.onDidReceiveMessage((value: unknown) => {
      const tab = this.selected;
      const message = asObject(value);
      if (tab && (message.type === "ready" || message.conversation === tab.conversation)) {
        void tab.receive(message).catch(error => tab.notice(error));
      }
    });
    const trust = vscode.workspace.onDidGrantWorkspaceTrust(() => this.refreshAll());
    const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshAll());
    const pending = this.review.onDidChangePending(() => this.selected?.postPending());
    const disposal = view.onDidDispose(() => {
      messages.dispose();
      trust.dispose();
      folders.dispose();
      pending.dispose();
      disposal.dispose();
      if (this.sidebar === view) this.sidebar = undefined;
    });
  }

  dispose() {
    for (const tab of this.tabs.values()) tab.dispose();
    this.disposed = true;
    this.active?.abort();
  }

  refresh(accepted = false, draft?: string) {
    if (!this.view || this.disposed) return;
    this.contextVersion++;
    const conversations = this.store.conversations(this.workspace);
    const current = conversations.find(item => item.id === this.conversation);
    const root = this.owner ?? this;
    if (root.selected !== this) {
      if (accepted) void this.view.webview.postMessage({ type: "accepted-draft", conversation: this.conversation });
      root.refreshAll();
      return;
    }
    const titles = new Map(conversations.map(item => [item.id, item.title]));
    const tabs = [...root.tabs.values()].map(tab => ({
      id: tab.conversation, title: titles.get(tab.conversation) ?? "New conversation", busy: tab.busy,
    }));
    const models = this.store.models().map(({ id, label }) => ({ id, label }));
    this.post({
      type: "state", models, tabs, autoApprove: this.autoApproveTerminal(),
      immediateCommands: builtinCommands.filter(item => item.immediate).map(item => item.name), overflow: this.overflow(), selected: this.models.selected("chat")?.id,
      conversation: this.conversation, title: current?.title, busy: this.busy, accepted, hasHistory: conversations.length > 0,
      attachment: this.attachment?.label, activeTurn: this.activeTurn, contextUsage: this.activeContext, draft,
      editing: this.edit?.target.id,
      hasEarlier: current ? this.store.turnCount(current.id) > this.limit : false,
      turns: current ? this.store.turns(current.id, this.limit) : [],
    });
  }

  async attachSelection(): Promise<void> {
    if (this.selected) return this.selected.attachSelection();
    if (this.busy) throw new Error("Stop the current response before attaching a selection.");
    if (!vscode.workspace.isTrusted) throw new Error("Attaching a selection requires a trusted workspace.");
    const reviewUri = activeReviewUri();
    const editor = vscode.window.activeTextEditor;
    const selection = reviewUri ? this.review.activeSelection()?.text : editor && editor.document.getText(editor.selection);
    const uri = reviewUri ?? editor?.document.uri;
    if (!uri || !selection) throw new Error("Select text in the editor to attach.");
    this.attachment = { label: vscode.workspace.asRelativePath(uri, true), text: selection };
    await vscode.commands.executeCommand("prophet.chat.focus");
    this.refresh();
  }

  private post(message: unknown) {
    if (!this.disposed && this.owner?.selected === this && this.view) void this.view.webview.postMessage(message);
  }

  private postPending() {
    this.post({ type: "pending-review", files: this.review.pendingFiles() });
  }

  private notice(error: unknown) {
    this.post({ type: "notice", text: error instanceof Error ? error.message : "Prophet could not complete the operation." });
  }

  private async receive(value: unknown) {
    const message = asObject(value);
    if (this.disposed) return;
    switch (message.type) {
      case "send": if (typeof message.question === "string") await this.send(message.question); return;
      case "new": this.openTab(randomUUID()); return;
      case "select-tab": if (typeof message.id === "string" && this.owner?.tabs.has(message.id)) this.openTab(message.id); return;
      case "close-tab": if (typeof message.id === "string") this.closeTab(message.id); return;
      case "history": await this.history(); return;
      case "ready": this.refresh(); this.postPending(); return;
      case "workspace-skills": {
        const { request } = message;
        if (typeof request !== "number" || !Number.isSafeInteger(request)) return;
        const view = this.view;
        const folder = activeFolder();
        const [catalog, commands] = await Promise.all([
          folder && vscode.workspace.isTrusted ? discoverWorkspaceSkills(folder) : undefined, commandCatalog(folder),
        ]);
        if (this.view === view) {
          this.post({ type: "workspace-skills", request, commands,
            skills: catalog?.skills.map(({ name, description }) => ({ name, description })) ?? [] });
        }
        return;
      }
      case "context": {
        if (!this.busy && typeof message.request === "number" && typeof message.question === "string") {
          await this.updateContext(message.request, message.question);
        }
        return;
      }
      case "configure": this.settings.show(); return;
      case "manage-skills": this.settings.show("skills"); return;
      case "setup": await vscode.commands.executeCommand("prophet.addModel"); return;
      case "stop": this.active?.abort(); return;
      case "review-file": if (typeof message.id === "string") await this.review.openPending(message.id); return;
      case "review-files": {
        if (!Array.isArray(message.files) || typeof message.undo !== "boolean") return;
        const files = [];
        for (const value of message.files) {
          const { id, revision } = asObject(value);
          if (typeof id !== "string" || typeof revision !== "number") return;
          files.push({ id, revision });
        }
        try { await this.review.decidePending(files, message.undo); }
        finally { this.postPending(); }
        return;
      }
      case "open-file-link": if (typeof message.href === "string") await this.openFileLink(message.href); return;
      case "model-calls": {
        if (typeof message.id === "string" && this.store.answer(this.conversation, message.id) !== undefined) {
          this.settings.show("calls", { turn: message.id });
        }
        return;
      }
      case "copy": {
        if (typeof message.id !== "string") return;
        const answer = this.store.answer(this.conversation, message.id);
        if (answer) await vscode.env.clipboard.writeText(answer);
        return;
      }
    }
    if (this.busy) return;
    switch (message.type) {
      case "overflow":
        if (message.value === "summary" || message.value === "window") {
          await this.context.workspaceState.update(`prophet.overflow.${this.conversation}`, message.value);
          this.refresh();
        }
        break;
      case "earlier": this.limit += pageSize; this.refresh(); break;
      case "options": await this.options(); break;
      case "attach": await this.attachSelection(); break;
      case "detach": this.attachment = undefined; this.refresh(); break;
      case "edit": case "rewind": {
        if (this.edit || message.conversation !== this.conversation || typeof message.id !== "string" || typeof message.head !== "string") break;
        const target = { id: message.id, head: message.head };
        if (message.type === "edit") this.editTurn(target);
        else await this.rewind(target, message.hasDraft === true);
        break;
      }
      case "cancel-edit": if (this.edit) {
        this.attachment = this.edit.attachment;
        this.edit = undefined;
        this.refresh();
      } break;
      case "model": if (typeof message.id === "string") this.models.select("chat", message.id); break;
    }
  }

  private async openFileLink(href: string) {
    const citation = /^(?!\/)([^\\:#?\s]+)(?:#L([1-9]\d*)(?:-L?([1-9]\d*))?)?$/i.exec(href);
    if (!citation) return;
    let path: string;
    try {
      path = decodeURIComponent(citation[1]).replace(/^(?:\.\/)+/, "");
    } catch {
      return;
    }
    if (!path || path.startsWith("/") || /[\\:\x00-\x1f\x7f]/.test(path) || path.split("/").includes("..")) return;
    const start = Number(citation[2] ?? 1);
    const end = Number(citation[3] ?? start);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return;

    const folders = vscode.workspace.workspaceFolders ?? [];
    const active = activeFolder();
    if (!active) throw new Error("Open a workspace to follow file links.");
    const separator = path.indexOf("/");
    const named = separator > 0 && folders.length > 1 && folders.find(folder => folder.name === path.slice(0, separator));
    const candidates = named ? [named] : [active, ...folders.filter(folder => folder.index !== active.index)];
    const relative = named ? path.slice(separator + 1) : path;
    for (const folder of candidates) {
      const uri = uriFor(folder, relative);
      try {
        await inFolder(folder, uri);
        if (!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.File)) continue;
      } catch {
        continue;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      const firstLine = Math.min(start, document.lineCount) - 1;
      const lastLine = Math.min(end, document.lineCount) - 1;
      const lastColumn = citation[3] ? document.lineAt(lastLine).text.length : 0;
      const selection = citation[2] ? new vscode.Range(firstLine, 0, lastLine, lastColumn) : undefined;
      await vscode.window.showTextDocument(document, { selection });
      return;
    }
    throw new Error(`File not found in this workspace: ${path}`);
  }

  private editTurn(target: TurnTarget) {
    const turns = this.store.turns(this.conversation);
    const turn = turns.find(item => item.id === target.id);
    if (!turn || turns.at(-1)?.id !== target.head) {
      this.refresh();
      throw new Error("This conversation changed in another window. Review the latest messages and try again.");
    }
    this.edit = { target, attachment: this.attachment };
    this.attachment = turn.attachment;
    this.refresh(false, turn.question);
  }

  private async rewind(target: TurnTarget, hasDraft: boolean) {
    const conversation = this.conversation;
    const older = target.id !== target.head;
    const action = older ? "Rewind" : "Withdraw";
    if (older || hasDraft) {
      const detail = [older && "Replies and messages from this point onward will be removed from this conversation.",
        hasDraft && "The selected message will replace the current draft."].filter(Boolean).join(" ");
      if (await vscode.window.showWarningMessage(`${action} to this message?`, { modal: true, detail }, action) !== action) return;
      if (this.busy || this.edit || this.conversation !== conversation) return;
    }
    try {
      const turn = this.store.rewind(this.workspace, conversation, target);
      this.attachment = turn.attachment;
      this.refresh(false, turn.question);
    } catch (error) {
      this.refresh();
      throw error;
    }
  }

  private autoApproveTerminal() {
    return this.context.workspaceState.get<boolean>(`prophet.autoApproveTerminal.${this.conversation}`)
      ?? this.settings.terminalApproval.automatic;
  }

  private overflow() {
    return this.context.workspaceState.get<"window" | "summary">(`prophet.overflow.${this.conversation}`, "summary");
  }

  private async history() {
    const items = this.store.conversations(this.workspace);
    if (!items.length) return;
    const choice = await vscode.window.showQuickPick(items.map(item => ({
      id: item.id, label: item.title,
      description: new Date(item.updated).toLocaleString(),
    })), { title: "Prophet Chat History", placeHolder: "Search conversations in this workspace", matchOnDescription: true });
    if (choice) this.openTab(choice.id);
  }

  private async options() {
    const id = this.conversation;
    const item = this.store.conversations(this.workspace).find(entry => entry.id === id);
    if (!item) return;
    const action = await vscode.window.showQuickPick(["Rename conversation", "Export as Markdown", "Delete conversation"], { title: item.title });
    if (this.busy || this.conversation !== id) return;
    if (action === "Rename conversation") {
      const name = await vscode.window.showInputBox({
        title: "Conversation name", value: item.title, validateInput: value =>
          value.trim() ? undefined : "Enter a conversation title.",
      });
      if (name?.trim()) this.store.renameConversation(this.workspace, id, name.trim());
    } else if (action === "Export as Markdown") {
      const file = await vscode.window.showSaveDialog({ filters: { Markdown: ["md"] }, saveLabel: "Export Conversation" });
      if (!file) return;
      const turns = this.store.turns(id).map(turn => [
        "## User", promptText(turn.question, turn.attachment),
        `## ${turn.modelLabel}`, turn.answer, turn.status === "complete" ? "" : `_[${turn.status === "running" ? "interrupted" : turn.status}]_`,
      ].filter(Boolean).join("\n\n"));
      await vscode.workspace.fs.writeFile(file, Buffer.from([`# ${item.title}`, ...turns].join("\n\n") + "\n"));
    } else if (action === "Delete conversation") {
      if (await vscode.window.showWarningMessage(`Delete “${item.title}” and its chat usage records?`, { modal: true }, "Delete")) {
        if (this.busy || this.conversation !== id) return;
        this.store.deleteConversation(this.workspace, id);
        this.closeTab(id);
      }
    }
    this.refresh();
  }

  private async systemPrompt(folder?: vscode.WorkspaceFolder) {
    const config = vscode.workspace.getConfiguration("prophet");
    const user = config.get<string>("systemPrompt", "");
    if (!vscode.workspace.isTrusted || !config.get<boolean>("useWorkspaceRules")) return user;
    if (!folder) return user;
    const uri = vscode.Uri.joinPath(folder.uri, ".prophet", "rules.md");
    try {
      const info = await vscode.workspace.fs.stat(uri);
      if (!(info.type & vscode.FileType.File)) {
        throw new Error("Workspace rules must be a UTF-8 file.");
      }
      const data = await vscode.workspace.fs.readFile(uri);
      const rules = new TextDecoder("utf8", { fatal: true }).decode(data);
      return rules.trim() ? [user, "Workspace rules", rules].filter(Boolean).join("\n\n") : user;
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === "FileNotFound") return user;
      throw error;
    }
  }

  private async requestPrompts(question: string, attachment: Attachment | undefined, folder?: vscode.WorkspaceFolder) {
    const workspace = folder && vscode.workspace.isTrusted ? folder : undefined;
    const [prompts, catalog, customPrompt, expanded] = await Promise.all([
      workspace && this.prompts.get(workspace),
      workspace && discoverWorkspaceSkills(workspace),
      this.systemPrompt(workspace), expandCommand(question, workspace),
    ]);
    const skills = catalog?.skills ?? [];
    const skillPrompt = workspace && await workspaceSkillInstructions(workspace, skills, expanded);
    const baseSystem = [prompts?.system ?? agentPrompt(false), prompts && workspacePromptInstructions, skillPrompt, customPrompt]
      .filter(Boolean).join("\n\n");
    const registry = workspace && await loadSubagents(workspace);
    const system = [baseSystem,
      workspace && "You can call run_subagent immediately after creating or updating a role in this workspace, including the first role.",
      registry?.agents.length && "Registered subagents at turn start (call run_subagent by name):\n" +
        JSON.stringify(registry.agents.map(({ name, description }) => ({ name, description }))),
      registry?.issues.length && "Subagent registration errors:\n" + registry.issues.join("\n"),
    ].filter(Boolean).join("\n\n");
    const review = workspace ? this.review.activeSelection() : undefined;
    const metadata = workspace ? editorContext(workspace, review ? review.range.active.line + 1 : undefined) : undefined;
    const input = promptText(expanded, attachment) + (metadata ? `\n\nIDE context metadata:\n${metadata}` : "");
    const definitions = prompts?.tools.filter(tool => tool.name !== "load_skill" || skills.length > 0);
    return { system, baseSystem, input, definitions, skills, summaryPrompt: prompts?.summary };
  }

  private async updateContext(request: number, question: string) {
    const model = this.models.selected("chat");
    if (!model) return;
    const version = ++this.contextVersion;
    const view = this.view;
    const folder = activeFolder();
    const { attachment, conversation, edit } = this;
    try {
      const { system, input, definitions } = await this.requestPrompts(question, attachment, folder);
      if (this.contextVersion !== version || this.view !== view || this.disposed) return;
      const history = this.store.history(conversation, Boolean(definitions), edit?.target.id);
      const usage = previewContext(history, { role: "user", content: input }, system, model.contextWindow, definitions);
      this.post({ type: "context", request, usage });
    } catch {
      if (this.contextVersion === version && this.view === view) this.post({ type: "context", request });
    }
  }

  private async send(raw: string) {
    const question = raw;
    const invocation = slashInvocation(question);
    const builtin = builtinCommands.find(command => command.name === invocation?.name);
    if (builtin && invocation?.args) throw new Error(`/${builtin.name} takes no arguments.`);
    if (builtin?.immediate) {
      if (this.edit) throw new Error("Finish editing the message before running a chat action.");
      this.post({ type: "chat-action", conversation: this.conversation, question });
      if (builtin.name === "yolo") {
        const enabled = !this.autoApproveTerminal();
        await this.context.workspaceState.update(`prophet.autoApproveTerminal.${this.conversation}`, enabled);
        this.refresh();
        this.post({ type: "notice", warning: true, text: enabled
          ? "YOLO on. Terminal commands in this chat run without approval."
          : "YOLO off. Terminal commands in this chat require approval." });
      } else if (builtin.name === "new") this.openTab(randomUUID());
      else if (builtin.name === "history") await this.history();
      else this.settings.show();
      return;
    }
    if (this.busy) return;
    const summarizeNow = builtin?.name === "summarize";
    if (summarizeNow && !this.store.history(this.conversation, false, this.edit?.target.id).length) {
      throw new Error("Send a message before summarizing this conversation.");
    }
    if (!question.trim()) throw new Error("Enter a message.");
    const model = this.models.selected("chat");
    if (!model) throw new Error("Add a model to start chatting.");
    const attachment = this.attachment;
    const edit = this.edit?.target;
    const folder = activeFolder();
    const conversation = this.conversation;
    const abort = new AbortController();
    this.active = abort;
    this.busy = true;
    this.refresh();
    let turn: string | undefined;
    let answer = "";
    let usage: Usage = {};
    let trace: AgentTrace | undefined;
    let omitted: string | undefined;
    let lastCheckpoint = 0;
    let lastPosted = 0;
    let flushTimer: NodeJS.Timeout | undefined;
    let deliveryNote: string | undefined;
    let tools: WorkspaceTools | undefined;
    const started = Date.now();
    const save = (status: Turn["status"], error?: string, saveTrace = status !== "running") => {
      if (turn && !this.disposed && !this.store.checkpoint(turn, answer, usage, Date.now() - started, status, error, saveTrace ? trace : undefined)) {
        abort.abort();
        return false;
      }
      return true;
    };
    const flush = () => {
      flushTimer = undefined;
      lastPosted = Date.now();
      if (!abort.signal.aborted) this.post({ type: "text", turn, answer });
    };
    try {
      if (edit && edit.id !== edit.head) {
        const action = "Resend";
        if (await vscode.window.showWarningMessage("Resend this edited message?", {
          modal: true, detail: "The reply and all later messages will be replaced by the new conversation from this point.",
        }, action) !== action) return;
      }
      const [{ system, baseSystem, input, definitions, skills, summaryPrompt }, secret] = await Promise.all([
        this.requestPrompts(question, attachment, folder), this.models.secret(model),
      ]);
      abort.signal.throwIfAborted();
      const agent: AgentTrace = { input, messages: [], activity: [] };
      const onActivity = () => {
        abort.signal.throwIfAborted();
        if (save("running", undefined, true)) this.post({ type: "activity", turn, activity: agent.activity });
        abort.signal.throwIfAborted();
      };
      const shared = {
        ...providerTimeouts(), signal: abort.signal, summaryPrompt, summarize: this.overflow() === "summary", onActivity,
        maxModelRequestsPerTurn: vscode.workspace.getConfiguration("prophet").get<number>("agent.maxModelRequestsPerTurn"),
        requestBudget: { started: Date.now(), calls: 0 },
      };
      let parentUsage: Usage = {};
      const childUsage: Usage[] = [];
      const updateUsage = () => { usage = childUsage.reduce(addUsage, parentUsage); };
      const autoApprove = () => this.autoApproveTerminal();
      tools = folder && definitions ? new WorkspaceTools(folder, abort.signal, this.review, definitions, skills, autoApprove,
        async (name, task) => {
          const { agents, issues } = await loadSubagents(folder);
          const role = agents.find(item => item.name === name);
          if (!role) throw new Error([`Unknown subagent "${name}" in ${folder.name}.`,
            `Registered names: ${agents.map(agent => agent.name).join(", ") || "(none)"}.`, ...issues].join("\n"));
          const selected = subagentModel(role, model, this.models.list());
          const childTools = new WorkspaceTools(folder, abort.signal, this.review,
            definitions.filter(tool => tool.name !== "run_subagent" && tool.name !== "wait_subagent"), skills, autoApprove);
          const childSystem = baseSystem + "\n\nSubagent instructions:\n" + role.prompt;
          requireContext([{ role: "user", content: task }], childSystem, selected.contextWindow, childTools.definitions);
          const index = childUsage.push({}) - 1;
          const record = (counts: Usage) => {
            childUsage[index] = counts;
            updateUsage();
          };
          const child = { input: task, messages: [], activity: agent.activity };
          const result = await runAgent(selected, await this.models.secret(selected), [], childSystem, child, childTools, {
            ...shared, sessionId: randomUUID(), callLog: this.models.callLog("chat", turn), onUsage: record, onOmitted: () => {},
          });
          record(result.usage);
          return { text: `[${name} · ${selected.label}]\n${result.text || "(No text returned.)"}` };
        }) : undefined;
      if (tools) trace = agent;
      if (!summarizeNow) requireContext([{ role: "user", content: input }], system, model.contextWindow, tools?.definitions);
      abort.signal.throwIfAborted();
      const startedTurn = this.store.beginTurn(this.workspace, conversation, question, attachment, model, { trace, replace: edit });
      turn = startedTurn.id;
      this.activeTurn = turn;
      this.attachment = this.edit?.attachment;
      this.edit = undefined;
      this.refresh(true);
      this.owner?.saveTabs();
      const result = await runAgent(model, secret, startedTurn.history, system, agent, tools, {
        ...shared, sessionId: conversation, summarizeNow,
        summaryCache: this.summaryCache, onCache: cache => { this.summaryCache = cache; },
        onSummary: () => {
          omitted = "Earlier context was summarized. Full history is saved.";
          this.post({ type: "notice", text: omitted });
        },
        callLog: this.models.callLog("chat", turn),
        onContext: usage => {
          this.activeContext = usage;
          this.post({ type: "context", turn, usage });
        },
        onOmitted: count => {
          omitted = `${count} earlier ${count === 1 ? "turn was" : "turns were"} left out to fit the model's context window. Full history is saved.`;
          this.post({ type: "notice", text: omitted, warning: true });
        },
        onText: delta => {
          answer += delta;
          const now = Date.now();
          if (now - lastCheckpoint >= 300) {
            lastCheckpoint = now;
            if (!save("running")) return;
          }
          if (flushTimer) return;
          const delay = 45 - (now - lastPosted);
          if (delay <= 0) flush();
          else flushTimer = setTimeout(flush, delay).unref();
        },
        onBufferedResponse: () => { deliveryNote = "The endpoint returned complete JSON for at least one model request."; },
        onUsage: counts => { parentUsage = counts; updateUsage(); },
      });
      answer = result.text;
      parentUsage = result.usage;
      updateUsage();
      const stop = result.stopReason === "length" ? "The model reached its output token limit."
        : result.stopReason === "incomplete" ? "The model stopped before completing its response." : undefined;
      const saved = save("complete", [deliveryNote, omitted, stop].filter(Boolean).join(" ") || undefined);
      if (!saved) this.notice(new Error("This chat was changed in another window."));
      else if (omitted) this.post({ type: "notice", text: "" });
    } catch (error) {
      const cancelled = abort.signal.aborted;
      abort.abort();
      await tools?.collectBackground();
      const saved = save(cancelled ? "cancelled" : "failed", cancelled ? undefined
        : error instanceof Error ? error.message : "Model request failed.");
      if (!saved) this.notice(new Error("This chat was changed in another window."));
      else if (!turn && !cancelled) this.notice(error);
    } finally {
      clearTimeout(flushTimer);
      this.active = undefined;
      this.activeTurn = undefined;
      this.activeContext = undefined;
      this.busy = false;
      (this.owner ?? this).refreshAll();
    }
  }
}
