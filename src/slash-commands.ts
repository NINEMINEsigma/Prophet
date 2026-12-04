import * as vscode from "vscode";
import { inFolder, readWorkspaceFile, uriFor } from "./agent/tools";

export const builtinCommands = [
  { name: "summarize", description: "Summarize this conversation using the workspace summary prompt." },
  { name: "yolo", immediate: true, description: "Toggle automatic terminal approval for this conversation." },
  { name: "new", immediate: true, description: "Open a new conversation tab." },
  { name: "history", immediate: true, description: "Open conversation history." },
  { name: "settings", immediate: true, description: "Open Prophet settings." },
];

const directory = ".prophet/commands";
const commandName = /^[\p{L}\p{N}-]+$/u;

export function slashInvocation(input: string) {
  const match = /^\/([\p{L}\p{N}-]+)(?:\s+([\s\S]*))?$/u.exec(input.trim());
  return match && { name: match[1], args: match[2]?.trim() ?? "" };
}

async function commandNames(folder: vscode.WorkspaceFolder) {
  const uri = uriFor(folder, directory);
  try {
    await vscode.workspace.fs.stat(uri);
    await inFolder(folder, uri);
    const entries = await vscode.workspace.fs.readDirectory(uri);
    return entries.filter(([file, type]) => (type & vscode.FileType.File) && file.endsWith(".md"))
      .map(([file]) => file.slice(0, -3)).filter(name => commandName.test(name) && !builtinCommands.some(item => item.name === name)).sort();
  } catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === "FileNotFound") return [];
    throw error;
  }
}

export async function commandCatalog(folder?: vscode.WorkspaceFolder) {
  const names = folder && vscode.workspace.isTrusted ? await commandNames(folder) : [];
  return [...builtinCommands, ...names.map(name => ({ name, description: `${directory}/${name}.md` }))];
}

export async function expandCommand(input: string, folder?: vscode.WorkspaceFolder) {
  const command = slashInvocation(input);
  if (!command || !folder || !vscode.workspace.isTrusted || builtinCommands.some(item => item.name === command.name)) return input;
  if (!(await commandNames(folder)).includes(command.name)) return input;
  const path = `${directory}/${command.name}.md`;
  const template = (await readWorkspaceFile(folder, uriFor(folder, path))).trim();
  if (!template) throw new Error(`Add a prompt to ${path} before using /${command.name}.`);
  return template.includes("$ARGUMENTS") ? template.replaceAll("$ARGUMENTS", () => command.args)
    : [template, command.args].filter(Boolean).join("\n\n");
}
