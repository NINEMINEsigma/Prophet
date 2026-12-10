const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");
const { memoryDecisionProtocol } = require("../dist/agent/memory-update-prompt");

test("memory review keeps the parent prefix and adds current review criteria only to the question", async () => {
  const originalLoad = Module._load;
  let Chat;
  try {
    Module._load = function (name, ...args) {
      return name === "vscode" ? { workspace: { isTrusted: true } } : originalLoad.call(this, name, ...args);
    };
    ({ Chat } = require("../dist/chat"));
  } finally {
    Module._load = originalLoad;
  }

  const folder = { name: "fixture" };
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
