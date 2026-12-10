import MarkdownIt = require("markdown-it");

type Destination = { start: number; raw: string; url: string };
type Edit = { start: number; end: number; text: string };

const taskDirectory = ".prophet/tasks/";
const workspacePrefix = "../../";
const uuidFile = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md$/i;
const parser = new MarkdownIt({ html: true });
const destinations = new WeakMap<MarkdownIt.Token, Destination>();

// markdown-it v15 supplies block line maps but no destination columns. Observe
// its own destination helper, and keep spans only from rules that actually match.
let capture: { destination?: Destination } | undefined;
const parseDestination = parser.helpers.parseLinkDestination;
parser.helpers = {
  ...parser.helpers,
  parseLinkDestination(src, start, max) {
    const result = parseDestination(src, start, max);
    if (capture && result.ok) {
      const angled = src[start] === "<" ? 1 : 0;
      capture.destination = { start: start + angled, raw: src.slice(start + angled, result.pos - angled), url: result.str };
    }
    return result;
  },
};

function track(silent: boolean, rule: () => boolean, token: (destination: Destination) => MarkdownIt.Token | undefined) {
  const enclosing = capture;
  const current: typeof capture = silent ? undefined : {};
  capture = current;
  try {
    const accepted = rule();
    if (accepted && current?.destination) {
      const target = token(current.destination);
      if (target) destinations.set(target, current.destination);
    }
    return accepted;
  } finally {
    capture = enclosing;
  }
}

for (const [name, opener, type, attribute] of [["link", "[", "link_open", "href"], ["image", "![", "image", "src"]]) {
  const ruler = parser.inline.ruler;
  const rule = ruler.__rules__.find(rule => rule.name === name);
  if (!rule) continue;
  const { fn, alt } = rule;
  ruler.at(name, (state, silent) => {
    if (!state.src.startsWith(opener, state.pos)) return false;
    const index = state.tokens.length + (state.pending ? 1 : 0);
    return track(silent, () => fn(state, silent), destination => {
      const token = state.tokens[index];
      // A rejected inline destination can fall back to an existing reference.
      if (token?.type === type && !token.meta?.label && token.attrGet(attribute) === parser.normalizeLink(destination.url)) return token;
    });
  }, { alt });
}

const blockRuler = parser.block.ruler;
const referenceRule = blockRuler.__rules__.find(rule => rule.name === "reference");
if (referenceRule) {
  const { fn, alt } = referenceRule;
  parser.core.ruler.disable("strip_references", true);
  blockRuler.at("reference", (state, start, end, silent) => {
    if (state.src[state.bMarks[start] + state.tShift[start]] !== "[") return false;
    const index = state.tokens.length;
    return track(silent, () => fn(state, start, end, silent), () => {
      const token = state.tokens[index];
      if (token?.type === "reference_definition") return token;
    });
  }, { alt });
}

function rewriteTarget({ raw, url }: Destination, taskPath: string, filename: string, view: "task" | "chat") {
  if (!raw || /[\x00-\x1f\x7f]/.test(url) || url !== url.trim() || !url.isWellFormed()) return;
  const hash = raw.indexOf("#");
  const path = hash < 0 ? raw : raw.slice(0, hash);
  const fragment = hash < 0 ? "" : raw.slice(hash);
  // An entity/escape may hide a URL separator. Do not guess its source span.
  if (parser.utils.unescapeAll(path) !== url.split("#", 1)[0]) return;
  if (!path) return view === "chat" && fragment.length > 1 ? taskPath + fragment : undefined;

  let relative = path.replace(/^(?:\.\/)+/, "");
  const fromTask = relative.startsWith(workspacePrefix);
  if (fromTask) relative = relative.slice(workspacePrefix.length);
  const parts = relative.split("/");
  let decoded: string[];
  try {
    decoded = parts.map(part => decodeURIComponent(parser.utils.unescapeAll(part)));
  } catch {
    return;
  }
  // The only parent traversal recognized is the exact return from the task
  // directory to the root. Do not introduce decoded separators, dot segments,
  // or double-encoded paths when stripping that prefix.
  if (decoded.some(part => !part || /[\\/:?\x00-\x1f\x7f]|[. ]$|%[0-9a-f]{2}/i.test(part))) return;
  const isTaskFile = (part: string) => part === filename || uuidFile.test(part);
  const sibling = parts.length === 1 && isTaskFile(decoded[0]);
  if (view === "chat") {
    if (fromTask) return relative + fragment;
    if (sibling) return taskDirectory + relative + fragment;
    return;
  }
  if (fromTask || sibling) return;
  if (parts.length === 3 && decoded[0] === ".prophet" && decoded[1] === "tasks" && isTaskFile(decoded[2])) {
    return parts[2] + fragment;
  }
  // Use the unambiguous workspace prefix also for non-task files under .prophet/.
  return workspacePrefix + relative + fragment;
}

function lineStarts(text: string) {
  return [0, ...Array.from(text.matchAll(/\r\n?|\n/g), match => match.index + match[0].length)];
}

function lineAt(starts: number[], offset: number) {
  let lo = 0;
  let hi = starts.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (starts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
}

function sharedColumn(source: string, inline: string) {
  const part = inline.replace(/^[ \t]+/, "");
  const index = source.indexOf(part);
  // List/quote markers and tab expansion can differ from the inline content.
  // If its visible part cannot be located uniquely, leave the line unchanged.
  return part && index >= 0 && source.indexOf(part, index + 1) < 0 ? index - (inline.length - part.length) : undefined;
}

// Pass model-authored Markdown only, not the original request or user feedback.
// This changes link bases lexically; consumers still enforce filesystem containment.
export function riperMarkdownLinks(markdown: string, taskPath: string, destination: "task" | "chat"): string {
  const filename = /^\.prophet\/tasks\/([a-z0-9_-][a-z0-9_.-]*\.md)$/i.exec(taskPath)?.[1];
  if (!filename || taskPath !== taskDirectory + filename || !markdown.includes("[")) return markdown;

  const source = markdown.replace(/\r\n?/g, "\n").replace(/\0/g, "\ufffd");
  const lines = source.split("\n");
  const starts = lineStarts(source);
  const original = lineStarts(markdown);
  const edits: Edit[] = [];
  const add = (span: Destination, line: number, column: number) => {
    if (column < 0 || column + span.raw.length > lines[line].length) return;
    const start = original[line] + column;
    const end = start + span.raw.length;
    if (markdown.slice(start, end) !== span.raw) return;
    const text = rewriteTarget(span, taskPath, filename, destination);
    if (text !== undefined && text !== span.raw) edits.push({ start, end, text });
  };

  let row: [number, number] | null = null;
  for (const token of parser.parse(source, {})) {
    if (token.type === "reference_definition") {
      const span = destinations.get(token);
      if (span) {
        const line = lineAt(starts, span.start);
        add(span, line, span.start - starts[line]);
      }
    } else if (token.type === "tr_open") row = token.map;
    else if (token.type === "tr_close") row = null;
    else if (token.type === "inline" && token.children?.some(child => destinations.has(child))) {
      const map = token.map ?? row;
      if (!map || (!token.map && lines[map[0]].includes("\\|"))) continue;
      const parts = token.content.split("\n");
      if (parts.length !== map[1] - map[0]) continue;
      const positions = lineStarts(token.content);
      const columns = parts.map((part, i) => sharedColumn(lines[map[0] + i], part));
      for (const child of token.children) {
        const span = destinations.get(child);
        if (!span) continue;
        const line = lineAt(positions, span.start);
        const column = columns[line];
        if (column !== undefined && span.start + span.raw.length <= positions[line] + parts[line].length) {
          add(span, map[0] + line, column + span.start - positions[line]);
        }
      }
    }
  }
  if (edits.length === 0) return markdown;
  const output: string[] = [];
  let end = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < end) continue;
    output.push(markdown.slice(end, edit.start), edit.text);
    end = edit.end;
  }
  return output.join("") + markdown.slice(end);
}

const generatedRecords = new Set(["Research", "Research clarification", "Plan and numbered checklist",
  "Plan review — approved for user decision", "Plan review — revision needed", "Plan review — user decision needed",
  "Execution progress", "Implementation review"]);

// Historic files contain both model reports and verbatim user input. Only repair
// Markdown destinations in report bodies, never the original request or feedback.
export function repairRiperRecordedLinks(document: string, taskPath: string) {
  const starts = lineStarts(document);
  const lines = document.split(/\r\n?|\n/);
  const tokens = parser.parse(document, {});
  const records = tokens.flatMap(token => {
    if (token.type !== "heading_open" || token.tag !== "h2" || token.level !== 0 || !token.map) return [];
    const [line] = token.map;
    const title = /^## (.+)$/.exec(lines[line])?.[1];
    if (!title || lines[line + 1] !== "" || lines[line + 3] !== "" ||
      !/^Recorded: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(lines[line + 2] ?? "")) return [];
    return [{ start: starts[line], body: starts[line + 4] ?? document.length, generated: generatedRecords.has(title) }];
  });
  if (!records.length) return document;
  const output = [document.slice(0, records[0].start)];
  for (let index = 0; index < records.length; index++) {
    const { start, body, generated } = records[index];
    const end = records[index + 1]?.start ?? document.length;
    output.push(document.slice(start, body));
    const content = document.slice(body, end);
    output.push(generated ? riperMarkdownLinks(content, taskPath, "task") : content);
  }
  return output.join("");
}
