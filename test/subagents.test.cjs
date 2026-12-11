const assert = require("node:assert/strict");
const { link, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } = require("node:fs/promises");
const Module = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const uri = fsPath => ({ fsPath, path: fsPath.replaceAll("\\", "/"), scheme: "file", authority: "", toString: () => fsPath });
const FileType = { File: 1, Directory: 2 };
class FileSystemError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
function asFileSystemError(error) {
  if (error.code === "ENOENT") throw new FileSystemError("FileNotFound");
  if (error.code === "EEXIST") throw new FileSystemError("FileExists");
  throw error;
}
const vscode = {
  Uri: { joinPath: (base, ...parts) => uri(join(base.fsPath, ...parts)) },
  FileType,
  FileSystemError,
  window: { showWarningMessage: message => assert.fail(message) },
  workspace: {
    textDocuments: [],
    createFileSystemWatcher: () => ({ onDidDelete() {}, dispose() {} }),
    fs: {
      isWritableFileSystem: () => true,
      createDirectory: uri => mkdir(uri.fsPath, { recursive: true }),
      delete: uri => rm(uri.fsPath),
      writeFile: (uri, content) => writeFile(uri.fsPath, content),
      async rename(from, to, options) {
        assert.equal(options.overwrite, false);
        await link(from.fsPath, to.fsPath).catch(asFileSystemError);
        await rm(from.fsPath);
      },
      async stat(uri) {
        const info = await stat(uri.fsPath).catch(asFileSystemError);
        return { type: info.isDirectory() ? FileType.Directory : FileType.File, size: info.size };
      },
      async readDirectory(uri) {
        return (await readdir(uri.fsPath, { withFileTypes: true })).map(entry =>
          [entry.name, entry.isFile() ? FileType.File : FileType.Directory]);
      },
      readFile: uri => readFile(uri.fsPath),
    },
  },
};

const originalLoad = Module._load;
let loadSubagents, subagentModel, subagentModelKey, temporarySubagentModelKey, WorkspacePrompts;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? vscode : originalLoad.call(this, name, ...args);
  };
  ({ loadSubagents, subagentModel, subagentModelKey, temporarySubagentModelKey } = require("../dist/agent/subagents"));
  ({ WorkspacePrompts } = require("../dist/agent/workspace-prompts"));
} finally {
  Module._load = originalLoad;
}

async function workspace(context) {
  const root = await mkdtemp(join(tmpdir(), "prophet-subagents-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = { name: "fixture", uri: uri(root) };
  const prompts = new WorkspacePrompts();
  context.after(() => prompts.dispose());
  return { folder, profiles: join(root, ".prophet", "subagents"), prompts };
}

test("initialization copies the bundled profiles into a new workspace and the generated roles inherit the chat model", async context => {
  const { folder, profiles, prompts } = await workspace(context);
  assert.deepEqual(await loadSubagents(folder), { agents: [], issues: [] });
  await prompts.get(folder);
  const filenames = await readdir(profiles);
  assert.equal(filenames.length, 13);
  const sample = "code-reviewer.md";
  assert.equal(await readFile(join(profiles, sample), "utf8"),
    await readFile(join(__dirname, "..", "resources", "subagents", sample), "utf8"));
  const { agents, issues } = await loadSubagents(folder);
  assert.deepEqual(issues, []);
  assert.equal(agents.length, 13);
  assert.equal(new Set(agents.map(agent => agent.name)).size, agents.length);
  assert.ok(agents.some(agent => agent.name === "CodeReviewer"));
  const parent = { id: "chat-model", label: "Chat" };
  for (const agent of agents) {
    assert.ok(agent.description && agent.prompt);
    assert.equal(subagentModel(agent, parent, []), parent);
  }
});

test("editing a generated profile takes effect immediately and refresh only restores missing files", async context => {
  const { folder, profiles, prompts } = await workspace(context);
  await prompts.get(folder);
  const reviewFile = join(profiles, "code-reviewer.md");
  const edited = "---\nname: CodeReviewer\ndescription: Workspace review policy\nmodel: review-model\n---\n\nReview only public APIs.\n";
  await writeFile(reviewFile, edited);
  const { agents, issues } = await loadSubagents(folder);
  assert.deepEqual(issues, []);
  const reviewer = agents.find(agent => agent.name === "CodeReviewer");
  assert.equal(reviewer.description, "Workspace review policy");
  assert.equal(reviewer.prompt, "Review only public APIs.");
  const selected = { id: "review-model", label: "Review" };
  assert.equal(subagentModel(reviewer, { id: "chat-model" }, [selected]), selected);

  await rm(join(profiles, "backend-developer.md"));
  assert.ok(!(await loadSubagents(folder)).agents.some(agent => agent.name === "BackendDeveloper"));
  await prompts.refresh(folder);
  assert.ok((await loadSubagents(folder)).agents.some(agent => agent.name === "BackendDeveloper"));
  assert.equal(await readFile(reviewFile, "utf8"), edited);
});

test("a role model override takes priority over frontmatter, including explicit follow conversation", () => {
  const parent = { id: "chat", label: "Chat" };
  const yaml = { id: "review", label: "Review" };
  const override = { id: "fast", label: "Fast" };
  const role = { name: "CodeReviewer", model: "Review" };
  assert.equal(subagentModel(role, parent, [yaml, override]), yaml);
  assert.equal(subagentModel(role, parent, [yaml, override], "fast"), override);
  assert.equal(subagentModel(role, parent, [yaml, override], null), parent);
  assert.throws(() => subagentModel(role, parent, [yaml], "removed"), /was not found/);
});

test("the temporary subagent follows the parent by default and uses a saved model ID when set", () => {
  const parent = { id: "chat", label: "Chat" };
  const override = { id: "fast", label: "Fast" };
  const temporary = { name: "Temporary subagent" };
  assert.equal(subagentModel(temporary, parent, [override]), parent);
  assert.equal(subagentModel(temporary, parent, [override], null), parent);
  assert.equal(subagentModel(temporary, parent, [override], "fast"), override);
  assert.throws(() => subagentModel(temporary, parent, [], "fast"), /was not found/);
  assert.notEqual(temporarySubagentModelKey("file:///one"), temporarySubagentModelKey("file:///two"));
  assert.notEqual(temporarySubagentModelKey("file:///one"), subagentModelKey("file:///one", temporary.name));
});

test("initializing an existing workspace does not duplicate a default role already registered under another filename", async context => {
  const { folder, profiles, prompts } = await workspace(context);
  await mkdir(profiles, { recursive: true });
  const customFile = join(profiles, "workspace-review.md");
  const content = "---\nname: CodeReviewer\ndescription: Existing reviewer\n---\n\nWorkspace review guidelines.\n";
  await writeFile(customFile, content);
  await prompts.get(folder);
  assert.equal(await readFile(customFile, "utf8"), content);
  await assert.rejects(stat(join(profiles, "code-reviewer.md")), { code: "ENOENT" });
  const { agents, issues } = await loadSubagents(folder);
  assert.deepEqual(issues, []);
  assert.equal(agents.length, 13);
  assert.equal(agents.find(agent => agent.name === "CodeReviewer").description, "Existing reviewer");
});

test("invalid profiles are not overwritten or replaced at runtime and duplicate names are still reported", async context => {
  const { folder, profiles, prompts } = await workspace(context);
  await mkdir(profiles, { recursive: true });
  const invalid = "---\ndescription: Invalid reviewer\nmodel: 123\n---\n\nInvalid profile.\n";
  const reviewFile = join(profiles, "code-reviewer.md");
  await writeFile(reviewFile, invalid);
  await writeFile(join(profiles, "a.md"), "---\nname: report\ndescription: First report\n---\n\nFirst prompt.\n");
  await writeFile(join(profiles, "b.md"), "---\nname: report\ndescription: Duplicate report\n---\n\nDuplicate prompt.\n");
  await prompts.get(folder);
  const { agents, issues } = await loadSubagents(folder);
  assert.equal(issues.length, 2);
  assert.ok(issues.some(issue => issue.startsWith(".prophet/subagents/code-reviewer.md:")));
  assert.ok(issues.some(issue => issue === ".prophet/subagents/b.md: Duplicate subagent name."));
  assert.equal(agents.find(agent => agent.name === "report").description, "First report");
  assert.ok(!agents.some(agent => agent.name === "CodeReviewer" || agent.name === "code-reviewer"));
  assert.equal(await readFile(reviewFile, "utf8"), invalid);
});
