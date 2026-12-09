const assert = require("node:assert/strict");
const { test } = require("node:test");
const { modelProfile } = require("../dist/agent/lifecycle");
const { Store } = require("../dist/store");

const workspace = "file:///workspace";
const conversation = "session";
const model = { id: "a", label: "Model A", protocol: "openai-chat", endpoint: "https://example.test/chat", model: "fixture" };
const switched = { ...model, id: "b", label: "Model B" };
const begin = (store, input, profile = model, options = {}) => store.beginTurn(workspace, conversation, input, undefined, profile, {
  trace: { input, inputContext: [], messages: [], activity: [] }, ...options,
});
const save = (store, turn, status) => {
  assert.equal(store.checkpoint(turn.id, "Partial text", {}, 1, status, undefined, turn.trace), true);
};
const notice = turn => turn.trace.inputContext.find(message => message.source === "lifecycle")?.content;

test("follow-ups report explicit stops and abandoned turns without replaying unfinished tool calls", () => {
  const store = new Store(":memory:");
  try {
    const stopped = begin(store, "Stopped task");
    assert.equal(notice(stopped), undefined);
    stopped.trace.messages.push({ role: "assistant", content: "", calls: [{ id: "unused", name: "read_file", arguments: "{}" }] });
    save(store, stopped, "cancelled");
    const abandoned = begin(store, "Abandoned task");
    assert.match(notice(abandoned), /user stopped/);
    save(store, abandoned, "running");
    const next = begin(store, "What happened?");
    assert.match(notice(next), /user stopped/);
    assert.match(notice(next), /turn was interrupted/);
    assert.deepEqual(next.history, []);
    assert.equal(store.turns(conversation)[1].status, "interrupted");
    save(store, next, "complete");
    const later = begin(store, "Another question");
    assert.equal(notice(later), undefined);
    assert.ok(!later.history.some(message => message.source === "lifecycle"));
  } finally {
    store.close();
  }
});

test("a failed retry and a manual summary do not consume a model switch", () => {
  const store = new Store(":memory:");
  try {
    save(store, begin(store, "Initial reply"), "complete");
    const retry = begin(store, "Switch while idle", switched, { includeTools: false });
    assert.match(notice(retry), /switched to a different chat model configuration/);
    assert.doesNotMatch(notice(retry), /Model A|Model B/);
    save(store, retry, "failed");
    const summary = begin(store, "/summarize", switched, {
      trace: { input: "/summarize", inputContext: [], messages: [], activity: [], summaryOnly: true },
    });
    assert.equal(notice(summary), undefined);
    save(store, summary, "complete");
    const next = begin(store, "Try again", switched);
    assert.match(notice(next), /switched to a different chat model configuration/);
    assert.match(notice(next), /turn failed/);
    assert.ok(!next.history.some(message => message.source === "lifecycle"));
    save(store, next, "complete");
    assert.equal(notice(begin(store, "Normal follow-up", switched)), undefined);
  } finally {
    store.close();
  }
});

test("edits build lifecycle context from the surviving branch and roll back if the prompt cannot fit", () => {
  const store = new Store(":memory:");
  try {
    save(store, begin(store, "Original"), "complete");
    const removed = begin(store, "Discarded follow-up", switched);
    save(store, removed, "failed");
    const replace = { id: removed.id, head: removed.id };
    const newSettings = { ...model, reasoningEffort: "high" };
    const preview = store.turnLifecycle(conversation, modelProfile(newSettings), removed.id);
    assert.match(preview[0].content, /settings of the current chat model configuration changed/);
    assert.throws(() => begin(store, "Edited", newSettings, {
      replace, validateInput(context) {
        assert.deepEqual(context, preview);
        throw new Error("Too large");
      },
    }), /Too large/);
    assert.equal(store.turns(conversation).at(-1).id, removed.id);
    const edited = begin(store, "Edited", newSettings, { replace });
    assert.deepEqual(edited.trace.inputContext, preview);
    assert.doesNotMatch(notice(edited), /failed|Model B/);
  } finally {
    store.close();
  }
});

test("changing the model route keeps history but drops incompatible opaque reasoning", () => {
  const store = new Store(":memory:");
  const replay = { protocol: "openai-chat", reasoning: "Old route reasoning" };
  try {
    const initial = begin(store, "Question");
    initial.trace.messages.push({ role: "assistant", content: "Reply", replay });
    save(store, initial, "complete");
    const newRoute = { ...model, endpoint: "https://another.test/chat?token=private-value" };
    const next = begin(store, "Next", newRoute);
    assert.equal(next.history.at(-1).content, "Reply");
    assert.equal(next.history.at(-1).replay, undefined);
    assert.doesNotMatch(notice(next), /another\.test|private-value/);
    assert.deepEqual(store.history(conversation, true, undefined, modelProfile(model).route).at(-1).replay, replay);
  } finally {
    store.close();
  }
});
