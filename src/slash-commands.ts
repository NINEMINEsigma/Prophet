import * as vscode from "vscode";
import type { RiperPhase } from "./agent/riper-task";
import { inFolder, readWorkspaceFile, uriFor } from "./agent/tools";
import { t } from "./i18n";

export const builtinCommands = [
  { name: "summarize", description: "Summarize this conversation using the workspace summary prompt." },
  { name: "init", get description() { return t("chat.command.init.description"); } },
  { name: "riper", get description() { return t("chat.command.riper.start"); } },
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

export async function commandCatalog(folder?: vscode.WorkspaceFolder, riperPhase?: RiperPhase) {
  const names = folder && vscode.workspace.isTrusted ? await commandNames(folder) : [];
  const riper = riperPhase ? [
    { name: "plan", description: t("chat.command.riper.plan"), available: riperPhase !== "research" && riperPhase !== "execute" },
    { name: "execute", description: t("chat.command.riper.execute"), available: riperPhase === "ready" || riperPhase === "execute" },
    { name: "riper-review", description: t("chat.command.riper.review"), available: riperPhase === "execute" },
    { name: "riper-links", description: t("chat.command.riper.links"), available: true },
  ] : [];
  return [...builtinCommands, ...riper.filter(item => item.available).map(({ name, description }) => ({ name, description })),
    ...names.filter(name => !riper.some(item => item.name === name))
    .map(name => ({ name, description: `${directory}/${name}.md` }))];
}

const initPrompt = [
  "Create or rebuild AGENTS.md at the root of the active workspace folder (the default folder for workspace tools). Work only in that folder.",
  "Inspect the repository's layout, documentation, and relevant build, test, and tooling configuration. Read the existing root AGENTS.md before editing if it exists. Preserve still-applicable project-specific guidance and correct outdated entries based on evidence in the repository.",
  "Write concise Markdown instructions for future coding agents: key paths, real development and verification commands, and important conventions or constraints. Do not invent rules or include secrets.",
  "Use create_file if AGENTS.md is missing or replace_text to update it in place. Do not delete it first, change other files, or just print a draft. Report what changed and note any unsaved edits.",
].join("\n\n");

export async function expandCommand(input: string, folder?: vscode.WorkspaceFolder) {
  const command = slashInvocation(input);
  if (command?.name === "init") {
    if (command.args) throw new Error(t("ext.chat.error.commandArgs", { name: command.name }));
    if (!folder || !vscode.workspace.isTrusted) throw new Error(t("ext.chat.error.initWorkspace"));
    if (vscode.workspace.fs.isWritableFileSystem(folder.uri.scheme) === false) {
      throw new Error(t("ext.chat.error.initReadOnly"));
    }
    return initPrompt;
  }
  if (!command || !folder || !vscode.workspace.isTrusted || builtinCommands.some(item => item.name === command.name)) return input;
  if (!(await commandNames(folder)).includes(command.name)) return input;
  const path = `${directory}/${command.name}.md`;
  const template = (await readWorkspaceFile(folder, uriFor(folder, path))).trim();
  if (!template) throw new Error(`Add a prompt to ${path} before using /${command.name}.`);
  return template.includes("$ARGUMENTS") ? template.replaceAll("$ARGUMENTS", () => command.args)
    : [template, command.args].filter(Boolean).join("\n\n");
}
