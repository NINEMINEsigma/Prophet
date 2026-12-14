import { basename } from "node:path";
import * as vscode from "vscode";
import { canReviewExternal, checkExternal, inFolder } from "./agent/tools";
import { t } from "./i18n";
import { reviewDiff } from "./review-diff";
import { ReviewEditor } from "./review-editor";
import { createdFile, originalText, recordChanges, resolveChanges, textChanges, type PendingChange, type ReviewState } from "./review-state";

const scheme = "prophet-review";
const storageKey = "prophet.pendingChanges";
type Entry = { uri: vscode.Uri; state: ReviewState; revision: number };
export type PendingFileTarget = { id: string; revision: number };
type ObservedChange = { version: number; text: string; changes: readonly vscode.TextDocumentContentChangeEvent[] };
type LineChange = {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
};

function key(uri: vscode.Uri) {
  return process.platform === "win32" && uri.scheme === "file" ? uri.toString().toLowerCase() : uri.toString();
}

function reviewable(uri: vscode.Uri) {
  return vscode.workspace.isTrusted && (vscode.workspace.getWorkspaceFolder(uri) || canReviewExternal(uri));
}

// Entries survive restarts and renames. Recheck the current filesystem before opening or undoing.
async function checkReviewPath(uri: vscode.Uri) {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (folder) await inFolder(folder, uri);
  else await checkExternal(uri);
}

function snapshot(uri: vscode.Uri) {
  return uri.with({ scheme, authority: "", query: uri.toString(), fragment: "" });
}

function conflicted(state: ReviewState) {
  return state.creationConflict || state.changes.some(change => change.conflict);
}

function lineSpan(document: vscode.TextDocument, change: PendingChange) {
  return {
    start: document.positionAt(change.start).line,
    end: document.positionAt(change.start + Math.max(0, change.after.length - 1)).line,
  };
}

function matchesLines(first: number, last: number, start: number, end: number, empty: boolean) {
  // Quick Diff uses 1-based lines, with an end of zero anchoring a missing side between lines.
  if (end === 0) return empty && (first === start - 1 || first === start);
  return first <= end - 1 && last >= start - 1;
}

function reconcile(state: ReviewState, text: string, events: readonly vscode.TextDocumentContentChangeEvent[] = []) {
  if (state.text === text) return state;
  if (events.length) {
    const edits = [...events].sort((a, b) => a.rangeOffset - b.rangeOffset).flatMap(event =>
      textChanges(state.text.slice(event.rangeOffset, event.rangeOffset + event.rangeLength), event.text, event.rangeOffset));
    const next = recordChanges(state, edits, false);
    if (next.text === text) return next;
  }
  return recordChanges(state, textChanges(state.text, text), false);
}

export class ChangeReview implements vscode.Disposable {
  private readonly entries = new Map<string, Entry>();
  private readonly mutations = new Map<string, ObservedChange[]>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  private readonly lensesChanged = new vscode.EventEmitter<void>();
  private readonly pendingChanged = new vscode.EventEmitter<void>();
  readonly onDidChangePending = this.pendingChanged.event;
  private readonly diffs = new WeakMap<ReviewState, ReturnType<typeof reviewDiff>>();
  private readonly editor: ReviewEditor;
  private readonly source = vscode.scm.createSourceControl(scheme, "Prophet Review");
  private readonly pending = this.source.createResourceGroup("pending", "Pending Changes");
  private readonly subscriptions: vscode.Disposable[];
  private revision = 0;

  constructor(private readonly storage: vscode.Memento, extensionUri: vscode.Uri) {
    this.editor = new ReviewEditor(extensionUri, document => {
      const entry = this.entry(document.uri);
      if (entry && entry.state.text === document.getText()) {
        return { revision: entry.revision, blocks: this.diff(entry.state).blocks, created: entry.state.created };
      }
    }, (uri, revision, undo, index) => {
      const entry = this.entry(uri);
      if (!entry || entry.revision !== revision) throw new Error(t("review.error.moved"));
      if (index === undefined) return this.reviewRevision(uri, revision, undo);
      const block = this.diff(entry.state).blocks[index];
      if (!block) throw new Error(t("review.error.unavailable"));
      return this.reviewRevision(uri, revision, undo, block.indices);
    }, uri => this.openDiff(uri));
    for (const { uri, state } of storage.get<{ uri: string; state: ReviewState }[]>(storageKey, [])) {
      const resource = vscode.Uri.parse(uri);
      this.entries.set(key(resource), { uri: resource, state, revision: ++this.revision });
    }
    this.source.inputBox.visible = false;
    this.pending.hideWhenEmpty = true;
    this.source.quickDiffProvider = {
      provideOriginalResource: uri => this.entry(uri) ? snapshot(uri) : undefined,
    };
    this.subscriptions = [
      this.changed, this.lensesChanged, this.pendingChanged, this.editor, this.source,
      vscode.workspace.registerTextDocumentContentProvider(scheme, {
        onDidChange: this.changed.event,
        provideTextDocumentContent: uri => {
          const file = vscode.Uri.parse(uri.query);
          const entry = this.entry(file);
          return entry ? originalText(entry.state.text, entry.state.changes)
            : vscode.workspace.textDocuments.find(document => key(document.uri) === key(file))?.getText() ?? "";
        },
      }),
      vscode.languages.registerCodeLensProvider([{ scheme: "file" }, { scheme: "vscode-remote" }], {
        onDidChangeCodeLenses: this.lensesChanged.event,
        provideCodeLenses: document => this.codeLenses(document),
      }),
      vscode.workspace.onDidOpenTextDocument(document => this.sync(document)),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (!event.contentChanges.length) return;
        const { uri, version } = event.document;
        const queued = this.mutations.get(key(uri));
        if (queued) queued.push({ version, text: event.document.getText(), changes: event.contentChanges });
        else this.sync(event.document, event.contentChanges);
      }),
      vscode.workspace.onDidDeleteFiles(event => event.files.forEach(uri => {
        if (!this.entries.has(key(uri))) return;
        this.update(uri);
        this.editor.close(uri);
      })),
      vscode.workspace.onDidRenameFiles(event => event.files.forEach(({ oldUri, newUri }) => {
        const entry = this.entries.get(key(oldUri));
        if (!entry) return;
        this.update(oldUri);
        if (!reviewable(newUri)) return;
        const { state } = entry;
        this.update(newUri, state.created ? createdFile(state.text, true) : state);
      })),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.publish()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.publish()),
      this.command("prophet.reviewChanges", () => this.pickFile()),
      this.command("prophet.review.open", (uri: vscode.Uri) => this.openPending(uri)),
      this.command("prophet.review.keepBlock", (uri: vscode.Uri, changes: LineChange[], index: number) => this.reviewBlock(uri, changes?.[index], false)),
      this.command("prophet.review.undoBlock", (uri: vscode.Uri, changes: LineChange[], index: number) => this.reviewBlock(uri, changes?.[index], true)),
      this.command("prophet.review.keepFile", (...files: vscode.SourceControlResourceState[]) => this.reviewFiles(files, false)),
      this.command("prophet.review.undoFile", (...files: vscode.SourceControlResourceState[]) => this.reviewFiles(files, true)),
      this.command("prophet.review.lens", (uri: vscode.Uri, revision: number, indices: number[], undo: boolean) =>
        this.reviewRevision(uri, revision, undo, indices)),
    ];
    for (const document of vscode.workspace.textDocuments) this.sync(document);
    this.publish();
  }

  dispose() {
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private command<Args extends unknown[]>(name: string, run: (...args: Args) => unknown) {
    return vscode.commands.registerCommand(name, async (...args: Args) => {
      try {
        await run(...args);
      } catch (error) {
        void vscode.window.showWarningMessage(t("review.error.prefix",
          { message: error instanceof Error ? error.message : t("review.error.failed") }));
      }
    });
  }

  private entry(uri: vscode.Uri) {
    const entry = this.entries.get(key(uri));
    if (entry && reviewable(uri)) return entry;
  }

  private diff(state: ReviewState) {
    const cached = this.diffs.get(state);
    if (cached) return cached;
    const diff = reviewDiff(state);
    this.diffs.set(state, diff);
    return diff;
  }

  setLanguage() {
    this.editor.reload();
  }

  pendingFiles() {
    return [...this.entries.values()].filter(({ uri }) => this.entry(uri)).map(({ uri, state, revision }) => {
      const { added, removed } = this.diff(state);
      return { id: key(uri), revision, name: basename(uri.path), path: vscode.workspace.asRelativePath(uri), added, removed, conflict: Boolean(conflicted(state)) };
    });
  }

  activeSelection() {
    return this.editor.activeSelection();
  }

  activeViewport() {
    return this.editor.activeViewport();
  }

  async decidePending(targets: readonly PendingFileTarget[], undo: boolean) {
    if (!targets.length) return;
    const entries = targets.map(({ id, revision }) => {
      const entry = this.entries.get(id);
      if (!entry || this.entry(entry.uri) !== entry || entry.revision !== revision || this.mutations.has(id)) {
        throw new Error(t("review.error.pendingChanged"));
      }
      return entry;
    });
    if (!undo) {
      for (const { uri } of entries) this.entries.delete(key(uri));
      for (const { uri } of entries) this.refreshFile(uri);
      this.publishAndStore();
      return;
    }
    const failures: string[] = [];
    for (const { uri, revision } of entries) {
      try {
        await this.reviewRevision(uri, revision, true);
      } catch (error) {
        failures.push(`${vscode.workspace.asRelativePath(uri)} (${error instanceof Error ? error.message : t("review.error.undoFailed")})`);
      }
    }
    if (failures.length) throw new Error(t("review.error.stillPending", { failures: failures.join(", ") }));
  }

  async openPending(id: string | vscode.Uri) {
    const uri = typeof id === "string" ? this.entries.get(id)?.uri : id;
    if (!(uri instanceof vscode.Uri) || !this.entry(uri)) return;
    await checkReviewPath(uri);
    const document = await vscode.workspace.openTextDocument(uri);
    if (this.sync(document)) await this.editor.show(document, false);
  }

  reveal(document: vscode.TextDocument, line: number) {
    // A review tab is optional once the edit has succeeded. Keep the tool result independent of the editor UI.
    void this.editor.show(document, true, line).catch(() => {
      void vscode.window.showWarningMessage(t("review.warn.openFailed"));
    });
  }

  private async reviewRevision(uri: vscode.Uri, revision: number | undefined, undo: boolean, indices?: readonly number[]) {
    await this.review(uri, undo, (_document, entry) => {
      if (entry.revision !== revision) throw new Error(t("review.error.moved"));
      return new Set(indices ? indices.map(index => entry.state.changes[index]) : entry.state.changes);
    });
  }

  private publish() {
    this.pending.resourceStates = [...this.entries.values()].filter(({ uri }) => this.entry(uri)).map(({ uri, state }) => ({
      resourceUri: uri,
      decorations: { tooltip: conflicted(state) ? t("review.conflict.tooltip") : undefined },
      command: { command: "prophet.review.open", title: t("review.lens.open"), arguments: [uri] },
    }));
    this.source.count = this.pending.resourceStates.length;
    this.lensesChanged.fire();
    this.pendingChanged.fire();
  }

  private update(uri: vscode.Uri, state?: ReviewState) {
    if (state && (state.created || state.changes.length)) this.entries.set(key(uri), { uri, state, revision: ++this.revision });
    else this.entries.delete(key(uri));
    this.refreshFile(uri);
    this.publishAndStore();
  }

  private refreshFile(uri: vscode.Uri) {
    this.changed.fire(snapshot(uri));
    this.editor.refresh(uri);
  }

  private publishAndStore() {
    this.publish();
    const stored = [...this.entries.values()].map(entry => ({ uri: entry.uri.toString(), state: entry.state }));
    void this.storage.update(storageKey, stored).then(undefined, () => {
      void vscode.window.showWarningMessage(t("review.warn.saveState"));
    });
  }

  private sync(document: vscode.TextDocument, events?: readonly vscode.TextDocumentContentChangeEvent[]) {
    const entry = this.entry(document.uri);
    if (entry && !this.mutations.has(key(document.uri))) {
      const state = reconcile(entry.state, document.getText(), events);
      if (state !== entry.state) this.update(document.uri, state);
    }
    return this.entry(document.uri);
  }

  async replace(document: vscode.TextDocument, start: number, end: number, replacement: string, apply: () => Thenable<boolean>) {
    const text = document.getText();
    const entry = this.sync(document);
    const before = entry?.state ?? { text, changes: [] };
    const after = recordChanges(before, textChanges(text.slice(start, end), replacement, start), true);
    return this.applyText(document, before, after, apply);
  }

  created(document: vscode.TextDocument, content: string) {
    const newline = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const text = document.getText();
    this.update(document.uri, createdFile(text, text !== content.replace(/\r\n|\r|\n/g, newline)));
  }

  private async applyText(document: vscode.TextDocument, before: ReviewState, after: ReviewState, apply: () => Thenable<boolean>) {
    const { uri, version } = document;
    const id = key(uri);
    if (this.mutations.has(id)) throw new Error(t("review.error.waitEdit"));
    const events: ObservedChange[] = [];
    this.mutations.set(id, events);
    let applied = false;
    try {
      applied = await apply();
      return applied;
    } finally {
      this.mutations.delete(id);
      let state = before;
      let matched = false;
      for (const event of events) {
        if (applied && event.version === version + 1 && event.text === after.text) {
          state = after;
          matched = true;
        } else {
          state = reconcile(state, event.text, event.changes);
        }
      }
      if (applied && !events.length && document.getText() === after.text) {
        state = after;
        matched = true;
      }
      state = reconcile(state, document.getText());
      if (state !== before) this.update(uri, state);
      if (applied && !matched) {
        void vscode.window.showWarningMessage(t("review.warn.identify"));
      }
    }
  }

  private async openDiff(uri: vscode.Uri) {
    if (!(uri instanceof vscode.Uri) || !this.entry(uri)) return;
    await checkReviewPath(uri);
    const document = await vscode.workspace.openTextDocument(uri);
    const entry = this.sync(document);
    if (!entry) return;
    const title = `${basename(uri.path)} (Prophet Review)`;
    await vscode.commands.executeCommand("vscode.diff", snapshot(uri), uri, title);
  }

  private async pickFile() {
    const files = [...this.entries.values()].filter(({ uri }) => this.entry(uri)).map(({ uri, state }) => ({
      label: basename(uri.path), description: vscode.workspace.asRelativePath(uri),
      detail: conflicted(state) ? t("review.pick.conflict") : undefined, uri,
    }));
    if (!files.length) {
      void vscode.window.showInformationMessage(t("review.pick.none"));
      return;
    }
    const selected = await vscode.window.showQuickPick(files, { placeHolder: t("review.pick.placeholder") });
    if (selected) await this.openPending(selected.uri);
  }

  private codeLenses(document: vscode.TextDocument) {
    const entry = this.entry(document.uri);
    if (!entry || entry.state.text !== document.getText() || this.mutations.has(key(document.uri))) return [];
    const { state, uri, revision } = entry;
    const groups: { start: number; end: number; indices: number[]; conflict: boolean }[] = [];
    state.changes.forEach((change, index) => {
      const span = lineSpan(document, change);
      const previous = groups.at(-1);
      const conflict = Boolean(change.conflict);
      if (previous && (span.start <= previous.end || (span.start === previous.end + 1 && conflict === previous.conflict))) {
        previous.end = Math.max(previous.end, span.end);
        previous.indices.push(index);
        previous.conflict ||= conflict;
      } else {
        groups.push({ ...span, indices: [index], conflict });
      }
    });
    if (state.created && !groups.length) groups.push({ start: 0, end: 0, indices: [], conflict: Boolean(state.creationConflict) });
    return groups.flatMap(({ start, indices, conflict }, index) => {
      const range = new vscode.Range(start, 0, start, 0);
      const action = (title: string, undo: boolean) => new vscode.CodeLens(range, {
        title, command: "prophet.review.lens", arguments: [uri, revision, indices, undo],
      });
      const lenses = [action(conflict ? t("review.lens.conflictKeep") : t("review.lens.keep"), false)];
      if (!conflict) lenses.push(action(state.created ? t("review.lens.undoNew") : t("review.lens.undo"), true));
      if (index === 0) lenses.push(new vscode.CodeLens(range, { title: t("review.lens.open"), command: "prophet.review.open", arguments: [uri] }));
      return lenses;
    });
  }

  private async reviewBlock(uri: vscode.Uri, hunk: LineChange | undefined, undo: boolean) {
    if (!hunk) return;
    await this.review(uri, undo, (document, { state }) => {
      const original = originalText(state.text, state.changes);
      let line = 0;
      let lineBreak = original.indexOf("\n");
      const originalLine = (offset: number) => {
        while (lineBreak !== -1 && lineBreak < offset) {
          line++;
          lineBreak = original.indexOf("\n", lineBreak + 1);
        }
        return line;
      };
      const selected = new Set<PendingChange>();
      let shift = 0;
      for (const change of state.changes) {
        const current = lineSpan(document, change);
        const oldStart = change.start + shift;
        shift += change.before.length - change.after.length;
        if (matchesLines(current.start, current.end, hunk.modifiedStartLineNumber, hunk.modifiedEndLineNumber, !change.after.length)
          && matchesLines(originalLine(oldStart), originalLine(oldStart + Math.max(0, change.before.length - 1)),
            hunk.originalStartLineNumber, hunk.originalEndLineNumber, !change.before.length)) {
          selected.add(change);
        }
      }
      if (!selected.size) throw new Error(t("review.error.previewStale"));
      return selected;
    });
  }

  private async reviewFiles(files: readonly vscode.SourceControlResourceState[], undo: boolean) {
    for (const { resourceUri } of files) await this.review(resourceUri, undo);
  }

  private async review(uri: vscode.Uri, undo: boolean, select?: (document: vscode.TextDocument, entry: Entry) => Set<PendingChange>) {
    if (!(uri instanceof vscode.Uri) || !this.entry(uri)) return;
    if (!undo && !select) {
      if (this.mutations.has(key(uri))) throw new Error(t("review.error.waitEdit"));
      this.update(uri);
      return;
    }
    await checkReviewPath(uri);
    const document = await vscode.workspace.openTextDocument(uri);
    if (this.mutations.has(key(uri))) throw new Error("Wait for the current Prophet edit to finish.");
    const entry = this.sync(document);
    if (!entry) return;
    const { state } = entry;
    const selected = select?.(document, entry) ?? new Set(state.changes);
    if (state.created) {
      if (undo) await this.undoCreation(document, entry);
      else this.update(uri);
      return;
    }
    if (undo && [...selected].some(change => change.conflict)) {
      throw new Error(t("review.error.outsideProphet"));
    }
    const next = resolveChanges(state, selected, undo);
    if (!undo) {
      this.update(uri, next);
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    for (const change of selected) {
      const range = new vscode.Range(document.positionAt(change.start), document.positionAt(change.start + change.after.length));
      edit.replace(uri, range, change.before);
    }
    const wasDirty = document.isDirty;
    if (!await this.applyText(document, state, next, () => vscode.workspace.applyEdit(edit))) {
      throw new Error(t("review.error.undoRejected"));
    }
    if (!wasDirty && document.isDirty && !await document.save()) {
      void vscode.window.showWarningMessage(t("review.warn.unsavedUndo"));
    }
  }

  private async undoCreation(document: vscode.TextDocument, entry: Entry) {
    const { uri, version, encoding } = document;
    if (entry.state.creationConflict) throw new Error(t("review.error.creationConflict"));
    if (document.isDirty) throw new Error(t("review.error.saveBeforeUndo"));
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type !== vscode.FileType.File) throw new Error(t("review.error.notOrdinary"));
    const expected = await vscode.workspace.encode(entry.state.text, { encoding });
    const disk = await vscode.workspace.fs.readFile(uri);
    if (!Buffer.from(disk).equals(expected) || this.entry(uri) !== entry || document.isDirty
      || document.version !== version || document.encoding !== encoding || this.mutations.has(key(uri))) {
      throw new Error(t("review.error.newFileChanged"));
    }
    const edit = new vscode.WorkspaceEdit();
    edit.deleteFile(uri);
    if (!await vscode.workspace.applyEdit(edit)) throw new Error(t("review.error.undoCreationFailed"));
    if (this.entry(uri) === entry) {
      this.update(uri);
      this.editor.close(uri);
    }
  }
}
