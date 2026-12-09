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
  panel.append(list);
  const window = {};
  const frames = [];
  const sent = [];
  const flush = () => { while (frames.length) frames.shift()(); };
  runInNewContext(readFileSync(join(__dirname, "../media/chat-trace.js"), "utf8"), {
    window, document: { createElement: tag => new Node(tag) }, requestAnimationFrame: callback => frames.push(callback),
  });
  const trace = window.createProphetChatTrace(get, key => key, (type, data) => sent.push({ type, ...data }));
  const update = ids => {
    trace.update({ conversation: "chat", turns: ids.map(id => ({ id, status: "complete", modelLabel: "Fixture" })) });
    flush();
  };
  const record = (id, sequence, changes = []) => {
    trace.receive({ type: "trace-turn", conversation: "chat", id, record: {
      sequence, changes, status: "complete", question: `Q-${id}`, inputContext: [], requests: [{ round: 1, at: 0, purpose: "reply" }],
      calls: [], activity: [], timeline: [{ kind: "text", text: `A-${id}` }],
    } });
    flush();
  };
  return { get, list, sent, flush, update, record };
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

test("prepending history preserves an expanded event and Previous navigates into the preceding turn", () => {
  const { get, list, flush, update, record } = fixture();
  update(["two"]);
  get("view-trace").click();
  flush();
  record("two", 2);
  const user = buttons(list)[0];
  user.click();
  const detail = user.parentElement.lastElementChild;
  update(["one", "two"]);
  record("one", 1);
  assert.equal(buttons(list)[3], user);
  assert.equal(user.getAttribute("aria-expanded"), "true");
  assert.equal(detail.parentElement, user.parentElement);
  const previous = detail.firstElementChild.lastElementChild.firstElementChild;
  previous.click();
  const preceding = buttons(list)[2];
  assert.match(preceding.getAttribute("aria-label"), /A-one/);
  assert.equal(preceding.getAttribute("aria-expanded"), "true");
  assert.equal(detail.parentElement, preceding.parentElement);
});
