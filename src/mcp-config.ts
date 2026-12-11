import * as vscode from "vscode";
import { createHash } from "node:crypto";
import type { discoverMcpTools } from "./mcp-client";
import { inFolder } from "./agent/tools";
import { t } from "./i18n";
import { parseEndpoint } from "./mcp-command";

export const mcpConfigPath = ".prophet/mcp.json";
const legacyKey = "mcp.endpoint";
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function mcpFolder(id: unknown) {
  const folder = vscode.workspace.workspaceFolders?.find(item => item.uri.toString() === id);
  if (!folder || !vscode.workspace.isTrusted) throw new Error("Select a trusted workspace folder.");
  return folder;
}

export async function mcpConfigUri(folder: vscode.WorkspaceFolder) {
  mcpFolder(folder.uri.toString());
  const uri = vscode.Uri.joinPath(folder.uri, mcpConfigPath);
  await inFolder(folder, uri);
  mcpFolder(folder.uri.toString());
  return uri;
}

function clean(uri: vscode.Uri) {
  if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString())) {
    throw new Error("Save or revert your edits to .prophet/mcp.json first.");
  }
}

export type McpAction = "settings-mcp-load" | "settings-mcp-save" | "settings-mcp-delete";

export function mcpTimeout(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1000 || value > 120000) {
    throw new Error("Timeout must be an integer from 1000 to 120000 ms.");
  }
  return value;
}

type Tools = Awaited<ReturnType<typeof discoverMcpTools>>;
type Catalog = { folder: string; name: string; settings: string; tools: Tools; discoveredAt: number };
const catalogKey = "mcp.catalog.v1";
const catalogs = (state: vscode.Memento) => state.get<Catalog[]>(catalogKey, []);
function settingsKey({ timeoutMs = 30000, ...options }: Record<string, unknown>) {
  // Environment order is not part of a stdio launch. Keep the legacy HTTP digest unchanged.
  if ((options.type === "stdio" || options.url === undefined) && object(options.env)) {
    const env = options.env;
    options.env = Object.fromEntries(Object.keys(env).sort().map(key => [key, env[key]]));
  }
  return createHash("sha256").update(JSON.stringify([timeoutMs, options])).digest("hex");
}

type Connection = { transport: "http"; endpoint: string } |
  { transport: "stdio"; command: string; args: string[]; env: Record<string, string> };

export function mcpConnection(input: Record<string, unknown>): Connection {
  if (input.transport === undefined || input.transport === "http") {
    if (typeof input.endpoint !== "string" || !parseEndpoint(input.endpoint)) throw new Error(t("mcp.invalid"));
    return { transport: "http", endpoint: input.endpoint.trim() };
  }
  if (input.transport !== "stdio") throw new Error("Unsupported MCP transport.");
  const { command, args = [], env = {} } = input;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) throw new Error("Enter a valid command.");
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string" && !arg.includes("\0"))) {
    throw new Error("Arguments must be strings without null characters.");
  }
  if (!object(env)) throw new Error("Environment must be an object.");
  const variables: Record<string, string> = Object.create(null);
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (!key || /[=\0]/.test(key) || typeof value !== "string" || value.includes("\0")) throw new Error("Invalid environment entry.");
    variables[key] = value;
  }
  return { transport: "stdio", command, args: [...args], env: variables };
}

function fileConnection(server: Record<string, unknown>): Connection | undefined {
  if (server.type === "stdio" || (server.type === undefined && server.url === undefined && server.command !== undefined)) {
    try { return mcpConnection({ ...server, transport: "stdio" }); } catch { return undefined; }
  }
  if (typeof server.url === "string") return { transport: "http", endpoint: server.url };
}

// Discovery is also available for drafts. Only a matching, clean on-disk server is cacheable.
export async function savedSettings(folder: vscode.WorkspaceFolder, name: unknown, connection: Connection, timeoutMs: number) {
  if (typeof name !== "string") return;
  try {
    const uri = await mcpConfigUri(folder);
    const config: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await vscode.workspace.fs.readFile(uri)));
    clean(uri);
    mcpFolder(folder.uri.toString());
    if (!object(config) || !object(config.mcpServers) || !Object.hasOwn(config.mcpServers, name)) return;
    const server = config.mcpServers[name];
    if (object(server) && JSON.stringify(fileConnection(server)) === JSON.stringify(connection) &&
        (mcpTimeout(server.timeoutMs) ?? 30000) === timeoutMs) {
      return settingsKey(server);
    }
  } catch { /* Missing, dirty or invalid configuration must not prevent draft discovery. */ }
}

function persistCatalogs(state: vscode.Memento, entries: Catalog[]) {
  // Keep whole catalogs (including schemas), never a misleading partial tool list.
  let remaining = 2 * 1024 * 1024;
  const bounded = entries.slice(-32).reverse().filter(item => {
    const bytes = Buffer.byteLength(JSON.stringify(item));
    if (bytes > 512 * 1024 || bytes > remaining) return false;
    remaining -= bytes;
    return true;
  }).reverse();
  return state.update(catalogKey, bounded);
}

export function storeCatalog(state: vscode.Memento, entry: Catalog) {
  const entries = catalogs(state).filter(item => item.folder !== entry.folder || item.name !== entry.name);
  return persistCatalogs(state, [...entries, entry]);
}

export async function updateMcpConfig(folder: vscode.WorkspaceFolder, action: McpAction,
  name: unknown, input: Record<string, unknown>, state: vscode.Memento, originalName?: unknown) {
  const uri = await mcpConfigUri(folder);
  clean(uri);
  const original = await vscode.workspace.fs.readFile(uri);
  const config: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(original));
  if (!object(config) || !object(config.mcpServers)) throw new Error("Expected an mcpServers object in .prophet/mcp.json.");
  const servers = config.mcpServers;
  const folderId = folder.uri.toString();
  const before = catalogs(state);
  const current = (entry: Catalog) => {
    const server = Object.hasOwn(servers, entry.name) && servers[entry.name];
    return object(server) && entry.settings === settingsKey(server);
  };
  let entries = before.filter(entry => entry.folder !== folderId || current(entry));
  let changed = false;
  const legacy = state.get<unknown>(legacyKey);
  const legacyUrl = typeof legacy === "string" ? legacy.trim() : "";
  const migrate = action === "settings-mcp-load" && vscode.workspace.workspaceFolders?.length === 1 &&
    Boolean(parseEndpoint(legacyUrl));
  if (migrate && !Object.hasOwn(servers, "default")) {
    servers.default = { url: legacyUrl };
    changed = true;
  } else if (action !== "settings-mcp-load") {
    if (typeof name !== "string" || !name.trim() || name !== name.trim()) throw new Error("Enter a server name.");
    const exists = Object.hasOwn(servers, name);
    const editing = action === "settings-mcp-save" && originalName !== undefined;
    if (editing && (typeof originalName !== "string" || !Object.hasOwn(servers, originalName))) {
      throw new Error("The original MCP server no longer exists.");
    }
    if (action === "settings-mcp-save" && exists && originalName !== name) {
      throw new Error("An MCP server with that name already exists.");
    }
    const source = editing ? originalName as string : name;
    const previous = Object.hasOwn(servers, source) ? servers[source] : undefined;
    if ((exists || editing) && (!object(previous) || !fileConnection(previous))) {
      throw new Error("Edit this server directly in .prophet/mcp.json.");
    }
    if (action === "settings-mcp-delete") {
      delete servers[name];
      changed = exists;
    } else {
      const connection = mcpConnection(input);
      const updated: Record<string, unknown> = { ...(object(previous) ? previous : {}) };
      if (connection.transport === "http") {
        for (const key of ["command", "args", "env", "cwd", "envFile"]) delete updated[key];
        if (updated.type === "stdio") delete updated.type;
        updated.url = connection.endpoint;
      } else {
        for (const key of ["url", "headers"]) delete updated[key];
        if (updated.type !== "stdio") delete updated.type;
        updated.command = connection.command;
        if (connection.args.length || updated.args !== undefined) updated.args = connection.args;
        if (Object.keys(connection.env).length || updated.env !== undefined) updated.env = connection.env;
      }
      const timeoutMs = mcpTimeout(input.timeoutMs);
      if (timeoutMs === undefined) delete updated.timeoutMs;
      else updated.timeoutMs = timeoutMs;
      if (editing && source !== name) {
        delete servers[source];
        entries = entries.map(entry => entry.folder === folderId && entry.name === source ? { ...entry, name } : entry);
      }
      Object.defineProperty(servers, name, { value: updated, enumerable: true, writable: true, configurable: true });
      changed = true;
    }
  }
  if (changed) {
    await mcpConfigUri(folder);
    const latest = await vscode.workspace.fs.readFile(uri);
    if (!Buffer.from(original).equals(latest)) throw new Error("MCP settings changed. Reload and try again.");
    clean(uri);
    mcpFolder(folder.uri.toString());
    if (migrate && vscode.workspace.workspaceFolders?.length !== 1) throw new Error("Workspace folders changed.");
    await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(config, null, 2) + "\n"));
  }
  if (migrate && object(servers.default) && servers.default.url === legacyUrl &&
      vscode.workspace.workspaceFolders?.length === 1 && state.get(legacyKey) === legacy) {
    mcpFolder(folder.uri.toString());
    await state.update(legacyKey, undefined);
  }
  entries = entries.filter(entry => entry.folder !== folderId || current(entry));
  if (entries.length !== before.length || entries.some((entry, i) => entry !== before[i])) {
    await persistCatalogs(state, entries);
    entries = catalogs(state);
  }
  return Object.entries(servers).flatMap(([name, value]) => {
    if (!object(value)) return [];
    const connection = fileConnection(value);
    if (!connection) return [];
    const catalog = entries.find(entry => entry.folder === folderId && entry.name === name);
    return [{ name, ...connection, timeoutMs: value.timeoutMs,
      ...(catalog && { tools: catalog.tools, discoveredAt: catalog.discoveredAt }) }];
  });
}
