import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { Annotation, Compartment, EditorState, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import { Decoration, EditorView, keymap, WidgetType } from "@codemirror/view";
import { basicSetup } from "codemirror";

const vscode = acquireVsCodeApi();
const get = id => document.getElementById(id);
const send = (type, fields) => vscode.postMessage({ type, ...fields });
const remote = Annotation.define();
const draw = StateEffect.define();
const settings = new Compartment();
const decorations = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    return transaction.effects.find(effect => effect.is(draw))?.value ?? value.map(transaction.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

let view;
let current;
let confirmed;
let queued;
let inFlight;
let deferred;
let followUp;
let draft;
let lastSelection;
let request = 0;

function announce(text) {
  get("notice").textContent = text;
  get("copy-draft").hidden = draft === undefined;
  get("status").hidden = !text && draft === undefined;
}

function reviewButton(symbol, label, action, disabled = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = symbol;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.disabled = disabled;
  button.addEventListener("click", action);
  return button;
}

class ChangeWidget extends WidgetType {
  constructor(data, block, index) {
    super();
    this.data = data;
    this.block = block;
    this.index = index;
  }

  eq(other) {
    return this.data.revision === other.data.revision && this.index === other.index;
  }

  toDOM() {
    const { data, block, index } = this;
    const group = document.createElement("div");
    group.className = "change-block";
    group.contentEditable = "false";
    const toolbar = document.createElement("div");
    toolbar.className = "change-toolbar";
    const title = document.createElement("span");
    title.textContent = block.conflict ? "Overlapping edits" : data.created ? "New file" : `Change ${index + 1} of ${data.blocks.length}`;
    toolbar.append(title, reviewButton("✓", "Keep change", () => decision(false, index, data.revision)),
      reviewButton("×", block.conflict ? "Overlapping edits prevent automatic undo" : "Undo change",
        () => decision(true, index, data.revision), block.conflict));
    group.append(toolbar);
    if (block.deletedLines.length) {
      const removed = document.createElement("div");
      removed.className = "removed-lines";
      removed.setAttribute("aria-label", "Deleted lines");
      block.deletedLines.forEach((text, offset) => {
        const line = document.createElement("div");
        line.className = "removed-line";
        const number = document.createElement("span");
        number.textContent = `− ${block.before.start + offset + 1}`;
        const code = document.createElement("code");
        code.textContent = text || "\u00a0";
        line.append(number, code);
        removed.append(line);
      });
      group.append(removed);
    }
    return group;
  }
}

function changeDecorations(data, text) {
  const ranges = [];
  for (const [index, block] of data.blocks.entries()) {
    const line = block.after.start + 1;
    const atEnd = line > text.lines;
    const anchor = atEnd ? text.length : text.line(line).from;
    ranges.push(Decoration.widget({ widget: new ChangeWidget(data, block, index), block: true, side: atEnd ? 1 : -1 }).range(anchor));
    for (let added = line; added <= block.after.end && added <= text.lines; added++) {
      ranges.push(Decoration.line({ class: "review-added" }).range(text.line(added).from));
    }
  }
  return Decoration.set(ranges, true);
}

function editorSettings(data) {
  const languages = { javascript: () => javascript(), javascriptreact: () => javascript({ jsx: true }),
    typescript: () => javascript({ typescript: true }), typescriptreact: () => javascript({ jsx: true, typescript: true }),
    python, json, jsonc: json };
  const syntax = Object.hasOwn(languages, data.languageId) ? languages[data.languageId]() : [];
  return [EditorState.readOnly.of(!data.writable), EditorView.editable.of(data.writable),
    EditorState.tabSize.of(Number.isInteger(data.tabSize) && data.tabSize > 0 ? data.tabSize : 4), syntax];
}

function location(text, offset) {
  const line = text.lineAt(offset);
  return [line.number - 1, offset - line.from];
}

function postSelection() {
  if (inFlight || queued) return;
  const { anchor, head } = view.state.selection.main;
  const version = current.version;
  const signature = `${version}:${anchor}:${head}`;
  if (signature === lastSelection) return;
  lastSelection = signature;
  send("selection", { version, anchor: location(confirmed, anchor), head: location(confirmed, head) });
}

function editorUpdated(update) {
  if (update.docChanged && !update.transactions.some(transaction => transaction.annotation(remote))) {
    queued = queued ? queued.compose(update.changes) : update.changes;
    flush();
  }
  if (update.selectionSet && view) postSelection();
}

function replaceDocument(oldText, newText) {
  let from = 0;
  let to = oldText.length;
  let end = newText.length;
  while (from < to && from < end && oldText[from] === newText[from]) from++;
  while (to > from && end > from && oldText[to - 1] === newText[end - 1]) { to--; end--; }
  return { from, to, insert: newText.slice(from, end) };
}

function showState(data, keepQueue = false) {
  if (current && data.version < current.version) return;
  const text = Text.of(data.text.split("\n"));
  if (!keepQueue && queued && !text.eq(confirmed)) {
    draft = view.state.doc.toString();
    queued = undefined;
    followUp = undefined;
    announce("The file changed while you were editing. You can copy your unsynced draft.");
  }
  const prior = current;
  current = data;
  confirmed = text;
  const visible = queued ? queued.apply(text) : text;
  let highlights = changeDecorations(data, text);
  if (queued) highlights = highlights.map(queued);
  if (!view) {
    view = new EditorView({ parent: get("editor"), state: EditorState.create({ doc: visible, extensions: [
      keymap.of([{ key: "Mod-s", run: () => { afterEdits("save"); return true; } }]),
      basicSetup, decorations, settings.of(editorSettings(data)), EditorView.updateListener.of(editorUpdated),
      EditorView.cspNonce.of(document.querySelector("meta[name=prophet-style-nonce]").content),
      EditorView.contentAttributes.of({ "aria-label": "File contents", spellcheck: "false" }),
    ] }) });
  }
  const effects = [draw.of(highlights)];
  if (prior && (prior.languageId !== data.languageId || prior.tabSize !== data.tabSize || prior.writable !== data.writable)) {
    effects.push(settings.reconfigure(editorSettings(data)));
  }
  const changes = visible.eq(view.state.doc) ? undefined : replaceDocument(view.state.doc.toString(), visible.toString());
  view.dispatch({ changes, effects, annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
  get("filename").textContent = data.name;
  get("summary").textContent = data.blocks.length ? `${data.blocks.length} pending` : "No pending changes";
  for (const id of ["previous", "next", "keep", "native-diff"]) get(id).disabled = !data.blocks.length;
  get("undo").disabled = !data.blocks.length || data.blocks.some(block => block.conflict);
  if (!prior && data.blocks.length) reveal(data.blocks[0].after.start);
  postSelection();
}

function flush() {
  if (!view || inFlight) return;
  if (queued && !queued.empty) {
    const changes = [];
    queued.iterChanges((from, to, _fromNew, _toNew, inserted) => {
      changes.push({ from: location(confirmed, from), to: location(confirmed, to), text: inserted.toString() });
    });
    inFlight = { request: ++request, result: queued.apply(confirmed) };
    queued = undefined;
    send("edit", { request, version: current.version, changes });
  } else {
    queued = undefined;
    postSelection();
    if (followUp) {
      const { type, fields } = followUp;
      followUp = undefined;
      send(type, { version: current.version, ...fields });
    }
  }
}

function afterEdits(type, fields) {
  followUp = { type, fields };
  flush();
}

function decision(undo, index, revision = current?.revision) {
  if (revision !== undefined) afterEdits("review", { undo, index, revision });
}

function reveal(line) {
  const target = view.state.doc.line(Math.max(1, Math.min(line + 1, view.state.doc.lines)));
  view.dispatch({ selection: { anchor: target.from }, effects: EditorView.scrollIntoView(target.from, { y: "center" }) });
}

function navigate(forward) {
  const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
  const blocks = current.blocks;
  const block = forward ? blocks.find(item => item.after.start > line) ?? blocks[0]
    : blocks.findLast(item => item.after.start < line) ?? blocks.at(-1);
  if (block) reveal(block.after.start);
}

window.addEventListener("message", ({ data }) => {
  if (data.type === "state") {
    if (inFlight) deferred = data;
    else showState(data);
  } else if (data.type === "edit-result" && data.request === inFlight?.request) {
    const accepted = !data.failure && data.state.text === inFlight.result.toString();
    inFlight = undefined;
    if (!accepted) {
      draft = view.state.doc.toString();
      queued = undefined;
      followUp = undefined;
      announce(`${data.failure ?? "The file changed while you were editing."} You can copy your unsynced draft.`);
    }
    showState(data.state, accepted);
    if (deferred && deferred.version > current.version) showState(deferred);
    deferred = undefined;
    flush();
  } else if (data.type === "notice") announce(data.text);
  else if (data.type === "reveal" && view) reveal(data.line);
});

get("previous").addEventListener("click", () => navigate(false));
get("next").addEventListener("click", () => navigate(true));
get("keep").addEventListener("click", () => decision(false));
get("undo").addEventListener("click", () => decision(true));
get("source").addEventListener("click", () => afterEdits("open-text-editor"));
get("native-diff").addEventListener("click", () => afterEdits("open-diff"));
get("copy-draft").addEventListener("click", () => send("copy-draft", { text: draft }));
send("ready");
