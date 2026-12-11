import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as vscode from "vscode";
import { activeFolder } from "./agent/prompt";
import { WorkspacePrompts } from "./agent/workspace-prompts";
import { Chat } from "./chat";
import { EditorFeatures, inlineDocumentSelector } from "./editor";
import { t } from "./i18n";
import { browseMcpTools } from "./mcp-command";
import { ModelManager } from "./model-manager";
import { ChangeReview } from "./review";
import { SettingsPanel } from "./settings-panel";
import { TerminalApproval } from "./terminal-approval";
import { Store } from "./store";

export async function activate(context: vscode.ExtensionContext) {
  const config = vscode.workspace.getConfiguration("prophet");
  const override = config.get<string>("dataDirectory", "").trim();
  if (override && !isAbsolute(override)) {
    throw new Error(t("ext.activate.prefix", { message: t("ext.activate.dataDirectory") }));
  }
  const directory = override || context.globalStorageUri.fsPath;
  const approval = new TerminalApproval(context.globalState);
  await approval.restore().catch(error => { void vscode.window.showWarningMessage(String(error)); });
  const store = new Store(join(directory, "prophet.sqlite"));
  const models = new ModelManager(store, context.secrets, () => {
    chat.refreshAll();
    settings.refresh();
    settings.postSettings();
  });
  const prompts = new WorkspacePrompts();
  const settings = new SettingsPanel(context.extensionUri, models, store, approval, () => chat.refreshAll(), context.workspaceState, prompts);
  const review = new ChangeReview(context.workspaceState, context.extensionUri);
  const chat = new Chat(context, store, models, review, prompts, settings);
  const loadPrompts = async (folders: readonly vscode.WorkspaceFolder[] = vscode.workspace.workspaceFolders ?? []) => {
    if (vscode.workspace.isTrusted) await Promise.all(folders.map(folder => prompts.get(folder)));
  };
  const editor = new EditorFeatures(models, context.extension.id);
  const register = (command: string, handler: (argument: unknown) => unknown | Promise<unknown>) =>
    vscode.commands.registerCommand(command, async (argument: unknown) => {
      try {
        return await handler(argument);
      } catch (error) {
        const message = error instanceof Error ? error.message : t("ext.activate.failed");
        void vscode.window.showErrorMessage(t("ext.activate.prefix", { message }));
      }
    });
  context.subscriptions.push(
    { dispose: () => { settings.dispose(); chat.dispose(); editor.dispose(); models.dispose(); store.close(); } },
    review,
    prompts,
    vscode.window.registerWebviewViewProvider("prophet.chat", chat),
    vscode.window.onDidChangeActiveTextEditor(() => editor.refreshInlineStatus()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      editor.refreshInlineStatus();
      settings.postSettings();
      return loadPrompts();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
      for (const folder of removed) prompts.forget(folder);
      void loadPrompts(added);
      editor.refreshInlineStatus();
      settings.postSettings();
    }),
    vscode.languages.registerInlineCompletionItemProvider(inlineDocumentSelector, {
      provideInlineCompletionItems: (document, position, context, token) => editor.inline(document, position, context, token),
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("prophet")) settings.postSettings();
      if (event.affectsConfiguration("prophet.agent.maxConcurrentSubagents")) chat.updateSubagentConcurrency();
      if (event.affectsConfiguration("prophet.inline.enabled")) settings.refresh();
      if (event.affectsConfiguration("prophet.ui.language")) {
        editor.refreshInlineStatus();
        settings.postLanguage();
        review.setLanguage();
        chat.reload();
      }
      if (event.affectsConfiguration("prophet.agent.autoApproveTerminal")) chat.refreshAll();
    }),
    register("prophet.browseMcpTools", browseMcpTools),
    register("prophet.settings", () => settings.show()),
    register("prophet.configure", () => settings.show("models")),
    register("prophet.addModel", () => settings.show("models", { add: true })),
    register("prophet.openChat", () => vscode.commands.executeCommand("prophet.chat.focus")),
    register("prophet.refreshWorkspacePrompts", async folderId => {
      if (!vscode.workspace.isTrusted) throw new Error(t("ext.activate.trusted"));
      const folder = typeof folderId === "string"
        ? vscode.workspace.workspaceFolders?.find(item => item.uri.toString() === folderId) : activeFolder();
      if (!folder) throw new Error(t("ext.activate.folder"));
      await prompts.refresh(folder);
      chat.refreshAll();
      settings.postSettings();
      void vscode.window.showInformationMessage(t("ext.activate.refreshed", { name: folder.name }));
    }),
    vscode.commands.registerCommand("prophet.attachExplorerResources", async (resource: vscode.Uri, selected?: vscode.Uri[]) => {
      try {
        await chat.attachExplorerResources(selected?.length ? selected : [resource]);
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : t("ext.activate.referenceFailed"));
      }
    }),
    register("prophet.attachSelection", () => chat.attachSelection()),
    register("prophet.triggerInlineCompletion", () => editor.triggerInline()),
    register("prophet.generateCommit", () => editor.generateCommit()),
    register("prophet.modelCalls", () => settings.show("calls")),
    register("prophet.openData", () => vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(directory))),
    register("prophet.usage", () => settings.show("usage")),
    register("prophet.backup", async () => {
      const file = await vscode.window.showSaveDialog({
        title: t("ext.activate.backupTitle"),
        defaultUri: vscode.Uri.file(join(homedir(), `prophet-backup-${Date.now()}.sqlite`)),
        filters: { SQLite: ["sqlite"] },
      });
      if (!file) return;
      if (file.scheme !== "file") throw new Error(t("ext.activate.backupLocal"));
      const existing = await lstat(file.fsPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing) throw new Error(t("ext.activate.backupExists"));
      store.backup(file.fsPath);
      void vscode.window.showInformationMessage(t("ext.activate.backupDone"));
    }),
  );
  return loadPrompts();
}
