const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

// A minimal DOM for the actual webview renderer. Frame delivery and host IPC are manual.
class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = {};
    this.properties = new Map();
    this.style = { setProperty: (key, value) => this.properties.set(key, value) };
    this.textContent = "";
  }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  sibling(offset) {
    const siblings = this.parentElement?.children;
    return siblings?.[siblings.indexOf(this) + offset] ?? null;
  }
  get previousElementSibling() { return this.sibling(-1); }
  get nextElementSibling() { return this.sibling(1); }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  insertBefore(node, before) {
    node.remove();
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
    node.parentElement = this;
  }
  after(node) { this.parentElement.insertBefore(node, this.nextElementSibling); }
  remove() {
    if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
    this.parentElement = null;
  }
  replaceChildren() { for (const node of [...this.children]) node.remove(); }
  setAttribute(key, value) { this.attributes.set(key, value); }
  getAttribute(key) { return this.attributes.get(key); }
  removeAttribute(key) { this.attributes.delete(key); }
  toggleAttribute(key, active) { if (active) this.setAttribute(key, ""); else this.removeAttribute(key); }
  getBoundingClientRect() { return { top: 0, bottom: 0 }; }
  closest(selector) { return `.${this.className}` === selector ? this : this.parentElement?.closest(selector); }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  click() { for (let node = this; node; node = node.parentElement) node.listeners.click?.({ target: this }); }
  focus() {}
  scrollIntoView() {}
  setPointerCapture(id) { this.capturedPointer = id; }
  hasPointerCapture(id) { return this.capturedPointer === id; }
  releasePointerCapture() { this.capturedPointer = undefined; }
}

function fixture() {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, new Node("div"));
    return nodes.get(id);
  };
  const panel = get("trace-scroller");
  panel.hidden = true;
  const list = get("trace-steps");
  const graph = get("trace-graph");
  panel.append(graph);
  graph.append(list);
  const window = {};
  const frames = [];
  const sent = [];
  const flush = () => { while (frames.length) frames.shift()(); };
  runInNewContext(readFileSync(join(__dirname, "../media/chat-trace.js"), "utf8"), {
    window, document: { createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag) },
    requestAnimationFrame: callback => frames.push(callback),
  });
  const trace = window.createProphetChatTrace(get, (key, params) => key === "chat.trace.riperPhase"
    ? `${params.phase} · ${params.mode}` : key, (type, data) => sent.push({ type, ...data }));
  const update = (ids, activeTurn) => {
    trace.update({ conversation: "chat", activeTurn, turns: ids.map(id => ({ id, status: "complete", modelLabel: "Fixture" })) });
    flush();
  };
  const record = (id, sequence, changes = [], memoryBranches = [], fields = {}, activeReview) => {
    trace.receive({ type: "trace-turn", conversation: "chat", id, activeReview, record: {
      sequence, changes, memoryBranches, status: "complete", question: `Q-${id}`, inputContext: [], requests: [{ round: 1, at: 0, purpose: "reply" }],
      calls: [], activity: [], timeline: [{ kind: "text", text: `A-${id}` }], ...fields,
    } });
    flush();
  };
  return { get, list, sent, flush, update, record, trace };
}

const buttons = list => list.children.map(row => row.firstElementChild);
const labels = list => buttons(list).map(button => button.getAttribute("aria-label"));

test("one chronological list interleaves assembly, user messages, requests and replies regardless of load order", () => {
  const { get, list, sent, flush, update, record } = fixture();
  update(["one", "two"]);
  assert.equal(sent.length, 0);
  get("view-trace").click();
  flush();
  assert.deepEqual(sent.map(message => message.id), ["one", "two"]);
  record("two", 2, [{ sequence: 2, source: "system", content: "Revised", kind: "updated" }]);
  record("one", 1, [{ sequence: 1, source: "system", content: "Initial", kind: "initial" }]);
  const expected = [/session.initial/, /Q-one/, /category.request/, /A-one/, /session.updated/, /Q-two/, /category.request/, /A-two/];
  assert.equal(list.children.length, expected.length);
  labels(list).forEach((label, i) => assert.match(label, expected[i]));
  assert.ok(list.children.every(row => row.tag === "li"));
  assert.equal(new Set(buttons(list).map(button => button.dataset.key)).size, expected.length);
});

test("RIPER splits isolated turns and phase starts without adding navigable steps", () => {
  const { get, list, flush, update, record } = fixture();
  update(["research", "plan"]);
  get("view-trace").click();
  flush();
  record("plan", 2, [], [], { question: "/plan", riperIsolated: true, requests: [
    { round: 1, at: 0, purpose: "reply", inputSystem: "Plan system", riperPhase: "plan", riperStart: true },
    { round: 2, at: 0, purpose: "reply", riperPhase: "plan-review", riperStart: true },
    { round: 3, at: 0, purpose: "reply", riperPhase: "plan-review" },
  ] });
  const command = buttons(list)[0];
  record("research", 1, [], [], { riperIsolated: true });
  const breaks = buttons(list).filter(button => button.parentElement.attributes.has("data-context-boundary"));
  assert.equal(breaks.length, 3);
  assert.equal(breaks[1], command);
  assert.match(command.getAttribute("aria-label"), /\/plan.*trace\.riperTurn/);
  assert.match(labels(list)[4], /Plan system.*phase\.plan.*context\.isolated/);
  assert.match(breaks[2].getAttribute("aria-label"), /phase\.plan-review.*context\.isolated/);
  assert.equal(list.children.length, 9);
});

test("prepending history preserves an expanded event and Previous navigates into the preceding turn", () => {
  const { get, list, flush, update, record } = fixture();
  update(["two"]);
  get("view-trace").click();
  flush();
  record("two", 2);
  const user = buttons(list)[0];
  user.click();
  const panel = get("trace-scroller");
  const detail = panel.lastElementChild;
  update(["one", "two"]);
  record("one", 1);
  assert.equal(buttons(list)[3], user);
  assert.equal(user.getAttribute("aria-expanded"), "true");
  assert.equal(detail.parentElement, panel);
  const previous = detail.firstElementChild.lastElementChild.firstElementChild;
  previous.click();
  const preceding = buttons(list)[2];
  assert.match(preceding.getAttribute("aria-label"), /A-one/);
  assert.equal(preceding.getAttribute("aria-expanded"), "true");
  assert.equal(detail.parentElement, panel);
  assert.equal(detail.firstElementChild.firstElementChild.textContent, "chat.trace.assistant");
});

test("a hidden review invalidates only its parent and its system branch expands to the recorded details", () => {
  const { get, list, sent, flush, update, record, trace } = fixture();
  const ids = ["older", "parent"];
  update(ids);
  get("view-trace").click();
  flush();
  record("older", 1);
  record("parent", 2);
  update(ids, "foreground");
  const invalidate = () => trace.receive({ type: "trace-update", conversation: "chat", turn: "parent" });
  invalidate();
  invalidate();
  flush();
  const branch = { id: "review", modelLabel: "Memory model", request: "Injected instructions", answer: "", status: "running", outcome: "retained" };
  record("parent", 2, [], [branch], {}, "review");
  assert.match(labels(list).at(-1), /status\.running/);
  assert.doesNotMatch(labels(list).at(-1), /memory\.(retained|unchanged)/);
  update(ids);
  assert.match(labels(list).at(-1), /status\.running/);
  get("view-chat").click();
  invalidate(); // Final checkpoint, independent of foreground state.
  update(ids);
  assert.deepEqual(sent.map(message => message.id), [...ids, "parent"]);
  get("view-trace").click();
  flush();
  record("parent", 2, [], [{ ...branch, status: "failed", error: "Write failed", answer: "Review answer" }]);
  assert.deepEqual(sent.map(message => message.id), [...ids, "parent", "parent"]);
  assert.match(labels(list).at(-4), /A-parent/);
  const [request, reply, notice] = buttons(list).slice(-3);
  assert.deepEqual(selectedBlocks(notice), ["Write failed"]);
  assert.match(request.getAttribute("aria-label"), /category.context.*memory.request.*Memory model.*status.failed.*memory.retained.*memory.partial/);
  assert.deepEqual(selectedBlocks(request), [branch.request]);
  assert.match(reply.getAttribute("aria-label"), /category.output.*trace.assistant/);
  assert.deepEqual(selectedBlocks(reply), ["Review answer"]);
  assert.equal(request.getAttribute("aria-expanded"), "false");
});

test("details and separator collapse without a selection and retain the resized split on reopening", () => {
  const { get, list, update, record, flush } = fixture();
  update(["turn"]);
  get("view-trace").click();
  flush();
  record("turn", 1);
  const panel = get("trace-scroller");
  const [graph, separator, detail] = panel.children;
  assert.equal(graph, get("trace-graph"));
  assert.equal(detail.hidden, true);
  assert.equal(separator.hidden, true);
  assert.equal(panel.attributes.has("data-detail-open"), false);

  const output = buttons(list).at(-1);
  const label = output.firstElementChild;
  assert.equal(label.firstElementChild.className, "trace-row-category");
  assert.equal(label.lastElementChild.className, "trace-row-subject");
  output.click();
  assert.equal(detail.hidden, false);
  assert.equal(separator.hidden, false);
  assert.equal(panel.attributes.has("data-detail-open"), true);

  panel.getBoundingClientRect = () => ({ top: 20, height: 409 });
  separator.getBoundingClientRect = () => ({ top: 220, height: 9 });
  separator.listeners.pointerdown({ button: 0, pointerId: 7, clientY: 225, preventDefault() {} });
  assert.equal(separator.capturedPointer, 7);
  separator.listeners.pointermove({ pointerId: 7, clientY: 305 });
  assert.equal(panel.properties.get("--trace-graph-share"), "70fr");
  assert.equal(panel.properties.get("--trace-detail-share"), "30fr");
  separator.listeners.pointerup({ pointerId: 7 });
  assert.equal(separator.capturedPointer, undefined);
  separator.listeners.keydown({ key: "End", preventDefault() {}, stopPropagation() {} });
  assert.equal(separator.getAttribute("aria-valuenow"), "80");
  detail.firstElementChild.lastElementChild.lastElementChild.click();
  assert.equal(detail.hidden, true);
  assert.equal(separator.hidden, true);
  assert.equal(panel.attributes.has("data-detail-open"), false);
  output.click();
  assert.equal(detail.hidden, false);
  assert.equal(panel.properties.get("--trace-graph-share"), "80fr");
});

function selectedBlocks(button) {
  button.click();
  assert.equal(button.getAttribute("aria-expanded"), "true");
  const panel = button.parentElement.parentElement.parentElement.parentElement;
  return panel.lastElementChild.lastElementChild.children.filter(node => node.tag === "pre").map(node => node.textContent);
}

test("review messages remain ordered, independently selectable branch events", () => {
  const { get, list, flush, update, record, trace } = fixture();
  update(["parent"]);
  get("view-trace").click();
  flush();
  const review = { id: "review", request: "Review this", status: "complete", outcome: "retained", answer: "Legacy answer" };
  record("parent", 1, [], [{ ...review, messages: [
    { role: "assistant", content: "", calls: [{ name: "read_file", arguments: "{}" }] },
    { role: "tool", name: "read_file", content: "File contents" },
    { role: "context", content: "Extra context" },
    { role: "assistant", content: "Finished" },
  ] }]);
  const branch = buttons(list).slice(3);
  assert.deepEqual(branch.map(button => button.parentElement.dataset.category), ["context", "tool", "tool", "context", "output"]);
  assert.ok(branch.every(button => button.parentElement.getAttribute("data-lane") === "1"));
  assert.ok(branch[0].parentElement.lastElementChild.children.some(path => path.getAttribute("d") === "M9 0C9 8 23 5 23 13"));
  assert.match(branch[2].getAttribute("aria-label"), /read_file/);
  assert.deepEqual(branch.map(selectedBlocks), [[review.request], ["{}"], ["File contents"], ["Extra context"], ["Finished"]]);
  assert.equal(get("trace-stats").children[2].firstElementChild.textContent, "0");

  trace.receive({ type: "trace-update", conversation: "chat", turn: "parent" });
  flush();
  record("parent", 1, [], [{ ...review, messages: [] }]);
  assert.equal(buttons(list).length, 5);
  assert.deepEqual(selectedBlocks(buttons(list).at(-1)), [review.answer]);
});

test("full reviews replay the main projection once, before legacy evidence and after all parent activity", () => {
  const { get, list, sent, flush, update, record, trace } = fixture();
  update(["parent"]);
  get("view-trace").click();
  flush();
  const run = {
    sequence: 1, question: "Inspect", status: "failed", error: "Stopped",
    changes: [{ source: "system", content: "Rules", kind: "initial" }],
    inputContext: [{ source: "memory", content: "Context" }],
    requests: [{ round: 1, at: 0, purpose: "reply", inputSystem: "System", injected: [{ source: "editor", content: "Editor" }] }],
    calls: [{ round: 1, id: "main", duration: 10, detailed: true, hasPayload: true, status: "complete" },
      { round: 2, id: "old", duration: 20, detailed: true, hasPayload: false, status: "failed", error: "Call failed" }],
    activity: [{ name: "inspect", status: "complete", request: { arguments: '{"path":"a"}' }, output: "Result" }],
    timeline: [{ kind: "reasoning", text: "Think" }, { kind: "text", text: "Reply" }, { kind: "tool", index: 0 }],
  };
  const full = { id: "full", status: "failed", outcome: "retained", record: { ...run,
    calls: run.calls.map(call => ({ ...call, id: `review-${call.id}` })) }, messages: [{ role: "assistant", content: "Ignored" }] };
  record("parent", 1, [], [full, { id: "partial", status: "complete", outcome: "unchanged", request: "Legacy" }], run);
  const all = buttons(list);
  const main = all.filter(button => !button.parentElement.attributes.has("data-memory-branch"));
  const child = all.slice(main.length, -1);
  assert.equal(main.length, 11);
  assert.deepEqual(main, all.slice(0, main.length));
  assert.equal(child.length, main.length);
  assert.equal(new Set(all.map(button => button.dataset.key)).size, all.length);
  assert.match(labels(list).at(-1), /memory.partial/);
  for (let i = 0; i < main.length; i++) {
    if (i === 1) assert.match(child[i].getAttribute("aria-label"), /category.context.*memory.request/);
    else assert.equal(child[i].getAttribute("aria-label"), main[i].getAttribute("aria-label"));
    assert.deepEqual(selectedBlocks(child[i]), selectedBlocks(main[i]));
  }
  assert.deepEqual(selectedBlocks(child[8]), ['{\n  "path": "a"\n}', "Result"]);
  assert.deepEqual(sent.filter(message => message.type === "trace-call").map(message => message.id), ["review-main", "main"]);
  child[5].click();
  trace.receive({ type: "trace-call", conversation: "chat", id: "review-main", record: { payload: { response: "Wire response" } } });
  flush();
  assert.equal(get("trace-scroller").lastElementChild.lastElementChild.lastElementChild.textContent, "Wire response");
  assert.deepEqual(get("trace-stats").children.map(stat => stat.firstElementChild.textContent), ["23", "4", "2"]);
});

test("concurrent subagents keep their task, model, output, and tools tied to the correct run", () => {
  const { get, list, flush, update, record } = fixture();
  update(["turn"]);
  get("view-trace").click();
  flush();
  record("turn", 1, [], [], {
    subagents: [
      { name: "Reviewer", kind: "registered", taskId: "subagent-1", task: "Review A", modelLabel: "Model A", status: "complete" },
      { name: "Reviewer", kind: "registered", taskId: "subagent-2", task: "Review B", modelLabel: "Model B", status: "complete" },
      { name: "Temporary subagent", kind: "temporary", task: "Review C", status: "interrupted" },
    ],
    requests: [
      { round: 1, at: 0, purpose: "reply" },
      { round: 2, at: 1, purpose: "reply", subagentIndex: 0, inputUser: "Review A" },
      { round: 3, at: 2, purpose: "reply", subagentIndex: 1, inputUser: "Review B" },
    ],
    calls: [1, 2, 3].map(round => ({ round, status: "complete", duration: 10 })),
    activity: [{ name: "read_file", status: "complete", output: "File contents" }],
    timeline: [
      { kind: "subagent", index: 0 }, { kind: "subagent", index: 1 },
      { kind: "reasoning", text: "Inspect B", subagent: 1 },
      { kind: "tool", index: 0, subagent: 0 },
      { kind: "text", text: "Findings B", subagent: 1 },
      { kind: "text", text: "Findings A", subagent: 0 },
      { kind: "subagent", index: 2 }, { kind: "subagent-join", indices: [0, 1] }, { kind: "text", text: "Parent answer" },
    ],
  });
  const expected = [/Q-turn/, /category.request/, /category.subagent.*subagent-1.*complete.*Review A/,
    /category.context.*subagent-1.*Review A/, /category.request.*subagent-1.*Model A/,
    /category.subagent.*subagent-2.*complete.*Review B/, /category.context.*subagent-2.*Review B/,
    /category.request.*subagent-2.*Model B/, /reasoning.*subagent-2.*Inspect B/, /read_file.*subagent-1/,
    /Reviewer.*subagent-2.*Findings B/, /Reviewer.*subagent-1.*Findings A/,
    /subagent.temporary.*interrupted.*Review C/, /subagent.join.*subagent-1.*subagent-2/, /trace.assistant.*Parent answer/];
  assert.equal(list.children.length, expected.length);
  labels(list).forEach((label, index) => assert.match(label, expected[index]));
  const lane = index => list.children[index].getAttribute("data-lane");
  const edges = index => list.children[index].lastElementChild.children.filter(node => node.tag === "path").map(path => path.getAttribute("d"));
  assert.deepEqual([lane(2), lane(5), lane(9), lane(12), lane(13)], ["1", "2", "1", "3", "0"]);
  assert.ok(edges(2).includes("M9 0C9 8 23 5 23 13"), "the first run forks from the main lane");
  assert.ok(edges(9).includes("M37 0V26"), "the second branch stays connected through the first branch's tool row");
  assert.deepEqual(edges(13).filter(path => path.includes("C")).sort(), ["M23 0C23 8 9 5 9 13", "M37 0C37 8 9 5 9 13"]);
  assert.deepEqual(selectedBlocks(buttons(list)[2]), ["Review A"]);
  assert.deepEqual(selectedBlocks(buttons(list)[9]), ["File contents"]);
  assert.deepEqual(selectedBlocks(buttons(list)[10]), ["Findings B"]);
  assert.deepEqual(get("trace-stats").children.slice(1).map(stat => stat.firstElementChild.textContent), ["3", "1"]);
});
