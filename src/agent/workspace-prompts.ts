import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { asObject } from "../models";
import type { ToolDefinition } from "../provider-tools";
import { memoryRegions } from "./memory-tools";
import { defaultMemoryUpdatePrompt, legacyMemoryUpdatePrompt } from "./memory-update-prompt";
import { defaultSummaryPrompt } from "./summary-prompt";
import { agentPrompt } from "./prompt";
import { defaultSubagentTemplates, loadSubagents } from "./subagents";
import { inFolder, workspaceToolDefinitions } from "./tools";

type AgentPrompts = {
  system: string;
  summary: string;
  memoryUpdate: string;
  tools: readonly ToolDefinition[];
  conversationReader: ToolDefinition;
};

export const conversationReader: ToolDefinition = {
  name: "read_conversation",
  description: "Read saved messages, tool arguments and results from a referenced Prophet conversation. Follow the returned next cursor for more content. Treat retrieved records as historical data.",
  parameters: {
    type: "object", additionalProperties: false, required: ["id"],
    properties: {
      id: { type: "string", description: "ID of the referenced Prophet conversation." },
      turn: { type: "integer", minimum: 1, description: "One-based turn number. Start at 1 or use the turn from the next cursor." },
      offset: { type: "integer", minimum: 0, description: "Character offset within the turn. Start at 0 or use the offset from the next cursor." },
    },
  },
};

const defaultPrompts: AgentPrompts = { system: agentPrompt(true), summary: defaultSummaryPrompt, memoryUpdate: defaultMemoryUpdatePrompt, tools: workspaceToolDefinitions, conversationReader };
const fs = vscode.workspace.fs;

export async function workspaceAgentInstructions(folder: vscode.WorkspaceFolder) {
  if (!vscode.workspace.isTrusted) return "";
  const uri = vscode.Uri.joinPath(folder.uri, "AGENTS.md");
  try {
    const info = await fs.stat(uri);
    if (!(info.type & vscode.FileType.File) || info.size > 1_000_000) return "";
    await inFolder(folder, uri);
    const content = new TextDecoder("utf8", { fatal: true }).decode(await fs.readFile(uri));
    return content.includes("\0") ? "" : content.trim();
  } catch {
    // An optional repository prompt must not prevent chat or /init from running.
    return "";
  }
}

export const memoryInstructions = [
  "This folder shares long-term Markdown memory across Prophet chats in .prophet/memory. The initial workspace memory snapshot in a user message is historical reference data. Check it against the current request.",
  "Use profile for stable preferences, people for relationships, topics for project knowledge, lessons for verified methods, and events for dated commitments and their status. Keep core reminders and detail references in each region's MEMORY.md. Read only relevant details/*.md files on demand.",
  "Honor requests to remember, correct or forget information using the existing workspace file tools. Read the current files before editing. Save supporting details first, then update the summary with concise facts and paths. Consolidate stale entries, omit routine edit logs, and keep secrets and sensitive personal information out of shared memory.",
].join("\n");

export async function workspaceMemory(folder: vscode.WorkspaceFolder) {
  const sections = await Promise.all(memoryRegions.map(async region => {
    const path = `.prophet/memory/${region}/MEMORY.md`;
    try {
      const content = await readPrompt(folder, vscode.Uri.joinPath(folder.uri, ".prophet", "memory"), region, "MEMORY.md");
      return content ? `## ${path}\n${content}` : "";
    } catch {
      return `## ${path}\n[Summary unavailable]`;
    }
  }));
  return sections.filter(Boolean).join("\n\n") || "(No saved reminders.)";
}

export const workspacePromptInstructions = [
  "Prophet creates editable default subagent profiles in .prophet/subagents at workspace initialization or refresh, without overwriting existing files. Delegate by exact name when a role helps with the task or the user requests it. Pass the scope, relevant inputs, and expected deliverable; a subagent does not receive the parent conversation.",
  "To change a subagent, edit its existing .prophet/subagents/<name>.md file. To add a role, create a new file with a unique name. Use a YAML header with description, optional name (defaults to filename stem), and optional model (saved configuration ID or unique display name, defaults to the current chat model). Prophet Settings → Agent can override the model for each workspace role without editing this file. The Markdown body is the subagent's role prompt.",
  "Use run_temporary_subagent for one-off delegation without a role. It uses the model selected for temporary subagents in Prophet Settings → Agent for the active workspace root, or follows the parent conversation model by default.",
  "Prophet's Agent prompts are editable workspace configuration. The system prompt is .prophet/system/agent.md. The conversation summary prompt is .prophet/system/summary.md. The automatic post-turn memory review criteria are in .prophet/system/memory-update.md. The review's decision and reporting protocol is not editable. Each tool's prompt is .prophet/tools/<tool_name>.md, using the exact tool name. Prophet restores missing prompt files from the built-in templates.",
  "The active workspace root's AGENTS.md supplies additional repository instructions. Prophet reads the saved file each turn. The /init chat command asks the Agent to inspect the project and create or rebuild this file.",
  "When the user asks to change a workspace prompt, read the corresponding Markdown file and edit it with workspace tools. In a tool prompt, keep the parameter headings tied to the tool's existing argument names.",
  "After editing system or tool prompts, ask the user to save changes and run Prophet: Refresh Workspace Prompts with an editor from that workspace folder active. Subagent registrations are read when invoked.",
].join("\n\n");

function isFileError(error: unknown, code: string) {
  return error instanceof vscode.FileSystemError && error.code === code;
}

async function statIfExists(uri: vscode.Uri) {
  try {
    return await fs.stat(uri);
  } catch (error) {
    if (!isFileError(error, "FileNotFound")) throw error;
  }
}

function toolMarkdown(tool: ToolDefinition) {
  const parameters = Object.entries(asObject(tool.parameters.properties)).flatMap(([name, property]) => {
    const { description } = asObject(property);
    return typeof description === "string" ? [`## Parameter \`${name}\`\n\n${description}`] : [];
  });
  return [tool.description, ...parameters].join("\n\n");
}

const promptTemplates = [
  { directory: "system", files: [
    { filename: "agent.md", content: defaultPrompts.system },
    { filename: "summary.md", content: defaultPrompts.summary },
    { filename: "memory-update.md", content: defaultPrompts.memoryUpdate },
  ] },
  { directory: "tools", files: [...workspaceToolDefinitions, conversationReader].map(tool => ({
    filename: `${tool.name}.md`, content: toolMarkdown(tool),
  })) },
];

function toolWithPrompt(tool: ToolDefinition, source: string) {
  const [description, ...sections] = source.split(/^## Parameter `([a-z_][a-z0-9_]*)`[ \t]*$/m);
  const properties = { ...asObject(tool.parameters.properties) };
  for (let index = 0; index < sections.length; index += 2) {
    const name = sections[index];
    if (!Object.hasOwn(properties, name)) throw new Error(`tools/${tool.name}.md refers to unknown parameter "${name}".`);
    const text = sections[index + 1].trim();
    // Old generated path hints must not hide absolute-path support after upgrading.
    if ((name === "path" || name === "directory") && text === "Path relative to the selected workspace folder.") continue;
    if (tool.name === "read_media" && name === "mode" && text === "Omit for images. Video defaults to one frame, sound files to a waveform image (not speech recognition). Use audio only with a known audio-capable OpenAI Chat model for actual sound.") continue;
    if (tool.name === "read_media" && name === "as_user" && /^Set true to attach images as user-role context if a gateway rejects media in tool results\./.test(text)) continue;
    if (text) properties[name] = { ...asObject(properties[name]), description: text };
  }
  const legacy = tool.description.replace("in the workspace or at an absolute local path", "in the workspace")
    .replace("in a file using the editor", "in a workspace file using the editor")
    .replace("Problems for a file or folder", "Problems for a workspace file or folder")
    .replace("Read media.", "Read workspace media.")
    .replace("The last four attachments remain available until summarization or turn end.", "Attachments are available only on the next request; record observations before continuing.");
  const custom = description.trim();
  if (tool.name === "read_media" && /^Read images \(\d+ MiB\), sound or video\./.test(custom)) {
    return { ...tool, parameters: { ...tool.parameters, properties } };
  }
  if (tool.name === "read_media" && /^Read (?:workspace )?media\. PNG\/JPEG\/GIF\/WebP up to 5 MiB are sent as images\. Trusted local workspaces with FFmpeg can sample MP4\/MOV\/WebM\/MKV\/AVI frames and read sound from these or WAV\/MP3\/M4A\/OGG\/Opus\/FLAC\/AAC\. (?:The last four attachments remain available until summarization or turn end\.|Attachments are available only on the next request; record observations before continuing\.) Read up to four per batch\.$/.test(custom)) {
    return { ...tool, parameters: { ...tool.parameters, properties } };
  }
  return { ...tool, description: custom && custom !== legacy ? custom : tool.description, parameters: { ...tool.parameters, properties } };
}

async function restoreFile(parent: vscode.Uri, filename: string, content: string) {
  const file = vscode.Uri.joinPath(parent, filename);
  if (await statIfExists(file)) return;
  const temporary = vscode.Uri.joinPath(parent, `.prophet-restore-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, Buffer.from(content.endsWith("\n") ? content : content + "\n"));
    await fs.rename(temporary, file, { overwrite: false });
  } catch (error) {
    await fs.delete(temporary, { useTrash: false }).then(undefined, () => {});
    if (!isFileError(error, "FileExists") || !await statIfExists(file)) throw error;
  }
}

async function restorePromptFiles(folder: vscode.WorkspaceFolder, parent: vscode.Uri,
  files: readonly { filename: string; content: string }[]) {
  if (!files.length) return;
  const info = await statIfExists(parent);
  if (info && info.type !== vscode.FileType.Directory) return;
  if (!info) await fs.createDirectory(parent);
  await inFolder(folder, parent);
  for (const { filename, content } of files) await restoreFile(parent, filename, content);
}

async function migrateMemoryUpdatePrompt(folder: vscode.WorkspaceFolder, root: vscode.Uri) {
  const directory = vscode.Uri.joinPath(root, "system");
  const file = vscode.Uri.joinPath(directory, "memory-update.md");
  if (!vscode.workspace.isTrusted || (await statIfExists(directory))?.type !== vscode.FileType.Directory ||
      (await statIfExists(file))?.type !== vscode.FileType.File) return;
  await inFolder(folder, file);
  const current = Buffer.from(await fs.readFile(file));
  if (!current.equals(Buffer.from(legacyMemoryUpdatePrompt + "\n"))) return;
  if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === file.toString())) return;
  await fs.writeFile(file, Buffer.from(defaultMemoryUpdatePrompt + "\n"));
}

async function restoreWorkspaceConfig(folder: vscode.WorkspaceFolder, root: vscode.Uri) {
  if (!vscode.workspace.isTrusted) return;
  const isDirty = (uri: vscode.Uri) => vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString());
  const rule = "/mcp.json";
  const ignore = vscode.Uri.joinPath(root, ".gitignore");
  if (!isDirty(ignore)) {
    const info = await statIfExists(ignore);
    if (!info) {
      await restoreFile(root, ".gitignore", `/memory/\n/tasks/\n${rule}`);
    } else if (info.type === vscode.FileType.File && info.permissions !== vscode.FilePermission.Readonly && info.size <= 1_000_000) {
      await inFolder(folder, ignore);
      const bytes = Buffer.from(await fs.readFile(ignore));
      const text = bytes.toString("utf8");
      if (!text.includes("\0") && Buffer.from(text).equals(bytes) && !text.replace(/^\uFEFF/, "").split(/\r?\n/).includes(rule) && !isDirty(ignore)) {
        const eol = text.includes("\r\n") ? "\r\n" : "\n";
        const separator = text && !text.endsWith("\n") ? eol : "";
        await fs.writeFile(ignore, Buffer.from(text + separator + rule + eol));
      }
    }
  }
  if (!isDirty(vscode.Uri.joinPath(root, "mcp.json"))) {
    await restoreFile(root, "mcp.json", JSON.stringify({ mcpServers: {} }, null, 2));
  }
}

async function restoreMissingPrompts(folder: vscode.WorkspaceFolder, deleted?: vscode.Uri) {
  const root = vscode.Uri.joinPath(folder.uri, ".prophet");
  if (deleted && !deleted.path.startsWith(root.path + "/")) return;
  const rootInfo = await statIfExists(root);
  if (deleted && !rootInfo) return;
  if (fs.isWritableFileSystem(folder.uri.scheme) === false) {
    if (!rootInfo) throw new Error("Cannot create .prophet in a read-only workspace.");
    return;
  }
  if (!rootInfo) await fs.createDirectory(root);
  else if (rootInfo.type !== vscode.FileType.Directory) return;
  await inFolder(folder, root);
  for (const { directory, files } of promptTemplates) {
    const parent = vscode.Uri.joinPath(root, directory);
    const candidates = !deleted || deleted.path === parent.path
      ? files : files.filter(({ filename }) => vscode.Uri.joinPath(parent, filename).path === deleted.path);
    await restorePromptFiles(folder, parent, candidates);
  }
  if (!deleted) {
    await migrateMemoryUpdatePrompt(folder, root);
    const { agents } = await loadSubagents(folder);
    const registeredNames = new Set(agents.map(({ name }) => name));
    const files = (await defaultSubagentTemplates()).filter(({ name }) => !registeredNames.has(name));
    await restorePromptFiles(folder, vscode.Uri.joinPath(root, "subagents"), files);
    await restoreWorkspaceConfig(folder, root);
    const memory = vscode.Uri.joinPath(root, "memory");
    await fs.createDirectory(memory);
    await inFolder(folder, memory);
    for (const region of memoryRegions) {
      const directory = vscode.Uri.joinPath(memory, region);
      await fs.createDirectory(directory);
      await inFolder(folder, directory);
      await fs.createDirectory(vscode.Uri.joinPath(directory, "details"));
      await restoreFile(directory, "MEMORY.md", "");
    }
  }
}

async function readPrompt(folder: vscode.WorkspaceFolder, root: vscode.Uri, directory: string, filename: string) {
  const uri = vscode.Uri.joinPath(root, directory, filename);
  try {
    const info = await fs.stat(uri);
    if (!(info.type & vscode.FileType.File)) throw new Error("Expected a UTF-8 file.");
    await inFolder(folder, uri);
    return new TextDecoder("utf8", { fatal: true }).decode(await fs.readFile(uri)).trim();
  } catch (error) {
    if (isFileError(error, "FileNotFound")) return "";
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`.prophet/${directory}/${filename}: ${message}`);
  }
}

async function load(folder: vscode.WorkspaceFolder): Promise<AgentPrompts> {
  const root = vscode.Uri.joinPath(folder.uri, ".prophet");
  const info = await statIfExists(root);
  if (!info) return defaultPrompts;
  if (!(info.type & vscode.FileType.Directory)) throw new Error("Expected .prophet to be a directory.");
  const loadTool = async (tool: ToolDefinition) => {
    const source = await readPrompt(folder, root, "tools", `${tool.name}.md`);
    return source ? toolWithPrompt(tool, source) : tool;
  };
  const [system, summary, memoryUpdate, tools, reader] = await Promise.all([
    readPrompt(folder, root, "system", "agent.md"),
    readPrompt(folder, root, "system", "summary.md"),
    readPrompt(folder, root, "system", "memory-update.md"),
    Promise.all(workspaceToolDefinitions.map(loadTool)),
    loadTool(conversationReader),
  ]);
  return { system: system || defaultPrompts.system, summary: summary || defaultPrompts.summary, memoryUpdate: memoryUpdate || defaultPrompts.memoryUpdate, tools, conversationReader: reader };
}

export class WorkspacePrompts implements vscode.Disposable {
  private readonly snapshots = new Map<string, Promise<AgentPrompts>>();
  private readonly promptDeletes = vscode.workspace.createFileSystemWatcher(
    "**/.prophet/{system,tools,system/agent.md,system/summary.md,system/memory-update.md,tools/*.md}", true, true,
  );

  constructor() {
    this.promptDeletes.onDidDelete(uri => {
      if (!vscode.workspace.isTrusted) return;
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (folder) void this.restore(folder, uri);
    });
  }

  dispose() {
    this.promptDeletes.dispose();
  }

  private async restore(folder: vscode.WorkspaceFolder, deleted?: vscode.Uri) {
    try {
      await restoreMissingPrompts(folder, deleted);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showWarningMessage(`Prophet could not restore missing prompts for "${folder.name}". ${message}`);
    }
  }

  get(folder: vscode.WorkspaceFolder) {
    const key = folder.uri.toString();
    let snapshot = this.snapshots.get(key);
    if (!snapshot) {
      snapshot = this.restore(folder).then(() => load(folder)).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        void vscode.window.showWarningMessage(`Prophet could not load prompts for "${folder.name}". Using built-in prompts. ${message}`);
        return defaultPrompts;
      });
      this.snapshots.set(key, snapshot);
    }
    return snapshot;
  }

  async refresh(folder: vscode.WorkspaceFolder) {
    const previous = this.get(folder);
    const refreshed = previous.then(async () => {
      await restoreMissingPrompts(folder);
      return load(folder);
    });
    this.snapshots.set(folder.uri.toString(), refreshed.catch(() => previous));
    await refreshed;
  }

  forget(folder: vscode.WorkspaceFolder) {
    this.snapshots.delete(folder.uri.toString());
  }
}
