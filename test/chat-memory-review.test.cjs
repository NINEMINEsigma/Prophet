const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");
const { memoryDecisionProtocol } = require("../dist/agent/memory-update-prompt");

const folder = { name: "fixture", uri: "file:///fixture" };
const Chat = (() => {
  const originalLoad = Module._load;
  try {
    Module._load = function (name, ...args) {
      return name === "vscode" ? { workspace: { isTrusted: true, workspaceFolders: [folder] } } : originalLoad.call(this, name, ...args);
    };
    return require("../dist/chat").Chat;
  } finally {
    Module._load = originalLoad;
  }
})();

test("reviews serialize across tabs without taking the foreground controller or busy state", async () => {
  const root = new Chat({ workspaceState: { get: () => undefined } });
  const first = root.selected;
  const second = root.addTab("second");
  const started = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const foreground = new AbortController();
  second.active = foreground;
  second.busy = true;
  for (const tab of [first, second]) {
    tab.models = { secret: async () => "" };
    tab.requestPrompts = async (_question, _attachment, _folder, parent) => {
      started.push(parent.system);
      if (parent.system === "one") await pending;
      tab.reviews.values().next().value.abort();
      return {};
    };
  }
  const review = system => ({ folder, model: {}, sessionInput: { system }, turn: system });
  const one = first.enqueueReview(review("one"));
  const two = second.enqueueReview(review("two"));
  assert.equal(first.busy, false);
  assert.deepEqual(started, ["one"]);
  release();
  await Promise.all([one, two]);
  assert.deepEqual(started, ["one", "two"]);
  assert.equal(second.busy, true);
  assert.equal(second.active, foreground);
  assert.equal(foreground.signal.aborted, false);
  assert.equal(second.reviews.size, 0);
});

test("memory review keeps the parent prefix and adds current review criteria only to the question", async () => {
  const parent = Object.freeze({ system: "Original system", skill_catalog: "Original skills", subagents: "Original roles" });
  const chat = Object.create(Chat.prototype);
  chat.prompts = { get: async selected => {
    assert.equal(selected, folder);
    return { system: "Changed after the parent turn", memoryUpdate: "Edited criteria", tools: [] };
  } };
  const review = await chat.requestPrompts("Review the last turn", undefined, folder, parent);
  assert.equal(review.sessionInput, parent);
  assert.deepEqual(review.inputContext, []);
  assert.equal(review.question, `Review the last turn\n\nEdited criteria\n\n${memoryDecisionProtocol}`);
});
