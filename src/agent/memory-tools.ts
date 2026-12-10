import { lstat } from "node:fs/promises";
import * as vscode from "vscode";
import { asObject } from "../models";
import type { ToolCall } from "../provider-tools";
import type { ToolExecution } from "./run";
import type { WorkspaceTools } from "./tools";

const names = new Set(["read_file", "create_file", "replace_text"]);
const regions = new Set(["profile", "people", "topics", "lessons", "events"]);

function memoryPath(value: unknown) {
  if (typeof value !== "string") throw new Error("Expected a memory file path.");
  const parts = value.split("/");
  const [root, memory, region, entry, filename] = parts;
  if (root === ".prophet" && memory === "memory" && regions.has(region)) {
    if (parts.length === 4 && entry === "MEMORY.md") return parts;
    if (parts.length === 5 && entry === "details" && filename.endsWith(".md") && filename.length > 3 &&
      !/[\\:<>"|?*\x00-\x1f]/.test(filename) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./i.test(filename)) return parts;
  }
  throw new Error("Choose a regional MEMORY.md or details/*.md file under .prophet/memory.");
}

async function checkPath(folder: vscode.WorkspaceFolder, parts: string[], creating: boolean) {
  let uri = folder.uri;
  for (const [index, part] of parts.entries()) {
    const parent = uri;
    uri = vscode.Uri.joinPath(parent, part);
    const leaf = index === parts.length - 1;
    let type: vscode.FileType | undefined;
    if (uri.scheme === "file") {
      try {
        const stat = await lstat(uri.fsPath);
        type = stat.isFile() ? vscode.FileType.File : stat.isDirectory() ? vscode.FileType.Directory : vscode.FileType.Unknown;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    } else {
      // Inspect the entry itself, including dangling links that stat may report as missing.
      type = (await vscode.workspace.fs.readDirectory(parent)).find(([name]) => name === part)?.[1];
    }
    if (leaf && creating && type === undefined) continue;
    if (type !== (leaf ? vscode.FileType.File : vscode.FileType.Directory)) {
      throw new Error("Memory tools require ordinary files and directories, not links.");
    }
  }
}

export function memoryTools(tools: WorkspaceTools, folder: vscode.WorkspaceFolder) {
  const definitions = tools.definitions.filter(tool => names.has(tool.name)).map(tool => {
    const properties = { ...asObject(tool.parameters.properties) };
    delete properties.folder;
    return { ...tool, parameters: { ...tool.parameters, properties } };
  });
  return {
    definitions,
    async run(call: ToolCall): Promise<ToolExecution> {
      try {
        if (!definitions.some(tool => tool.name === call.name)) throw new Error("Tool unavailable during memory updates.");
        if (!vscode.workspace.isTrusted) throw new Error("Workspace tools require a trusted workspace.");
        const args = asObject(JSON.parse(call.arguments));
        if (args.folder !== undefined && args.folder !== folder.name) throw new Error("Cannot switch folders during a memory update.");
        await checkPath(folder, memoryPath(args.path), call.name === "create_file");
        // WorkspaceTools resolves explicit folders by name. Check that very lookup before dispatch.
        const selected = vscode.workspace.workspaceFolders?.find(item => item.name === folder.name);
        if (selected?.uri.toString() !== folder.uri.toString()) throw new Error("The original memory folder is no longer selectable.");
        return tools.run({ ...call, arguments: JSON.stringify({ ...args, folder: folder.name }) });
      } catch (error) {
        return { text: error instanceof Error ? error.message : "Invalid memory tool call.", error: true };
      }
    },
  };
}
