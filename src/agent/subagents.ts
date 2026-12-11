import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as vscode from "vscode";
import { parseDocument } from "yaml";
import type { Model } from "../models";
import { inFolder, readWorkspaceFile } from "./tools";

export type Subagent = { name: string; description: string; model?: string; prompt: string };
type SubagentRegistry = { agents: Subagent[]; issues: string[] };

function parseSubagent(file: string, source: string): Subagent {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!header) throw new Error("Expected a YAML header between --- lines.");
  const metadata = parseDocument(header[1]);
  if (metadata.errors.length) throw new Error(metadata.errors[0].message);
  const name = metadata.get("name") ?? file.slice(0, -3);
  const description = metadata.get("description");
  const model = metadata.get("model");
  const prompt = source.slice(header[0].length).trim();
  if (typeof name !== "string" || !name.trim() || typeof description !== "string" || !description.trim() || !prompt)
    throw new Error("Provide a name, description and Markdown prompt.");
  if (model !== undefined && (typeof model !== "string" || !model.trim())) throw new Error("Expected a model configuration name or ID.");
  return { name: name.trim(), description: description.trim(), model: model?.trim(), prompt };
}

export async function defaultSubagentTemplates() {
  const root = join(__dirname, "..", "..", "resources", "subagents");
  const entries = await readdir(root, { withFileTypes: true });
  return Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith(".md")).map(async ({ name: filename }) => {
    const content = await readFile(join(root, filename), "utf8");
    return { filename, content, name: parseSubagent(filename, content).name };
  }));
}

export async function loadSubagents(folder: vscode.WorkspaceFolder): Promise<SubagentRegistry> {
  const agents = new Map<string, Subagent>();
  const issues: string[] = [];
  const root = vscode.Uri.joinPath(folder.uri, ".prophet", "subagents");
  let entries: [string, vscode.FileType][] = [];
  try {
    await vscode.workspace.fs.stat(root);
    await inFolder(folder, root);
    entries = await vscode.workspace.fs.readDirectory(root);
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError && error.code === "FileNotFound")) {
      issues.push(`.prophet/subagents: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const [file, type] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!(type & vscode.FileType.File) || !file.endsWith(".md")) continue;
    try {
      const source = await readWorkspaceFile(folder, vscode.Uri.joinPath(root, file));
      const agent = parseSubagent(file, source);
      if (agents.has(agent.name)) throw new Error("Duplicate subagent name.");
      agents.set(agent.name, agent);
    } catch (error) {
      issues.push(`.prophet/subagents/${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { agents: [...agents.values()], issues };
}

// undefined uses the Markdown setting; null explicitly follows the parent conversation.
export type SubagentModelPreference = string | null | undefined;

export function subagentModelKey(folder: string, name: string) {
  return `prophet.subagentModel:${JSON.stringify([folder, name])}`;
}

export function temporarySubagentModelKey(folder: string) {
  return `prophet.temporarySubagentModel:${folder}`;
}

export function subagentModel(agent: Pick<Subagent, "name" | "model">, parent: Model, models: readonly Model[], preference?: SubagentModelPreference) {
  if (preference === null) return parent;
  if (preference !== undefined) {
    const selected = models.find(model => model.id === preference);
    if (!selected) throw new Error(`Subagent "${agent.name}": model configuration "${preference}" was not found. Choose another in Prophet Settings → Agent.`);
    return selected;
  }
  if (!agent.model) return parent;
  const idMatch = models.find(model => model.id === agent.model);
  if (idMatch) return idMatch;
  const matches = models.filter(model => model.label === agent.model);
  if (matches.length === 1) return matches[0];
  throw new Error(`Subagent "${agent.name}": model configuration "${agent.model}" ${matches.length ? "is ambiguous. Use its ID." : "was not found."}`);
}
