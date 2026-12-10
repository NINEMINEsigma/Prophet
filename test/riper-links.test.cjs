const assert = require("node:assert/strict");
const { test } = require("node:test");
const { repairRiperRecordedLinks, riperMarkdownLinks } = require("../dist/agent/riper-links");

const current = "1c1e2093-9267-436b-a54c-f042091552c1.md";
const sibling = "b533f288-d732-4d93-84d5-47b96dda54bc.md";
const taskPath = `.prophet/tasks/${current}`;
const links = (markdown, destination) => riperMarkdownLinks(markdown, taskPath, destination);

test("rebases screenshots, self-citations and source links for the task, not the chat", () => {
  const workspace = [
    "![Screenshot](screenshots/Settings%20panel%232.png \"After\")",
    "[Original screenshot](<screenshots/Settings panel.png>)",
    `[Task line](${taskPath}#L5) alongside [\`src/main.ts:8\`](src/main.ts#L8-L12).`,
    "[Source with parentheses](src/main(v2).ts) · [Escaped path](src/main\\(v3\\).ts)",
  ].join("\n\n");
  const document = [
    "![Screenshot](../../screenshots/Settings%20panel%232.png \"After\")",
    "[Original screenshot](<../../screenshots/Settings panel.png>)",
    `[Task line](${current}#L5) alongside [\`src/main.ts:8\`](../../src/main.ts#L8-L12).`,
    "[Source with parentheses](../../src/main(v2).ts) · [Escaped path](../../src/main\\(v3\\).ts)",
  ].join("\n\n");
  assert.equal(links(workspace, "task"), document);
  assert.equal(links(document, "task"), document);
  assert.equal(links(workspace, "chat"), workspace);
  assert.equal(links(document, "chat"), workspace);
});

test("keeps local headings in the task and restores task-root and sibling citations for chat", () => {
  const encodedSibling = sibling.replace("-", "%2d");
  const input = [
    "[Local](#research-%E4%B8%AD) [Empty]() [Plain](README.md)",
    `[Other task](.prophet/tasks/${encodedSibling}#L3) [Current](./${current}#L11)`,
    "[Copied](../../src/main.ts#L8) [Config](.prophet/notes.md#usage) [Task asset](.prophet/tasks/notes.md)",
  ].join("\n");
  const document = [
    "[Local](#research-%E4%B8%AD) [Empty]() [Plain](../../README.md)",
    `[Other task](${encodedSibling}#L3) [Current](./${current}#L11)`,
    "[Copied](../../src/main.ts#L8) [Config](../../.prophet/notes.md#usage) [Task asset](../../.prophet/tasks/notes.md)",
  ].join("\n");
  const chat = [
    `[Local](${taskPath}#research-%E4%B8%AD) [Empty]() [Plain](README.md)`,
    `[Other task](.prophet/tasks/${encodedSibling}#L3) [Current](${taskPath}#L11)`,
    "[Copied](src/main.ts#L8) [Config](.prophet/notes.md#usage) [Task asset](.prophet/tasks/notes.md)",
  ].join("\n");
  assert.equal(links(input, "task"), document);
  assert.equal(links(document, "task"), document);
  assert.equal(links(input, "chat"), chat);
  assert.equal(links(document, "chat"), chat);
});

test("rebases only reference destinations, preserving labels, titles, block markers and CRLF", () => {
  const input = [
    "> See [the source][SOURCE], ![Screenshot][], and [Here].",
    ">",
    "> [Source]:",
    ">   <src/main%20view.ts#L8> \"A real title\"",
    "> [Screenshot]: images/view.png",
    "> [Here]: #research",
    "> [External]: https://example.org/path#research",
    "",
  ].join("\r\n");
  const document = input.replace("<src/main", "<../../src/main").replace("images/view.png", "../../images/view.png");
  assert.equal(links(input, "task"), document);
  assert.equal(links(document, "task"), document);
  assert.equal(links(document, "chat"), input.replace("[Here]: #research", `[Here]: ${taskPath}#research`));
});

test("finds destinations in headings, quoted lists, tables, and clickable screenshots", () => {
  const input = [
    "# [Title](docs/start.md) ###",
    "",
    "> - [Quote](src/inside.ts)  ",
    ">   [Multiline label",
    ">   continues](src/again.ts)",
    "",
    "| Label | File |",
    "| --- | --- |",
    "| Main | [source](src/main.ts) |",
    "",
    "[![Preview](screenshots/thumb.png)](screenshots/full.png)",
  ].join("\n");
  const document = input.replaceAll("](src/", "](../../src/").replaceAll("](screenshots/", "](../../screenshots/")
    .replace("](docs/", "](../../docs/");
  assert.equal(links(input, "task"), document);
  assert.equal(links(document, "chat"), input);
});

test("does not rewrite code, escaped literals, raw HTML or malformed Markdown", () => {
  const markdown = [
    "`[inline](src/main.ts)` and ``[inline ` again](src/main.ts)``",
    "\\[escaped label](src/main.ts) and [escaped parenthesis]\\(src/main.ts\\)",
    "[not closed](src/main.ts \"unfinished)",
    "[just a label] and src/main.ts",
    "",
    "```md",
    "[fenced](src/main.ts)",
    "[also-fenced]: src/main.ts",
    "```",
    "",
    "> ~~~md",
    "> [quoted fence](src/main.ts)",
    "> ~~~",
    "",
    "    [indented](src/main.ts)",
    "    [also-indented]: src/main.ts",
    "",
    "<!-- [comment](src/main.ts) -->",
    "<pre>[raw](src/main.ts)</pre>",
    "<img src=\"images/raw.png\">",
  ].join("\n");
  for (const view of ["task", "chat"]) assert.equal(links(markdown, view), markdown);
  assert.equal(links("`[same](src/main.ts)` and [same](src/main.ts)", "task"),
    "`[same](src/main.ts)` and [same](../../src/main.ts)");
});

test("preserves external, ambiguous, absolute and escaping destinations without trying to repair them", () => {
  const targets = [
    "https://example.org/a%20b?q=1#there", "//cdn.example.org/a.png", "mailto:person@example.org",
    "command:workbench.action.closeActiveEditor", "file:///home/a.md", "/src/main.ts", "C:/src/main.ts",
    "../outside.md", "../../../outside.md", "../../src/../../outside.md", "src/../main.ts", ".//src/main.ts",
    "../../%2foutside.md", "../../%5Coutside.md", "../../%2E%2e/outside.md", "%2e%2e/%2e%2e/src/main.ts",
    "../../%252e%252e/outside.md", "../../..%20/outside.md", "../../..%2foutside.md",
    "../../C%3a/src/main.ts", "../../a%00.md", "../../a%ZZ.md", "../../&sol;outside.md",
    "src/main.ts?raw=true#L8", "src/main.ts&#35;L8",
  ];
  const markdown = targets.map(target => `[keep](${target})`).join(" · ");
  for (const view of ["task", "chat"]) assert.equal(links(markdown, view), markdown);
  assert.equal(riperMarkdownLinks("[Heading](#test)", "../other.md", "chat"), "[Heading](#test)");
});

test("repairs generated records in old task files without rewriting the original request or user feedback", () => {
  const stamp = "Recorded: 2026-12-10T17:05:37.735Z";
  const raw = `[Task](${taskPath}#L5)`;
  const lines = ["# RIPER-5 Task", "", "## Original Request", "", raw, "",
    "## Research", "", stamp, "", `| Evidence | ${raw} |`, "| --- | --- |", `| Source | [main](src/main.ts#L9) |`, "",
    "## User feedback", "", stamp, "", raw, ""];
  const original = lines.join("\n");
  const corrected = repairRiperRecordedLinks(original, taskPath);
  lines[10] = `| Evidence | [Task](${current}#L5) |`;
  lines[12] = "| Source | [main](../../src/main.ts#L9) |";
  assert.equal(corrected, lines.join("\n"));
  assert.equal(repairRiperRecordedLinks(corrected, taskPath), corrected);
});
