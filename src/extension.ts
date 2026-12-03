import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as vscode from "vscode";
import { Chat } from "./chat";
import { EditorFeatures } from "./editor";
import { ModelManager } from "./model-manager";
import { ModelPanel } from "./model-panel";
import { ChangeReview } from "./review";
import { Store } from "./store";

export function activate(context: vscode.ExtensionContext) {
  const config = vscode.workspace.getConfiguration("prophet");
  const override = config.get<string>("dataDirectory", "").trim();
  if (override && !isAbsolute(override)) {
    throw new Error("Prophet: dataDirectory requires an absolute path. Update the user setting and reload the window.");
  }
  const directory = override || context.globalStorageUri.fsPath;
  const store = new Store(join(directory, "prophet.sqlite"));
  const models = new ModelManager(store, context.secrets, () => {
    chat.refresh();
    modelPanel.refresh();
  });
  const modelPanel = new ModelPanel(context.extensionUri, models);
  const review = new ChangeReview(context.workspaceState, context.extensionUri);
  const chat = new Chat(context, store, models, review);
  const editor = new EditorFeatures(models);
  const usageUri = vscode.Uri.parse("prophet-usage:/Prophet%20model%20usage.md");
  const usageChanged = new vscode.EventEmitter<vscode.Uri>();
  const register = (command: string, handler: () => unknown | Promise<unknown>) =>
    vscode.commands.registerCommand(command, async () => {
      try {
        return await handler();
      } catch (error) {
        const message = error instanceof Error ? error.message : "The operation failed.";
        void vscode.window.showErrorMessage(`Prophet: ${message}`);
      }
    });
  context.subscriptions.push(
    { dispose: () => { modelPanel.dispose(); chat.dispose(); editor.dispose(); models.dispose(); store.close(); } },
    review,
    vscode.window.registerWebviewViewProvider("prophet.chat", chat),
    usageChanged,
    vscode.workspace.registerTextDocumentContentProvider(usageUri.scheme, {
      onDidChange: usageChanged.event,
      provideTextDocumentContent: () => {
        const headings = ["Model", "Feature", "Requests", "Complete", "Input", "Output", "Cache read", "Cache write", "Avg ms"];
        const cells = (values: unknown[]) => `| ${values.map(value => String(value ?? "—").replaceAll("|", "\\|")).join(" | ")} |`;
        const table = [
          cells(headings), cells(headings.map(() => "---")),
          ...store.usage().map(row => cells([row.modelLabel, row.kind, row.requests, row.completed, row.input, row.output, row.cached, row.cacheWrite, row.avgDuration])),
        ];
        return ["# Prophet model usage", "", ...table, "", "— means the model service did not report that metric.", ""].join("\n");
      },
    }),
    vscode.languages.registerInlineCompletionItemProvider([{ scheme: "file" }, { scheme: "vscode-remote" }], {
      provideInlineCompletionItems: (document, position, context, token) => editor.inline(document, position, context, token),
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("prophet.inline.enabled")) modelPanel.refresh();
      if (event.affectsConfiguration("prophet.systemPrompt") || event.affectsConfiguration("prophet.useWorkspaceRules")) chat.refresh();
    }),
    register("prophet.configure", () => modelPanel.show()),
    register("prophet.addModel", () => modelPanel.show(true)),
    register("prophet.openChat", () => vscode.commands.executeCommand("prophet.chat.focus")),
    register("prophet.attachSelection", () => chat.attachSelection()),
    register("prophet.generateCommit", () => editor.generateCommit()),
    register("prophet.openData", () => vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(directory))),
    register("prophet.usage", async () => {
      if (!store.usage().length) {
        void vscode.window.showInformationMessage("Prophet has no recorded model calls yet.");
        return;
      }
      usageChanged.fire(usageUri);
      await vscode.window.showTextDocument(usageUri, { preview: true });
    }),
    register("prophet.backup", async () => {
      const file = await vscode.window.showSaveDialog({
        title: "Back up Prophet’s local database",
        defaultUri: vscode.Uri.file(join(homedir(), `prophet-backup-${Date.now()}.sqlite`)),
        filters: { SQLite: ["sqlite"] },
      });
      if (!file) return;
      if (file.scheme !== "file") throw new Error("Choose a local file for the backup.");
      const existing = await lstat(file.fsPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing) throw new Error("Choose a new filename for this backup.");
      store.backup(file.fsPath);
      void vscode.window.showInformationMessage("Prophet database backed up. Model credentials are in VS Code SecretStorage.");
    }),
  );
}
