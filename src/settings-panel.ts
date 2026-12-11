import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import * as vscode from "vscode";
import { listMemoryFiles, memoryFileUri } from "./agent/memory-tools";
import { activeFolder } from "./agent/prompt";
import { defaultMaxModelRequestsPerTurn, isModelRequestLimit } from "./agent/run";
import { defaultSubagentConcurrency, isSubagentConcurrency } from "./agent/subagent-queue";
import { loadSubagents, subagentModelKey, temporarySubagentModelKey, type SubagentModelPreference } from "./agent/subagents";
import { uriFor } from "./agent/tools";
import type { WorkspacePrompts } from "./agent/workspace-prompts";
import { discoverWorkspaceSkills } from "./agent/workspace-skills";
import { automaticTitleSetting } from "./chat-title";
import { updateProphetSetting } from "./configuration";
import { language, t } from "./i18n";
import { discoverMcpTools } from "./mcp-client";
import { discoverStdioTools } from "./mcp-stdio";
import { mcpConnection, mcpConfigPath, mcpConfigUri, mcpFolder, mcpTimeout, savedSettings, storeCatalog, updateMcpConfig } from "./mcp-config";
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

type Page = "general" | "agent" | "skills" | "memory" | "mcp" | "models" | "calls" | "usage";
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
  private mcpDiscovery?: AbortController;
  private mcpQueue = Promise.resolve();
  private catalogRequest?: { folder: unknown; name: unknown };

  private queueMcp<T>(run: () => Promise<T>) {
    const result = this.mcpQueue.then(run);
    this.mcpQueue = result.then(() => {}, () => {});
    return result;
  }

  constructor(private readonly extensionUri: vscode.Uri, private readonly models: ModelManager,
    private readonly store: Store, readonly terminalApproval: TerminalApproval, private readonly refreshChat: () => void,
    private readonly workspaceState: vscode.Memento, private readonly prompts: WorkspacePrompts) {}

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
    const panel = vscode.window.createWebviewPanel("prophet.settings", t("settings.page.title"), vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true,
    });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(media, "prophet.svg");
    const subscription = panel.webview.onDidReceiveMessage(value => {
      void this.receive(panel, value).catch(error => {
        void vscode.window.showErrorMessage(t("ext.activate.prefix",
          { message: error instanceof Error ? error.message : t("settings.error.operation") }));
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
      this.mcpDiscovery?.abort();
      this.mcpDiscovery = undefined;
      this.operation?.controller.abort();
      this.operation = undefined;
      this.ready = false;
      this.modelsReady = false;
      this.openAdd = false;
      this.panel = undefined;
    });
    const asset = (name: string) => String(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, name)));
    const ui = language();
    panel.webview.html = template.replaceAll("{{cspSource}}", panel.webview.cspSource)
      .replaceAll("{{lang}}", ui === "en" ? "en" : "zh")
      .replace("{{title}}", t("settings.page.title"))
      .replace("{{i18n-script}}", asset("i18n.js"))
      .replace("{{models-style}}", asset("models.css"))
      .replace("{{models-script}}", asset("models.js"))
      .replace("{{settings-style}}", asset("settings.css"))
      .replace("{{dropdown-style}}", asset("dropdown.css"))
      .replace("{{usage-script}}", asset("usage.js"))
      .replace("{{dropdown-script}}", asset("dropdown.js"))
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

  postLanguage() {
    if (!this.ready || !this.panel) return;
    void this.panel.webview.postMessage({ type: "settings-language", language: language() });
  }

  postSettings() {
    if (!this.ready || !this.panel) return;
    const config = vscode.workspace.getConfiguration("prophet");
    void this.panel.webview.postMessage({
      type: "settings-state",
      values: {
        "ui.language": config.get("ui.language", "auto"),
        "agent.autoApproveTerminal": this.terminalApproval.automatic,
        "agent.maxModelRequestsPerTurn": config.get("agent.maxModelRequestsPerTurn", defaultMaxModelRequestsPerTurn),
        "agent.maxConcurrentSubagents": config.get("agent.maxConcurrentSubagents", defaultSubagentConcurrency),
        [automaticTitleSetting]: config.get(automaticTitleSetting, true),
        "inline.enabled": config.get("inline.enabled", false),
        "provider.requestTimeoutSeconds": config.get("provider.requestTimeoutSeconds", 3600),
        "provider.streamIdleTimeoutSeconds": config.get("provider.streamIdleTimeoutSeconds", 1800),
        "provider.detailedLogging": this.models.detailedLogging(),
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
      case "ui.language":
        if (value !== "auto" && value !== "zh-cn" && value !== "en") throw new Error(t("settings.error.language"));
        break;
      case "agent.maxModelRequestsPerTurn":
        if (!isModelRequestLimit(value)) throw new Error(t("settings.error.requestLimit"));
        break;
      case "agent.maxConcurrentSubagents":
        if (!isSubagentConcurrency(value)) throw new Error(t("settings.error.subagentLimit"));
        break;
      case "provider.detailedLogging":
        if (typeof value !== "boolean") throw new Error(t("settings.error.boolean"));
        this.models.setDetailedLogging(value);
        return;
      case "agent.autoApproveTerminal":
        if (typeof value !== "boolean") throw new Error(t("settings.error.boolean"));
        await this.terminalApproval.setAutomatic(value);
        this.refreshChat();
        return;
      case automaticTitleSetting:
      case "inline.enabled":
        if (typeof value !== "boolean") throw new Error(t("settings.error.boolean"));
        break;
      case "provider.requestTimeoutSeconds":
      case "provider.streamIdleTimeoutSeconds":
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2_147_483) {
          throw new Error(t("settings.error.timeout"));
        }
        break;
      case "dataDirectory":
        if (typeof value !== "string" || (value.trim() && !isAbsolute(value.trim()))) throw new Error(t("settings.error.dataDirectory"));
        value = value.trim();
        break;
      default: throw new Error(t("settings.error.unknown"));
    }
    await updateProphetSetting(key, value);
    if (key === "ui.language") this.postLanguage();
  }

  private profile(message: Record<string, unknown>) {
    const model = this.models.list().find(candidate => candidate.id === message.id);
    if (!model || revision(model) !== message.revision) {
      throw new Error(t("models.error.changed"));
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
            error: error instanceof Error ? error.message : t("settings.error.save") });
        }
        this.postSettings();
        return;
      case "settings-mcp-load":
      case "settings-mcp-save":
      case "settings-mcp-delete":
      case "settings-mcp-open": {
        const { request, folder: id } = message;
        if (typeof request !== "number") return;
        const reply = { type, request, folder: id, path: mcpConfigPath };
        this.mcpQueue = this.mcpQueue.then(async () => {
          if (panel !== this.panel) return;
          const folder = mcpFolder(id);
          await this.prompts.get(folder);
          if (type === "settings-mcp-open") {
            const uri = await mcpConfigUri(folder);
            if (panel === this.panel) await vscode.window.showTextDocument(uri, { preview: false });
            return;
          }
          const pending = this.catalogRequest;
          if (type !== "settings-mcp-load" && pending && pending.folder === id &&
              (pending.name === message.name || pending.name === message.originalName)) this.catalogRequest = undefined;
          const servers = await updateMcpConfig(folder, type, message.name, message, this.workspaceState,
            message.originalName);
          mcpFolder(id);
          if (panel === this.panel) void panel.webview.postMessage({ ...reply, servers });
        }).catch(error => {
          if (panel === this.panel) void panel.webview.postMessage({ ...reply, servers: [],
            error: error instanceof Error ? error.message : t("settings.error.operation") });
        });
        return;
      }
      case "settings-mcp-discover": {
        const { request } = message;
        if (typeof request !== "number") return;
        this.mcpDiscovery?.abort();
        const controller = new AbortController();
        this.mcpDiscovery = controller;
        try {
          const folder = mcpFolder(message.folder);
          const connection = mcpConnection(message);
          if (connection.transport === "stdio" && folder.uri.scheme !== "file") {
            throw new Error("Stdio discovery requires a trusted file workspace folder.");
          }
          const timeoutMs = mcpTimeout(message.timeoutMs) ?? 30000;
          const candidate = { folder: message.folder, name: message.name };
          const settings = await this.queueMcp(async () => {
            if (controller.signal.aborted) return;
            this.catalogRequest = candidate;
            return savedSettings(folder, candidate.name, connection, timeoutMs);
          });
          if (controller.signal.aborted) return;
          mcpFolder(message.folder);
          let tools: Awaited<ReturnType<typeof discoverMcpTools>>;
          if (connection.transport === "stdio") {
            const { command, args, env } = connection;
            const cwd = folder.uri.fsPath;
            const detail = [`Workspace root: ${JSON.stringify(cwd)}`, `Command: ${JSON.stringify(command)}`,
              `Arguments: ${JSON.stringify(args)}`, `Environment keys: ${JSON.stringify(Object.keys(env))}`].join("\n");
            const run = "Run for Discovery";
            const choice = await vscode.window.showWarningMessage("Run this MCP server to discover its tools?",
              { modal: true, detail }, run);
            mcpFolder(message.folder);
            if (controller.signal.aborted || panel !== this.panel) return;
            if (choice !== run) throw new Error("Stdio discovery cancelled.");
            tools = await discoverStdioTools({ command, args, env, cwd }, controller.signal, timeoutMs);
          } else {
            tools = await discoverMcpTools(new URL(connection.endpoint), controller.signal, timeoutMs);
          }
          const discoveredAt = Date.now();
          await this.queueMcp(async () => {
            mcpFolder(message.folder);
            if (controller.signal.aborted || panel !== this.panel) return;
            if (settings && this.catalogRequest === candidate && typeof candidate.name === "string" &&
                settings === await savedSettings(folder, candidate.name, connection, timeoutMs) && !controller.signal.aborted) {
              await storeCatalog(this.workspaceState, { folder: folder.uri.toString(), name: candidate.name, settings, tools, discoveredAt });
            }
            mcpFolder(message.folder);
            if (!controller.signal.aborted) void panel.webview.postMessage({ type, folder: message.folder, request, tools, discoveredAt });
          });
        } catch (error) {
          if (panel === this.panel && !controller.signal.aborted) {
            void panel.webview.postMessage({ type, folder: message.folder, request, tools: [], error: error instanceof Error ? error.message : t("settings.error.operation") });
          }
        } finally {
          if (this.mcpDiscovery === controller) {
            this.mcpDiscovery = undefined;
            this.catalogRequest = undefined;
          }
        }
        return;
      }
      case "settings-command": {
        const action = message.action;
        if (typeof action === "string" && Object.hasOwn(settingsCommands, action)) {
          const command = settingsCommands[action as keyof typeof settingsCommands];
          if (action === "refreshPrompts") await vscode.commands.executeCommand(command, message.folder);
          else await vscode.commands.executeCommand(command);
        }
        return;
      }
      case "settings-memory":
      case "settings-open-memory": {
        const findFolder = () => vscode.workspace.workspaceFolders?.find(item => item.uri.toString() === message.folder);
        const folder = findFolder();
        const trusted = vscode.workspace.isTrusted;
        if (type === "settings-memory") {
          const files = folder && trusted ? await listMemoryFiles(folder) : { groups: [], incomplete: false };
          if (panel === this.panel) {
            const available = Boolean(findFolder());
            const stillTrusted = vscode.workspace.isTrusted;
            void panel.webview.postMessage({ type, request: message.request, available, trusted: stillTrusted,
              ...(available && stillTrusted ? files : { groups: [], incomplete: false }) });
          }
        } else {
          try {
            if (!folder || !trusted) throw new Error();
            const uri = await memoryFileUri(folder, message.path);
            if (panel !== this.panel) return;
            if (!findFolder() || !vscode.workspace.isTrusted) throw new Error();
            await vscode.window.showTextDocument(uri, { preview: false });
          } catch {
            if (panel === this.panel) void panel.webview.postMessage({ type: "settings-memory-unavailable",
              folder: message.folder, request: message.request });
          }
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
      case "settings-subagents":
      case "settings-subagent-write": {
        const folder = vscode.workspace.workspaceFolders?.find(item => item.uri.toString() === message.folder);
        const trusted = vscode.workspace.isTrusted;
        const folderId = folder?.uri.toString();
        const temporary = type === "settings-subagent-write" && message.temporary === true;
        if (trusted && folder && !temporary) await this.prompts.get(folder);
        const { agents, issues } = trusted && folder && !temporary ? await loadSubagents(folder) : { agents: [], issues: [] };
        if (panel !== this.panel) return;
        const models = this.models.list();
        if (type === "settings-subagents") {
          void panel.webview.postMessage({ type, request: message.request, trusted, folder: folderId, issues,
            models: models.map(({ id, label }) => ({ id, label })),
            temporaryPreference: trusted && folderId
              ? this.workspaceState.get<SubagentModelPreference>(temporarySubagentModelKey(folderId)) : undefined,
            agents: agents.map(({ name, description, model }) => ({ name, description, model,
              preference: this.workspaceState.get<SubagentModelPreference>(subagentModelKey(folderId!, name)),
            })),
          });
          return;
        }
        const role = agents.find(agent => agent.name === message.name);
        const preference = message.preference;
        let error: string | undefined;
        try {
          const key = folderId && (temporary ? temporarySubagentModelKey(folderId) : role && subagentModelKey(folderId, role.name));
          if (!key || !vscode.workspace.isTrusted ||
              !vscode.workspace.workspaceFolders?.some(item => item.uri.toString() === folderId)) {
            throw new Error(t("settings.subagents.unavailable"));
          }
          if (preference !== null && preference !== undefined &&
              (typeof preference !== "string" || !models.some(model => model.id === preference))) {
            throw new Error(t("settings.subagents.invalidModel"));
          }
          await this.workspaceState.update(key, preference);
        } catch (cause) {
          error = cause instanceof Error ? cause.message : t("settings.error.save");
        }
        if (panel === this.panel) void panel.webview.postMessage({ type: "settings-subagent-result", request: message.request, error });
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
        if (panel === this.panel) void panel.webview.postMessage({ ...selection, error: t("models.error.credentials") });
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
      void panel.webview.postMessage({ type: "result", action: type, requestId, error: t("models.error.busy") });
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
          result({ id, text: t("models.status.saved") });
          break;
        }
        case "test": {
          if (message.id !== undefined) this.profile(message);
          const testResult = await this.models.testProfile(message.form, operation.controller.signal);
          result({ text: t("models.status.testOk"), testResult });
          break;
        }
        case "discover": {
          const models = await this.models.discoverProfile(message.form, operation.controller.signal);
          result({ models, text: models.length ? t("models.status.discovered", { count: models.length }) : t("models.status.discoveredEmpty") });
          break;
        }
        case "chat":
          this.models.select("chat", this.profile(message).id);
          result({ text: t("models.status.chatUpdated") });
          break;
        case "inline": {
          const enabled = await this.models.useForInline(this.profile(message));
          result({ text: enabled ? t("models.status.inlineUpdated") : t("models.status.inlineDisabled") });
          break;
        }
        case "remove": {
          const removed = await this.models.removeProfile(this.profile(message));
          result({ removed, text: removed ? t("models.status.removed") : undefined });
          break;
        }
        case "import": result(await this.models.importProfiles() ?? {}); break;
        case "importCursor": result(await this.models.importCursor() ?? {}); break;
        case "export": result({ text: await this.models.exportProfiles() }); break;
      }
    } catch (error) {
      if (this.operation === operation) {
        this.refresh();
        result({ error: error instanceof Error ? error.message : t("ext.chat.error.generic") });
      }
    } finally {
      if (this.operation === operation) this.operation = undefined;
    }
  }
}
