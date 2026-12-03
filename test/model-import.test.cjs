const assert = require("node:assert/strict");
const { test } = require("node:test");
const { conversationContext, previewContext } = require("../dist/context");
const { decodeProfiles, encodeProfiles, planModelImport } = require("../dist/model-import");

const profile = {
  label: "Example", model: "fixture", protocol: "openai-responses",
  endpoint: "http://192.168.1.10/v1/responses", maxOutput: 384000, contextWindow: 1000000,
};
const saved = { ...profile, id: "selected", credentialId: "before" };

test("re-importing changes updates the existing model and preserves credentials in profiles-only mode", async () => {
  const updated = { ...profile, maxOutput: 500000, parameters: { temperature: 0.25 } };
  const profilesOnly = await planModelImport([{ model: updated }], [saved], async () => {
    throw new Error("Profiles-only import accessed a credential");
  });
  assert.equal(profilesOnly.changes[0].previous.id, "selected");
  assert.equal(profilesOnly.changes[0].secret, undefined);
  const withCredentials = await planModelImport([{ model: updated, secret: { apiKey: "new" } }], [saved], async () => ({ apiKey: "old" }));
  assert.equal(withCredentials.changes[0].previous.id, "selected");
  assert.equal(withCredentials.changes[0].model.maxOutput, 500000);
  assert.equal(withCredentials.changes[0].secret.apiKey, "new");
  const same = await planModelImport([{ model: profile, secret: { apiKey: "old" } }], [saved], async () => ({ apiKey: "old" }));
  assert.equal(same.duplicates, 1);
  assert.equal(same.changes.length, 0);
});

test("distinct configurations with identical addressing survive import", async () => {
  const items = [
    { model: profile, secret: { apiKey: "existing" } },
    { model: { ...profile, maxOutput: 600000 }, secret: { apiKey: "another" } },
  ];
  const plan = await planModelImport(items, [saved], async () => ({ apiKey: "existing" }));
  assert.equal(plan.duplicates, 1);
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0].previous, undefined);
  assert.equal(plan.changes[0].model.maxOutput, 600000);
});

test("credentials identify a single model variant when several use the same address and label", async () => {
  const second = { ...saved, id: "another", credentialId: "other-secret", maxOutput: 300000 };
  const updated = { ...profile, maxOutput: 450000 };
  const result = await planModelImport([
    { model: profile, secret: { apiKey: "first" } },
    { model: updated, secret: { apiKey: "second" } },
  ], [saved, second], async model => ({ apiKey: model.id === saved.id ? "first" : "second" }));
  assert.equal(result.duplicates, 1);
  assert.equal(result.changes[0].previous.id, second.id);
  assert.equal(result.changes[0].secret, undefined);
});

test("re-import repairs an old flattened URL and adds the missing API key without creating a duplicate", async () => {
  const old = { ...profile, protocol: "openai-chat", endpoint: "https://example.test/aidirect/v1/chat/completions", id: "old-model" };
  const restored = { ...profile, protocol: "openai-chat", endpoint: "https://example.test/aidirect", useFullUrl: false };
  const updated = await planModelImport([{ model: restored, secret: { apiKey: "fixture-key" } }], [old], async () => ({}));
  assert.equal(updated.duplicates, 0);
  assert.equal(updated.changes.length, 1);
  assert.equal(updated.changes[0].previous.id, "old-model");
  assert.equal(updated.changes[0].model.endpoint, "https://example.test/aidirect");
  assert.equal(updated.changes[0].model.useFullUrl, false);
  assert.equal(updated.changes[0].secret.apiKey, "fixture-key");
  const decoded = decodeProfiles(encodeProfiles([{ ...restored, credentialId: "secret-storage-reference" }]));
  assert.equal(decoded[0].model.endpoint, restored.endpoint);
  assert.equal(decoded[0].model.useFullUrl, false);
  assert.equal(decoded[0].model.credentialId, undefined);
});

test("Prophet's own export round-trips over 1 MB and 1000 profiles", () => {
  const profiles = Array.from({ length: 1001 }, (_, index) => ({
    ...profile, label: "Model".repeat(30) + index, model: "service/".repeat(40), parameters: { tenant: "x".repeat(1500) },
  }));
  const encoded = encodeProfiles(profiles);
  assert.ok(encoded.byteLength > 1_000_000);
  const decoded = decodeProfiles(encoded);
  assert.equal(decoded.length, profiles.length);
  assert.equal(decoded.at(-1).model.label, profiles.at(-1).label);
  assert.equal(decoded.at(-1).model.model, profiles.at(-1).model);
  assert.equal(decoded.at(-1).model.contextWindow, 1000000);
  assert.equal(decoded.at(-1).model.parameters.tenant.length, 1500);
});

test("conversation budgeting keeps full source text and reports omitted whole turns", () => {
  const history = Array.from({ length: 90 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user", content: String(index) + "x".repeat(1200),
  }));
  const prompt = { role: "user", content: "New prompt" };
  const system = "Rules".repeat(9000);
  const full = conversationContext(history, prompt, system);
  assert.deepEqual(full.messages, [...history, prompt]);
  assert.equal(full.omittedTurns, 0);
  assert.equal(full.usage.window, undefined);
  const trimmed = conversationContext(history, prompt, system, 14000);
  assert.deepEqual(trimmed.messages, [...history.slice(-4), prompt]);
  assert.equal(trimmed.omittedTurns, 43);
  assert.deepEqual(trimmed.usage, previewContext(history, prompt, system, 14000));
  assert.ok(trimmed.usage.conversation < full.usage.conversation);
  const overflow = previewContext(history, prompt, system, 1000);
  assert.equal(overflow.overBudget, true);
  assert.equal(overflow.omittedTurns, 45);
  assert.throws(() => conversationContext(history, prompt, system, 1000), /1,000-token context window|1000-token context window/);
});
