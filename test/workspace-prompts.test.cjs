const assert = require("node:assert/strict");
const Module = require("node:module");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { posix } = require("node:path");
const { test } = require("node:test");

const uri = path => ({ path, scheme: "fixture", authority: "", toString: () => `fixture:${path}` });
const folder = { name: "project", uri: uri("/project") };
const other = { name: "other", uri: uri("/other") };
const FileType = { File: 1, Directory: 2, SymbolicLink: 64 };
class FileSystemError extends Error {
  code = "FileNotFound";
}
const entries = new Map();
const reads = [];
let writable = true;
const vscode = {
  Uri: { joinPath: (base, ...parts) => uri(posix.join(base.path, ...parts)) },
  FileType,
  FileSystemError,
  TabInputNotebook: class {},
  window: {
    tabGroups: { activeTabGroup: {}, all: [] },
    showWarningMessage(message) { assert.fail(message); },
  },
  workspace: {
    workspaceFolders: [folder, other],
    textDocuments: [],
    isTrusted: true,
    getConfiguration: () => ({ get: () => "en" }),
    createFileSystemWatcher: () => ({ onDidDelete() {}, dispose() {} }),
    fs: {
      isWritableFileSystem: () => writable,
      async createDirectory({ path }) { if (!entries.has(path)) entries.set(path, { type: FileType.Directory }); },
      async writeFile({ path }, data) { file(path, data); },
      async rename(from, to) {
        assert.equal(entries.has(to.path), false);
        entries.set(to.path, entries.get(from.path));
        entries.delete(from.path);
      },
      async delete({ path }) { entries.delete(path); },
      async stat({ path }) {
        if (!entries.has(path)) throw new FileSystemError();
        return entries.get(path);
      },
      async readFile({ path }) {
        reads.push(path);
        return entries.get(path).content;
      },
      async readDirectory({ path }) {
        return [...entries].filter(([entry]) => posix.dirname(entry) === path)
          .map(([entry, info]) => [posix.basename(entry), info.type]);
      },
    },
  },
};

const originalLoad = Module._load;
let Chat, WorkspacePrompts, workspaceAgentInstructions, commandCatalog, expandCommand, WorkspaceTools, runAgent, modelDraft;
let discoverWorkspaceSkills, workspaceSkillContext;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? vscode : originalLoad.call(this, name, ...args);
  };
  ({ Chat } = require("../dist/chat"));
  ({ WorkspacePrompts, workspaceAgentInstructions } = require("../dist/agent/workspace-prompts"));
  ({ commandCatalog, expandCommand } = require("../dist/slash-commands"));
  ({ WorkspaceTools } = require("../dist/agent/tools"));
  ({ discoverWorkspaceSkills, workspaceSkillContext } = require("../dist/agent/workspace-skills"));
  ({ runAgent } = require("../dist/agent/run"));
  ({ modelDraft } = require("../dist/models"));
} finally {
  Module._load = originalLoad;
}

const file = (path, content, type = FileType.File, size = Buffer.byteLength(content)) => {
  entries.set(path, { content: Buffer.from(content), type, size });
};
function chatFixture() {
  const chat = Object.create(Chat.prototype);
  chat.prompts = { get: async () => ({ system: "Base system", tools: [] }) };
  chat.store = { referencedChats: () => [], hasWorkspaceMemory: () => true };
  chat.review = { activeViewport() {} };
  return chat;
}

test.beforeEach(() => {
  entries.clear();
  reads.length = 0;
  vscode.workspace.isTrusted = true;
  writable = true;
});

test("the active root's saved AGENTS.md is appended to the main and delegated system input", async () => {
  const chat = chatFixture();
  file("/project/AGENTS.md", "\uFEFF  Current instructions\r\n");
  file("/project/sub/AGENTS.md", "Nested instructions");
  file("/other/AGENTS.md", "Other root instructions");
  const first = await chat.requestPrompts("Read the project", undefined, folder);
  assert.match(first.sessionInput.system, /Base system/);
  assert.match(first.sessionInput.system, /AGENTS\.md[^\n]+\n\nCurrent instructions/);
  assert.match(first.baseSystem, /Current instructions/);
  assert.doesNotMatch(first.sessionInput.system, /Nested instructions|Other root instructions/);
  assert.deepEqual(reads, ["/project/AGENTS.md"]);

  file("/project/AGENTS.md", "New instructions");
  const second = await chat.requestPrompts("Next turn", undefined, folder);
  assert.match(second.sessionInput.system, /New instructions/);
  assert.doesNotMatch(second.sessionInput.system, /Current instructions/);
  const switched = await chat.requestPrompts("Switch folders", undefined, other);
  assert.match(switched.sessionInput.system, /Other root instructions/);
  entries.delete("/project/AGENTS.md");
  const deleted = await chat.requestPrompts("After deletion", undefined, folder);
  assert.doesNotMatch(deleted.sessionInput.system, /Current instructions|New instructions|Nested instructions/);
});

test("missing, empty, invalid or unsafe instructions are optional; untrusted files are not read", async () => {
  const path = "/project/AGENTS.md";
  assert.equal(await workspaceAgentInstructions(folder), "");
  file(path, "\n  ");
  assert.equal(await workspaceAgentInstructions(folder), "");
  file(path, Buffer.from([0xff]));
  assert.equal(await workspaceAgentInstructions(folder), "");
  file(path, "Binary\0data");
  assert.equal(await workspaceAgentInstructions(folder), "");
  reads.length = 0;
  file(path, "Linked instructions", FileType.File | FileType.SymbolicLink);
  assert.equal(await workspaceAgentInstructions(folder), "");
  file(path, "Over limit", FileType.File, 1_000_001);
  assert.equal(await workspaceAgentInstructions(folder), "");
  file(path, "Do not read in Restricted Mode");
  vscode.workspace.isTrusted = false;
  assert.equal(await workspaceAgentInstructions(folder), "");
  const request = await chatFixture().requestPrompts("Read the project", undefined, folder);
  assert.doesNotMatch(request.sessionInput.system, /Do not read in Restricted Mode/);
  assert.deepEqual(reads, []);
});

test("the skill catalog discovers and loads skills nested under classification directories", async () => {
  const nested = ".agents/skills/engineering/release/packager/SKILL.md";
  const flat = ".prophet/skills/reviewer/SKILL.md";
  for (const path of [".agents", ".agents/skills", ".agents/skills/engineering", ".agents/skills/engineering/release",
    ".agents/skills/engineering/release/packager", ".agents/skills/empty", ".prophet", ".prophet/skills", ".prophet/skills/reviewer"]) {
    entries.set(`/project/${path}`, { type: FileType.Directory });
  }
  entries.set("/project/.agents/skills/loop", { type: FileType.Directory | FileType.SymbolicLink });
  file(`/project/${nested}`, "---\nname: package-demo\ndescription: Package the project\n---\nNested packaging instructions.\n");
  file(`/project/${flat}`, "---\nname: review-demo\ndescription: Review the project\n---\nFlat review instructions.\n");

  const { skills, issues } = await discoverWorkspaceSkills(folder);
  assert.deepEqual(skills.map(({ path }) => path), [flat, nested]);
  assert.deepEqual(issues, []);
  for (const mention of ["$package-demo", "/package-demo"]) {
    const { instructions } = await workspaceSkillContext(folder, skills, `Use ${mention}`);
    assert.ok(instructions.includes(nested));
    assert.match(instructions, /Nested packaging instructions\./);
    assert.doesNotMatch(instructions, /Flat review instructions/);
  }
});

test("a nested Prophet skill takes priority over a same-name Agents skill", async () => {
  const preferred = ".prophet/skills/team/reviewer/SKILL.md";
  const duplicate = ".agents/skills/reviewer/SKILL.md";
  for (const path of [".prophet", ".prophet/skills", ".prophet/skills/team", ".prophet/skills/team/reviewer",
    ".agents", ".agents/skills", ".agents/skills/reviewer"]) {
    entries.set(`/project/${path}`, { type: FileType.Directory });
  }
  const source = "---\nname: review-demo\ndescription: Review the project\n---\n";
  file(`/project/${preferred}`, source);
  file(`/project/${duplicate}`, source);
  const { skills, issues } = await discoverWorkspaceSkills(folder);
  assert.deepEqual(skills.map(({ path }) => path), [preferred]);
  assert.deepEqual(issues, [{ path: duplicate, message: `同名技能优先使用 ${preferred}。` }]);
});

test("/init is a reserved Agent command that keeps the original question and records its expanded instructions", async () => {
  entries.set("/project/.prophet/commands", { type: FileType.Directory });
  file("/project/.prophet/commands/init.md", "Shadowed custom command");
  const commands = (await commandCatalog(folder)).filter(command => command.name === "init");
  assert.equal(commands.length, 1);
  assert.notEqual(commands[0].immediate, true);
  assert.match(commands[0].description, /AGENTS\.md/);
  const result = await chatFixture().requestPrompts("/init", undefined, folder);
  assert.equal(result.question, "/init");
  const command = result.inputContext.find(message => message.source === "command");
  assert.match(command.content, /AGENTS\.md at the root of the active workspace folder/);
  assert.match(command.content, /create_file.*replace_text/);
  assert.doesNotMatch(command.content, /Shadowed custom command/);
  assert.deepEqual(reads, []);
});

test("/init rejects arguments and needs a trusted, writable workspace folder", async () => {
  await assert.rejects(expandCommand("/init extra", folder), /takes no arguments/);
  await assert.rejects(expandCommand("/init"), /trusted workspace folder/);
  vscode.workspace.isTrusted = false;
  await assert.rejects(expandCommand("/init", folder), /trusted workspace folder/);
  vscode.workspace.isTrusted = true;
  writable = false;
  await assert.rejects(expandCommand("/init", folder), /read-only/);
});

test("an existing workspace gains the missing temporary tool prompt and sends its edited description after refresh", async () => {
  const name = "run_temporary_subagent";
  const path = `/project/.prophet/tools/${name}.md`;
  entries.set("/project/.prophet", { type: FileType.Directory });
  entries.set("/project/.prophet/tools", { type: FileType.Directory });
  file("/project/.prophet/tools/read_file.md", "Existing workspace description\n");
  assert.equal(entries.has(path), false);
  const prompts = new WorkspacePrompts();
  const sent = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      sent.push(JSON.parse(Buffer.concat(chunks)));
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { content: "Done" }, finish_reason: "stop" }] }));
    } catch (error) {
      response.destroy(error);
    }
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const model = modelDraft({ endpoint: `http://127.0.0.1:${server.address().port}`, protocol: "openai-chat",
      model: "fixture-model", label: "Fixture" });
    const chat = chatFixture();
    chat.prompts = prompts;
    const request = async () => {
      const { question, sessionInput, inputContext, workspaceDefinitions } = await chat.requestPrompts("Summarize the project", undefined, folder);
      const signal = new AbortController().signal;
      const tools = new WorkspaceTools(folder, signal, {}, workspaceDefinitions);
      await runAgent(model, {}, [], sessionInput.system, { input: question, inputContext, messages: [], activity: [] }, tools,
        { signal, onActivity() {}, onOmitted() {} });
      return sent.at(-1).tools.find(tool => tool.function.name === name).function;
    };
    const initial = await request();
    const original = entries.get(path).content.toString();
    assert.match(original, /Delegate a one-off task/);
    assert.match(initial.description, /Delegate a one-off task/);
    const edit = "Use the temporary delegate for one-off summaries.\n\n## Parameter `task`\n\nInclude scope and deliverable.\n";
    file(path, edit);
    assert.equal((await request()).description, initial.description);
    await prompts.refresh(folder);
    const refreshed = await request();
    assert.equal(refreshed.description, "Use the temporary delegate for one-off summaries.");
    assert.equal(refreshed.parameters.properties.task.description, "Include scope and deliverable.");
    assert.deepEqual(refreshed.parameters.required, ["task"]);
    assert.equal(refreshed.parameters.additionalProperties, false);
    assert.equal(entries.get(path).content.toString(), edit);
  } finally {
    prompts.dispose();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});
