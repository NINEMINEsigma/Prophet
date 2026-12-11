const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const markdownit = require("markdown-it");

class TestElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.open = false;
  }

  get firstElementChild() { return this.children[0] ?? null; }
  get nextElementSibling() {
    const siblings = this.parent?.children;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }

  insertBefore(node, next) {
    node.remove();
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
    node.parent = this;
  }

  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }

  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }

  setAttribute() {}
  addEventListener() {}
}

function timelineRenderer() {
  const stub = new TestElement();
  const source = readFileSync(join(__dirname, "../media/chat.js"), "utf8");
  // Exercise the same private renderer as the webview without starting VS Code.
  const { renderTimeline } = runInNewContext(source.replace(/\}\)\(\);\s*$/, "return { renderTimeline };\n})();"), {
    document: { createElement: tag => new TestElement(tag), getElementById: () => stub, querySelector: () => stub, addEventListener() {} },
    window: {
      markdownit,
      ProphetI18n: { t: (key, params) => params ? `${key}:${params.count}` : key },
      addEventListener() {},
    },
    acquireVsCodeApi: () => ({ getState() {}, postMessage() {} }),
  });
  return renderTimeline;
}

const activity = [
  { name: "list_files", title: "src", status: "complete" },
  { name: "read_file", title: "src/chat.ts", status: "complete" },
];
const timeline = [
  { kind: "reasoning", text: "Planning" },
  { kind: "tool", index: 0 },
  { kind: "text", text: "Progress update" },
  { kind: "tool", index: 1 },
  { kind: "reasoning", text: "Final check" },
  { kind: "text", text: "Final answer" },
];

test("the final reply folds earlier activity in order and preserves expanded tool cards", () => {
  const renderTimeline = timelineRenderer();
  const list = { node: new TestElement("div"), entries: [] };
  renderTimeline(list, timeline, activity, true, "running");
  assert.equal(list.chain, undefined);
  const entries = list.node.children.slice();
  const tool = entries[1].firstElementChild;
  tool.open = true;

  renderTimeline(list, timeline, activity, false, "complete");
  const { node, body, count } = list.chain;
  assert.equal(node.tag, "details");
  assert.equal(node.firstElementChild.tag, "summary");
  assert.equal(node.open, false);
  assert.equal(count.textContent, "chat.tool.chain.count:2");
  assert.deepEqual(body.children, entries.slice(0, 4));
  assert.deepEqual(list.node.children, [node, ...entries.slice(4)]);
  assert.equal(tool.open, true);
  assert.equal(entries[5].innerHTML, "<p>Final answer</p>\n");

  node.open = true;
  renderTimeline(list, timeline, activity, false, "complete");
  assert.equal(list.chain.node, node);
  assert.equal(node.open, true);
});

for (const status of ["cancelled", "interrupted", "running"]) {
  test(`inactive turns marked ${status} fold tool activity without a final reply`, () => {
    const renderTimeline = timelineRenderer();
    const list = { node: new TestElement("div"), entries: [] };
    const parts = timeline.slice(0, 4);
    renderTimeline(list, parts, activity, true, "running");
    assert.equal(list.chain, undefined);
    const entries = list.node.children.slice();

    renderTimeline(list, parts, activity, false, status);
    const { node, body, count } = list.chain;
    assert.equal(node.open, false);
    assert.equal(count.textContent, "chat.tool.chain.count:2");
    assert.deepEqual(list.node.children, [node]);
    assert.deepEqual(body.children, entries);
  });
}

test("an interrupted turn keeps partial output after the last tool visible", () => {
  const renderTimeline = timelineRenderer();
  const list = { node: new TestElement("div"), entries: [] };
  const parts = [...timeline.slice(0, 5), { kind: "text", text: "Partial reply" }];
  renderTimeline(list, parts, activity, false, "interrupted");
  const [chain, reasoning, reply] = list.node.children;
  assert.equal(chain, list.chain.node);
  assert.equal(reasoning, list.entries[4].node);
  assert.equal(reply.innerHTML, "<p>Partial reply</p>\n");
});

test("subagent output stays in the trace without splitting main-chat Markdown", () => {
  const renderTimeline = timelineRenderer();
  const list = { node: new TestElement("div"), entries: [] };
  renderTimeline(list, [
    { kind: "text", text: "A **main" },
    { kind: "subagent", index: 0 },
    { kind: "reasoning", text: "Private to the trace", subagent: 0 },
    { kind: "text", text: "Subagent output", subagent: 0 },
    { kind: "text", text: " reply**." },
  ], [], false, "complete");
  assert.equal(list.node.children.length, 1);
  assert.equal(list.node.firstElementChild.innerHTML, "<p>A <strong>main reply</strong>.</p>\n");
});

test("failed turns, tool-free replies and completed tool-only replies remain unfolded", () => {
  const renderTimeline = timelineRenderer();
  for (const [parts, status] of [
    [timeline, "failed"], [timeline.slice(4), "cancelled"], [timeline.slice(4), "interrupted"],
    [timeline.slice(4), "complete"], [timeline.slice(0, 5), "complete"],
  ]) {
    const list = { node: new TestElement("div"), entries: [] };
    renderTimeline(list, parts, activity, false, status);
    assert.equal(list.chain, undefined);
    assert.equal(list.node.children.length, parts.length);
  }
});
