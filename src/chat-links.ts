import MarkdownIt = require("markdown-it");

export function parseChatFileLink(href: string) {
  const match = /^([^\\:#?\s]*)(?:#([^\\#\s]+))?$/.exec(href);
  if (!match || (!match[1] && !match[2])) return;
  let path: string;
  let fragment: string | undefined;
  try {
    path = decodeURIComponent(match[1]).replace(/^(?:\.\/)+/, "");
    fragment = match[2] && decodeURIComponent(match[2]);
  } catch {
    return;
  }
  if ((match[1] && !path) || path.startsWith("/") || /[\\:\x00-\x1f\x7f]/.test(path) || path.split("/").includes("..")
    || (fragment && /[\\\x00-\x1f\x7f]/.test(fragment))) return;
  const lines = fragment && /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/i.exec(fragment);
  if (lines) {
    const start = Number(lines[1]);
    const end = Number(lines[2] ?? lines[1]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return;
    return { path, lines: { start, end, range: Boolean(lines[2]) } };
  }
  return { path, heading: fragment };
}

const markdown = new MarkdownIt();

function headingSlug(text: string) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\-\s]/gu, "").replace(/\s/g, "-");
}

export function markdownHeadingLine(text: string, fragment: string) {
  const tokens = markdown.parse(text, {});
  const used = new Set<string>();
  for (let index = 0; index < tokens.length; index++) {
    const heading = tokens[index];
    if (heading.type !== "heading_open" || !heading.map) continue;
    const inline = tokens[index + 1];
    const title = (inline.children ?? []).map(token =>
      token.type === "text" || token.type === "code_inline" || token.type === "image" ? token.content : "").join("");
    const base = headingSlug(title);
    let slug = base;
    for (let suffix = 1; used.has(slug); suffix++) slug = `${base}-${suffix}`;
    used.add(slug);
    if (slug === fragment.toLowerCase()) return heading.map[0];
  }
}
