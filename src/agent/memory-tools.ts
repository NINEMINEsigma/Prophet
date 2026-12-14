import { lstat } from "node:fs/promises";
import * as vscode from "vscode";
import { asObject } from "../models";
import type { ToolCall } from "../provider-tools";
import type { ToolExecution } from "./run";
import type { WorkspaceTools } from "./tools";

const names = new Set(["read_file", "create_file", "replace_text"]);
export const memoryRegions = ["profile", "people", "topics", "lessons", "events"] as const;
const regions = new Set<string>(memoryRegions);

function isDetailFile(filename: string) {
  return filename.endsWith(".md") && filename.length > 3 &&
    !/[\\:<>"|?*\/\x00-\x1f]/.test(filename) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./i.test(filename);
}

function memoryPath(value: unknown) {
  if (typeof value !== "string") throw new Error("Expected a memory file path.");
  const parts = value.split("/");
  const [root, memory, region, entry, filename] = parts;
  if (root === ".prophet" && memory === "memory" && regions.has(region)) {
    if (parts.length === 4 && entry === "MEMORY.md") return parts;
    if (parts.length === 5 && entry === "details" && isDetailFile(filename)) return parts;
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
  return uri;
}

export async function isReviewExemptMemoryFile(folder: vscode.WorkspaceFolder, uri: vscode.Uri,
  path: string | undefined, creating: boolean) {
  if (!path?.startsWith(".prophet/memory/")) return false;
  try {
    const checked = await checkPath(folder, memoryPath(path), creating);
    return checked.toString() === uri.toString();
  } catch {
    // An invalid or unverifiable target still requires ordinary workspace review.
    return false;
  }
}

export function memoryFileUri(folder: vscode.WorkspaceFolder, path: unknown) {
  return checkPath(folder, memoryPath(path), false);
}

export async function listMemoryFiles(folder: vscode.WorkspaceFolder) {
  let incomplete = false;
  const read = async (uri: vscode.Uri) => {
    try {
      return new Map(await vscode.workspace.fs.readDirectory(uri));
    } catch (error) {
      if (!(error instanceof vscode.FileSystemError) || error.code !== "FileNotFound") incomplete = true;
      return new Map<string, vscode.FileType>();
    }
  };
  const prophet = vscode.Uri.joinPath(folder.uri, ".prophet");
  const root = vscode.Uri.joinPath(prophet, "memory");
  const files = (await read(folder.uri)).get(".prophet") === vscode.FileType.Directory
    && (await read(prophet)).get("memory") === vscode.FileType.Directory ? await read(root) : new Map<string, vscode.FileType>();
  const groups = await Promise.all(memoryRegions.filter(region => files.get(region) === vscode.FileType.Directory).map(async region => {
    const uri = vscode.Uri.joinPath(root, region);
    const entries = await read(uri);
    const paths = entries.get("MEMORY.md") === vscode.FileType.File ? ["MEMORY.md"] : [];
    if (entries.get("details") === vscode.FileType.Directory) {
      const details = await read(vscode.Uri.joinPath(uri, "details"));
      paths.push(...[...details].filter(([name, type]) => type === vscode.FileType.File && isDetailFile(name))
        .map(([name]) => `details/${name}`).sort((left, right) => left.localeCompare(right)));
    }
    return { region, paths: paths.map(path => `.prophet/memory/${region}/${path}`) };
  }));
  return { groups: groups.filter(group => group.paths.length), incomplete };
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
