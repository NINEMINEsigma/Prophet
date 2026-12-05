import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { Annotation, Compartment, EditorState, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import { Decoration, EditorView, keymap, WidgetType } from "@codemirror/view";
import { basicSetup } from "codemirror";
import i18n from "../../media/i18n.js";

const vscode = acquireVsCodeApi();
const t = (key, params) => i18n.t(key, params);
i18n.setLanguage(document.documentElement.dataset.prophetLang);
i18n.apply(document);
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
let viewportFrame;
let lastViewport;
let revealedChange;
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
    title.textContent = block.conflict ? t("review.conflict") : data.created ? t("review.newFile")
      : t("review.changeOf", { index: index + 1, total: data.blocks.length });
    toolbar.append(title, reviewButton("✓", t("review.keepChange"), () => decision(false, index, data.revision)),
      reviewButton("×", block.conflict ? t("review.undoConflict") : t("review.undoChange"),
        () => decision(true, index, data.revision), block.conflict));
    group.append(toolbar);
    if (block.deletedLines.length) {
      const removed = document.createElement("div");
      removed.className = "removed-lines";
      removed.setAttribute("aria-label", t("review.deletedLines"));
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
  scheduleViewport();
  if (update.docChanged && !update.transactions.some(transaction => transaction.annotation(remote))) {
    queued = queued ? queued.compose(update.changes) : update.changes;
    flush();
  }
  if (update.selectionSet && view) {
    revealedChange = undefined;
    postSelection();
  }
}

function scheduleViewport() {
  if (viewportFrame) return;
  viewportFrame = requestAnimationFrame(() => {
    viewportFrame = undefined;
    if (!view || !current || inFlight || queued) return;
    const bounds = view.scrollDOM.getBoundingClientRect();
    let text = "";
    let truncated = false;
    for (const line of view.contentDOM.querySelectorAll(".cm-line, .removed-line")) {
      const rect = line.getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
      const value = (text ? "\n" : "") + (line.textContent ?? "");
      const remaining = 8000 - text.length;
      text += value.slice(0, remaining);
      if (value.length > remaining) { truncated = true; break; }
    }
    const snapshot = { version: current.version, text, truncated };
    const signature = JSON.stringify(snapshot);
    if (signature !== lastViewport) send("viewport", snapshot);
    lastViewport = signature;
  });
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
    announce(t("review.draftChanged"));
  }
  const prior = current;
  current = data;
  revealedChange = undefined;
  confirmed = text;
  const visible = queued ? queued.apply(text) : text;
  let highlights = changeDecorations(data, text);
  if (queued) highlights = highlights.map(queued);
  if (!view) {
    view = new EditorView({ parent: get("editor"), state: EditorState.create({ doc: visible, extensions: [
      keymap.of([
        { key: "Mod-s", run: () => { afterEdits("save"); return true; } },
        { key: "Alt-ArrowUp", run: () => { navigate(false); return true; } },
        { key: "Alt-ArrowDown", run: () => { navigate(true); return true; } },
      ]),
      basicSetup, decorations, settings.of(editorSettings(data)), EditorView.updateListener.of(editorUpdated),
      EditorView.cspNonce.of(document.querySelector("meta[name=prophet-style-nonce]").content),
      EditorView.contentAttributes.of({ "aria-label": t("review.editor.label"), spellcheck: "false" }),
    ] }) });
    view.scrollDOM.addEventListener("scroll", scheduleViewport, { passive: true });
  }
  const effects = [draw.of(highlights)];
  if (prior && (prior.languageId !== data.languageId || prior.tabSize !== data.tabSize || prior.writable !== data.writable)) {
    effects.push(settings.reconfigure(editorSettings(data)));
  }
  const changes = visible.eq(view.state.doc) ? undefined : replaceDocument(view.state.doc.toString(), visible.toString());
  view.dispatch({ changes, effects, annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
  get("filename").textContent = data.name;
  get("summary").textContent = data.blocks.length ? t("review.summary.pending", { count: data.blocks.length }) : t("review.summary.none");
  for (const id of ["previous", "next", "keep", "native-diff"]) get(id).disabled = !data.blocks.length;
  get("undo").disabled = !data.blocks.length || data.blocks.some(block => block.conflict);
  if (!prior && data.blocks.length) {
    const first = changeTargets()[0];
    if (first) revealChange(first);
  }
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

function changeTargets() {
  const targets = [];
  view.state.field(decorations).between(0, view.state.doc.length, (position, _end, { spec }) => {
    if (spec.widget instanceof ChangeWidget) targets.push({ index: spec.widget.index, position });
  });
  return targets.sort((left, right) => left.index - right.index);
}

function revealChange({ index, position }) {
  const document = view.state.doc;
  view.dispatch({ selection: { anchor: position } });
  revealedChange = index;
  view.requestMeasure({
    key: revealChange,
    read(editor) {
      if (revealedChange !== index || editor.state.doc !== document) return;
      const line = editor.lineBlockAt(position);
      const parts = Array.isArray(line.type) ? line.type : [line];
      const widget = parts.find(part => part.widget instanceof ChangeWidget && part.widget.index === index);
      const top = widget?.top ?? line.top;
      return (top + editor.documentPadding.top) / editor.scaleY;
    },
    write(top, editor) {
      if (top !== undefined) editor.scrollDOM.scrollTop = top;
    },
  });
}

function navigate(forward) {
  if (!view) return;
  const targets = changeTargets();
  if (!targets.length) return;
  const selected = targets.findIndex(target => target.index === revealedChange);
  if (selected !== -1) {
    const step = forward ? 1 : -1;
    revealChange(targets[(selected + step + targets.length) % targets.length]);
    return;
  }
  const head = view.state.selection.main.head;
  revealChange(forward ? targets.find(target => target.position > head) ?? targets[0]
    : targets.findLast(target => target.position < head) ?? targets.at(-1));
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
      announce(data.failure ? t("review.draftFailed", { failure: data.failure }) : t("review.draftChanged"));
    }
    showState(data.state, accepted);
    if (deferred && deferred.version > current.version) showState(deferred);
    deferred = undefined;
    flush();
  } else if (data.type === "notice") announce(data.text);
  else if (data.type === "reveal" && view) reveal(data.line);
  else if (data.type === "language") relabel(data.language);
});

function relabel(language) {
  i18n.setLanguage(language);
  document.documentElement.dataset.prophetLang = i18n.language;
  document.documentElement.lang = i18n.language === "en" ? "en" : "zh-CN";
  i18n.apply(document);
  if (!view || !current) return;
  get("summary").textContent = current.blocks.length
    ? t("review.summary.pending", { count: current.blocks.length }) : t("review.summary.none");
  let highlights = changeDecorations(current, confirmed);
  if (queued) highlights = highlights.map(queued);
  view.dispatch({ effects: draw.of(highlights), annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
}

get("previous").addEventListener("click", () => navigate(false));
get("next").addEventListener("click", () => navigate(true));
get("keep").addEventListener("click", () => decision(false));
get("undo").addEventListener("click", () => decision(true));
get("source").addEventListener("click", () => afterEdits("open-text-editor"));
get("native-diff").addEventListener("click", () => afterEdits("open-diff"));
get("copy-draft").addEventListener("click", () => send("copy-draft", { text: draft }));
send("ready");
