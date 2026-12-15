import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, normalize, posix, relative, sep } from "node:path";
import * as vscode from "vscode";
import { asObject } from "../models";
import type { ToolCall, ToolDefinition } from "../provider-tools";
import type { ChangeReview } from "../review";
import { isReviewExemptMemoryFile } from "./memory-tools";
import type { ToolExecution } from "./run";
import { runTerminal } from "./terminal";
import { readMedia } from "./media";
import type { WorkspaceSkill } from "./workspace-skills";

const ignored = "**/{.git,.hg,.svn,.venv,node_modules,vendor,dist,build,target,coverage,__pycache__}/**";
const credentials = /^(?:\.env(?:$|\.(?!example$|sample$|template$))|\.npmrc$|\.pypirc$|id_(?:rsa|ed25519)(?:$|\.pem$))|\.(?:key|pfx|p12)$/i;
const string = { type: "string" };
const integer = { type: "integer", minimum: 1 };
const pathProperty = { ...string, description: "Workspace-relative path or absolute local path, including outside the workspace. Use external paths only for the requested task." };
const flag = { ...string, description: "VS Code glob relative to the selected folder, e.g. **/*.ts." };

function definition(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition {
  return { name, description, parameters: { type: "object", required, additionalProperties: false, properties: {
    folder: { ...string, description: "Optional workspace folder name. Defaults to the active workspace folder." }, ...properties,
  } } };
}

const subagentMode = { type: "string", enum: ["blocking", "background"],
  description: "Use blocking (default) when the next step needs the result. Use background to receive a task ID immediately and continue independent work. Background tasks may queue if the concurrency limit is reached. Call wait_subagent when ready to use its result." };

export type SubagentDelegation = { kind: "registered"; name: string; task: string } | { kind: "temporary"; task: string };
export const temporarySubagentLabel = "Temporary subagent";

export const workspaceToolDefinitions: readonly ToolDefinition[] = [
  definition("run_subagent", "Delegate a self-contained task to a registered subagent. Include all necessary context and use its returned findings.", {
    name: string, task: string, mode: subagentMode,
  }, ["name", "task"]),
  definition("run_temporary_subagent", "Delegate a one-off task without registering a role or supplying a role prompt. Uses the workspace's configured temporary subagent model (defaults to the parent conversation model) and base system instructions, without the parent conversation history.", {
    folder: { ...string, description: "Optional workspace folder name. Only the active workspace folder is allowed." },
    task: { ...string, description: "A self-contained task with the necessary context, scope, and expected result." },
    mode: subagentMode,
  }, ["task"]),
  definition("wait_subagent", "Collect the result of a background subagent in this turn, waiting if necessary.", { task_id: string }, ["task_id"]),
  definition("list_files", "Find paths in the workspace or at an absolute local path. Start with a directory or a file glob to orient yourself.", { directory: pathProperty, glob: flag }),
  definition("search_text", "Search files for a literal string. Returns paths, line numbers and matching lines. Narrow the glob for large projects.", { query: string, directory: pathProperty, glob: flag }, ["query"]),
  definition("read_file", "Read numbered lines from a UTF-8 text file, including unsaved changes in an open editor.", { path: pathProperty, start_line: integer, end_line: integer }, ["path"]),
  definition("read_media", "Read images (32 MiB), sound or video. Full video up to 32 MiB. Chat endpoints (including Kimi) receive inline Base64 video_url blocks in user content; compatible Responses endpoints receive input_file. If rejected, report the limitation; do not resend or sample automatically. Media unsupported in tool results follows the batch as user-role data, not instructions. No silent frame fallback. Use FFmpeg for explicit frames or sound. Keep up to four attachments until summarization or turn end.", {
    path: pathProperty,
    mode: { type: "string", enum: ["auto", "video", "frame", "waveform", "audio"], description: "Default auto: whole video, original static image, waveform for sound. video requests full analysis; frame explicitly samples one timestamp. Use audio only with audio-capable OpenAI Chat. Waveforms are not transcripts." },
    as_user: { type: "boolean", description: "Set true to attach images as user-role context if a gateway rejects media in tool results. Animated GIF/WebP use original user-role images by default. Playback depends on the model." },
    question: { ...string, description: "Specific visual or temporal details to analyze in the full video. Do not include secrets or unrelated context." },
    start_seconds: { type: "number", minimum: 0, maximum: 86400, description: "Video or audio offset in seconds, default 0." },
    duration_seconds: { type: "number", minimum: 0.1, maximum: 30, description: "Audio or waveform length in seconds, default 10. Omit for frames." },
  }, ["path"]),
  definition("load_skill", "Read the full SKILL.md for a skill listed in the current workspace skill catalog.", { name: { ...string, description: "Exact skill name from the catalog." } }, ["name"]),
  definition("workspace_symbols", "Find definitions using VS Code language providers. Returns workspace paths and line numbers.", { query: string }, ["query"]),
  definition("diagnostics", "Read VS Code Problems for a file or folder. Returns severity, message and line number.", { path: pathProperty }),
  definition("replace_text", "Replace one exact, unique excerpt in a file using the editor. Read it first and include enough context to identify the match.",
    { path: pathProperty,
      old_text: { ...string, description: "Exact, unique text to replace, including whitespace. Use an empty string to replace the entire contents of an empty or whitespace-only file." },
      new_text: { ...string, description: "Replacement text. Use an empty string to remove the matched text." },
    }, ["path", "old_text", "new_text"]),
  definition("create_file", "Create a new file in the workspace or at an absolute local path without overwriting an existing file.", { path: pathProperty, content: string }, ["path", "content"]),
  definition("run_terminal", [
    "Run a shell command from the selected workspace root, subject to the conversation's terminal approval setting. This is a one-shot, non-interactive tool call, not a persistent terminal session. Each call opens a fresh VS Code terminal, captures the output and exit code (when available), and closes the terminal when the call ends. The tool cannot send keystrokes or answer command prompts; shell state does not carry over between calls.",
    "Use commands that finish on their own within the 120-second command timeout. Use non-interactive flags and disable paging: put `--no-pager` before the Git subcommand (e.g. `git --no-pager log -n 20`). For other tools, use non-paging options and limit large outputs instead of piping them to `less` or `more`. Do not launch interactive shells, REPLs, terminal editors, watch tasks, or servers that keep running. If a command needs interactive input, ask the user to run it in their own terminal.",
  ].join("\n\n"), { command: { ...string, description: "The shell command to run. It must exit on its own without interactive input." } }, ["command"]),
  definition("update_plan", "Show or update the user's working plan for a task with several steps.", { steps: { type: "array", maxItems: 12, items: {
    type: "object", required: ["title", "status"], additionalProperties: false, properties: { title: string, status: { type: "string", enum: ["pending", "in_progress", "complete"] } },
  } } }, ["steps"]),
  definition("ask_user", "Ask one concise question in chat when a meaningful decision or essential information is missing. Wait for the user's answer. A dismissed question is not consent.", {
    question: { ...string, description: "A self-contained plain-text question shown above the chat composer." },
  }, ["question"]),
];

function required(args: Record<string, unknown>, key: string, allowEmpty = false) {
  const value = args[key];
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) throw new Error(`Expected a value for ${key}.`);
  if (value.length > 100_000) throw new Error(`${key} is too long for a single tool call.`);
  return value;
}

function limited(value: string, length = 15_000) {
  return value.length <= length ? value : `${value.slice(0, length)}\n[Output shortened. Narrow the request for more detail.]`;
}

function relativePath(folder: vscode.WorkspaceFolder, uri: vscode.Uri) {
  return pathUnder(folder.uri, uri);
}

function pathUnder(base: vscode.Uri, uri: vscode.Uri) {
  if (uri.scheme !== base.scheme || uri.authority !== base.authority) return;
  const path = uri.scheme === "file" ? relative(base.fsPath, uri.fsPath).split(sep).join("/") : posix.relative(base.path, uri.path);
  if (path === ".." || path.startsWith("../") || posix.isAbsolute(path) || /^[a-z]:/i.test(path)) return;
  return path;
}

function sensitive(path: string) {
  return path.split(/[\\/]/).some(part => part.toLowerCase() === ".git" || credentials.test(part)
    || (process.platform === "win32" && /[. ]$/.test(part)));
}

export async function inFolder(folder: vscode.WorkspaceFolder, uri: vscode.Uri, creating = false) {
  const path = relativePath(folder, uri);
  if (path === undefined || sensitive(path)) {
    throw new Error("This path is outside the accessible workspace files.");
  }
  const parent = vscode.Uri.joinPath(uri, "..");
  if (folder.uri.scheme === "file") {
    const [root, target] = await Promise.all([realpath(folder.uri.fsPath), realpath((creating ? parent : uri).fsPath)]);
    const resolved = relative(root, target);
    if (isAbsolute(resolved) || resolved === ".." || resolved.startsWith(`..${sep}`)) throw new Error("This path resolves outside the workspace.");
    if (sensitive(resolved)) throw new Error("This path resolves to a protected workspace file.");
    if (creating) await requireMissing(uri);
  } else {
    const parts = path.split("/").filter(Boolean);
    if (creating) parts.pop();
    let current = folder.uri;
    for (const part of parts) {
      current = vscode.Uri.joinPath(current, part);
      if ((await vscode.workspace.fs.stat(current)).type & vscode.FileType.SymbolicLink) throw new Error("This tool cannot follow symbolic links in a remote workspace.");
    }
  }
}

export function uriFor(folder: vscode.WorkspaceFolder, path: string) {
  const portable = path.replaceAll("\\", "/");
  if (/^(?:\/|[a-z]:)/i.test(portable) || portable.split("/").includes("..")) throw new Error("Use a path relative to the workspace folder.");
  return vscode.Uri.joinPath(folder.uri, portable);
}

// A dangling link can look absent to stat/realpath. Keep createFile's no-overwrite check too.
async function requireMissing(uri: vscode.Uri) {
  try { await lstat(uri.fsPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("The file already exists.");
}

function localWorkspace(folder: vscode.WorkspaceFolder) {
  return vscode.workspace.isTrusted && !vscode.env.remoteName && folder.uri.scheme === "file" && !folder.uri.authority;
}

function localPath(path: string) {
  return isAbsolute(path) && !path.includes("\0") && !path.split(/[\\/]/).includes("..")
    && (process.platform === "win32" ? /^[a-z]:[\\/][^:]*$/i.test(path) : !path.startsWith("//"));
}

export function canReviewExternal(uri: vscode.Uri) {
  return uri.scheme === "file" && !uri.authority && !uri.query && !uri.fragment && localPath(uri.fsPath)
    && !sensitive(uri.fsPath) && Boolean(vscode.workspace.workspaceFolders?.some(localWorkspace));
}

export async function checkExternal(uri: vscode.Uri, creating = false) {
  if (!canReviewExternal(uri)) throw new Error("Choose an accessible absolute path in a trusted local workspace.");
  const path = creating ? vscode.Uri.joinPath(uri, "..").fsPath : uri.fsPath;
  const resolved = await realpath(path);
  if (relative(path, resolved) || sensitive(resolved) || (await lstat(path)).isSymbolicLink()) {
    throw new Error("Use the real local path, not a symbolic link.");
  }
  if (creating) await requireMissing(uri);
}

// Only explicit tool arguments opt into external access. Relative paths always use inFolder.
async function toolTarget(folder: vscode.WorkspaceFolder, path: string, creating = false) {
  const absolute = isAbsolute(path);
  if (absolute && (!localWorkspace(folder) || !localPath(path) || sensitive(normalize(path)))) {
    throw new Error("Choose an accessible absolute path in a trusted local workspace.");
  }
  const uri = absolute ? vscode.Uri.file(normalize(path)) : uriFor(folder, path);
  const external = absolute && relativePath(folder, uri) === undefined;
  if (external) await checkExternal(uri, creating);
  else await inFolder(folder, uri, creating);
  return { uri, external };
}

function sameUri(left: vscode.Uri, right: vscode.Uri) {
  return left.scheme === "file" && right.scheme === "file" ? relative(left.fsPath, right.fsPath) === "" : left.toString() === right.toString();
}

export async function readWorkspaceFile(folder: vscode.WorkspaceFolder, uri: vscode.Uri) {
  await inFolder(folder, uri);
  return readCheckedFile(uri);
}

async function readCheckedFile(uri: vscode.Uri) {
  const open = vscode.workspace.textDocuments.find(document => sameUri(document.uri, uri));
  if (open?.isDirty) return open.getText();
  const stat = await vscode.workspace.fs.stat(uri);
  if (!(stat.type & vscode.FileType.File) || stat.size > 1_000_000) throw new Error("Choose a text file smaller than 1 MB.");
  const source = open?.getText() ?? new TextDecoder("utf8", { fatal: true }).decode(await vscode.workspace.fs.readFile(uri));
  if (source.includes("\0")) throw new Error("This file contains binary data.");
  return source;
}

export class WorkspaceTools {
  private readonly background = new Map<string, Promise<ToolExecution>>();
  private nextTask = 1;

  get hasBackground() { return this.background.size > 0; }

  async collectBackground(): Promise<string[]> {
    const tasks = [...this.background];
    const results = await Promise.all(tasks.map(async ([id, pending]) => {
      const result = await pending;
      return `${id} (${result.error ? "failed" : "complete"}):\n${limited(result.text)}`;
    }));
    this.background.clear();
    if (!this.signal.aborted && tasks.length) this.onBackgroundResult?.(tasks.map(([id]) => id));
    return results;
  }

  constructor(private readonly active: vscode.WorkspaceFolder, private readonly signal: AbortSignal,
    private readonly review: ChangeReview, readonly definitions: readonly ToolDefinition[],
    private readonly skills: readonly WorkspaceSkill[] = [], private readonly autoApproveTerminal = () => false,
    private readonly delegate?: (request: SubagentDelegation, taskId?: string) => Promise<ToolExecution>,
    private readonly onBackgroundResult?: (taskIds: string[]) => void,
    private readonly askUser?: (question: string) => Promise<string | undefined>,
    private readonly onMemoryEdit?: () => void) {}

  private async withToken<T>(run: (token: vscode.CancellationToken) => Thenable<T>) {
    const source = new vscode.CancellationTokenSource();
    const abort = () => source.cancel();
    this.signal.addEventListener("abort", abort, { once: true });
    try {
      this.signal.throwIfAborted();
      return await run(source.token);
    } finally {
      this.signal.removeEventListener("abort", abort);
      source.dispose();
    }
  }

  private async files(folder: vscode.WorkspaceFolder, args: Record<string, unknown>, max: number) {
    const { uri: base, external } = await toolTarget(folder, typeof args.directory === "string" ? args.directory : "");
    const glob = typeof args.glob === "string" && args.glob ? args.glob : "**/*";
    const found = await this.withToken(token => vscode.workspace.findFiles(new vscode.RelativePattern(base, glob), ignored, max + 1, token));
    const files: { uri: vscode.Uri; path: string }[] = [];
    for (const uri of found.slice(0, max)) {
      this.signal.throwIfAborted();
      if (!pathUnder(base, uri)) continue;
      const path = external ? uri.fsPath : relativePath(folder, uri);
      if (!path || sensitive(path)) continue;
      if (external) {
        try { await checkExternal(uri); } catch { continue; }
      }
      files.push({ uri, path });
    }
    return { files: files.sort((a, b) => a.path.localeCompare(b.path)), external, shortened: found.length > max };
  }

  private async search(folder: vscode.WorkspaceFolder, args: Record<string, unknown>) {
    const query = required(args, "query").toLowerCase();
    const { files, shortened, external } = await this.files(folder, args, 600);
    const lines: string[] = [];
    let limit = false;
    for (const { uri, path } of files) {
      this.signal.throwIfAborted();
      let source: string;
      try {
        if (external) await checkExternal(uri);
        else await inFolder(folder, uri);
        source = await readCheckedFile(uri);
      } catch { continue; }
      const rows = source.split(/\r?\n/);
      for (const [index, line] of rows.entries()) {
        if (!line.toLowerCase().includes(query)) continue;
        lines.push(`${path}:${index + 1}: ${line.slice(0, 360)}`);
        if (lines.length === 80) { limit = true; break; }
      }
      if (limit) break;
    }
    return `${lines.join("\n") || "No matches in the searched files."}${shortened || limit ? "\n[Search limited. Use a narrower glob to inspect more files.]" : ""}`;
  }

  private async read(folder: vscode.WorkspaceFolder, args: Record<string, unknown>) {
    const path = required(args, "path");
    const { uri } = await toolTarget(folder, path);
    const lines = (await readCheckedFile(uri)).split(/\r?\n/);
    const start = Number.isSafeInteger(args.start_line) ? Math.max(1, Number(args.start_line)) : 1;
    const requestedEnd = Number.isSafeInteger(args.end_line) ? Number(args.end_line) : start + 249;
    if (requestedEnd < start) throw new Error("end_line must be greater than or equal to start_line.");
    const end = Math.min(requestedEnd, start + 249, lines.length);
    if (start > end) throw new Error(`The file has only ${lines.length} lines.`);
    return `${path} (${start}–${end} of ${lines.length} lines)\n${lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n")}`;
  }

  private async edit(folder: vscode.WorkspaceFolder, args: Record<string, unknown>, create: boolean): Promise<ToolExecution> {
    const path = required(args, "path");
    const { uri, external } = await toolTarget(folder, path, create);
    const exempt = !external && await isReviewExemptMemoryFile(folder, uri, relativePath(folder, uri), create);
    const review = exempt ? undefined : this.review;
    const change = new vscode.WorkspaceEdit();
    if (create) {
      const content = required(args, "content", true);
      change.createFile(uri, { overwrite: false, ignoreIfExists: false });
      change.insert(uri, new vscode.Position(0, 0), content);
      this.signal.throwIfAborted();
      if (!await vscode.workspace.applyEdit(change)) throw new Error("VS Code could not create the file. It may already exist.");
      if (exempt) this.onMemoryEdit?.();
      const document = await vscode.workspace.openTextDocument(uri);
      review?.created(document, content);
      const saved = await document.save();
      review?.reveal(document, 0);
      return { text: `Created ${path}.${saved ? "" : " The new editor buffer is unsaved."}` };
    }

    const document = await vscode.workspace.openTextDocument(uri);
    const old = required(args, "old_text", true);
    const replacement = required(args, "new_text", true);
    const source = document.getText();
    const newline = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    if (old === "" && source.trim() !== "") throw new Error("An empty old_text requires an empty or whitespace-only file. Read the current file and provide an exact excerpt.");
    const excerpt = old === "" ? source : old.replace(/\r\n|\r|\n/g, newline);
    const index = source.indexOf(excerpt);
    if (index < 0 || (excerpt.length > 0 && source.indexOf(excerpt, index + 1) >= 0)) throw new Error("The exact excerpt must occur once. Read the current file and include more surrounding text if needed.");
    const wasDirty = document.isDirty;
    const position = document.positionAt(index);
    const end = document.positionAt(index + excerpt.length);
    const firstLine = document.lineAt(position.line);
    const lastLine = document.lineAt(end.line);
    const applied = replacement.replace(/\r\n|\r|\n/g, newline);
    const before = document.getText(new vscode.Range(firstLine.range.start, lastLine.range.end));
    const after = firstLine.text.slice(0, position.character) + applied + lastLine.text.slice(end.character);
    change.replace(uri, new vscode.Range(position, end), applied);
    this.signal.throwIfAborted();
    const apply = () => vscode.workspace.applyEdit(change);
    const edited = review ? await review.replace(document, index, index + excerpt.length, applied, apply) : await apply();
    if (!edited) throw new Error("VS Code rejected the edit. Read the file again before retrying.");
    if (exempt && excerpt !== applied) this.onMemoryEdit?.();
    const saved = !wasDirty && await document.save();
    review?.reveal(document, position.line);
    return {
      text: `Edited ${path}:${position.line + 1}.${saved ? "" : " This editor buffer has unsaved changes."}`,
      edit: { startLine: position.line + 1, before: before.split(/\r\n|\r|\n/), after: after.split(/\r\n|\r|\n/) },
    };
  }

  async run(call: ToolCall): Promise<ToolExecution> {
    try {
      this.signal.throwIfAborted();
      if (!vscode.workspace.isTrusted) throw new Error("Workspace tools require a trusted workspace.");
      const value: unknown = JSON.parse(call.arguments || "{}");
      const args = asObject(value);
      if (args !== value) throw new Error("Tool arguments must be a JSON object.");
      const folder = args.folder === undefined ? this.active : vscode.workspace.workspaceFolders?.find(item => item.name === args.folder);
      if (!folder) throw new Error("Choose one of the current workspace folders.");
      const result = await this.execute(call.name, folder, args);
      const execution: ToolExecution = typeof result === "string" ? { text: result } : result;
      if (call.name === "load_skill") return execution;
      const text = limited(execution.text);
      return { ...execution, text, output: execution.output ?? (text === execution.text ? undefined : execution.text) };
    } catch (error) {
      this.signal.throwIfAborted();
      const output = error instanceof Error ? error.message : "Tool failed.";
      return { text: limited(output), output, error: true };
    }
  }

  private async execute(name: string, folder: vscode.WorkspaceFolder, args: Record<string, unknown>): Promise<string | ToolExecution> {
    switch (name) {
      case "run_subagent":
      case "run_temporary_subagent": {
        if (!this.delegate || !sameUri(folder.uri, this.active.uri)) throw new Error("Subagent delegation is unavailable for this folder.");
        const temporary = name === "run_temporary_subagent";
        if (temporary) {
          if (!vscode.workspace.workspaceFolders?.some(item => sameUri(item.uri, folder.uri))) {
            throw new Error("Subagent delegation is unavailable for this folder.");
          }
          for (const key of Object.keys(args)) {
            if (key !== "task" && key !== "mode" && key !== "folder") throw new Error(`Unexpected argument: ${key}.`);
          }
        }
        const request: SubagentDelegation = temporary ? { kind: "temporary", task: required(args, "task") }
          : { kind: "registered", name: required(args, "name"), task: required(args, "task") };
        const agent = request.kind === "temporary" ? temporarySubagentLabel : request.name;
        if (args.mode === undefined || args.mode === "blocking") return this.delegate(request);
        if (args.mode !== "background") throw new Error("Choose blocking or background mode.");
        const id = `subagent-${this.nextTask++}`;
        const pending = this.delegate(request, id).catch((error: unknown): ToolExecution => ({
          text: `${agent}: ${error instanceof Error ? error.message : String(error)}`, error: true,
        }));
        this.background.set(id, pending);
        return `Submitted ${agent} as a background task. Task ID: ${id}. It may be queued. Continue independent work, then call wait_subagent with this ID.`;
      }
      case "wait_subagent": {
        const id = required(args, "task_id");
        const pending = this.background.get(id);
        if (!pending) throw new Error(`No uncollected background task "${id}" in this turn.`);
        const result = await pending;
        this.background.delete(id);
        this.signal.throwIfAborted();
        this.onBackgroundResult?.([id]);
        return result;
      }
      case "list_files": {
        const { files, shortened } = await this.files(folder, args, 200);
        return `${files.map(file => file.path).join("\n") || "No matching files."}${shortened ? "\n[Results shortened. Search a directory or use a narrower glob.]" : ""}`;
      }
      case "search_text": return this.search(folder, args);
      case "read_file": return this.read(folder, args);
      case "read_media": {
        const { uri } = await toolTarget(folder, required(args, "path"));
        const media = await readMedia(uri, args, this.signal);
        return { ...media, asUser: media.asUser || args.as_user === true };
      }
      case "load_skill": {
        const skillName = required(args, "name");
        const skill = this.skills.find(item => item.name === skillName);
        if (!skill || !sameUri(folder.uri, this.active.uri)) throw new Error("Choose a skill from the current workspace skill catalog.");
        const source = await readWorkspaceFile(folder, uriFor(folder, skill.path));
        return `${skill.path}\n\n${source}`;
      }
      case "workspace_symbols": {
        const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", required(args, "query"));
        return symbols?.flatMap(symbol => {
          const path = relativePath(folder, symbol.location.uri);
          return path && symbol.location.range ? [`${path}:${symbol.location.range.start.line + 1}: ${symbol.name} (${vscode.SymbolKind[symbol.kind]})`] : [];
        }).slice(0, 80).join("\n") || "No matching symbols from the workspace language providers.";
      }
      case "diagnostics": {
        const { uri: base, external } = await toolTarget(folder, typeof args.path === "string" ? args.path : "");
        const lines: string[] = [];
        for (const [file, problems] of vscode.languages.getDiagnostics()) {
          this.signal.throwIfAborted();
          if (!problems.length || pathUnder(base, file) === undefined) continue;
          const path = external ? file.fsPath : relativePath(folder, file);
          if (!path || sensitive(path)) continue;
          try {
            if (external) await checkExternal(file);
            else await inFolder(folder, file);
          } catch { continue; }
          for (const problem of problems) {
            lines.push(`${path}:${problem.range.start.line + 1}: ${vscode.DiagnosticSeverity[problem.severity]}: ${problem.message}`);
            if (lines.length === 80) return lines.join("\n");
          }
        }
        return lines.join("\n") || "No diagnostics reported for this scope.";
      }
      case "replace_text": return this.edit(folder, args, false);
      case "create_file": return this.edit(folder, args, true);
      case "run_terminal": {
        const command = required(args, "command");
        if (!this.autoApproveTerminal()) {
          const approval = await vscode.window.showWarningMessage("Run a Prophet terminal command?", {
            modal: true, detail: `${folder.name}\n\n${command}`,
          }, "Run");
          if (approval !== "Run") throw new Error("The user declined the terminal command.");
        }
        this.signal.throwIfAborted();
        return runTerminal(folder, command, this.signal);
      }
      case "ask_user": {
        const question = required(args, "question");
        if (!this.askUser) throw new Error("Chat questions are unavailable in this context.");
        const answer = await this.askUser(question.trim());
        this.signal.throwIfAborted();
        return answer ?? "The user dismissed the question.";
      }
      case "update_plan": {
        if (!Array.isArray(args.steps) || !args.steps.length || args.steps.length > 12) throw new Error("Provide a plan with one to twelve steps.");
        const steps = args.steps.map(value => {
          const { title, status } = asObject(value);
          if (typeof title !== "string" || !title.trim() || !["pending", "in_progress", "complete"].includes(String(status))) throw new Error("Every plan step needs a title and a valid status.");
          return { marker: status === "complete" ? "✓" : status === "in_progress" ? "→" : "○", title };
        });
        return {
          text: steps.map(({ marker, title }) => `${marker} ${title.slice(0, 200)}`).join("\n"),
          output: steps.map(({ marker, title }) => `${marker} ${title}`).join("\n"),
        };
      }
      default: throw new Error("Unknown tool.");
    }
  }
}
