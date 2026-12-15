const assert = require("node:assert/strict");
const Module = require("node:module");
const { posix } = require("node:path");
const { test } = require("node:test");

const uri = path => ({ scheme: "fixture", path, toString: () => `fixture:${path}` });
const folder = { name: "project", uri: uri("/project") };
const other = { name: "other", uri: uri("/other") };
const FileType = { File: 1, Directory: 2, SymbolicLink: 64 };
const vscode = {
  FileType, EndOfLine: { LF: 1, CRLF: 2 },
  Uri: { joinPath: (base, part) => uri(posix.join(base.path, part)) },
  Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
  Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
  WorkspaceEdit: class {
    createFile() { this.create = true; }
    insert(target, at, text) { this.replace(target, new vscode.Range(at, at), text); }
    replace(target, range, text) { Object.assign(this, { target, range, text }); }
  },
};
const load = Module._load;
let WorkspaceTools, workspaceToolDefinitions, memoryTools;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? vscode : load.call(this, name, ...args);
  };
  ({ WorkspaceTools, workspaceToolDefinitions } = require("../dist/agent/tools"));
  ({ memoryTools } = require("../dist/agent/memory-tools"));
} finally {
  Module._load = load;
}

const profile = ".prophet/memory/profile/MEMORY.md";
const call = (tools, name, args) => tools.run({ id: "edit", name, arguments: JSON.stringify(args) });
const create = (tools, path) => call(tools, "create_file", { path, content: "old" });
const replace = (tools, path, args = {}) => call(tools, "replace_text", { path, old_text: "old", new_text: "new", ...args });

function fixture(onMemoryEdit) {
  const events = [];
  const entries = new Map();
  const docs = new Map();
  function seed(path, text, root = folder) {
    const key = posix.join(root.uri.path, path);
    for (let dir = posix.dirname(key); dir !== root.uri.path; dir = posix.dirname(dir)) entries.set(dir, FileType.Directory);
    if (text === undefined) return;
    entries.set(key, FileType.File);
    const doc = {
      uri: uri(key), text, isDirty: false, saves: 0, eol: vscode.EndOfLine.LF,
      getText() { return this.text; },
      positionAt(offset) { return new vscode.Position(0, offset); },
      lineAt() { return { text: this.text, range: new vscode.Range(this.positionAt(0), this.positionAt(this.text.length)) }; },
      async save() { this.saves++; this.isDirty = false; return true; },
    };
    docs.set(key, doc);
    return doc;
  }
  const workspace = vscode.workspace = {
    isTrusted: true, workspaceFolders: [folder, other],
    fs: {
      async stat(target) { return { type: entries.get(target.path) ?? 0 }; },
      async readDirectory(parent) {
        return [...entries].filter(([key]) => posix.dirname(key) === parent.path).map(([key, type]) => [posix.basename(key), type]);
      },
    },
    async openTextDocument(target) { return docs.get(target.path); },
    async applyEdit({ target, create, range, text }) {
      if (create && docs.has(target.path)) return false;
      const doc = create ? seed(posix.relative(folder.uri.path, target.path), "") : docs.get(target.path);
      doc.text = doc.text.slice(0, range.start.character) + text + doc.text.slice(range.end.character);
      doc.isDirty = true;
      return true;
    },
  };
  const review = {
    created(doc) { events.push(["created", doc.uri.path]); },
    replace(doc, start, end, text, apply) { events.push(["replace", doc.uri.path]); return apply(); },
    reveal(doc) { events.push(["reveal", doc.uri.path]); },
  };
  const tools = new WorkspaceTools(folder, new AbortController().signal, review, workspaceToolDefinitions,
    [], undefined, undefined, undefined, undefined, onMemoryEdit);
  return { tools, memory: memoryTools(tools, folder), workspace, events, docs, entries, seed };
}

test("only applied memory changes notify the turn to skip automatic review", async () => {
  let changes = 0;
  const { tools, seed } = fixture(() => changes++);
  seed(profile, "old");
  await create(tools, "app.ts");
  assert.equal((await replace(tools, profile, { old_text: "missing" })).error, true);
  await replace(tools, profile, { new_text: "old" });
  assert.equal(changes, 0);
  await replace(tools, profile);
  assert.equal(changes, 1);
  const detail = ".prophet/memory/topics/details/note.md";
  seed(detail);
  await create(tools, detail);
  assert.equal(changes, 2);
});

test("memory updates and direct edits create, save and repeatedly replace regional files without review", async () => {
  const { tools, memory, events, docs, seed } = fixture();
  for (const region of ["profile", "people", "topics", "lessons", "events"]) {
    for (const file of ["MEMORY.md", "details/note.md"]) {
      const path = `.prophet/memory/${region}/${file}`;
      seed(path);
      assert.match((await create(file === "MEMORY.md" ? memory : tools, path)).text, /^Created/);
      const doc = docs.get(`/project/${path}`);
      assert.equal(doc.text, "old");
      assert.deepEqual((await replace(memory, path)).edit, { startLine: 1, before: ["old"], after: ["new"] });
      assert.match((await replace(tools, path.replaceAll("/", "\\"), { old_text: "new", new_text: "done" })).text, /^Edited/);
      assert.equal(doc.text, "done");
      assert.equal(doc.saves, 3);
    }
  }
  assert.deepEqual(events, []);
});

test("mixed edits review only ordinary files, ignoring model-supplied bypass flags", async () => {
  const { tools, memory, seed, events } = fixture();
  seed(profile, "old");
  await create(tools, "app.ts");
  assert.match((await replace(memory, profile)).text, /^Edited/);
  await replace(tools, "app.ts", { skipReview: true, autoAccept: true });
  assert.deepEqual(events, ["created", "reveal", "replace", "reveal"].map(action => [action, "/project/app.ts"]));
});

test("lookalikes and invalid memory paths require review and are unavailable to memory tools", async () => {
  const { tools, memory, seed, events } = fixture();
  for (const path of [".prophet/tasks/task.md", ".prophet/memory-backup/profile/MEMORY.md", ".prophet/memory/unknown/MEMORY.md",
    ".prophet/memory/profile/config.json", ".prophet/memory/profile/details/nested/a.md", ".prophet/memory/profile/details/con.md"]) {
    seed(path, "old");
    assert.equal((await replace(memory, path)).error, true);
    assert.match((await replace(tools, path)).text, /^Edited/);
    assert.deepEqual(events.splice(0), [["replace", `/project/${path}`], ["reveal", `/project/${path}`]]);
  }
});

test("missing parents, linked targets and unavailable directory metadata cannot grant exemptions", async () => {
  for (const mode of ["missing", "link", "error"]) {
    const { tools, memory, workspace, seed, entries, events } = fixture();
    if (mode !== "missing") seed(profile);
    if (mode === "link") entries.set(`/project/${profile}`, FileType.SymbolicLink | FileType.File);
    if (mode === "error") workspace.fs.readDirectory = async () => { throw new Error("Unavailable"); };
    assert.equal((await create(memory, profile)).error, true);
    // Even a provider that permits creation must not bypass review on inconclusive checks.
    assert.match((await create(tools, profile)).text, /^Created/);
    assert.deepEqual(events.map(([action]) => action), ["created", "reveal"]);
  }
});

test("checks use the selected root and preserve trust, link and folder restrictions", async () => {
  const { tools, memory, workspace, seed, entries, events } = fixture();
  const original = seed(profile, "old");
  const second = seed(profile, "old", other);
  entries.set(original.uri.path, FileType.File | FileType.SymbolicLink);
  assert.equal((await replace(memory, profile)).error, true);
  assert.equal((await replace(tools, profile)).error, true);
  assert.equal((await replace(memory, profile, { folder: other.name })).error, true);
  assert.match((await replace(tools, profile, { folder: other.name })).text, /^Edited/);
  assert.equal(original.text, "old");
  assert.equal(second.text, "new");
  workspace.isTrusted = false;
  for (const runner of [memory, tools]) assert.match((await replace(runner, profile)).text, /trusted workspace/);
  assert.deepEqual(events, []);
});

test("dirty memory buffers retain user edits without being saved or revealed", async () => {
  const { memory, seed, events } = fixture();
  const doc = seed(profile, "user draft: old");
  doc.isDirty = true;
  assert.match((await replace(memory, profile)).text, /unsaved/);
  assert.equal(doc.text, "user draft: new");
  assert.equal(doc.saves, 0);
  assert.equal(doc.isDirty, true);
  assert.deepEqual(events, []);
});

test("duplicate creation, ambiguous or missing excerpts and rejected edits report failure without saving", async () => {
  const { memory, workspace, seed, events } = fixture();
  const doc = seed(profile, "old old");
  assert.equal((await create(memory, profile)).error, true);
  for (const old_text of ["absent", "old"]) assert.match((await replace(memory, profile, { old_text })).text, /must occur once/);
  workspace.applyEdit = async () => false;
  const result = await replace(memory, profile, { old_text: "old old" });
  assert.equal(result.error, true);
  assert.match(result.text, /rejected/);
  assert.equal(doc.text, "old old");
  assert.equal(doc.saves, 0);
  assert.deepEqual(events, []);
});
