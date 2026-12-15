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

test("discard removes only a completed unchanged memory review and preserves usage", () => {
  const store = new Store(":memory:");
  const unchanged = "PROPHET_MEMORY_UNCHANGED";
  const trace = { input: "Review", messages: [], activity: [] };
  const begin = options => store.beginTurn("workspace", "session", "Review", undefined, model, options);
  try {
    const source = begin({ trace: { ...trace, memorySource: "forged" } }).id;
    store.checkpoint(source, unchanged, {}, 1, "complete", undefined, { ...trace, memorySource: "forged" });
    assert.equal(store.discardMemoryTurn("session", source, "forged"), false);
    const memory = begin({ memorySource: source, trace });
    assert.equal(memory.trace.memorySource, source);
    store.recordModelCall("chat", { id: "source-call" }, undefined, source);
    store.recordModelCall("chat", { id: "review-call" }, undefined, memory.id);
    store.checkpoint(memory.id, unchanged, {}, 1, "running");
    assert.equal(store.discardMemoryTurn("session", memory.id, source), false);
    store.checkpoint(memory.id, unchanged, { output: 5 }, 10, "complete", undefined, trace);
    const usage = store.usage();
    assert.equal(store.discardMemoryTurn("other", memory.id, source), false);
    assert.equal(store.discardMemoryTurn("session", memory.id, "wrong"), false);
    assert.equal(store.discardMemoryTurn("session", memory.id, source), true);
    assert.equal(store.discardMemoryTurn("session", memory.id, source), false);
    assert.deepEqual(store.turns("session").map(turn => turn.id), [source]);
    assert.deepEqual(store.usage(), usage);
    assert.equal(store.modelCall("review-call"), undefined);
    assert.ok(store.modelCall("source-call", "session"));
  } finally {
    store.close();
  }
});

test("only a clean final memory decision can discard a review with tool activity", () => {
  const store = new Store(":memory:");
  try {
    const content = "PROPHET_MEMORY_UNCHANGED";
    for (const [name, status, discard] of [["read_file", "complete", true], ["create_file", "complete", false], ["read_file", "failed", false]]) {
      const head = store.beginTurn("workspace", "session", "Question", undefined, model).id;
      store.checkpoint(head, "Answer", {}, 1, "complete");
      const review = store.beginTurn("workspace", "session", "Review", undefined, model, { memorySource: head });
      store.checkpoint(review.id, `Checking the notes.\n\n${content}`, {}, 1, "complete", undefined, {
        input: "Review", messages: [{ role: "assistant", content }], activity: [{ name, status }],
      });
      assert.equal(store.discardMemoryTurn("session", review.id, head), discard);
      assert.equal(store.turnTrace("session", head).memoryBranches[0].outcome, discard ? "unchanged" : "retained");
    }
  } finally {
    store.close();
  }
});

function memoryRead(id, status, path) {
  return { name: "read_file", title: `Read ${path}`, status, request: { id, arguments: JSON.stringify({ path }) } };
}

test("a confirmed no-op after a corrected memory read leaves only the parent and its trace branch", () => {
  const store = new Store(":memory:");
  try {
    const parent = store.beginTurn("workspace", "session", "Installed", undefined, model).id;
    store.checkpoint(parent, "OK", {}, 1, "complete");
    const review = store.beginTurn("workspace", "session", "Review", undefined, model, { memorySource: parent }).id;
    const content = "PROPHET_MEMORY_UNCHANGED";
    const requests = [{ round: 1, purpose: "reply", at: 123, inputUser: "Review" }];
    const timeline = [{ kind: "tool", index: 0 }, { kind: "tool", index: 1 }, { kind: "text", text: content }];
    const activity = [memoryRead("r1", "failed", "topics/MEMORY.md"),
      memoryRead("r2", "complete", ".prophet/memory/topics/MEMORY.md")];
    store.checkpoint(review, content, {}, 1, "complete", undefined, {
      input: "Review", messages: [{ role: "assistant", content }], activity, requests, timeline,
    });
    assert.equal(store.discardMemoryTurn("session", review, parent), true);
    assert.equal(store.headTurnId("session"), parent);
    const [branch] = store.turnTrace("session", parent).memoryBranches;
    assert.equal(branch.outcome, "unchanged");
    assert.deepEqual(branch.record.requests, requests);
    assert.deepEqual(branch.record.timeline, timeline);
    assert.deepEqual(branch.record.activity, activity);
  } finally {
    store.close();
  }
});

test("each failed memory target needs its own later successful read", () => {
  const store = new Store(":memory:");
  const topics = ".prophet/memory/topics/MEMORY.md";
  const lessons = ".prophet/memory/lessons/MEMORY.md";
  const content = "PROPHET_MEMORY_UNCHANGED";
  try {
    for (const [reads, discard] of [
      [[["failed", topics], ["complete", lessons]], false],
      [[["failed", topics], ["failed", lessons], ["complete", lessons]], false],
      [[["failed", topics], ["failed", lessons], ["complete", lessons], ["complete", topics]], true],
      [[["failed", "MEMORY.md"], ["complete", topics]], false],
      [[["failed", undefined], ["complete", topics]], false],
    ]) {
      const parent = store.beginTurn("workspace", "session", "Question", undefined, model).id;
      store.checkpoint(parent, "OK", {}, 1, "complete");
      const review = store.beginTurn("workspace", "session", "Review", undefined, model, { memorySource: parent }).id;
      const activity = reads.map(([status, path], i) => memoryRead(`r${i}`, status, path));
      store.checkpoint(review, content, {}, 1, "complete", undefined, {
        input: "Review", messages: [{ role: "assistant", content }], activity,
      });
      assert.equal(store.discardMemoryTurn("session", review, parent), discard, JSON.stringify(reads));
    }
  } finally {
    store.close();
  }
});

test("discard leaves changed memory and later conversation turns intact", () => {
  const store = new Store(":memory:");
  const begin = memorySource => store.beginTurn("workspace", "session", "Review", undefined, model, { memorySource }).id;
  try {
    const source = begin();
    store.checkpoint(source, "Done", {}, 1, "complete");
    const changed = begin(source);
    store.checkpoint(changed, "Updated memory", {}, 1, "complete");
    assert.equal(store.discardMemoryTurn("session", changed, source), false);
    const second = begin();
    store.checkpoint(second, "Also done", {}, 1, "complete");
    const unchanged = begin(second);
    const later = begin();
    store.recordModelCall("chat", { id: "background" }, { response: "detail" }, unchanged);
    store.recordModelCall("chat", { id: "foreground" }, undefined, later);
    assert.equal(store.checkpoint(unchanged, "PROPHET_MEMORY_UNCHANGED", { output: 3 }, 1, "complete"), true);
    const usage = store.usage();
    assert.equal(store.discardMemoryTurn("session", unchanged, second), true);
    assert.deepEqual(store.usage(), usage);
    assert.deepEqual(store.turns("session").map(turn => turn.id), [source, second, later]);
    assert.equal(store.headTurnId("session"), later);
    assert.equal(store.turnTrace("session", second).memoryBranches[0].outcome, "unchanged");
    assert.equal(store.turnTrace("session", source).memoryBranches[0].id, changed);
    assert.equal(store.modelCall("background"), undefined);
    assert.equal(store.modelCall("background", "session").payload.response, "detail");
    assert.ok(store.modelCall("foreground", "session"));
    assert.equal(store.checkpoint(later, "Still running", {}, 1, "complete"), true);
  } finally {
    store.close();
  }
});

test("a discarded review survives restart and is removed with its parent", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-branches-"));
  const file = join(directory, "session.sqlite");
  let store = new Store(file);
  const db = new DatabaseSync(file);
  try {
    const parent = store.beginTurn("ws", "chat", "Task", undefined, model).id;
    store.checkpoint(parent, "Done", {}, 1, "complete");
    const review = store.beginTurn("ws", "chat", "Review", undefined, model, { memorySource: parent }).id;
    const decision = "PROPHET_MEMORY_UNCHANGED";
    const answer = `Checking notes.\n\n${decision}`;
    const calls = [{ name: "read_file", arguments: '{"path":"notes"}' }, { name: "list_files", arguments: "{}" }];
    const messages = [
      { role: "assistant", content: "Checking notes.", calls },
      { role: "tool", content: "files", name: "list_files" },
      { role: "context", content: "Updated context" },
      { role: "tool", content: "notes", name: "read_file" },
      { role: "tool", content: "unknown tool" },
      { role: "assistant", content: decision },
    ];
    store.checkpoint(review, answer, {}, 2, "complete", undefined, { input: "Review", activity: [], messages: [
      { role: "user", content: "Review" },
      { ...messages[0], replay: { protocol: "openai-chat", reasoning: "private" }, calls: calls.map((call, i) => ({ ...call, id: `call-${i}` })) },
      { role: "tool", content: "files", callId: "call-1" },
      { ...messages[2], source: "ide" },
      { role: "tool", content: "notes", callId: "call-0" },
      { role: "tool", content: "unknown tool", callId: "unknown", error: true },
      messages[5],
    ] });
    const payload = { response: "detail only" };
    store.recordModelCall("chat", { id: "logged" }, payload, review);
    store.recordModelCall("chat", { id: "summary" }, undefined, review);
    const record = store.turnTrace("chat", parent).memoryBranches[0].record;
    assert.deepEqual(record.calls.map(c => [c.id, c.hasPayload]), [["logged", true], ["summary", false]]);
    assert.ok(!JSON.stringify(record).includes(payload.response));
    assert.equal(record.timeline, undefined);
    assert.deepEqual(record.requests, []);
    const expected = { id: review, status: "complete", request: "Review", answer, messages, modelLabel: model.label, record };
    db.exec("CREATE TRIGGER block_delete BEFORE DELETE ON turns BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    assert.throws(() => store.discardMemoryTurn("chat", review, parent), /blocked/);
    assert.deepEqual(store.turnTrace("chat", parent).memoryBranches, [{ ...expected, outcome: "retained" }]);
    db.exec("DROP TRIGGER block_delete");
    assert.equal(store.discardMemoryTurn("chat", review, parent), true);
    store.close();
    store = new Store(file);
    assert.deepEqual(store.turnTrace("chat", parent).memoryBranches, [{ ...expected, record: JSON.parse(JSON.stringify(record)), outcome: "unchanged" }]);
    assert.deepEqual(store.turnTrace("chat", parent).calls, []);
    assert.deepEqual(store.modelCall("logged", "chat").payload, payload);
    assert.equal(store.modelCall("logged", "other"), undefined);
    assert.equal(store.modelCall("logged"), undefined);
    store.rewind("ws", "chat", { id: parent, head: parent });
    assert.equal(store.modelCall("logged", "chat"), undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM discarded_memory_reviews").get().n, 0);
    assert.equal(store.headTurnId("chat"), undefined);
  } finally {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("opening a v4 database exposes an existing tagged review under its parent", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-v4-"));
  const file = join(directory, "session.sqlite");
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL);
        CREATE TABLE turns (id TEXT PRIMARY KEY, conversation TEXT, sequence INTEGER, question TEXT, attachment TEXT,
          agent TEXT, answer TEXT, modelLabel TEXT, status TEXT, error TEXT);
        CREATE TABLE model_call_details (sequence INTEGER PRIMARY KEY, turn TEXT, kind TEXT, summary TEXT, payload TEXT);
        INSERT INTO turns VALUES ('first', 'chat', 1, 'Task', NULL, NULL, 'OK', 'Model', 'complete', NULL),
          ('review', 'chat', 2, 'Review', NULL, '{"memorySource":"first","input":"Review","messages":[],"activity":[]}',
           'Saved note', 'Model', 'complete', NULL);
        PRAGMA user_version = 4;`);
    } finally {
      db.close();
    }
    const store = new Store(file);
    try {
      assert.equal(store.turnCount("chat"), 1);
      const [{ record, ...branch }] = store.turnTrace("chat", "first").memoryBranches;
      assert.equal(record.answer, "Saved note");
      assert.deepEqual(branch, { id: "review", request: "Review",
        answer: "Saved note", modelLabel: "Model", status: "complete", outcome: "retained" });
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("v5 archived reviews keep their answer without inventing messages", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-v5-"));
  const file = join(directory, "session.sqlite");
  try {
    // Start with the existing turns schema and recreate the v5 archive layout.
    const initial = new Store(file);
    let parent;
    try {
      parent = initial.beginTurn("ws", "chat", "Task", undefined, model).id;
    } finally {
      initial.close();
    }
    const db = new DatabaseSync(file);
    try {
      db.exec(`DROP TABLE archived_review_payloads;
        ALTER TABLE conversations DROP COLUMN autoTitleTurn;
        ALTER TABLE discarded_memory_reviews DROP COLUMN record;
        ALTER TABLE discarded_memory_reviews DROP COLUMN messages; PRAGMA user_version = 5;`);
      db.prepare("INSERT INTO discarded_memory_reviews VALUES ('old', ?, 'Review', 'Legacy answer', 'Model', NULL)").run(parent);
    } finally {
      db.close();
    }
    const store = new Store(file);
    try {
      assert.deepEqual(store.turnTrace("chat", parent).memoryBranches, [{ id: "old", status: "complete", request: "Review",
        answer: "Legacy answer", modelLabel: "Model", outcome: "unchanged", warning: "The full review record is unavailable." }]);
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a queued review sees only its parent prefix and can overlap foreground checkpoints", () => {
  const store = new Store(":memory:");
  const begin = (input, system, memorySource) => store.beginTurn("ws", "chat", input, undefined, model, {
    memorySource, trace: { input, messages: [], activity: [] },
    sessionInput: { system, skill_catalog: null, subagents: null },
  });
  try {
    const parent = begin("Source", "Original");
    store.checkpoint(parent.id, "Done", {}, 1, "complete");
    const later = begin("Later", "Later system");
    store.checkpoint(later.id, "Later answer", {}, 1, "complete");
    const failed = begin("Failure", "Later system");
    store.checkpoint(failed.id, "Failed", {}, 1, "failed");
    const active = begin("Active", "Later system");
    const review = begin("Review", "Original", parent.id);
    assert.deepEqual(review.history.map(m => m.content), ["Source", "Done"]);
    assert.deepEqual(review.inputContext ?? [], []);
    assert.deepEqual(review.trace.sessionInput.system, { from: parent.id });
    const [{ record }] = store.turnTrace("chat", parent.id).memoryBranches;
    assert.equal(record.sequence, 1);
    assert.deepEqual(record.changes, []);
    assert.equal(store.headTurnId("chat"), active.id);
    assert.equal(store.checkpoint(active.id, "Active answer", {}, 1, "complete"), true);
    const next = begin("Next", "Original");
    assert.deepEqual(next.trace.sessionInput.system, { content: "Original", changed: true });
    assert.equal(store.checkpoint(review.id, "PROPHET_MEMORY_UNCHANGED", {}, 1, "complete"), true);
    assert.equal(store.discardMemoryTurn("chat", review.id, parent.id), true);
    assert.equal(store.turnTrace("chat", next.id).changes[0].content, "Original");
    assert.equal(store.checkpoint(next.id, "Next answer", {}, 1, "complete"), true);
  } finally {
    store.close();
  }
});

test("review sources must be completed visible turns in the same workspace and conversation", () => {
  const store = new Store(":memory:");
  const begin = (memorySource, ws = "ws", chat = "chat") =>
    store.beginTurn(ws, chat, "Input", undefined, model, { memorySource }).id;
  try {
    const failed = begin();
    assert.throws(() => begin(failed));
    assert.equal(store.checkpoint(failed, "Error", {}, 1, "failed"), true);
    assert.throws(() => begin(failed));
    const parent = begin();
    store.checkpoint(parent, "Answer", {}, 1, "complete");
    assert.throws(() => begin(parent, "other"));
    assert.throws(() => begin(parent, "ws", "other"));
    const hidden = begin(parent);
    store.checkpoint(hidden, "Updated", {}, 1, "complete");
    assert.throws(() => begin(hidden));
    store.deleteConversation("ws", "chat");
    assert.throws(() => begin(parent));
    assert.deepEqual(store.conversations("ws"), []);
  } finally {
    store.close();
  }
});

test("editing keeps delayed reviews of earlier parents and rewinding removes their own branches", () => {
  const store = new Store(":memory:");
  const begin = options => store.beginTurn("ws", "chat", "Input", undefined, model, options).id;
  try {
    const parent = begin();
    store.checkpoint(parent, "First", {}, 1, "complete");
    const later = begin();
    store.checkpoint(later, "Second", {}, 1, "complete");
    const guard = store.turnPage("chat", 1).physicalHead;
    const kept = begin({ memorySource: parent });
    const removed = begin({ memorySource: later });
    const edited = begin({ replace: { id: later, head: guard } });
    assert.equal(store.checkpoint(removed, "Late", {}, 1, "complete"), false);
    assert.throws(() => begin({ memorySource: later }));
    assert.equal(store.checkpoint(kept, "Saved", {}, 1, "complete"), true);
    assert.equal(store.turnTrace("chat", parent).memoryBranches[0].id, kept);
    store.rewind("ws", "chat", { id: parent, head: edited });
    assert.equal(store.answer("chat", kept), undefined);
    assert.equal(store.headTurnId("chat"), undefined);
  } finally {
    store.close();
  }
});

test("reviews keep their source history without entering visible pages, assembly or subsequent history", () => {
  const store = new Store(":memory:");
  const begin = (input, system, options) => store.beginTurn("ws", "chat", input, undefined, model, {
    trace: { input, messages: [], activity: [] }, sessionInput: { system, skill_catalog: null, subagents: null }, ...options,
  });
  try {
    const first = begin("Earlier", "System");
    store.checkpoint(first.id, "One", {}, 1, "complete");
    const parent = begin("Task", "System");
    store.checkpoint(parent.id, "Two", {}, 1, "complete");
    const review = begin("Review", "System", { memorySource: parent.id });
    assert.deepEqual(review.history.map(m => m.content), ["Earlier", "One", "Task", "Two"]);
    assert.equal(store.headTurnId("chat"), parent.id);
    assert.equal(store.turnPage("chat", 1).physicalHead, parent.id);
    const [{ record, ...branch }] = store.turnTrace("chat", parent.id).memoryBranches;
    assert.deepEqual(record.changes, []);
    assert.deepEqual(branch, { id: review.id, status: "running",
      request: "Review", answer: "", modelLabel: model.label, outcome: "retained" });
    assert.deepEqual(store.turns("chat", 1).map(t => t.id), [parent.id]);
    assert.throws(() => store.rewind("ws", "chat", { id: review.id, head: review.id }), /another window/);
    assert.throws(() => store.rewind("ws", "chat", { id: parent.id, head: review.id }), /another window/);
    store.checkpoint(review.id, "Partial", {}, 1, "failed", "Unavailable");
    assert.equal(store.turnTrace("chat", parent.id).memoryBranches[0].error, "Unavailable");
    const next = begin("Next", "New system");
    assert.deepEqual(next.history.map(m => m.content), ["Earlier", "One", "Task", "Two"]);
    assert.equal(store.turnCount("chat"), 3);
    const page = JSON.parse(store.readConversation("ws", "chat", 2, 0));
    assert.deepEqual(page.next, { turn: 3, offset: 0 });
    const last = JSON.parse(store.readConversation("ws", "chat", 3, 0));
    assert.equal(JSON.parse(last.content).question, "Next");
    assert.equal(last.next, null);
    const trace = store.turnTrace("chat", next.id);
    assert.equal(trace.sequence, 3);
    assert.deepEqual(trace.changes, [{ sequence: 3, source: "system", content: "New system", kind: "updated" }]);
    store.rewind("ws", "chat", { id: next.id, head: next.id });
    const edit = begin("Edited", "System", { replace: { id: parent.id, head: parent.id } });
    assert.deepEqual(store.turns("chat").map(t => t.id), [first.id, edit.id]);
    assert.deepEqual(edit.history.map(m => m.content), ["Earlier", "One"]);
  } finally {
    store.close();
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

test("only one window can claim an automatic title, and a later turn does not invalidate it", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-auto-title-"));
  const file = join(directory, "session.sqlite");
  const first = new Store(file);
  const second = new Store(file);
  try {
    const failed = first.beginTurn("ws", "chat", "Original question", undefined, model, { autoTitle: true }).id;
    assert.equal(first.conversations("ws")[0].title, "Original question");
    assert.equal(first.claimAutomaticTitle("ws", "chat", failed), false);
    first.checkpoint(failed, "", {}, 1, "failed");
    assert.equal(first.claimAutomaticTitle("ws", "chat", failed), false);
    const turn = first.beginTurn("ws", "chat", "Retry", undefined, model).id;
    first.checkpoint(turn, "Reply", {}, 1, "complete");
    assert.equal(second.claimAutomaticTitle("elsewhere", "chat", turn), false);
    assert.equal(first.claimAutomaticTitle("ws", "chat", turn), true);
    assert.equal(second.claimAutomaticTitle("ws", "chat", turn), false);
    const later = second.beginTurn("ws", "chat", "Continue", undefined, model).id;
    second.checkpoint(later, "Later reply", {}, 1, "complete");
    const updated = second.conversations("ws")[0].updated;
    assert.equal(first.applyAutomaticTitle("ws", "chat", later, "Wrong turn"), false);
    assert.equal(first.applyAutomaticTitle("ws", "chat", turn, "Generated title"), true);
    assert.equal(second.claimAutomaticTitle("ws", "chat", later), false);
    assert.deepEqual(second.conversations("ws")[0], { id: "chat", title: "Generated title", updated });
  } finally {
    second.close();
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a manual rename, removal of the source turn, or deletion beats an in-flight automatic title", () => {
  const store = new Store(":memory:");
  try {
    for (const chat of ["rename", "rewind", "replace", "delete"]) {
      const turn = store.beginTurn("ws", chat, "Fallback", undefined, model, { autoTitle: true }).id;
      store.checkpoint(turn, "Reply", {}, 1, "complete");
      assert.equal(store.claimAutomaticTitle("ws", chat, turn), true);
      const target = { id: turn, head: turn };
      if (chat === "rename") store.renameConversation("ws", chat, "Fallback");
      if (chat === "rewind") store.rewind("ws", chat, target);
      if (chat === "replace") store.beginTurn("ws", chat, "Edited question", undefined, model, { replace: target });
      if (chat === "delete") store.deleteConversation("ws", chat);
      assert.equal(store.applyAutomaticTitle("ws", chat, turn, "Late result"), false);
      assert.equal(store.conversations("ws").find(item => item.id === chat)?.title, chat === "delete" ? undefined : "Fallback");
    }
  } finally {
    store.close();
  }
});

test("v7 history keeps its title after migration and stays ineligible when resumed", () => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-v7-"));
  const file = join(directory, "session.sqlite");
  try {
    const initial = new Store(file);
    try {
      const turn = initial.beginTurn("ws", "chat", "Historical title", undefined, model).id;
      initial.checkpoint(turn, "Original reply", {}, 1, "complete");
    } finally {
      initial.close();
    }
    const db = new DatabaseSync(file);
    try {
      db.exec("ALTER TABLE conversations DROP COLUMN autoTitleTurn; PRAGMA user_version = 7;");
    } finally {
      db.close();
    }
    const store = new Store(file);
    try {
      const turn = store.beginTurn("ws", "chat", "Follow-up", undefined, model, { autoTitle: true }).id;
      store.checkpoint(turn, "New reply", {}, 1, "complete");
      assert.equal(store.claimAutomaticTitle("ws", "chat", turn), false);
      assert.equal(store.conversations("ws")[0].title, "Historical title");
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
