const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { Store } = require("../dist/store");

test("a page retains its visible count and physical head when another store appends during refresh", t => {
  const directory = mkdtempSync(join(tmpdir(), "prophet-turn-page-"));
  const file = join(directory, "chat.sqlite");
  let reader, writer;
  try {
    // WAL lets the writer commit while the reader still holds its snapshot.
    const setup = new DatabaseSync(file);
    try { setup.exec("PRAGMA journal_mode = WAL"); } finally { setup.close(); }
    reader = new Store(file);
    writer = new Store(file);
    const append = (question, options) => writer.beginTurn("ws", "chat", question, undefined, { label: "Fixture" }, options).id;
    const parent = append("Task");
    writer.checkpoint(parent, "Answer", {}, 1, "complete");
    const review = append("Review", { memorySource: parent });
    writer.checkpoint(review, "Reviewed", {}, 1, "complete");

    let next;
    const readTurns = reader.turns.bind(reader);
    t.mock.method(reader, "turns", (...args) => {
      const visible = readTurns(...args);
      next = append("Next");
      return visible;
    }, { times: 1 });
    const page = reader.turnPage("chat", 1);
    assert.deepEqual(page.turns.map(turn => turn.id), [parent]);
    assert.equal(page.physicalHead, parent); // Background reviews do not advance the edit guard.
    assert.equal(page.count, 1);
    assert.throws(() => reader.rewind("ws", "chat", { id: parent, head: page.physicalHead }), /another window/);

    const fresh = reader.turnPage("chat", 1);
    assert.deepEqual(fresh.turns.map(turn => turn.id), [next]);
    assert.equal(fresh.physicalHead, next);
    assert.equal(fresh.count, 2);
  } finally {
    writer?.close();
    reader?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
