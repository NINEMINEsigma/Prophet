const assert = require("node:assert/strict");
const Module = require("node:module");
const { test } = require("node:test");

const originalLoad = Module._load;
let SettingsPanel;
try {
  Module._load = function (name, ...args) {
    return name === "vscode" ? {} : originalLoad.call(this, name, ...args);
  };
  ({ SettingsPanel } = require("../dist/settings-panel"));
} finally {
  Module._load = originalLoad;
}

test("cancelling releases the model panel even if the old test has not settled", async () => {
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  const signals = [];
  const messages = [];
  const panel = { webview: { postMessage: message => { messages.push(message); } } };
  const models = {
    testProfile: (form, signal) => {
      signals.push(signal);
      return form === "old" ? old.promise : next.promise;
    },
  };
  const manager = new SettingsPanel(undefined, models);
  manager.panel = panel;
  const receive = value => manager.receive(panel, value);

  const first = receive({ type: "test", requestId: 1, form: "old" });
  await receive({ type: "cancelTest", requestId: 1 });
  assert.equal(signals[0].aborted, true);

  const second = receive({ type: "test", requestId: 2, form: "next" });
  await receive({ type: "cancelTest", requestId: 1 });
  assert.equal(signals[1].aborted, false);
  old.resolve({ output: "stale" });
  await first;
  assert.deepEqual(messages, []);

  await receive({ type: "test", requestId: 3, form: "another" });
  assert.match(messages[0].error, /仍在进行/);
  next.resolve({ output: "fresh" });
  await second;
  assert.equal(messages[1].requestId, 2);
  assert.equal(messages[1].testResult.output, "fresh");
});
