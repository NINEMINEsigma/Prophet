const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Store } = require("../dist/store");

const model = { id: "model", label: "Fixture", protocol: "openai-chat", endpoint: "https://example.test/chat", model: "fixture" };
const context = (source, content) => ({ role: "context", source, content });
const catalog = names => `Available workspace skills\n\n${JSON.stringify(names.map(name => ({ name })))}`;
const session = (system, skill_catalog = null, subagents = null) => ({ system, skill_catalog, subagents });
const begin = (store, input, sessionInput, inputContext = [], options = {}) =>
  store.beginTurn("workspace", "conversation", input, undefined, model, {
    trace: { input, inputContext, messages: [], activity: [] }, sessionInput, ...options,
  });
const save = (...args) => {
  const turn = begin(...args);
  assert.equal(args[0].checkpoint(turn.id, "Answer", {}, 1, "complete", undefined, turn.trace), true);
  return turn;
};

test("unchanged inputs reference their original records and do not generate duplicate trace events", () => {
  const store = new Store(":memory:");
  try {
    const skills = catalog(["fixture"]);
    const instructions = "Workspace skill fixture (SKILL.md):\n\nDo the task.";
    const registry = context("subagents", "Registered subagents");
    const shared = session("System", skills, registry.content);
    const perTurn = [context("skills", instructions), context("ide", "Editor snapshot"), context("lifecycle", "Session event")];
    const prefix = [context("skill_catalog", skills), registry];
    const first = save(store, "First", shared, perTurn);
    save(store, "/summarize", session("Ignored"), [], {
      trace: { input: "/summarize", inputContext: [], messages: [], activity: [], summaryOnly: true },
    });
    const followUp = save(store, "Second", shared, perTurn, {
      validateInput(inputContext, system, sessionContext) {
        assert.equal(system, "System");
        assert.deepEqual(inputContext, perTurn);
        assert.deepEqual(sessionContext, prefix);
      },
    });
    const last = save(store, "Third", shared);
    const reference = { from: first.id };
    assert.deepEqual(followUp.trace.sessionInput, { system: reference, skill_catalog: reference, subagents: reference });
    assert.deepEqual(last.trace.sessionInput, followUp.trace.sessionInput);
    assert.equal(followUp.inputSystem, "System");
    assert.deepEqual(followUp.inputContext, perTurn);
    assert.deepEqual(followUp.sessionContext, prefix);
    assert.deepEqual(followUp.trace.inputContext, perTurn);

    const secondTrace = store.turnTrace("conversation", followUp.id);
    assert.equal(secondTrace.inputSystem, undefined);
    assert.equal(secondTrace.reusedInput, true);
    assert.deepEqual(secondTrace.inputContext, perTurn);

    const firstTrace = store.turnTrace("conversation", first.id);
    assert.equal(firstTrace.inputSystem, undefined);
    assert.equal(firstTrace.reusedInput, false);
    assert.deepEqual(firstTrace.inputContext, perTurn);
    assert.deepEqual(secondTrace.changes, []);
    assert.deepEqual(firstTrace.changes, [
      { sequence: 1, source: "system", kind: "initial", content: "System" },
      { sequence: 1, source: "skill_catalog", kind: "initial", content: skills },
      { sequence: 1, source: "subagents", kind: "initial", content: registry.content },
    ]);
  } finally {
    store.close();
  }
});

test("RIPER preparation stays visible in the trace but is not replayed in the main chat", () => {
  const store = new Store(":memory:");
  try {
    const phaseInput = [context("task", "isolated phase input")];
    const preparation = save(store, "/riper Task", undefined, [], {
      trace: { input: "/riper Task", riperIsolated: true, inputContext: phaseInput, messages: [], activity: [] },
    });
    save(store, "/execute", session("Execution"), [context("task", "task snapshot at approval")]);
    assert.deepEqual(store.turnTrace("conversation", preparation.id).inputContext, phaseInput);
    assert.deepEqual(store.history("conversation", true), [
      { role: "user", content: "/execute" },
      { role: "assistant", content: "Answer" },
    ]);
  } finally {
    store.close();
  }
});

test("RIPER usage comes from the latest recorded phase reply, not a workflow wait or unrelated request", () => {
  const store = new Store(":memory:");
  try {
    const research = { system: 10, tools: 20, conversation: 30, task: 15 };
    const review = { ...research, conversation: 70 };
    const reply = (round, fields) => ({ round, at: 0, purpose: "reply", ...fields });
    const run = (input, requests, riperIsolated) => save(store, input, undefined, [], {
      trace: { input, requests, riperIsolated, inputContext: [], messages: [], activity: [] },
    });
    const legacy = run("/riper Task", [reply(1, { subagent: "RIPER · RESEARCH", context: research })], true);
    assert.equal(store.turnTrace("conversation", legacy.id).requests[0].riperStart, true);
    assert.deepEqual(store.lastRiperContext("conversation"), { phase: "research", usage: research });
    run("/plan", [reply(1, { riperPhase: "plan", riperStart: true, context: research }),
      reply(2, { riperPhase: "plan-review", riperStart: true, context: review })], true);
    run("No phase request", [], true);
    run("Unrelated subagent", [reply(1, { subagent: "RIPER · RESEARCH", context: research })]);
    assert.deepEqual(store.lastRiperContext("conversation"), { phase: "plan-review", usage: review });
    run("/execute", [reply(1, { riperPhase: "execute", purpose: "summary", context: review }),
      reply(2, { riperPhase: "execute", context: research })]);
    assert.deepEqual(store.lastRiperContext("conversation"), { phase: "execute", usage: research });
  } finally {
    store.close();
  }
});

test("the trace flags changed and removed inputs without hiding reintroduced catalogs", () => {
  const store = new Store(":memory:");
  try {
    save(store, "First", session("Original system", catalog(["first"]), "Registered subagents"));
    const newCatalog = catalog(["second"]);
    const updated = save(store, "Second", session("Updated system", newCatalog));
    const changed = store.turnTrace("conversation", updated.id);
    assert.equal(changed.inputSystem, undefined);
    assert.deepEqual(changed.inputContext, []);
    assert.deepEqual(changed.changes, [
      { source: "system", sequence: 2, kind: "updated", content: "Updated system" },
      { source: "skill_catalog", sequence: 2, kind: "updated", content: newCatalog },
      { source: "subagents", sequence: 2, kind: "removed", content: null },
    ]);

    const removed = save(store, "Third", session("Updated system"));
    assert.deepEqual(removed.inputContext, []);
    assert.deepEqual(store.turnTrace("conversation", removed.id).changes,
      [{ source: "skill_catalog", sequence: 3, kind: "removed", content: null }]);
    const restored = save(store, "Fourth", session("Updated system", newCatalog));
    assert.deepEqual(restored.trace.sessionInput.skill_catalog, { content: newCatalog, changed: true });
    assert.deepEqual(store.turnTrace("conversation", restored.id).changes,
      [{ source: "skill_catalog", sequence: 4, kind: "updated", content: newCatalog }]);
  } finally {
    store.close();
  }
});

test("a rewind rebuilds references from the surviving branch", () => {
  const store = new Store(":memory:");
  try {
    const initial = save(store, "First", session("A"));
    const updated = save(store, "Second", session("B"));
    const last = save(store, "Third", session("B"));
    const replace = { id: updated.id, head: last.id };
    assert.throws(() => begin(store, "Rejected", session("A"), [], {
      replace, validateInput() { throw new Error("Too large"); },
    }), /Too large/);
    assert.equal(store.turnTrace("conversation", updated.id).changes[0].content, "B");
    const edited = save(store, "Edited", session("A"), [], { replace });
    assert.deepEqual(edited.trace.sessionInput.system, { from: initial.id });
    assert.equal(edited.inputSystem, "A");
    assert.equal(store.turnTrace("conversation", updated.id), undefined);
  } finally {
    store.close();
  }
});

test("an inline baseline already saved by 0.2.77 after legacy snapshots does not appear as another assembly", () => {
  const store = new Store(":memory:");
  try {
    const text = catalog(["fixture"]);
    const old = save(store, "Old", undefined, [], {
      trace: { input: "Old", inputSystem: "System", inputContext: [context("skills", text)], messages: [], activity: [] },
    });
    const baseline = save(store, "Already upgraded", undefined, [], {
      trace: { input: "Already upgraded", sessionInput: { system: { content: "System" },
        skill_catalog: { content: text }, subagents: { content: null } }, inputContext: [], messages: [], activity: [] },
    });
    assert.deepEqual(store.turnTrace("conversation", old.id).inputContext, []);
    assert.deepEqual(store.turnTrace("conversation", baseline.id).inputContext, []);
    assert.deepEqual(store.turnTrace("conversation", baseline.id).changes, []);
    assert.deepEqual(store.turnTrace("conversation", old.id).changes, [
      { source: "system", sequence: 1, kind: "initial", content: "System" },
      { source: "skill_catalog", sequence: 1, kind: "initial", content: text },
    ]);
  } finally {
    store.close();
  }
});

test("continuing an upgraded chat uses its recorded baseline and does not prepend assembly to any user turn", () => {
  const store = new Store(":memory:");
  try {
    const skills = catalog(["fixture"]);
    const combined = context("skills", `${skills}\n\nWorkspace skill fixture`);
    const registry = context("subagents", "Registry");
    const legacy = input => save(store, input, undefined, [], {
      trace: { input, inputSystem: "Legacy system", inputContext: [combined, registry], messages: [], activity: [] },
    });
    const first = legacy("First");
    const last = legacy("Second");
    const trace = store.turnTrace("conversation", last.id);
    assert.equal(trace.inputSystem, undefined);
    assert.deepEqual(trace.inputContext, [context("skills", "Workspace skill fixture")]);
    const shared = session("Legacy system", skills, registry.content);
    const next = save(store, "New", shared);
    assert.deepEqual(next.trace.sessionInput.system, { from: last.id });
    const followUp = save(store, "Next", shared);
    assert.equal(followUp.inputSystem, shared.system);
    assert.deepEqual(followUp.sessionContext, [context("skill_catalog", skills), registry]);
    assert.deepEqual(store.turnTrace("conversation", followUp.id).inputContext, []);
    for (const turn of [last, next, followUp]) assert.deepEqual(store.turnTrace("conversation", turn.id).changes, []);
    assert.deepEqual(store.turnTrace("conversation", first.id).changes, [
      { source: "system", sequence: 1, kind: "initial", content: shared.system },
      { source: "skill_catalog", sequence: 1, kind: "initial", content: skills },
      { source: "subagents", sequence: 1, kind: "initial", content: registry.content },
    ]);
    assert.equal(store.turnTrace("other", first.id), undefined);
  } finally {
    store.close();
  }
});
