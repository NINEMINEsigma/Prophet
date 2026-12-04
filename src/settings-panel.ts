import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import * as vscode from "vscode";
import { activeFolder } from "./agent/prompt";
import { defaultMaxModelRequestsPerTurn, isModelRequestLimit } from "./agent/run";
import { uriFor } from "./agent/tools";
import { discoverWorkspaceSkills } from "./agent/workspace-skills";
import type { ModelManager, ModelTestResult } from "./model-manager";
import { asObject, modelDraft, protocols, type Model } from "./models";
import type { TerminalApproval } from "./terminal-approval";
import type { Store } from "./store";

const revision = (model: Model) => createHash("sha256").update(JSON.stringify(model)).digest("hex");

interface ModelOperation {
  readonly requestId: number;
  readonly action: unknown;
  readonly controller: AbortController;
}

type Page = "general" | "agent" | "skills" | "models" | "calls" | "usage";
const settingsCommands = {
  refreshPrompts: "prophet.refreshWorkspacePrompts", revealData: "prophet.openData", backup: "prophet.backup",
} as const;

export class SettingsPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private modelsReady = false;
  private view: { page: Page; turn?: string } = { page: "general" };
  private folder?: string;
  private openAdd = false;
  private operation?: ModelOperation;

  constructor(private readonly extensionUri: vscode.Uri, private readonly models: ModelManager,
    private readonly store: Store, readonly terminalApproval: TerminalApproval, private readonly refreshChat: () => void) {}

  show(page: Page = "general", { add = false, turn }: { add?: boolean; turn?: string } = {}) {
    this.view = { page, turn };
    this.folder = activeFolder()?.uri.toString();
    this.openAdd ||= add;
    if (this.panel) {
      this.panel.reveal();
      this.openView(this.panel);
      this.postSettings();
      this.refresh();
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const template = readFileSync(vscode.Uri.joinPath(media, "settings.html").fsPath, "utf8");
    const panel = vscode.window.createWebviewPanel("prophet.settings", "Prophet 设置", vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true,
    });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(media, "prophet.svg");
    const subscription = panel.webview.onDidReceiveMessage(value => {
      void this.receive(panel, value).catch(error => {
        void vscode.window.showErrorMessage(`Prophet: ${error instanceof Error ? error.message : "无法完成操作。"}`);
      });
    });
    const visibility = panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.visible) {
        this.refresh();
        this.postSettings();
      }
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      visibility.dispose();
      this.operation?.controller.abort();
      this.operation = undefined;
      this.ready = false;
      this.modelsReady = false;
      this.openAdd = false;
      this.panel = undefined;
    });
    const asset = (name: string) => String(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, name)));
    panel.webview.html = template.replaceAll("{{cspSource}}", panel.webview.cspSource)
      .replace("{{models-style}}", asset("models.css"))
      .replace("{{models-script}}", asset("models.js"))
      .replace("{{settings-style}}", asset("settings.css"))
      .replace("{{usage-script}}", asset("usage.js"))
      .replace("{{settings-script}}", asset("settings.js"));
  }

  dispose() {
    this.panel?.dispose();
  }

  refresh() {
    if (!this.modelsReady || !this.panel) return;
    const profiles = this.models.list().map(model => ({
      ...modelDraft(model), id: model.id, revision: revision(model), hasCredentials: Boolean(model.credentialId),
    }));
    void this.panel.webview.postMessage({
      type: "state", profiles, protocols, chat: this.models.selected("chat")?.id,
      inline: this.models.selected("inline")?.id,
      inlineEnabled: vscode.workspace.getConfiguration("prophet").get<boolean>("inline.enabled", false),
      add: this.openAdd,
    });
    this.openAdd = false;
  }

  postSettings() {
    if (!this.ready || !this.panel) return;
    const config = vscode.workspace.getConfiguration("prophet");
    void this.panel.webview.postMessage({
      type: "settings-state",
      values: {
        "agent.autoApproveTerminal": this.terminalApproval.automatic,
        "agent.maxModelRequestsPerTurn": config.get("agent.maxModelRequestsPerTurn", defaultMaxModelRequestsPerTurn),
        "inline.enabled": config.get("inline.enabled", false),
        "provider.requestTimeoutSeconds": config.get("provider.requestTimeoutSeconds", 3600),
        "provider.streamIdleTimeoutSeconds": config.get("provider.streamIdleTimeoutSeconds", 1800),
        "provider.detailedLogging": this.models.detailedLogging(),
        useWorkspaceRules: config.get("useWorkspaceRules", false),
        systemPrompt: config.get("systemPrompt", ""),
        dataDirectory: config.get("dataDirectory", ""),
      },
      dataFile: this.store.filename,
      folders: (vscode.workspace.workspaceFolders ?? []).map(folder => ({ id: folder.uri.toString(), name: folder.name })),
      folder: this.folder,
      trusted: vscode.workspace.isTrusted,
    });
  }

  private openView(panel: vscode.WebviewPanel) {
    if (this.ready) void panel.webview.postMessage({ type: "settings-view", ...this.view });
  }

  private async updateSetting(key: unknown, value: unknown) {
    switch (key) {
      case "agent.maxModelRequestsPerTurn":
        if (!isModelRequestLimit(value)) throw new Error("请输入 0 或正整数作为每轮模型请求上限。");
        break;
      case "provider.detailedLogging":
        if (typeof value !== "boolean") throw new Error("请选择开启或关闭。");
        this.models.setDetailedLogging(value);
        return;
      case "agent.autoApproveTerminal":
        if (typeof value !== "boolean") throw new Error("Expected a boolean setting.");
        await this.terminalApproval.setAutomatic(value);
        this.refreshChat();
        return;
      case "inline.enabled":
      case "useWorkspaceRules":
        if (typeof value !== "boolean") throw new Error("请选择开启或关闭。");
        break;
      case "provider.requestTimeoutSeconds":
      case "provider.streamIdleTimeoutSeconds":
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2_147_483) {
          throw new Error("请输入 0 到 2,147,483 之间的整秒数。");
        }
        break;
      case "dataDirectory":
        if (typeof value !== "string" || (value.trim() && !isAbsolute(value.trim()))) throw new Error("请输入绝对路径。");
        value = value.trim();
        break;
      case "systemPrompt":
        if (typeof value !== "string") throw new Error("请输入提示词。");
        break;
      default: throw new Error("未知的 Prophet 设置。");
    }
    await vscode.workspace.getConfiguration("prophet").update(key, value, vscode.ConfigurationTarget.Global);
  }

  private profile(message: Record<string, unknown>) {
    const model = this.models.list().find(candidate => candidate.id === message.id);
    if (!model || revision(model) !== message.revision) {
      throw new Error("This model changed in another window. Cancel to reload its current settings.");
    }
    return model;
  }

  private async receive(panel: vscode.WebviewPanel, value: unknown) {
    if (panel !== this.panel) return;
    const message = asObject(value);
    const { type } = message;
    switch (type) {
      case "settings-ready":
        this.ready = true;
        this.postSettings();
        this.openView(panel);
        return;
      case "models-ready":
        this.modelsReady = true;
        this.refresh();
        return;
      case "settings-write":
        try {
          await this.updateSetting(message.key, message.value);
          void panel.webview.postMessage({ type: "settings-result", key: message.key });
        } catch (error) {
          void panel.webview.postMessage({ type: "settings-result", key: message.key,
            error: error instanceof Error ? error.message : "无法保存设置。" });
        }
        this.postSettings();
        return;
      case "settings-command": {
        const action = message.action;
        if (typeof action === "string" && Object.hasOwn(settingsCommands, action)) {
          const command = settingsCommands[action as keyof typeof settingsCommands];
          if (action === "refreshPrompts") await vscode.commands.executeCommand(command, message.folder);
          else await vscode.commands.executeCommand(command);
        }
        return;
      }
      case "settings-skills":
      case "settings-open-skill": {
        const folder = vscode.workspace.workspaceFolders?.find(item => item.uri.toString() === message.folder);
        const trusted = vscode.workspace.isTrusted;
        const catalog = trusted && folder ? await discoverWorkspaceSkills(folder) : { skills: [], issues: [] };
        if (panel !== this.panel) return;
        if (type === "settings-skills") {
          const folderPath = folder && (folder.uri.scheme === "file" ? folder.uri.fsPath : folder.uri.toString(true));
          void panel.webview.postMessage({ type, request: message.request, folderPath, trusted, ...catalog });
        } else if (folder) {
          const skill = catalog.skills.find(item => item.path === message.path);
          if (skill && vscode.workspace.isTrusted) await vscode.window.showTextDocument(uriFor(folder, skill.path));
        }
        return;
      }
      case "settings-calls": {
        const turn = typeof message.turn === "string" ? message.turn : undefined;
        const before = typeof message.before === "number" && Number.isSafeInteger(message.before) ? message.before : undefined;
        const calls = this.store.modelCalls(turn, before);
        void panel.webview.postMessage({ type: "settings-calls", request: message.request, calls: calls.slice(0, 50),
          next: calls.length > 50 ? calls[49].sequence : undefined });
        return;
      }
      case "settings-call": {
        const record = typeof message.id === "string" ? this.store.modelCall(message.id) : undefined;
        void panel.webview.postMessage({ type: "settings-call", request: message.request, record });
        return;
      }
      case "settings-usage":
        void panel.webview.postMessage({ type: "settings-usage", rows: this.store.usage() });
        return;
    }
    if (type === "credentials") {
      const selection = { type, id: message.id, revision: message.revision };
      try {
        const value = await this.models.secret(this.profile(message));
        if (panel === this.panel) void panel.webview.postMessage({ ...selection, value });
      } catch {
        if (panel === this.panel) void panel.webview.postMessage({ ...selection, error: "无法读取已保存的凭据，请重新填写 API Key。" });
      }
      return;
    }
    const requestId = message.requestId;
    if (typeof requestId !== "number" || !Number.isSafeInteger(requestId)) return;
    if (type === "cancelTest") {
      const operation = this.operation;
      if (operation?.requestId === requestId && (operation.action === "test" || operation.action === "discover")) {
        this.operation = undefined;
        operation.controller.abort();
      }
      return;
    }
    if (this.operation) {
      void panel.webview.postMessage({ type: "result", action: type, requestId, error: "另一个模型操作仍在进行。" });
      return;
    }
    const operation: ModelOperation = { requestId, action: type, controller: new AbortController() };
    this.operation = operation;
    const result = (data: {
      id?: string; text?: string; error?: string; warning?: boolean; removed?: boolean; models?: string[]; testResult?: ModelTestResult;
    }) => {
      if (panel === this.panel && this.operation === operation) {
        void panel.webview.postMessage({ type: "result", action: type, requestId, ...data });
      }
    };
    try {
      switch (type) {
        case "save": {
          const previous = message.id === undefined ? undefined : this.profile(message);
          const id = await this.models.saveProfile(message.form, previous);
          result({ id, text: "模型已保存。" });
          break;
        }
        case "test": {
          if (message.id !== undefined) this.profile(message);
          const testResult = await this.models.testProfile(message.form, operation.controller.signal);
          result({ text: "连接成功，模型已返回回复。", testResult });
          break;
        }
        case "discover": {
          const models = await this.models.discoverProfile(message.form, operation.controller.signal);
          result({ models, text: models.length ? `已获取 ${models.length} 个模型，可在模型名称中选择。` : "服务返回了空模型列表。" });
          break;
        }
        case "chat":
          this.models.select("chat", this.profile(message).id);
          result({ text: "Chat model updated." });
          break;
        case "inline": {
          const enabled = await this.models.useForInline(this.profile(message));
          result({ text: enabled ? "Inline model updated." : "Inline model selected. Completions are disabled." });
          break;
        }
        case "remove": {
          const removed = await this.models.removeProfile(this.profile(message));
          result({ removed, text: removed ? "Model removed." : undefined });
          break;
        }
        case "import": result(await this.models.importProfiles() ?? {}); break;
        case "importCursor": result(await this.models.importCursor() ?? {}); break;
        case "export": result({ text: await this.models.exportProfiles() }); break;
      }
    } catch (error) {
      if (this.operation === operation) {
        this.refresh();
        result({ error: error instanceof Error ? error.message : "Prophet could not complete the operation." });
      }
    } finally {
      if (this.operation === operation) this.operation = undefined;
    }
  }
}
