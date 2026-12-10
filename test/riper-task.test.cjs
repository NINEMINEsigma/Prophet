const assert = require("node:assert/strict");
const { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } = require("node:fs/promises");
const Module = require("node:module");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const id = "a75d7142-b642-4c90-9272-0d48857b7cd1";
const uri = fsPath => ({ fsPath, scheme: "file", toString: () => pathToFileURL(fsPath).href });
let writable, onRead;
const workspace = {
  fs: {
    isWritableFileSystem: () => writable,
    createDirectory: ({ fsPath }) => mkdir(fsPath, { recursive: true }),
    async readFile({ fsPath }) {
      if (onRead) await onRead(fsPath);
      return readFile(fsPath);
    },
    delete: ({ fsPath }) => rm(fsPath),
  },
  async applyEdit({ file, options }) {
    assert.equal(options.overwrite, false);
    assert.equal(options.ignoreIfExists, false);
    try {
      await writeFile(file.fsPath, options.contents, { flag: "wx" });
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
  },
};
const vscode = {
  workspace,
  Uri: { joinPath: (parent, ...parts) => uri(join(parent.fsPath, ...parts)) },
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  WorkspaceEdit: class {
    createFile(file, options) {
      this.file = file;
      this.options = options;
    }
  },
};

const originalLoad = Module._load;
let parseRiperTask, riperTaskPath, riperTaskDigest, createRiperTask, readRiperTask, appendRiperTask;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? vscode : originalLoad.call(this, name, ...args);
  };
  ({ parseRiperTask, riperTaskPath, riperTaskDigest, createRiperTask, readRiperTask, appendRiperTask } = require("../dist/agent/riper-task"));
} finally {
  Module._load = originalLoad;
}

async function fixture(context) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "prophet-riper-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(project);
  const folder = { name: "project", uri: uri(project), index: 0 };
  Object.assign(workspace, { isTrusted: true, textDocuments: [], workspaceFolders: [folder] });
  writable = true;
  onRead = undefined;
  return { root, folder, path: join(project, riperTaskPath(id)) };
}

test("task paths accept UUIDs only and are relative to the workspace root", () => {
  assert.equal(riperTaskPath(id), `.prophet/tasks/${id}.md`);
  assert.equal(riperTaskPath(id.toUpperCase()), `.prophet/tasks/${id.toUpperCase()}.md`);
  for (const value of ["", "../task", `../${id}`, `..\\${id}`, `/${id}`, `${id}.md`, `${id}\n`, `${id}:alt`, "%2e%2e", null]) {
    assert.throws(() => riperTaskPath(value), /UUID/);
  }
});

test("only an absent saved value unbinds a task; valid phases and digests round-trip", () => {
  const folder = "vscode-remote://ssh-remote+host/projects/site";
  const digest = riperTaskDigest("saved plan");
  assert.equal(parseRiperTask(undefined), undefined);
  for (const state of [{ id, folder, phase: "research", waiting: "answer" }, { id, folder, phase: "plan", waiting: "blockers" }]) {
    assert.deepEqual(parseRiperTask(JSON.stringify(state)), state);
  }
  for (const phase of ["research", "awaiting-plan", "plan", "plan-review", "ready", "execute"]) {
    const state = { id, folder, phase };
    assert.deepEqual(parseRiperTask(JSON.stringify(state)), state);
    assert.deepEqual(parseRiperTask(JSON.stringify({ ...state, digest })), { ...state, digest });
  }
});

test("task state rejects malformed JSON and invalid binding fields", () => {
  const state = { id, folder: "file:///project", phase: "plan" };
  const badStates = [
    {}, { ...state, id: ".." }, { ...state, folder: "" }, { ...state, folder: " " },
    { ...state, folder: "file:///project\0" }, { ...state, folder: 42 }, { ...state, phase: "review" },
    { ...state, digest: null }, { ...state, digest: "f".repeat(63) }, { ...state, digest: "g".repeat(64) },
    { ...state, branch: "main" },
  ];
  for (const value of [null, "", "{", "null", "[]", "42", '"plan"', ...badStates.map(value => JSON.stringify(value))]) {
    assert.throws(() => parseRiperTask(value), /Invalid saved RIPER task state/);
  }
});

test("the digest is lowercase SHA-256 over the exact UTF-8 document", () => {
  assert.equal(riperTaskDigest(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(riperTaskDigest("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(riperTaskDigest("é"), "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c");
  assert.notEqual(riperTaskDigest("abc\n"), riperTaskDigest("abc\r\n"));
});

test("creation is exclusive and append keeps the original saved bytes, including mixed line endings", async context => {
  const { folder, path } = await fixture(context);
  const description = "  原始请求\r\nnext\n  ";
  const initial = await createRiperTask(folder, id, description);
  assert.match(initial, /^# RIPER-5 Task\n\nCreated: \d{4}-\d\d-\d\dT/);
  assert.ok(initial.endsWith(`## Original Request\n\n${description}\n`));
  assert.equal(await readFile(path, "utf8"), initial);
  await assert.rejects(createRiperTask(folder, id, "replacement"), /already exists/);
  await assert.rejects(appendRiperTask(folder, id, riperTaskDigest(initial), "Plan", "stale"), /changed/);
  const updated = await appendRiperTask(folder, id, initial, "Plan", "first\r\nsecond");
  assert.equal(updated.slice(0, initial.length), initial);
  assert.match(updated.slice(initial.length), /^\n## Plan\n\nRecorded: \d{4}-\d\d-\d\dT[^\n]*\n\nfirst\r\nsecond\n$/);
  assert.equal(await readRiperTask(folder, id), updated);
  assert.equal(await readFile(path, "utf8"), updated);
  assert.deepEqual(await readdir(dirname(path)), [`${id}.md`]);
});

test("reads ignore drafts; writes refuse drafts, read-only file systems, and untrusted folders", async context => {
  const { folder, path } = await fixture(context);
  const initial = await createRiperTask(folder, id, "request");
  workspace.textDocuments.push({ uri: uri(path), isDirty: true, getText: () => "Unsaved draft" });
  assert.equal(await readRiperTask(folder, id), initial);
  await assert.rejects(appendRiperTask(folder, id, initial, "Plan", "note"), /unsaved/);
  writable = false;
  await assert.rejects(createRiperTask(folder, id, "replacement"), /writable/);
  assert.equal(await readRiperTask(folder, id), initial);
  workspace.isTrusted = false;
  await assert.rejects(readRiperTask(folder, id), /trusted/);
  assert.equal(await readFile(path, "utf8"), initial);
});

test("oversize, non-UTF-8, and binary files fail closed without truncation", async context => {
  const { folder, path } = await fixture(context);
  await assert.rejects(createRiperTask(folder, id, "字".repeat(40_000)), /size limit/);
  const initial = await createRiperTask(folder, id, "request");
  await assert.rejects(appendRiperTask(folder, id, initial, "Plan\nInjected heading", "note"), /single-line/);
  const nearLimit = "a".repeat(999_999);
  await writeFile(path, nearLimit);
  await assert.rejects(appendRiperTask(folder, id, nearLimit, "Plan", "note"), /size limit/);
  assert.equal(await readFile(path, "utf8"), nearLimit);
  await writeFile(path, "a".repeat(1_000_001));
  await assert.rejects(readRiperTask(folder, id), /size limit/);
  await writeFile(path, Buffer.from([0xff]));
  await assert.rejects(readRiperTask(folder, id), /not valid UTF-8/);
  await writeFile(path, "text\0binary");
  await assert.rejects(readRiperTask(folder, id), /binary/);
});

test("a linked parent or hard-linked task file is not followed", async context => {
  const { root, folder, path } = await fixture(context);
  const outside = join(root, "outside");
  const config = dirname(dirname(path));
  await mkdir(outside);
  await symlink(outside, config, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(createRiperTask(folder, id, "request"), /ordinary workspace directories/);
  assert.deepEqual(await readdir(outside), []);
  await rm(config);
  await mkdir(dirname(path), { recursive: true });
  const other = join(outside, "other.md");
  await writeFile(other, "saved outside");
  await link(other, path);
  await assert.rejects(readRiperTask(folder, id), /ordinary file/);
  await assert.rejects(appendRiperTask(folder, id, "saved outside", "Plan", "note"), /ordinary file/);
  assert.equal(await readFile(other, "utf8"), "saved outside");
});

test("a conflict or I/O failure after staging does not commit the append", async context => {
  const { folder, path } = await fixture(context);
  const initial = await createRiperTask(folder, id, "request");
  let reads = 0;
  onRead = () => {
    if (++reads === 2) throw new Error("simulated read failure");
  };
  await assert.rejects(appendRiperTask(folder, id, initial, "Plan", "note"), /simulated read failure/);
  assert.equal(await readFile(path, "utf8"), initial);
  assert.deepEqual(await readdir(dirname(path)), [`${id}.md`]);

  reads = 0;
  onRead = async fsPath => {
    if (++reads === 2) await writeFile(fsPath, "external change");
  };
  await assert.rejects(appendRiperTask(folder, id, initial, "Plan", "note"), /changed/);
  assert.equal(await readFile(path, "utf8"), "external change");
  assert.deepEqual(await readdir(dirname(path)), [`${id}.md`]);
});
