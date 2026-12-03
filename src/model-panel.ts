import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as vscode from "vscode";
import type { ModelManager, ModelTestResult } from "./model-manager";
import { asObject, modelDraft, protocols, type Model } from "./models";

const revision = (model: Model) => createHash("sha256").update(JSON.stringify(model)).digest("hex");

interface ModelOperation {
  readonly requestId: number;
  readonly action: unknown;
  readonly controller: AbortController;
}

export class ModelPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private openAdd = false;
  private operation?: ModelOperation;

  constructor(private readonly extensionUri: vscode.Uri, private readonly models: ModelManager) {}

  show(add = false) {
    this.openAdd ||= add;
    if (this.panel) {
      this.panel.reveal();
      this.refresh();
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const template = readFileSync(vscode.Uri.joinPath(media, "models.html").fsPath, "utf8");
    const panel = vscode.window.createWebviewPanel("prophet.models", "Prophet 模型管理", vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true,
    });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(media, "prophet.svg");
    const subscription = panel.webview.onDidReceiveMessage(value => { void this.receive(panel, value); });
    const visibility = panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.visible) this.refresh();
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      visibility.dispose();
      this.operation?.controller.abort();
      this.operation = undefined;
      this.ready = false;
      this.panel = undefined;
    });
    panel.webview.html = template.replaceAll("{{cspSource}}", panel.webview.cspSource)
      .replace("{{style}}", String(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "models.css"))))
      .replace("{{script}}", String(panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "models.js"))));
  }

  dispose() {
    this.panel?.dispose();
  }

  refresh() {
    if (!this.ready || !this.panel) return;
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
    if (type === "ready") {
      this.ready = true;
      this.refresh();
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
