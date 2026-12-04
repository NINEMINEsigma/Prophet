const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { readCursorModels } = require("../dist/import-cursor");
const { requestUrl } = require("../dist/models");
const { Store } = require("../dist/store");

const model = {
  id: "model-1", label: "Test model", protocol: "openai-chat", model: "fixture",
  endpoint: "https://example.test/v1/chat/completions", credentialId: "reference-only",
};

test("chat history, preferences, checkpoints and usage survive restart and backup", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-store-"));
  const file = join(directory, "data", "prophet.sqlite");
  let store = new Store(file);
  const attachment = { label: "file.js", text: "function fixture() {}" };
  try {
    store.saveModels([model]);
    store.setPreference("chat", model.id);
    const first = store.beginTurn("file:///workspace", "conversation", "Explain", attachment, model);
    assert.deepEqual(first.history, []);
    assert.equal(store.checkpoint(first.id, "First", { input: 50, output: 10 }, 375, "complete"), true);
    const second = store.beginTurn("file:///workspace", "conversation", "Continue", undefined, model);
    assert.equal(second.history[1].content, "First");
    store.checkpoint(second.id, "Unfinished reply", {}, 520, "running");
    store.recordCall({ kind: "inline", modelLabel: model.label, status: "complete", duration: 100, usage: { input: 5 } });
    assert.equal(store.turnCount("conversation"), 2);
    assert.deepEqual(store.turns("conversation", 1).map(turn => turn.question), ["Continue"]);
    assert.equal(store.answer("another-conversation", first.id), undefined);
    store.close();
    store = new Store(file);
    assert.deepEqual(store.models(), [model]);
    assert.equal(store.preference("chat"), model.id);
    assert.equal(store.conversations("file:///other-workspace").length, 0);
    assert.equal(store.conversations("file:///workspace")[0].title, "Explain");
    assert.deepEqual(store.turns("conversation")[0].attachment, attachment);
    assert.equal(store.turns("conversation")[1].answer, "Unfinished reply");
    const backup = join(directory, "snapshot.sqlite");
    store.backup(backup);
    const restored = new Store(backup);
    try {
      const groups = restored.usage();
      assert.equal(groups[0].requests, 2);
      assert.equal(groups[0].completed, 1);
      assert.equal(groups[0].input, 50);
      assert.equal(groups[1].input, 5);
      assert.equal(restored.turns("conversation").length, 2);
    } finally {
      restored.close();
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stale model editor cannot overwrite newer settings or delete changed credentials", () => {
  const store = new Store(":memory:");
  try {
    store.saveModels([model]);
    const previous = store.models()[0];
    const updated = { ...previous, credentialId: "new-reference" };
    store.replaceModel(previous, updated);
    assert.throws(() => store.replaceModel(previous, model), /another window/);
    assert.throws(() => store.removeModel(previous), /another window/);
    assert.deepEqual(store.models(), [updated]);
  } finally {
    store.close();
  }
});

test("a conversation resumed from another window preserves its previous partial answer", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-race-"));
  const file = join(directory, "prophet.sqlite");
  const firstWindow = new Store(file);
  const secondWindow = new Store(file);
  try {
    const first = firstWindow.beginTurn("workspace", "conversation", "First", undefined, model);
    firstWindow.checkpoint(first.id, "Partial", {}, 100, "running");
    const next = secondWindow.beginTurn("workspace", "conversation", "Second", undefined, model);
    assert.deepEqual(next.history, []);
    assert.equal(firstWindow.checkpoint(first.id, "Late", {}, 300, "complete"), false);
    secondWindow.checkpoint(next.id, "New", {}, 500, "complete");
    assert.deepEqual(firstWindow.turns("conversation").map(turn => [turn.status, turn.answer]), [
      ["interrupted", "Partial"], ["complete", "New"],
    ]);
  } finally {
    firstWindow.close();
    secondWindow.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("follow-ups retain the task and saved progress from a failed turn", () => {
  const store = new Store(":memory:");
  const trace = {
    input: "$chart Build the chart page",
    messages: [
      { role: "assistant", content: "", calls: [{ id: "unfinished", name: "read_file", arguments: "{}" }] },
    ],
    activity: [
      { name: "create_file", title: "chart.html", status: "complete", output: "Created chart.html." },
      { name: "update_plan", title: "", status: "complete", output: "✓ Build the chart page" },
      { name: "read_file", title: "draft.html", status: "running" },
    ],
  };
  try {
    const first = store.beginTurn("workspace", "conversation", trace.input, undefined, model, { trace });
    store.checkpoint(first.id, "The chart is in place.", {}, 100, "failed", "Request limit reached", trace);
    const followUp = store.beginTurn("workspace", "conversation", "Continue", undefined, model, {
      trace: { input: "Continue", messages: [], activity: [] },
    });
    assert.deepEqual(followUp.history.map(message => message.role), ["user", "assistant"]);
    assert.equal(followUp.history[0].content, trace.input);
    const reply = followUp.history[1];
    assert.equal(reply.calls, undefined);
    assert.match(reply.content, /The chart is in place/);
    assert.match(reply.content, /Created chart\.html/);
    assert.match(reply.content, /✓ Build the chart page/);
    assert.doesNotMatch(reply.content, /draft\.html/);
    assert.doesNotMatch(store.history("conversation", false)[1].content, /chart\.html/);
  } finally {
    store.close();
  }
});

test("imports the original base URL, path mode and API key from local-cursor-server", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-import-"));
  const filename = join(directory, "cursor-byok.db");
  const source = new DatabaseSync(filename);
  source.exec(`
    CREATE TABLE model_configs (
      sort_order INTEGER, display_name TEXT, model_type TEXT, base_url TEXT, use_full_url INTEGER,
      model_id TEXT, reasoning_effort TEXT, openai_endpoint TEXT, openai_extra_params_enabled INTEGER,
      openai_extra_params_json TEXT, anthropic_extra_params_enabled INTEGER, anthropic_extra_params_json TEXT,
      max_completion_tokens INTEGER, anthropic_max_tokens INTEGER, anthropic_thinking_effort TEXT, context_window_tokens INTEGER,
      tooltip_data TEXT, thinking_budget_tokens INTEGER,
      api_key TEXT, custom_headers_enabled INTEGER, custom_headers_json TEXT
    );
    INSERT INTO model_configs VALUES
      (1, 'My model', 'openai', 'http://192.168.1.10:8080/service/v2', 0, 'fixture', 'medium',
        '/v1/chat/completions', 1, '{"temperature":0.3,"max_completion_tokens":384000}', 0, '{}', 384000, NULL, NULL, 1000000,
        'Fixture note', NULL, 'sample-key', 1, '{"X-Test":"value"}'),
      (2, 'Invalid', 'openai', '', 0, 'fixture', NULL, '', 0, '{}', 0, '{}',
        NULL, NULL, NULL, NULL, '', NULL, '', 0, '{}'),
      (3, 'Malformed headers', 'openai', 'https://example.test/aidirect', 1, 'fixture', NULL, '', 0, '{}', 0, '{}',
        NULL, NULL, NULL, NULL, '', NULL, 'other-fixture-key', 1, 'private-header-value');
  `);
  source.close();
  try {
    const profiles = readCursorModels(filename);
    assert.equal(profiles.items.length, 2);
    assert.deepEqual([...profiles.issues], [
      ["Skipped a model profile. Endpoint must be nonempty single-line text.", 1],
      ["Invalid custom headers were omitted.", 1],
    ]);
    assert.equal(profiles.items[0].model.endpoint, "http://192.168.1.10:8080/service/v2");
    assert.equal(profiles.items[0].model.useFullUrl, false);
    assert.equal(requestUrl(profiles.items[0].model), "http://192.168.1.10:8080/service/v2/chat/completions");
    assert.equal(profiles.items[0].model.maxOutput, 384000);
    assert.equal(profiles.items[0].model.contextWindow, 1000000);
    assert.equal(profiles.items[0].model.notes, "Fixture note");
    assert.equal(profiles.items[0].model.reasoningEffort, "medium");
    assert.equal(profiles.items[0].model.parametersEnabled, true);
    assert.deepEqual(profiles.items[0].model.parameters, { temperature: 0.3, max_completion_tokens: 384000 });
    assert.deepEqual(profiles.items[0].secret, { apiKey: "sample-key", headers: { "x-test": "value" } });
    assert.equal(profiles.items[1].model.useFullUrl, true);
    assert.equal(requestUrl(profiles.items[1].model), "https://example.test/aidirect");
    assert.equal(profiles.items[1].secret.apiKey, "other-fixture-key");
    const bulk = new DatabaseSync(filename);
    try {
      bulk.exec(`
        WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < 1001)
        INSERT INTO model_configs
        SELECT n + 3, display_name || n, model_type, base_url, use_full_url, model_id, reasoning_effort,
          openai_endpoint, openai_extra_params_enabled, openai_extra_params_json, anthropic_extra_params_enabled,
          anthropic_extra_params_json, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
          context_window_tokens, tooltip_data, thinking_budget_tokens, api_key, custom_headers_enabled, custom_headers_json
        FROM model_configs, copies WHERE sort_order = 1
      `);
    } finally {
      bulk.close();
    }
    assert.equal(readCursorModels(filename).items.length, 1003);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite returns completed history beyond the old 40-turn cutoff", () => {
  const store = new Store(":memory:");
  try {
    for (let turn = 0; turn < 45; turn++) {
      const current = store.beginTurn("workspace", "conversation", `Question ${turn}`, undefined, model);
      assert.equal(current.history.length, turn * 2);
      store.checkpoint(current.id, `Answer ${turn}`, {}, 1, "complete");
    }
    const { history } = store.beginTurn("workspace", "conversation", "Next", undefined, model);
    assert.deepEqual([history[0].content, history.at(-1).content], ["Question 0", "Answer 44"]);
  } finally {
    store.close();
  }
});

test("editing and rewinding update the conversation atomically and retain model usage", () => {
  const store = new Store(":memory:");
  const trace = {
    input: "Explain\n\nIDE context metadata",
    messages: [
      { role: "assistant", content: "", calls: [{ id: "call_1", name: "read_file", arguments: '{"path":"README.md"}' }] },
      { role: "tool", callId: "call_1", content: "Example project" },
      { role: "assistant", content: "OK" },
    ],
    activity: [{ name: "read_file", title: "README.md", status: "complete", output: "Example project" }],
  };
  const save = (question, options) => {
    const turn = store.beginTurn("workspace", "session", question, undefined, model, options);
    assert.equal(store.checkpoint(turn.id, "OK", { output: 5 }, 10, "complete"), true);
    return turn;
  };
  try {
    const first = save("Explain", { trace });
    const second = save("Previous follow-up");
    const third = save("Newer follow-up");
    const { id, arguments: args } = trace.messages[0].calls[0];
    assert.deepEqual(store.turns("session")[0].activity, [{ ...trace.activity[0], request: { id, arguments: args } }]);
    assert.throws(() => store.rewind("workspace", "session", { id: second.id, head: second.id }), /another window/);
    assert.throws(() => store.rewind("elsewhere", "session", { id: second.id, head: third.id }), /another window/);
    assert.equal(store.turnCount("session"), 3);
    const previewHistory = store.history("session", true, second.id);
    const edited = save("Edited follow-up", { replace: { id: second.id, head: third.id }, trace: { input: "Edited follow-up", messages: [], activity: [] } });
    assert.deepEqual(edited.history, previewHistory);
    assert.deepEqual(edited.history.map(message => message.role), ["user", "assistant", "tool", "assistant"]);
    assert.equal(edited.history[0].content, trace.input);
    assert.deepEqual(store.turns("session").map(turn => turn.id), [first.id, edited.id]);
    assert.equal(store.rewind("workspace", "session", { id: first.id, head: edited.id }).question, "Explain");
    assert.equal(store.turnCount("session"), 0);
    assert.equal(store.usage()[0].output, 20);
  } finally {
    store.close();
  }
});
