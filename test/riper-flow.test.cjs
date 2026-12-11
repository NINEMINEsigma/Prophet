const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");

const previous = Module._load;
let flow, digest;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? { workspace: {} } : previous.call(this, name, ...args);
  };
  flow = require("../dist/agent/riper-flow");
  ({ riperTaskDigest: digest } = require("../dist/agent/riper-task"));
} finally {
  Module._load = previous;
}

const good = {
  research: "RESEARCH\nKnown project layout",
  plan: "PLAN\n1. Update the parser.\n2. Add coverage.",
  "plan-review": "APPROVED\nNo blockers.",
};
function fixture(outputs = {}) {
  const events = [];
  const document = [];
  return { events, hooks: {
    async run(role) {
      events.push([role, document.length]);
      const output = outputs[role];
      return (Array.isArray(output) ? output.shift() : output) ?? good[role];
    },
    async append(title, body, phase) {
      document.push({ title, body });
      events.push(phase);
    },
  } };
}

test("research hands off only on explicit /plan; review approval still does not start execution", async () => {
  const { events, hooks } = fixture();
  assert.deepEqual(await flow.runRiperPreparation("research", {}, hooks), { status: "awaitingPlan", body: "Known project layout" });
  assert.deepEqual(events, [["research", 0], "awaiting-plan"]);
  assert.equal((await flow.runRiperPreparation("awaiting-plan", {}, hooks)).status, "awaitingPlan");
  assert.deepEqual(events, [["research", 0], "awaiting-plan"]);
  assert.deepEqual(await flow.runRiperPreparation("awaiting-plan", { startPlan: true }, hooks), { status: "ready", body: "No blockers." });
  assert.deepEqual(events, [["research", 0], "awaiting-plan", "plan", ["plan", 2], "plan-review", ["plan-review", 3], "ready"]);
  assert.equal(flow.riperCanExecute({ phase: "awaiting-plan" }, "research notes"), false);
  assert.equal(flow.riperCanExecute({ phase: "ready", digest: digest("reviewed") }, "reviewed"), true);
  assert.equal(flow.riperCanExecute({ phase: "ready", digest: digest("reviewed") }, "changed"), false);
});

test("research questions and additional information cannot start planning", async () => {
  const pending = fixture({ research: ["QUESTION\nWhich projects should this cover?", good.research] });
  await assert.rejects(flow.runRiperPreparation("research", { startPlan: true }, pending.hooks), /Research must finish/);
  assert.equal((await flow.runRiperPreparation("research", {}, pending.hooks)).status, "question");
  assert.equal((await flow.runRiperPreparation("research", { feedback: "Project A" }, pending.hooks)).status, "awaitingPlan");
  assert.equal((await flow.runRiperPreparation("awaiting-plan", { feedback: "Project B too" }, pending.hooks)).status, "awaitingPlan");
  assert.deepEqual(pending.events, [["research", 0], "research", "research", ["research", 2], "awaiting-plan",
    "research", ["research", 4], "awaiting-plan"]);
});

test("rejections automatically replan and re-review from saved records with a bounded number of attempts", async () => {
  const revised = fixture({ "plan-review": ["REVISE\nCoverage missing.", good["plan-review"]] });
  assert.equal((await flow.runRiperPreparation("plan", {}, revised.hooks)).status, "ready");
  assert.deepEqual(revised.events, [["plan", 0], "plan-review", ["plan-review", 1], "plan", ["plan", 2], "plan-review", ["plan-review", 3], "ready"]);
  const blocked = fixture({ "plan-review": "REVISE\nUnresolved issue." });
  assert.equal((await flow.runRiperPreparation("plan-review", {}, blocked.hooks)).status, "revise");
  assert.deepEqual(blocked.events.filter(Array.isArray).map(([phase]) => phase), ["plan-review", "plan", "plan-review", "plan", "plan-review"]);
  assert.equal(blocked.events.at(-1), "plan");
  const question = fixture({ "plan-review": "QUESTION\nShould this include mobile?" });
  assert.equal((await flow.runRiperPreparation("plan-review", {}, question.hooks)).status, "planQuestion");
  assert.deepEqual(question.events, [["plan-review", 0], "plan"]);
  const malformed = fixture({ plan: "PLAN\nNo numbered checklist." });
  await assert.rejects(flow.runRiperPreparation("plan", {}, malformed.hooks), /Invalid RIPER plan result/);
  assert.deepEqual(malformed.events, [["plan", 0]]);
});

test("new preapproval feedback restarts only planning, and execution is a one-way handoff", async () => {
  const preparation = fixture();
  await flow.runRiperPreparation("ready", { feedback: "Revise test scope." }, preparation.hooks);
  assert.deepEqual(preparation.events, ["plan", ["plan", 1], "plan-review", ["plan-review", 2], "ready"]);
  const running = fixture();
  await assert.rejects(flow.runRiperPreparation("execute", { feedback: "Please revise" }, running.hooks), /cannot re-enter/);
  assert.deepEqual(running.events, []);
  assert.equal(flow.riperCanExecute({ phase: "execute" }, "task with progress log"), true);
  assert.equal(flow.riperFinalReview("REVIEW\nNo verification reported."), "No verification reported.");
});

test("control commands only reserve execute in a bound conversation", () => {
  assert.deepEqual(flow.riperCommand("/riper Change parser", false), { name: "riper", args: "Change parser" });
  assert.equal(flow.riperCommand("/execute", false), undefined);
  assert.equal(flow.riperCommand("Please type /execute", true), undefined);
  assert.deepEqual(flow.riperCommand("/execute", true), { name: "execute", args: "" });
});

test("RIPER exposes and dispatches delegation only in execution, within the bound root", async () => {
  const dispatched = [];
  const tools = {
    definitions: ["read_file", "create_file", "run_terminal", "run_subagent", "run_temporary_subagent", "wait_subagent"]
      .map(name => ({ name, parameters: { properties: { folder: {}, path: {} } } })),
    async run(call) { dispatched.push(call.name); return { text: "run" }; },
  };
  const preparation = flow.riperTools(tools, false);
  assert.deepEqual(preparation.definitions.map(tool => tool.name), ["read_file"]);
  assert.equal(Object.hasOwn(preparation.definitions[0].parameters.properties, "folder"), false);
  assert.equal((await preparation.run({ name: "create_file", arguments: '{"path":"app.txt"}' })).error, true);
  assert.equal((await preparation.run({ name: "run_terminal", arguments: "{}" })).error, true);
  assert.equal((await preparation.run({ name: "read_file", arguments: '{"folder":"other"}' })).error, true);
  assert.equal((await preparation.run({ name: "read_file", arguments: '{"path":"app.txt"}' })).text, "run");
  const execution = flow.riperTools(tools, true);
  const delegation = ["run_subagent", "run_temporary_subagent", "wait_subagent"];
  for (const name of delegation) {
    assert.equal(preparation.definitions.some(tool => tool.name === name), false);
    assert.equal((await preparation.run({ name, arguments: "{}" })).error, true);
    const definition = execution.definitions.find(tool => tool.name === name);
    assert.ok(definition);
    assert.equal(Object.hasOwn(definition.parameters.properties, "folder"), false);
    assert.equal((await execution.run({ name, arguments: '{"folder":"other"}' })).error, true);
    assert.equal((await execution.run({ name, arguments: "{}" })).text, "run");
  }
  assert.equal((await execution.run({ name: "create_file", arguments: '{"path":".prophet/./tasks/task.md"}' })).error, true);
  assert.equal((await execution.run({ name: "create_file", arguments: '{"path":"app.txt"}' })).text, "run");
  assert.deepEqual(dispatched, ["read_file", ...delegation, "create_file"]);
});
