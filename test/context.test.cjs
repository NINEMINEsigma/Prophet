const { test } = require("node:test");
const assert = require("node:assert/strict");
const { conversationContext, previewContext, requireContext, turnInput } = require("../dist/context");

const sessionContext = [{ role: "context", source: "skill_catalog", content: "s".repeat(80) }];
const prompt = turnInput("Ask", undefined, [{ role: "context", source: "ide", content: "IDE" }]);

test("the session prefix reserves space before selecting whole turns", () => {
  const history = [{ role: "user", content: "A" }, { role: "assistant", content: "B" },
    { role: "user", content: "C" }, { role: "assistant", content: "D" }];
  const continuation = [{ role: "assistant", content: "more" }];
  assert.equal(conversationContext(history, prompt, "sys", 86, continuation).omittedTurns, 0);
  const context = conversationContext(history, prompt, "sys", 86, continuation, undefined, sessionContext);
  assert.deepEqual(context.usage, previewContext(history, prompt, "sys", 86, undefined, continuation, sessionContext));
  assert.deepEqual(context.messages, [...sessionContext, ...history.slice(2), ...prompt, ...continuation]);
  assert.equal(context.omittedTurns, 1);
  assert.equal(context.historyMessages, 2);
});

test("validation and preview reject oversized required inputs instead of dropping the session prefix", () => {
  requireContext(prompt, "sys", 50);
  assert.equal(previewContext([], prompt, "sys", 50, undefined, [], sessionContext).overBudget, true);
  assert.throws(() => requireContext(prompt, "sys", 50, undefined, sessionContext), /context window/);
  assert.throws(() => conversationContext([], prompt, "sys", 50, [], undefined, sessionContext), /context window/);
});
