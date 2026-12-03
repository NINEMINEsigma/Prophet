const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createdFile, originalText, recordChanges, resolveChanges, textChanges } = require("../dist/review-state.js");

const initial = text => ({ text, changes: [] });
const edit = (state, text, agent = true) => recordChanges(state, textChanges(state.text, text), agent);
const baseline = state => originalText(state.text, state.changes);

test("one tool call records separate hunks and keeping one still allows undoing the other", () => {
  const before = "a = 1\r\n\r\nkeep this context\r\n\r\nb = 2\r\n";
  const applied = edit(initial(before), "a = 100\r\n\r\nkeep this context\r\n\r\nb = 200\r\n");
  assert.equal(applied.changes.length, 2);
  assert.equal(baseline(applied), before);
  const kept = resolveChanges(applied, new Set([applied.changes[0]]), false);
  assert.equal(kept.text, applied.text);
  assert.equal(baseline(kept), before.replace("a = 1", "a = 100"));
  const undone = resolveChanges(kept, new Set(kept.changes), true);
  assert.equal(undone.text, baseline(kept));
  assert.deepEqual(undone.changes, []);
});

test("later agent edits compose while intervening user edits keep their own content", () => {
  let state = edit(initial("a\ncolor=red\nb\n"), "a\ncolor=green\nb\n");
  state = edit(state, "user header\na\ncolor=green\nb\n", false);
  state = edit(state, "user header\na\ncolor=green-blue\nb\n");
  assert.equal(baseline(state), "user header\na\ncolor=red\nb\n");
  assert.ok(state.changes.every(change => !change.conflict));
  const undone = resolveChanges(state, new Set(state.changes), true);
  assert.equal(undone.text, "user header\na\ncolor=red\nb\n");
});

test("manual edits conflict only with overlapping changes and new files remember manual edits", () => {
  let state = edit(initial("a=1\nunchanged\nb=2\n"), "a=100\nunchanged\nb=200\n");
  state = edit(state, "a=150\nunchanged\nb=200\n", false);
  assert.deepEqual(state.changes.map(change => Boolean(change.conflict)), [true, false]);
  assert.equal(resolveChanges(state, new Set([state.changes[1]]), true).text, "a=150\nunchanged\nb=2\n");

  let created = createdFile("");
  created = edit(created, "agent content\n");
  assert.equal(baseline(created), "");
  assert.equal(created.creationConflict, undefined);
  created = edit(created, "agent content\nmanual content\n", false);
  assert.equal(created.creationConflict, true);
  assert.equal(edit(created, "agent content\n").creationConflict, true);
});

test("line deletions and emoji can be undone without splitting CRLF or surrogate pairs", () => {
  const before = "emoji: 🌱\r\nremove this line\r\nlast line";
  const after = "emoji: 🌲\r\nlast line";
  const state = edit(initial(before), after);
  assert.equal(state.text, after);
  assert.equal(baseline(state), before);
  const emojiOnly = textChanges("🌱", "🌲");
  assert.deepEqual(emojiOnly, [{ start: 0, end: 2, text: "🌲" }]);
});
