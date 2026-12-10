const assert = require("node:assert/strict");
const Module = require("node:module");
const { posix } = require("node:path");
const { test } = require("node:test");

const id = "1c1e2093-9267-436b-a54c-f042091552c1";
const uri = path => ({ path, scheme: "fixture", authority: "", toString: () => `fixture:${path}` });
const folder = { name: "project", uri: uri("/project") };
const taskFile = `/project/.prophet/tasks/${id}.md`;
const saved = "# RIPER-5 Task\n\n## Original Request\nDesign a site.\n";
const workspace = {
  isTrusted: true,
  workspaceFolders: [folder],
  fs: {
    isWritableFileSystem: () => true,
    async readDirectory({ path }) {
      return {
        "/project": [[".prophet", 2]],
        "/project/.prophet": [["tasks", 2]],
        "/project/.prophet/tasks": [[`${id}.md`, 1]],
      }[path] ?? [];
    },
    async stat({ path }) { return path === taskFile ? { type: 1, size: Buffer.byteLength(saved) } : { type: 2 }; },
    async readFile({ path }) { assert.equal(path, taskFile); return Buffer.from(saved); },
  },
};
const originalLoad = Module._load;
let Chat, digest;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? {
      workspace, Uri: { joinPath: (base, ...parts) => uri(posix.join(base.path, ...parts)) },
      FileType: { File: 1, Directory: 2 }, FilePermission: { Readonly: 1 }, window: { tabGroups: { activeTabGroup: {} } },
    } : originalLoad.call(this, name, ...args);
  };
  ({ Chat } = require("../dist/chat"));
  ({ riperTaskDigest: digest } = require("../dist/agent/riper-task"));
} finally {
  Module._load = originalLoad;
}

const definitions = ["read_file", "replace_text"].map(name => ({ name, description: name, parameters: { type: "object", properties: {} } }));
function fixture(phase, hash = digest(saved)) {
  const chat = Object.create(Chat.prototype);
  chat.conversation = id;
  chat.contextVersion = 0;
  chat.models = { selected: () => ({ id: "model", protocol: "openai-chat", endpoint: "https://example.test/v1", model: "fixture" }) };
  chat.store = {
    preference: () => phase && JSON.stringify({ id, folder: folder.uri.toString(), phase, ...(phase === "ready" && { digest: hash }) }),
    history: () => { throw new Error("isolated estimates must not use main history"); },
    turnLifecycle: () => [],
  };
  chat.requestPrompts = async (_draft, _attachment, selected, _parent, riper) => {
    assert.equal(selected, folder);
    if (riper.isolated) return { baseSystem: "Phase base system", workspaceDefinitions: definitions };
    assert.equal(riper.document, saved);
    return { sessionInput: { system: "Execution system", skill_catalog: null, subagents: null }, definitions,
      inputContext: [{ role: "context", source: "task", content: riper.document }] };
  };
  const messages = [];
  chat.post = message => messages.push(message);
  return { chat, messages };
}

test("idle RIPER research estimates the saved task and counts unsent text as projected feedback", async () => {
  const { chat, messages } = fixture("research");
  await chat.updateContext(1, "");
  await chat.updateContext(2, "A new user detail. ".repeat(40));
  assert.deepEqual(messages.map(message => message.scope), [
    { phase: "research", timing: "next" }, { phase: "research", timing: "next" },
  ]);
  assert.equal(messages[0].usage.window, undefined);
  assert.ok(messages[0].usage.task > 0);
  assert.ok(messages[1].usage.task > messages[0].usage.task);
  assert.equal(messages[1].usage.conversation - messages[1].usage.task, messages[0].usage.conversation - messages[0].usage.task);
});

test("the idle projection follows the next available phase, and draft feedback can change it", async () => {
  const { chat, messages } = fixture("awaiting-plan");
  await chat.updateContext(1, "");
  await chat.updateContext(2, "/plan");
  await chat.updateContext(3, "Try a narrower scope.");
  await chat.updateContext(4, "/riper-links");
  assert.deepEqual(messages.slice(0, 3).map(message => message.scope.phase), ["plan", "plan", "research"]);
  assert.deepEqual(messages[0].usage, messages[1].usage);
  assert.equal(messages[3].reason, "no-model-request");
  assert.equal(messages[3].usage, undefined);
});

test("execution preview uses main history only for a runnable execution draft", async () => {
  const { chat, messages } = fixture("ready");
  let historyCalls = 0;
  chat.store.history = () => { historyCalls++; return [{ role: "user", content: "Earlier main chat" }]; };
  await chat.updateContext(1, "");
  await chat.updateContext(2, "Please revise the plan.");
  assert.equal(historyCalls, 1);
  assert.deepEqual(messages.map(message => message.scope), [
    { phase: "execute", timing: "next" }, { phase: "plan", timing: "next" },
  ]);
  const changed = fixture("ready", digest("different"));
  await changed.chat.updateContext(1, "/execute");
  assert.equal(changed.messages[0].reason, "no-model-request");
});

test("live statistics retain the turn and running RIPER role for the webview", () => {
  const { chat, messages } = fixture("plan-review");
  chat.activeRiperPhase = "plan-review";
  const usage = { system: 8, tools: 5, conversation: 27, task: 18, omittedTurns: 0, overBudget: false };
  chat.reportContext("turn", usage);
  assert.equal(chat.activeContext, usage);
  assert.deepEqual(messages, [{ type: "context", turn: "turn", usage, scope: { phase: "plan-review", timing: "live" } }]);
});
