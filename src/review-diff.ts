import { originalText, type ReviewState } from "./review-state";

type Span = { start: number; end: number };

export type ReviewBlock = {
  before: Span;
  after: Span;
  indices: number[];
  conflict: boolean;
  deletedLines: string[];
};

function lineStarts(text: string) {
  const starts = [0];
  for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", newline + 1)) {
    starts.push(newline + 1);
  }
  return starts;
}

function lineAt(starts: readonly number[], offset: number) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= offset) low = middle;
    else high = middle;
  }
  return low;
}

function span(starts: readonly number[], start: number, endLine: number, endsOnBoundary: boolean): Span {
  return { start: lineAt(starts, start), end: endLine + (endsOnBoundary ? 0 : 1) };
}

export function reviewDiff(state: ReviewState) {
  const original = originalText(state.text, state.changes);
  const beforeStarts = lineStarts(original);
  const afterStarts = lineStarts(state.text);
  const blocks: ReviewBlock[] = [];
  let shift = 0;
  for (const [index, change] of state.changes.entries()) {
    const oldStart = change.start + shift;
    const oldEnd = oldStart + change.before.length;
    const newEnd = change.start + change.after.length;
    shift += change.before.length - change.after.length;

    const oldLine = lineAt(beforeStarts, oldEnd);
    const newLine = lineAt(afterStarts, newEnd);
    // Include the shared remainder of the line when either side ends mid-line.
    const endsOnBoundary = beforeStarts[oldLine] === oldEnd && afterStarts[newLine] === newEnd;
    const before = span(beforeStarts, oldStart, oldLine, endsOnBoundary);
    const after = span(afterStarts, change.start, newLine, endsOnBoundary);
    const previous = blocks.at(-1);
    const conflict = Boolean(change.conflict);
    if (previous && (before.start < previous.before.end || after.start < previous.after.end
      || (before.start === previous.before.end && after.start === previous.after.end && conflict === previous.conflict))) {
      previous.before.end = Math.max(previous.before.end, before.end);
      previous.after.end = Math.max(previous.after.end, after.end);
      previous.indices.push(index);
      previous.conflict ||= conflict;
    } else {
      blocks.push({ before, after, indices: [index], conflict, deletedLines: [] });
    }
  }
  if (state.created && !blocks.length) {
    const empty = { start: 0, end: 0 };
    blocks.push({ before: { ...empty }, after: empty, indices: [], conflict: Boolean(state.creationConflict), deletedLines: [] });
  }

  const baseline = original.split(/\r?\n/);
  const oldLineCount = baseline.length - Number(!original.length || original.endsWith("\n"));
  const newLineCount = afterStarts.length - Number(!state.text.length || state.text.endsWith("\n"));
  let added = 0;
  let removed = 0;
  for (const block of blocks) {
    const { before, after } = block;
    // The empty editor row after a trailing newline does not represent another changed line.
    before.end = Math.min(before.end, oldLineCount);
    after.end = Math.min(after.end, newLineCount);
    block.deletedLines = baseline.slice(before.start, before.end);
    removed += before.end - before.start;
    added += after.end - after.start;
  }
  return { blocks, added, removed };
}
