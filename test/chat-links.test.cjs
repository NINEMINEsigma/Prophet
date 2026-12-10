const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } = require("node:fs/promises");
const Module = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const markdownIt = require("markdown-it");

function chatMarkdown() {
  let markdown;
  const stub = { addEventListener() {} };
  runInNewContext(readFileSync(join(__dirname, "../media/chat.js"), "utf8"), {
    document: { getElementById: () => stub, querySelector: () => stub, addEventListener() {} },
    window: {
      markdownit: options => (markdown = markdownIt(options)),
      addEventListener() {},
    },
    acquireVsCodeApi: () => ({ getState() {}, postMessage() {} }),
  });
  return markdown;
}

test("chat renders standard and escaped workspace citations with the original link label", () => {
  const markdown = chatMarkdown();
  const expected = '<a href="#" data-workspace-link="loopengine/main.py#L10" title="loopengine/main.py#L10"><code>loopengine/__main__.py:10</code></a>';
  for (const suffix of ["(loopengine/main.py#L10)", "\\(loopengine/main.py#L10)", "\\(loopengine/main.py#L10\\)"]) {
    assert.equal(markdown.renderInline("[`loopengine/__main__.py:10`]" + suffix), expected);
  }
  assert.match(markdown.renderInline("[source](./main.py#L8-L12)"), /data-workspace-link="\.\/main\.py#L8-L12"/);
  assert.match(markdown.renderInline("[prophet-test.txt](prophet-test.txt:3)"), /data-workspace-link="prophet-test\.txt#L3"[^>]*>prophet-test\.txt<\/a>/);
  assert.match(markdown.renderInline("[source]\\(src/main.py:8-12\\)"), /data-workspace-link="src\/main\.py#L8-L12"/);
  assert.match(markdown.renderInline("[README](README.md)"), /data-workspace-link="README.md"/);
  assert.match(markdown.renderInline("[README](README.md#riper-5-任务会话)"), /data-workspace-link="README\.md#riper-5-%/);
  assert.match(markdown.renderInline("[task section](#original-request)"), /data-workspace-link="#original-request"/);
  assert.match(markdown.renderInline("[site](https://example.org)"), /href="https:\/\/example.org"/);
  assert.doesNotMatch(markdown.renderInline("[command](command:workbench.action.closeActiveEditor)"), /<a /);
  assert.doesNotMatch(markdown.renderInline("[internal](command:3)"), /<a /);
  assert.doesNotMatch(markdown.renderInline("`[source]\\(main.py#L10)`"), /<a /);
  assert.equal(markdown.renderInline("[label]\\(literal text)"), "[label](literal text)");
});

test("compressed reasoning titles render as separate list items regardless of spacing", () => {
  const markdown = chatMarkdown();
  const titles = ["Diagnosing frontend rendering", "Adjusting summary separators", "Verifying summary indexing"];
  const segments = titles.map(title => `**${title}**`);
  for (const separator of ["", " ", "\n", "\n\n"]) {
    const output = markdown.render(segments.join(separator), { reasoning: true });
    assert.match(output, /^<ul class="reasoning-steps">/);
    assert.deepEqual([...output.matchAll(/<li><strong>(.*?)<\/strong><\/li>/g)].map(match => match[1]), titles);
  }
});

test("reasoning list formatting leaves normal replies, prose and code unchanged", () => {
  const markdown = chatMarkdown();
  const source = "**First**\n**Second**";
  const prose = "Checking **this** and **that**.\n\n`**First****Second**`";
  const code = `\`\`\`text\n${source}\n\`\`\``;
  assert.doesNotMatch(markdown.render(source), /reasoning-steps/);
  assert.equal(markdown.render(prose, { reasoning: true }), markdown.render(prose));
  assert.equal(markdown.parse(code, { reasoning: true })[0].content, `${source}\n`);
});

test("clicked file links open the Markdown destination at the requested line within the workspace", async context => {
  const directory = await mkdtemp(join(tmpdir(), "prophet-chat-links-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const toUri = fsPath => ({ fsPath, scheme: "file", authority: "", toString: () => fsPath });
  const folders = ["primary", "secondary"].map((name, index) => ({ index, name, uri: toUri(join(directory, name)) }));
  for (const folder of folders) await mkdir(join(folder.uri.fsPath, "loopengine"), { recursive: true });
  const relativePath = join("loopengine", "main.py");
  const primary = join(folders[0].uri.fsPath, relativePath);
  const secondary = join(folders[1].uri.fsPath, relativePath);
  const lines = Array.from({ length: 15 }, (_, index) => `line ${index + 1}`);
  await Promise.all([primary, secondary].map(file => writeFile(file, lines.join("\n"))));
  const outside = join(directory, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "outside the workspace");
  await symlink(outside, join(folders[0].uri.fsPath, "external"), "junction");

  const packageName = "extension.VSIX";
  const packagePath = join(folders[1].uri.fsPath, packageName);
  await writeFile(packagePath, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  await writeFile(join(outside, packageName), "outside the workspace");
  await mkdir(join(folders[0].uri.fsPath, "directory.vsix"));

  const commands = [];
  const shown = [];
  const vscode = {
    commands: { executeCommand: async (name, uri) => commands.push([name, uri.fsPath]) },
    Uri: { joinPath: (uri, ...rest) => toUri(join(uri.fsPath, ...rest)) },
    FileType: { File: 1, Directory: 2 },
    Range: class { constructor(...positions) { this.positions = positions; } },
    workspace: {
      workspaceFolders: folders,
      getConfiguration: () => ({ get: () => "en" }),
      fs: { stat: async uri => ({ type: (await stat(uri.fsPath)).isFile() ? 1 : 2 }) },
      openTextDocument: async uri => {
        assert.doesNotMatch(uri.fsPath, /\.vsix$/i);
        const text = await readFile(uri.fsPath, "utf8");
        const documentLines = text.split("\n");
        return { uri, getText: () => text, lineCount: documentLines.length, lineAt: line => ({ text: documentLines[line] }) };
      },
    },
    TabInputCustom: class {},
    window: {
      tabGroups: { activeTabGroup: {} },
      showTextDocument: async (document, options) => shown.push([document.uri.fsPath, options.selection?.positions]),
    },
  };
  const originalLoad = Module._load;
  let Chat;
  try {
    Module._load = function (name, ...args) {
      return name === "vscode" ? vscode : originalLoad.call(this, name, ...args);
    };
    ({ Chat } = require("../dist/chat"));
  } finally {
    Module._load = originalLoad;
  }
  let task;
  const chat = new Chat({ workspaceState: { get: () => undefined } }, { conversations: () => [], preference: () => task }, {});
  chat.busy = true;
  const open = href => chat.receive({ type: "open-file-link", href });

  await open("loopengine/main.py#L10");
  await open("secondary/loopengine/main.py#L12-L20");
  await open("loopengine/main.py");
  await open("%2e%2e/outside/secret.txt#L1");
  await open("%2foutside/secret.txt#L1");
  await open("command:workbench.action.closeActiveEditor");
  await assert.rejects(open("external/secret.txt#L1"), /File not found in this workspace/);
  await open(`secondary/${packageName}#L2`);
  await open(`%2e%2e/outside/${packageName}`);
  await open(`file:///${packageName}`);
  await open(`command:${packageName}`);
  for (const invalid of [`external/${packageName}`, "missing.vsix", "directory.vsix"]) {
    await assert.rejects(open(invalid), /File not found in this workspace/);
  }
  assert.deepEqual(commands, [["revealInExplorer", packagePath]]);
  assert.deepEqual(shown, [
    [primary, [9, 0, 9, 0]],
    [secondary, [11, 0, 14, lines[14].length]],
    [primary, undefined],
  ]);

  shown.length = 0;
  const root = folders[1].uri.fsPath;
  const id = "527f5525-d896-445c-a806-4c49d74580bc";
  const taskPath = join(root, ".prophet", "tasks", `${id}.md`);
  await mkdir(join(root, ".prophet", "tasks"), { recursive: true });
  await writeFile(taskPath, "# Task\n\n## Original Request\n\n## 计划\n\n## 计划\n");
  await writeFile(join(root, "README.md"), "# Example\n\n### RIPER-5 任务会话");
  await writeFile(join(folders[0].uri.fsPath, "only-primary.md"), "# Elsewhere");
  await open("README.md#riper-5-任务会话");
  task = JSON.stringify({ id, folder: folders[1].uri.toString(), phase: "plan" });
  await open("#original-request");
  await open(`.prophet/tasks/${id}.md#${encodeURIComponent("计划-1")}`);
  await open("loopengine/main.py#L10");
  await assert.rejects(open("only-primary.md"), /File not found/);
  await assert.rejects(open("README.md#missing"), /Markdown heading not found/);
  assert.deepEqual(shown, [
    [join(root, "README.md"), [2, 0, 2, 0]],
    [taskPath, [2, 0, 2, 0]],
    [taskPath, [6, 0, 6, 0]],
    [secondary, [9, 0, 9, 0]],
  ]);
});
