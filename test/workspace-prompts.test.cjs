const assert = require("node:assert/strict");
const Module = require("node:module");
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
  window: { tabGroups: { activeTabGroup: {}, all: [] } },
  workspace: {
    workspaceFolders: [folder, other],
    isTrusted: true,
    getConfiguration: () => ({ get: () => "en" }),
    fs: {
      isWritableFileSystem: () => writable,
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
let Chat, workspaceAgentInstructions, commandCatalog, expandCommand;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? vscode : originalLoad.call(this, name, ...args);
  };
  ({ Chat } = require("../dist/chat"));
  ({ workspaceAgentInstructions } = require("../dist/agent/workspace-prompts"));
  ({ commandCatalog, expandCommand } = require("../dist/slash-commands"));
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
