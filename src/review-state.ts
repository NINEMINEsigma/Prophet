import { diffLines } from "diff";

export type TextChange = { start: number; end: number; text: string };
export type PendingChange = { start: number; before: string; after: string; conflict?: true };

export type ReviewState = {
  text: string;
  changes: PendingChange[];
  created?: true;
  creationConflict?: true;
};

export function originalText(text: string, changes: readonly PendingChange[]) {
  const parts: string[] = [];
  let position = 0;
  for (const change of changes) {
    parts.push(text.slice(position, change.start), change.before);
    position = change.start + change.after.length;
  }
  return parts.join("") + text.slice(position);
}

function splitsCharacter(text: string, position: number) {
  const left = text.charCodeAt(position - 1);
  const right = text.charCodeAt(position);
  return (left === 13 && right === 10) || (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}

function trimChange(before: string, after: string, offset: number): TextChange {
  let start = 0;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  if (splitsCharacter(before, start) || splitsCharacter(after, start)) start--;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (splitsCharacter(before, oldEnd) || splitsCharacter(after, newEnd)) {
    oldEnd++;
    newEnd++;
  }
  return { start: offset + start, end: offset + oldEnd, text: after.slice(start, newEnd) };
}

export function textChanges(before: string, after: string, offset = 0): TextChange[] {
  if (before === after) return [];
  const lines = diffLines(before, after, { timeout: 100 });
  if (!lines) return [trimChange(before, after, offset)];
  const changes: TextChange[] = [];
  let removed = "";
  let added = "";
  for (const line of lines) {
    if (line.removed) removed += line.value;
    else if (line.added) added += line.value;
    else {
      if (removed || added) changes.push(trimChange(removed, added, offset));
      offset += removed.length + line.value.length;
      removed = added = "";
    }
  }
  if (removed || added) changes.push(trimChange(removed, added, offset));
  return changes;
}

export function createdFile(text: string, conflict = false): ReviewState {
  return {
    text, created: true,
    creationConflict: conflict ? true : undefined,
    changes: text ? [{ start: 0, before: "", after: text, conflict: conflict ? true : undefined }] : [],
  };
}

function recordChange(state: ReviewState, { start, end, text }: TextChange, agent: boolean): ReviewState {
  const current = state.text.slice(0, start) + text + state.text.slice(end);
  if (current === state.text) return state;
  if (state.created) return createdFile(current, Boolean(state.creationConflict) || !agent);

  const earlier: PendingChange[] = [];
  const touched: PendingChange[] = [];
  const later: PendingChange[] = [];
  const delta = text.length - (end - start);
  for (const change of state.changes) {
    const changeEnd = change.start + change.after.length;
    // A deletion has no remaining text. An edit at that anchor can make the intended order ambiguous.
    if (changeEnd < start || (changeEnd === start && change.after.length)) earlier.push(change);
    else if (change.start > end || (change.start === end && change.after.length)) later.push({ ...change, start: change.start + delta });
    else touched.push(change);
  }
  if (!agent && !touched.length) return { text: current, changes: earlier.concat(later) };

  const first = Math.min(start, touched[0]?.start ?? start);
  const last = touched.at(-1);
  const limit = last ? Math.max(end, last.start + last.after.length) : end;
  const before = originalText(state.text.slice(first, limit), touched.map(change => ({ ...change, start: change.start - first })));
  const after = current.slice(first, limit + delta);
  if (before !== after) {
    const trimmed = trimChange(before, after, first);
    earlier.push({
      start: trimmed.start,
      before: before.slice(trimmed.start - first, trimmed.end - first),
      after: trimmed.text,
      conflict: !agent || touched.some(change => change.conflict) ? true : undefined,
    });
  }
  return { text: current, changes: earlier.concat(later) };
}

export function recordChanges(state: ReviewState, changes: readonly TextChange[], agent: boolean) {
  return changes.reduceRight((current, change) => recordChange(current, change, agent), state);
}

export function resolveChanges(state: ReviewState, selected: ReadonlySet<PendingChange>, undo: boolean): ReviewState {
  const remaining: PendingChange[] = [];
  const reverting: PendingChange[] = [];
  let delta = 0;
  for (const change of state.changes) {
    if (!selected.has(change)) remaining.push({ ...change, start: change.start + delta });
    else if (undo) {
      reverting.push(change);
      delta += change.before.length - change.after.length;
    }
  }
  return { text: originalText(state.text, reverting), changes: remaining };
}
