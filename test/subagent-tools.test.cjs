const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");

const root = name => ({ name, uri: { scheme: "fixture", toString: () => `fixture:/${name}` } });
const folder = root("project");
const other = root("other");
const vscode = { workspace: { isTrusted: true, workspaceFolders: [folder, other] } };
const originalLoad = Module._load;
let WorkspaceTools, workspaceToolDefinitions, memoryTools, riperTools;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? vscode : originalLoad.call(this, name, ...args);
  };
  ({ WorkspaceTools, workspaceToolDefinitions } = require("../dist/agent/tools"));
  ({ memoryTools } = require("../dist/agent/memory-tools"));
  ({ riperTools } = require("../dist/agent/riper-flow"));
} finally {
  Module._load = originalLoad;
}

const temporary = "run_temporary_subagent";
const call = (tools, name, args) => tools.run({ id: "call", name, arguments: JSON.stringify(args) });
const fixture = delegate => new WorkspaceTools(folder, new AbortController().signal, {}, workspaceToolDefinitions, [], undefined, delegate);

test("temporary delegation needs only a task and returns the blocking result", async () => {
  const definition = workspaceToolDefinitions.find(tool => tool.name === temporary);
  assert.deepEqual(definition.parameters.required, ["task"]);
  assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ["folder", "mode", "task"]);
  assert.equal(definition.parameters.additionalProperties, false);
  const tools = fixture(async request => {
    assert.deepEqual(request, { kind: "temporary", task: "Summarize the project" });
    return { text: "[Temporary subagent · Fixture model]\nSummary" };
  });
  assert.equal((await call(tools, temporary, { task: "Summarize the project" })).text, "[Temporary subagent · Fixture model]\nSummary");
  assert.equal(tools.hasBackground, false);
});

test("registered and temporary jobs share task IDs, explicit waits and automatic collection", async () => {
  const tools = fixture(async request => {
    if (request.task === "Fail") throw new Error("fixture failure");
    return { text: `${request.kind}: ${request.task}` };
  });
  assert.match((await call(tools, temporary, { task: "First", mode: "background", folder: folder.name })).text, /Temporary subagent.*Task ID: subagent-1/);
  assert.match((await call(tools, "run_subagent", { name: "Reviewer", task: "Second", mode: "background" })).text, /Reviewer.*Task ID: subagent-2/);
  assert.match((await call(tools, temporary, { task: "Fail", mode: "background" })).text, /Task ID: subagent-3/);
  assert.match((await call(tools, temporary, { task: "Fourth", mode: "background" })).text, /Task ID: subagent-4/);
  assert.equal(tools.hasBackground, true);
  assert.equal((await call(tools, "wait_subagent", { task_id: "subagent-1" })).text, "temporary: First");
  assert.equal((await call(tools, "wait_subagent", { task_id: "subagent-1" })).error, true);
  assert.deepEqual(await tools.collectBackground(), ["subagent-2 (complete):\nregistered: Second",
    "subagent-3 (failed):\nTemporary subagent: fixture failure", "subagent-4 (complete):\ntemporary: Fourth"]);
  assert.equal(tools.hasBackground, false);
});

test("invalid temporary arguments and unavailable workspaces never reach the delegate", async () => {
  const submitted = [];
  const tools = fixture(async request => { submitted.push(request); return { text: "queued" }; });
  for (const args of [null, {}, { task: " \t" }, { task: "x".repeat(100_001) }, { task: 42 },
    { task: "Task", mode: "async" }, { task: "Task", mode: null }, { task: "Task", name: "Reviewer" },
    { task: "Task", prompt: "Role" }, { task: "Task", folder: other.name }, { task: "Task", folder: "absent" }]) {
    assert.equal((await call(tools, temporary, args)).error, true);
  }
  try {
    vscode.workspace.isTrusted = false;
    assert.equal((await call(tools, temporary, { task: "Task" })).error, true);
    vscode.workspace.isTrusted = true;
    vscode.workspace.workspaceFolders = [other];
    assert.equal((await call(tools, temporary, { task: "Task" })).error, true);
  } finally {
    vscode.workspace.isTrusted = true;
    vscode.workspace.workspaceFolders = [folder, other];
  }
  assert.deepEqual(submitted, []);
  assert.equal(tools.hasBackground, false);
});

test("registered calls still require a name and lookup failures do not fall back to temporary delegation", async () => {
  const submitted = [];
  const tools = fixture(async request => {
    submitted.push(request);
    if (request.name !== "Reviewer") throw new Error(`Unknown subagent "${request.name}"`);
    return { text: "Reviewed" };
  });
  assert.match((await call(tools, "run_subagent", { task: "Review" })).text, /Expected a value for name/);
  const unknown = await call(tools, "run_subagent", { name: "Unknown", task: "Review" });
  assert.equal(unknown.error, true);
  assert.match(unknown.text, /Unknown subagent/);
  assert.equal((await call(tools, "run_subagent", { name: "Reviewer", task: "Review" })).text, "Reviewed");
  assert.deepEqual(submitted, [{ kind: "registered", name: "Unknown", task: "Review" },
    { kind: "registered", name: "Reviewer", task: "Review" }]);
});

test("RIPER execution supports blocking, explicit waits and automatic background collection", async () => {
  const workspace = fixture(async request => ({ text: `${request.kind}: ${request.task}` }));
  const execute = riperTools(workspace, true);
  const readOnly = riperTools(workspace, false);
  assert.equal((await call(execute, "run_subagent", { name: "Reviewer", task: "Review" })).text, "registered: Review");
  assert.match((await call(execute, temporary, { task: "First", mode: "background" })).text, /Task ID: subagent-1/);
  assert.match((await call(execute, "run_subagent", { name: "Reviewer", task: "Second", mode: "background" })).text, /Task ID: subagent-2/);
  assert.equal(execute.hasBackground, true);
  assert.equal(readOnly.hasBackground, false);
  assert.deepEqual(await readOnly.collectBackground(), []);
  assert.equal((await call(execute, "wait_subagent", { task_id: "subagent-1" })).text, "temporary: First");
  assert.deepEqual(await execute.collectBackground(), ["subagent-2 (complete):\nregistered: Second"]);
  assert.equal(execute.hasBackground, false);
});

test("memory updates cannot advertise or dispatch temporary delegation", async () => {
  const tools = memoryTools(fixture(async () => assert.fail("Unexpected delegation")), folder);
  assert.deepEqual(tools.definitions.map(tool => tool.name), ["read_file", "replace_text", "create_file"]);
  assert.equal((await call(tools, temporary, { task: "Task" })).error, true);
});
