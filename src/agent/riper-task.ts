import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, realpath, rename } from "node:fs/promises";
import { relative } from "node:path";
import * as vscode from "vscode";

export type RiperPhase = "research" | "awaiting-plan" | "plan" | "plan-review" | "ready" | "execute";
export type RiperWaiting = "answer" | "blockers";
export type RiperTaskState = { id: string; folder: string; phase: RiperPhase; digest?: string; waiting?: RiperWaiting };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sha256 = /^[0-9a-f]{64}$/;
const phases: ReadonlySet<string> = new Set<RiperPhase>(["research", "awaiting-plan", "plan", "plan-review", "ready", "execute"]);
const stateKeys = new Set(["id", "folder", "phase", "digest", "waiting"]);
const maxStateLength = 16_384;
const maxRecordBytes = 100_000;
const maxTaskBytes = 1_000_000;
const fs = vscode.workspace.fs;

function isTaskId(id: unknown): id is string {
  return typeof id === "string" && id.length === 36 && uuid.test(id);
}

export function parseRiperTask(value: string | undefined): RiperTaskState | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new Error("Invalid saved RIPER task state.");
  if (typeof value !== "string" || value.length > maxStateLength) throw invalid();
  let state: unknown;
  try {
    state = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (!state || typeof state !== "object" || Array.isArray(state) || Object.keys(state).some(key => !stateKeys.has(key))) {
    throw invalid();
  }
  const { id, folder, phase, digest, waiting } = state as Record<string, unknown>;
  if (!isTaskId(id) || typeof folder !== "string" || !folder || folder !== folder.trim() || /[\x00-\x1f\x7f]/.test(folder)
    || !folder.isWellFormed() || typeof phase !== "string" || !phases.has(phase)
    || (digest !== undefined && (typeof digest !== "string" || digest.length !== 64 || !sha256.test(digest)))
    || (waiting !== undefined && !(waiting === "answer" && (phase === "research" || phase === "plan") || waiting === "blockers" && phase === "plan"))) {
    throw invalid();
  }
  return { id, folder, phase: phase as RiperPhase, ...(digest === undefined ? {} : { digest }), ...(waiting === undefined ? {} : { waiting }) };
}

export function riperTaskPath(id: string): string {
  if (!isTaskId(id)) throw new Error("Invalid RIPER task ID; expected a UUID.");
  return `.prophet/tasks/${id}.md`;
}

export function riperTaskDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

type TaskPath = ReturnType<typeof taskPath>;
type Entry = { type: vscode.FileType; size: number; readOnly: boolean; revision: string; mode?: number };
const activeWrites = new Set<string>();

function taskPath(folder: vscode.WorkspaceFolder, id: string) {
  const [prophet, tasks, filename] = riperTaskPath(id).split("/");
  const config = vscode.Uri.joinPath(folder.uri, prophet);
  const directory = vscode.Uri.joinPath(config, tasks);
  const file = vscode.Uri.joinPath(directory, filename);
  return { folder, config, directory, file, prophet, tasks, filename };
}

function requireWorkspace(folder: vscode.WorkspaceFolder, writing: boolean) {
  if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.some(root => root.uri.toString() === folder.uri.toString())) {
    throw new Error("RIPER tasks require a trusted workspace folder.");
  }
  if (writing && fs.isWritableFileSystem(folder.uri.scheme) !== true) {
    throw new Error("RIPER tasks require a writable workspace file system.");
  }
}

async function entry(uri: vscode.Uri, parent?: vscode.Uri, name?: string): Promise<Entry | undefined> {
  if (uri.scheme === "file") {
    // Unlike stat, lstat sees dangling links and can distinguish hard links and special files.
    const info = await lstat(uri.fsPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return;
    const type = info.isDirectory() ? vscode.FileType.Directory :
      info.isFile() && info.nlink === 1 ? vscode.FileType.File : vscode.FileType.Unknown;
    return { type, size: info.size, readOnly: (info.mode & 0o222) === 0, mode: info.mode & 0o777,
      revision: `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}` };
  }
  // Providers normally describe links in directory listings even when stat cannot resolve them.
  const listed = parent && (await fs.readDirectory(parent)).find(([child]) => child === name)?.[1];
  if (parent && listed === undefined) return;
  if (listed !== undefined && listed !== vscode.FileType.File && listed !== vscode.FileType.Directory) {
    return { type: listed, size: 0, readOnly: true, revision: "" };
  }
  const info = await fs.stat(uri);
  return { type: listed === undefined || listed === info.type ? info.type : vscode.FileType.Unknown,
    size: info.size, readOnly: ((info.permissions ?? 0) & vscode.FilePermission.Readonly) !== 0,
    revision: `${info.mtime}:${info.ctime}` };
}

async function checkDirectories(path: TaskPath, writing: boolean, create = false) {
  const { folder, config, directory, prophet, tasks } = path;
  requireWorkspace(folder, writing);
  const root = folder.uri;
  const error = () => new Error("RIPER tasks require ordinary workspace directories, not links.");
  if ((await entry(root))?.type !== vscode.FileType.Directory) throw error();
  if (root.scheme === "file" && relative(root.fsPath, await realpath(root.fsPath)) !== "") throw error();
  for (const [uri, parent, name] of [[config, root, prophet], [directory, config, tasks]] as const) {
    let found = await entry(uri, parent, name);
    if (!found && create) {
      requireWorkspace(folder, true);
      await fs.createDirectory(uri);
      found = await entry(uri, parent, name);
    }
    if (found?.type !== vscode.FileType.Directory) throw error();
  }
}

async function checkedFile(path: TaskPath, writing: boolean) {
  await checkDirectories(path, writing);
  const info = await entry(path.file, path.directory, path.filename);
  if (!info) throw new Error("The RIPER task file does not exist.");
  if (info.type !== vscode.FileType.File) throw new Error("RIPER tasks require an ordinary file, not a link.");
  if (writing && info.readOnly) throw new Error("The RIPER task file is read-only.");
  if (info.size > maxTaskBytes) throw new Error("The RIPER task document exceeds the size limit.");
  return info;
}

async function readSaved(path: TaskPath, writing = false) {
  const before = await checkedFile(path, writing);
  const bytes = await fs.readFile(path.file);
  if (bytes.byteLength > maxTaskBytes) throw new Error("The RIPER task document exceeds the size limit.");
  const after = await checkedFile(path, writing);
  if (before.size !== bytes.byteLength || after.size !== bytes.byteLength || before.revision !== after.revision) {
    throw changedTask();
  }
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("The RIPER task document is not valid UTF-8.");
  }
  if (content.includes("\0")) throw new Error("The RIPER task document contains binary data.");
  return { content, info: after };
}

function boundedText(value: string, label: string, maxBytes: number) {
  if (typeof value !== "string" || value.length > maxBytes || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`${label} exceeds the size limit.`);
  }
  if (!value.isWellFormed() || value.includes("\0")) throw new Error(`${label} must be valid UTF-8 text.`);
}

function rejectDraft(uri: vscode.Uri) {
  if (vscode.workspace.textDocuments.some(doc => doc.isDirty && (doc.uri.toString() === uri.toString() ||
      (uri.scheme === "file" && doc.uri.scheme === "file" && doc.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase())))) {
    throw new Error("Save or discard the unsaved RIPER task draft before continuing.");
  }
}

function changedTask() {
  return new Error("The RIPER task document changed. Read the saved document again before retrying.");
}

async function withWrite<T>(path: TaskPath, run: () => Promise<T>): Promise<T> {
  const key = path.file.toString().toLowerCase();
  if (activeWrites.has(key)) throw new Error("Another update to this RIPER task is in progress.");
  activeWrites.add(key);
  try {
    return await run();
  } finally {
    activeWrites.delete(key);
  }
}

export function riperTaskDocument(description: string) {
  boundedText(description, "The original request", maxRecordBytes);
  const content = `# RIPER-5 Task\n\nCreated: ${new Date().toISOString()}\n\n## Original Request\n\n${description}`;
  return content.endsWith("\n") ? content : content + "\n";
}

export async function createRiperTask(folder: vscode.WorkspaceFolder, id: string, description: string): Promise<string> {
  const path = taskPath(folder, id);
  const text = riperTaskDocument(description);
  return withWrite(path, async () => {
    await checkDirectories(path, true, true);
    await checkDirectories(path, true);
    if (await entry(path.file, path.directory, path.filename)) throw new Error("The RIPER task path already exists.");
    rejectDraft(path.file);
    requireWorkspace(folder, true);
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(path.file, { overwrite: false, ignoreIfExists: false, contents: Buffer.from(text, "utf8") });
    if (!await vscode.workspace.applyEdit(edit)) throw new Error("VS Code could not create the RIPER task file without overwriting it.");
    const saved = await readSaved(path);
    if (saved.content !== text) throw changedTask();
    return saved.content;
  });
}

export async function readRiperTask(folder: vscode.WorkspaceFolder, id: string): Promise<string> {
  return (await readSaved(taskPath(folder, id))).content;
}

async function replaceSaved(path: TaskPath, expected: string, updated: string, original: Entry) {
  const name = `.riper-${randomUUID()}.tmp`;
  const temporary = vscode.Uri.joinPath(path.directory, name);
  const bytes = Buffer.from(updated, "utf8");
  let created = false;
  let staged: Entry | undefined;
  try {
    await checkDirectories(path, true);
    if (await entry(temporary, path.directory, name)) throw changedTask();
    if (original.mode !== undefined) {
      const handle = await open(temporary.fsPath, "wx", original.mode);
      created = true;
      try {
        await handle.writeFile(bytes);
        if (process.platform !== "win32") await handle.chmod(original.mode);
      } finally {
        await handle.close();
      }
    } else {
      created = true;
      await fs.writeFile(temporary, bytes);
    }
    await checkDirectories(path, true);
    staged = await entry(temporary, path.directory, name);
    if (staged?.type !== vscode.FileType.File || staged.size !== bytes.byteLength) throw changedTask();
    if (original.mode !== undefined) await access(path.file.fsPath, constants.W_OK);
    const current = await readSaved(path, true);
    if (current.content !== expected || current.info.revision !== original.revision) throw changedTask();
    const ready = await entry(temporary, path.directory, name);
    if (ready?.type !== vscode.FileType.File || ready.size !== staged.size || ready.revision !== staged.revision) throw changedTask();
    requireWorkspace(path.folder, true);
    rejectDraft(path.file);
    // Replace only after staging succeeds. Local rename is atomic, but this is not a
    // filesystem compare-and-swap; another process or provider can race the final checks.
    if (original.mode !== undefined) await rename(temporary.fsPath, path.file.fsPath);
    else await fs.rename(temporary, path.file, { overwrite: true });
    created = false;
  } finally {
    if (created) {
      try {
        await checkDirectories(path, true);
        const current = await entry(temporary, path.directory, name);
        if (current?.type === vscode.FileType.File && (!staged || current.revision === staged.revision)) {
          await fs.delete(temporary, { useTrash: false });
        }
      } catch {
        // Cleanup is best effort and must not hide the original failure.
      }
    }
  }
}

export async function replaceRiperTaskLinks(folder: vscode.WorkspaceFolder, id: string, expected: string, corrected: string) {
  const path = taskPath(folder, id);
  boundedText(corrected, "The RIPER task document", maxTaskBytes);
  return withWrite(path, async () => {
    requireWorkspace(folder, true);
    rejectDraft(path.file);
    const original = await readSaved(path, true);
    if (original.content !== expected) throw changedTask();
    await replaceSaved(path, expected, corrected, original.info);
    const saved = await readSaved(path);
    if (saved.content !== corrected) throw changedTask();
    return saved.content;
  });
}

export function riperTaskWithRecord(expected: string, title: string, content: string) {
  boundedText(expected, "The expected document", maxTaskBytes);
  boundedText(title, "The record title", 512);
  if (!title.trim() || /[\x00-\x1f\x7f\u2028\u2029]/.test(title)) throw new Error("Choose a single-line RIPER record title.");
  boundedText(content, "The RIPER record", maxRecordBytes);
  const eol = expected.endsWith("\r\n") ? "\r\n" : expected.endsWith("\r") ? "\r" :
    expected.endsWith("\n") ? "\n" : expected.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const separator = !expected || expected === "\uFEFF" || expected.endsWith(eol + eol) ? "" :
    expected.endsWith(eol) ? eol : eol + eol;
  const record = [`## ${title.trim()}`, `Recorded: ${new Date().toISOString()}`, content].join(eol + eol);
  const updated = expected + separator + record + (/[\r\n]$/.test(record) ? "" : eol);
  boundedText(updated, "The RIPER task document", maxTaskBytes);
  return updated;
}

export async function appendRiperTask(folder: vscode.WorkspaceFolder, id: string, expected: string, title: string, content: string): Promise<string> {
  const path = taskPath(folder, id);
  const updated = riperTaskWithRecord(expected, title, content);
  return withWrite(path, async () => {
    requireWorkspace(folder, true);
    rejectDraft(path.file);
    const original = await readSaved(path, true);
    if (original.content !== expected) throw changedTask();
    // Write saved bytes directly: editor newline normalization and save participants
    // must not rewrite any existing history or absorb an unsaved buffer.
    rejectDraft(path.file);
    await replaceSaved(path, expected, updated, original.info);
    const saved = await readSaved(path);
    if (saved.content !== updated) throw changedTask();
    return saved.content;
  });
}
