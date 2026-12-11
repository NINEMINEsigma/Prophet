import * as vscode from "vscode";
import { t } from "./i18n";
import { discoverMcpTools } from "./mcp-client";

export function parseEndpoint(value: string): URL | undefined {
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.hash || url.search) return undefined;
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol === "https:" || (local && url.protocol === "http:")) return url;
  } catch { /* Input is not yet a URL. */ }
  return undefined;
}

export async function browseMcpTools(): Promise<void> {
  const value = await vscode.window.showInputBox({
    title: t("mcp.title"), prompt: t("mcp.prompt"), placeHolder: "http://127.0.0.1:3000/mcp",
    validateInput: text => parseEndpoint(text) ? undefined : t("mcp.invalid"),
  });
  if (!value) return;
  const endpoint = parseEndpoint(value);
  if (!endpoint) return;
  const tools = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: t("mcp.connect", { host: endpoint.host }), cancellable: true,
  }, async (_, token) => {
    const controller = new AbortController();
    const listener = token.onCancellationRequested(() => controller.abort());
    try {
      if (token.isCancellationRequested) return;
      return await discoverMcpTools(endpoint, controller.signal);
    } catch (error) {
      if (!token.isCancellationRequested) throw error;
    } finally { listener.dispose(); }
  });
  if (!tools) return;
  if (!tools.length) {
    void vscode.window.showInformationMessage(t("mcp.empty"));
    return;
  }
  await vscode.window.showQuickPick(tools.map(tool => ({ label: tool.name, detail: tool.description })), {
    title: t("mcp.list", { host: endpoint.host, count: tools.length }), placeHolder: t("mcp.filter"), matchOnDetail: true,
  });
}
