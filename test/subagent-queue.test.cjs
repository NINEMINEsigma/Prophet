const assert = require("node:assert/strict");
const { test } = require("node:test");
const { SubagentQueue, isSubagentConcurrency } = require("../dist/agent/subagent-queue");

test("a shared concurrency limit queues additional turns in submission order", async () => {
  const queue = new SubagentQueue(() => 1);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [];
  const run = (name, result) => queue.run(new AbortController().signal, async () => {
    started.push(name);
    return result;
  });
  const one = run("first", first.promise);
  const two = run("second", second.promise);
  const three = run("third", 3);
  assert.deepEqual(started, ["first"]);
  first.resolve(1);
  assert.equal(await one, 1);
  assert.deepEqual(started, ["first", "second"]);
  second.resolve(2);
  assert.equal(await two, 2);
  assert.equal(await three, 3);
  assert.deepEqual(started, ["first", "second", "third"]);
});

test("aborting a queued turn prevents its subagent from starting", async () => {
  const queue = new SubagentQueue(() => 1);
  const hold = Promise.withResolvers();
  const running = queue.run(new AbortController().signal, () => hold.promise);
  const turn = new AbortController();
  let started = false;
  const cancelled = queue.run(turn.signal, async () => { started = true; });
  turn.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  hold.resolve();
  await running;
  assert.equal(started, false);
  assert.equal(await queue.run(new AbortController().signal, async () => "next"), "next");
});

test("changing the limit to unlimited drains the queue without interrupting active work", async () => {
  let limit = 1;
  const queue = new SubagentQueue(() => limit);
  const signal = new AbortController().signal;
  const hold = Promise.withResolvers();
  const running = queue.run(signal, () => hold.promise);
  const queued = queue.run(signal, async () => "started");
  limit = 0;
  queue.drain();
  assert.equal(await queued, "started");
  hold.resolve("finished");
  assert.equal(await running, "finished");
  for (const invalid of [-1, 1.5, Infinity, NaN, "4"]) assert.equal(isSubagentConcurrency(invalid), false);
});
