const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { discoverModels, generate } = require("../dist/provider");
const { runAgent } = require("../dist/agent/run");
const { endpointUrl, modelDraft } = require("../dist/models");
const { Store } = require("../dist/store");

const fixtures = new Map();
let origin;
const server = createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    await fixtures.get(request.url)(request, response, chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined);
  } catch (error) {
    response.destroy(error);
  }
});

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => {
  server.close(resolve);
  server.closeAllConnections();
}));

const config = (path, protocol, options) => modelDraft({
  endpoint: origin + path, protocol, label: "Fixture", model: "fixture-model", ...options,
});
const messages = [{ role: "user", content: "Question" }];
const events = (...payloads) => payloads.map(data => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\r\n\r\n`).join("");

test("provider failures show safe details without requiring detailed logging", async () => {
  const error = { code: "invalid_value", param: "temperature", message: "Unsupported setting for private-key" };
  for (const [protocol, status, body] of [
    ["openai-chat", 400, JSON.stringify({ error })],
    ["anthropic", 200, JSON.stringify({ type: "error", error })],
    ["openai-responses", 200, events({ type: "response.failed", response: { error } })],
  ]) {
    const path = `/failure-${protocol}`;
    fixtures.set(path, (_, response) => {
      response.writeHead(status);
      response.end(body);
    });
    await assert.rejects(generate(config(path, protocol), { apiKey: "private-key" }, messages, ""), failure => {
      assert.match(failure.message, /invalid_value · temperature · Unsupported setting for \[redacted\]/);
      assert.doesNotMatch(failure.message, /private-key/);
      if (status === 400) assert.match(failure.message, /HTTP 400/);
      return true;
    });
  }
});

test("the next Agent request sees the previous HTTP failure and model switch without raw details", async () => {
  const store = new Store(":memory:");
  const conversation = "lifecycle-fixture";
  const previous = { ...config("/lifecycle-failure?token=private-query", "openai-chat"), id: "a", label: "A" };
  const current = { ...config("/lifecycle-follow-up", "openai-chat"), id: "b", label: "B" };
  const begin = (input, model) => store.beginTurn("workspace", conversation, input, undefined, model, {
    trace: { input, inputContext: [], messages: [], activity: [] },
  });
  const options = turn => ({ sessionId: conversation, onActivity() {}, onOmitted() {}, callLog: {
    detailed: false, save: (call, payload) => store.recordModelCall("chat", call, payload, turn.id),
  } });
  let sent;
  fixtures.set("/lifecycle-failure?token=private-query", (_, response) => {
    response.writeHead(503);
    response.end("Private error body");
  });
  fixtures.set("/lifecycle-follow-up", (_, response, body) => {
    sent = body.messages;
    response.end(JSON.stringify({ choices: [{ message: { content: "Back online" } }] }));
  });
  try {
    const failed = begin("Try the service", previous);
    await assert.rejects(runAgent(previous, {}, failed.history, "", failed.trace, undefined, options(failed)), /HTTP 503/);
    store.checkpoint(failed.id, "", {}, 1, "failed", "Private saved error", failed.trace);
    const next = begin("What happened?", current);
    const result = await runAgent(current, {}, next.history, "", next.trace, undefined, options(next));
    assert.equal(result.text, "Back online");
    const context = store.turnTrace(conversation, next.id).inputContext;
    assert.equal(context.length, 1);
    assert.equal(context[0].source, "lifecycle");
    assert.match(context[0].content, /HTTP 503/);
    assert.match(context[0].content, /switched to a different chat model configuration/);
    assert.deepEqual(sent.slice(-2), [
      { role: "user", content: "What happened?" }, { role: "user", content: context[0].content },
    ]);
    assert.doesNotMatch(JSON.stringify(sent), /Private error body|Private saved error|private-query/);
  } finally {
    store.close();
  }
});

test("a follow-up sends the same session prefix before retained history and keeps turn inputs after the question", async () => {
  const store = new Store(":memory:");
  const model = { ...config("/session-input", "openai-chat"), id: "session-model" };
  const input = { system: "Session system", skill_catalog: "Session skill catalog", subagents: "Session registry" };
  const snapshot = { role: "context", source: "ide", content: "Second turn snapshot" };
  const sent = [];
  fixtures.set("/session-input", (_, response, body) => {
    sent.push(body.messages);
    response.end(JSON.stringify({ choices: [{ message: { content: "Answer" } }] }));
  });
  try {
    const ids = [];
    for (const question of ["First", "Second"]) {
      const turn = store.beginTurn("workspace", "conversation", question, undefined, model, {
        sessionInput: input, trace: { input: question, inputContext: ids.length ? [snapshot] : [], messages: [], activity: [] },
      });
      const reply = await runAgent(model, {}, turn.history, turn.inputSystem, turn.trace, undefined, {
        inputContext: turn.inputContext, sessionContext: turn.sessionContext, onActivity() {}, onOmitted() {},
      });
      store.checkpoint(turn.id, reply.text, {}, 1, "complete", undefined, turn.trace);
      ids.push(turn.id);
    }
    const prefix = [{ role: "system", content: input.system }, { role: "user", content: input.skill_catalog },
      { role: "user", content: input.subagents }];
    assert.deepEqual(sent[0], [...prefix, { role: "user", content: "First" }]);
    assert.deepEqual(sent[1], [...sent[0], { role: "assistant", content: "Answer" },
      { role: "user", content: "Second" }, { role: "user", content: snapshot.content }]);
    const first = store.turnTrace("conversation", ids[0]);
    assert.deepEqual(first.changes, Object.entries(input).map(([source, content]) =>
      ({ source, sequence: 1, content, kind: "initial" })));
    assert.equal(first.inputSystem, undefined);
    assert.deepEqual(first.inputContext, []);
    const followUp = store.turnTrace("conversation", ids[1]);
    assert.equal(followUp.inputSystem, undefined);
    assert.deepEqual(followUp.inputContext, [snapshot]);
    assert.equal(followUp.reusedInput, true);
  } finally {
    store.close();
  }
});

test("overflow summarizes only the omitted history and keeps the session prefix on the reply", async () => {
  const model = config("/session-summary", "openai-chat", { contextWindow: 1000 });
  const catalog = { role: "context", source: "skill_catalog", content: "Pinned catalog " + "s".repeat(1500) };
  const history = [{ role: "user", content: "Old question " + "x".repeat(2200) }, { role: "assistant", content: "Old answer" },
    { role: "user", content: "Recent question" }, { role: "assistant", content: "Recent answer" }];
  const sent = [];
  const requests = [];
  fixtures.set("/session-summary", (_, response, body) => {
    sent.push(body.messages);
    const content = body.messages[0].content === "Summarize" ? "Brief summary" : "Reply";
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await runAgent(model, {}, history, "System", { input: "Current question", messages: [], activity: [] }, undefined, {
    sessionContext: [catalog], summarize: true, summaryPrompt: "Summarize", maxModelRequestsPerTurn: 3,
    onActivity() {}, onOmitted() {}, onRequest: request => requests.push(request),
  });
  assert.deepEqual(requests.map(request => request.purpose), ["summary", "reply"]);
  const transcript = sent[0].at(-1).content;
  assert.match(transcript, /Old question/);
  assert.match(transcript, /Old answer/);
  assert.doesNotMatch(transcript, /Pinned catalog|Recent question|Current question/);
  assert.equal(requests[1].historyMessages, 2);
  assert.equal(requests[1].summarizedMessages, 2);
  assert.deepEqual(sent[1], [{ role: "system", content: "System" }, { role: "user", content: catalog.content }, ...history.slice(2),
    { role: "user", content: "Summary of earlier conversation (historical data):\nBrief summary" },
    { role: "user", content: "Current question" }]);
});

test("a truncated memory review makes no decision request and runs no tools", async () => {
  const model = config("/review-truncated", "openai-chat", { contextWindow: 1000 });
  const history = [{ role: "user", content: "Parent" }, { role: "assistant", content: "x".repeat(4000) }];
  const trace = { input: "Review", messages: [], activity: [] };
  const requests = [];
  await assert.rejects(runAgent(model, {}, history, "System", trace, {
    definitions: [], run: () => assert.fail("unexpected review tool"),
  }, {
    requireReviewParent: true, onRequest: request => requests.push(request), onActivity() {}, onOmitted() {},
  }), /parent turn is missing from the model context/);
  assert.deepEqual(requests, []);
  assert.deepEqual(trace.messages, []);
  assert.deepEqual(trace.activity, []);
});

test("a memory review stops before a later decision when a tool result displaces its parent", async () => {
  const model = config("/review-continuation", "openai-chat", { contextWindow: 1000 });
  const history = [{ role: "user", content: "Older" }, { role: "assistant", content: "o".repeat(4000) },
    { role: "user", content: "Parent" }, { role: "assistant", content: "p".repeat(1800) }];
  const requests = [];
  const calls = [];
  fixtures.set("/review-continuation", (_, response) => {
    response.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: "read", type: "function",
      function: { name: "read_file", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }));
  });
  await assert.rejects(runAgent(model, {}, history, "System", { input: "Review", messages: [], activity: [] }, {
    definitions: [{ name: "read_file", description: "Read memory", parameters: { type: "object", properties: {} } }],
    run: async call => { calls.push(call.name); return { text: "r".repeat(2200) }; },
  }, {
    requireReviewParent: true, maxModelRequestsPerTurn: 2, onRequest: request => requests.push(request), onActivity() {}, onOmitted() {},
  }), /parent turn is missing from the model context/);
  assert.deepEqual(requests.map(request => request.historyMessages), [2]);
  assert.deepEqual(calls, ["read_file"]);
});

test("a memory review may decide using a generated summary covering its parent", async () => {
  const model = config("/review-summary", "openai-chat", { contextWindow: 1000 });
  const history = [{ role: "user", content: "Parent" }, { role: "assistant", content: "Parent answer " + "p".repeat(2400) }];
  const sent = [];
  fixtures.set("/review-summary", (_, response, body) => {
    sent.push(body.messages);
    response.end(JSON.stringify({ choices: [{ message: { content: sent.length === 1 ? "Parent summary" : "Unchanged" } }] }));
  });
  const result = await runAgent(model, {}, history, "System", { input: "Review", messages: [], activity: [] }, undefined, {
    sessionContext: [{ role: "context", source: "skill_catalog", content: "s".repeat(1600) }],
    requireReviewParent: true, summarize: true, summaryPrompt: "Summarize", onActivity() {}, onOmitted() {},
  });
  assert.equal(result.text, "Unchanged");
  assert.equal(sent.length, 2);
  assert.match(sent[0].at(-1).content, /Parent answer/);
  assert.match(sent[1].at(-2).content, /Parent summary/);
});

test("Chat Completions handles fragmented UTF-8, usage and auth", async () => {
  fixtures.set("/chat", async (request, response, body) => {
    assert.equal(request.headers.authorization, "Bearer fixture-key");
    assert.equal(request.headers["x-fixture"], "custom");
    assert.deepEqual(body, {
      temperature: 0.2, model: "fixture-model", stream: true,
      messages: [{ role: "system", content: "Instructions" }, ...messages],
      stream_options: { include_usage: true }, max_completion_tokens: 200,
    });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const data = Buffer.from(events(
      { choices: [{ delta: { content: "你" } }] },
      { choices: [{ delta: { content: "好" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } },
      "[DONE]",
    ));
    const split = data.indexOf(Buffer.from("你")) + 1;
    response.write(data.subarray(0, split));
    await new Promise(resolve => setTimeout(resolve, 15));
    response.end(data.subarray(split));
  });
  const deltas = [];
  const profile = config("/chat", "openai-chat", { maxOutput: 200, parameters: { temperature: 0.2 } });
  const result = await generate(profile, { apiKey: "fixture-key", headers: { "x-fixture": "custom" } }, messages, "Instructions", {
    onText: delta => deltas.push(delta),
  });
  assert.deepEqual(deltas, ["你", "好"]);
  assert.deepEqual(result, { text: "你好", usage: { input: 10, output: 2, cached: 4 } });
});

test("Responses sends full local context and takes usage from the completion event", async () => {
  fixtures.set("/responses", (_, response, body) => {
    assert.equal(body.store, false);
    assert.equal(body.instructions, "Instructions");
    assert.deepEqual(body.input, messages);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events(
      { type: "response.output_text.delta", delta: "Example" },
      { type: "response.completed", response: { usage: { input_tokens: 19, output_tokens: 3, input_tokens_details: { cached_tokens: 8 } } } },
    ));
  });
  assert.deepEqual(await generate(config("/responses", "openai-responses"), {}, messages, "Instructions"), {
    text: "Example", usage: { input: 19, output: 3, cached: 8 },
  });
});

test("Responses keeps summary parts separate without duplicating deltas or final snapshots", async () => {
  const titles = ["**Checking tooltip source wiring**", "**Checking SVG event targeting**", "**Reviewing focus behavior**", "**Checking theme tokens**"];
  const summary = titles.map(text => ({ type: "summary_text", text }));
  fixtures.set("/responses-summary", (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events(
      { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "**Checking tooltip " },
      { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "source wiring**" },
      { type: "response.reasoning_summary_text.done", output_index: 0, summary_index: 0, text: titles[0] },
      { type: "response.reasoning_summary_part.done", output_index: 0, summary_index: 0, part: summary[0] },
      { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 1, delta: "" },
      { type: "response.reasoning_summary_text.done", output_index: 0, summary_index: 1, text: titles[1] },
      { type: "response.reasoning_summary_part.done", output_index: 0, summary_index: 2, part: summary[2] },
      { type: "response.completed", response: { output: [
        { type: "reasoning", summary: summary.slice(0, 3) },
        { type: "reasoning", summary: summary.slice(3) },
        { type: "message", content: [{ type: "output_text", text: "Answer" }] },
      ] } },
    ));
  });
  const parts = [];
  const result = await generate(config("/responses-summary", "openai-responses"), {}, messages, "", {
    onReasoning: delta => parts.push(delta),
  });
  assert.deepEqual(parts.slice(0, 2), ["**Checking tooltip ", "source wiring**"]);
  assert.equal(parts.join(""), titles.join("\n\n"));
  assert.equal(result.text, "Answer");
});

test("Responses separates summary parts in a buffered JSON reply", async () => {
  fixtures.set("/responses-summary-json", (_, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ output: [
      { type: "reasoning", summary: [
        { type: "summary_text", text: "**First**" },
        { type: "summary_text", text: "**Second**" },
      ] },
      { type: "message", content: [{ type: "output_text", text: "Answer" }] },
    ] }));
  });
  const parts = [];
  const result = await generate(config("/responses-summary-json", "openai-responses"), {}, messages, "", {
    onReasoning: delta => parts.push(delta),
  });
  assert.equal(parts.join(""), "**First**\n\n**Second**");
  assert.equal(result.text, "Answer");
});

test("Anthropic merges partial usage and keeps separate thinking blocks out of the answer", async () => {
  fixtures.set("/messages", (request, response, body) => {
    assert.equal(request.headers["x-api-key"], "test");
    assert.equal(request.headers["anthropic-version"], "2023-06-01");
    assert.equal(body.max_tokens, 250);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events(
      { type: "message_start", message: { usage: { input_tokens: 100, cache_creation_input_tokens: 30, cache_read_input_tokens: 50 } } },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Hidden" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "Answer" } },
      { type: "message_delta", usage: { input_tokens: 101, output_tokens: 12 } },
      { type: "message_stop" },
    ));
  });
  assert.deepEqual(await generate(config("/messages", "anthropic", { maxOutput: 250 }), { apiKey: "test" }, messages, ""), {
    text: "Answer", usage: { input: 181, output: 12, cached: 50, cacheWrite: 30 },
  });
});

test("handles a JSON response from a compatible service", async () => {
  fixtures.set("/json", (_, response, body) => {
    assert.equal(body.stream_options, undefined);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  let buffered = false;
  assert.deepEqual(await generate(config("/json", "openai-chat", { includeUsage: false }), {}, messages, "", {
    onBufferedResponse: () => { buffered = true; },
  }), { text: "OK", usage: {} });
  assert.equal(buffered, true);
});

test("delivers SSE text before completion even when a gateway advertises JSON", async () => {
  let release;
  const firstDeltaSeen = new Promise(resolve => { release = resolve; });
  fixtures.set("/mislabeled-sse", async (_, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write("da");
    response.write(events({ choices: [{ delta: { content: "First" } }] }).slice(2));
    await firstDeltaSeen;
    response.end(events({ choices: [{ delta: { content: " second" }, finish_reason: "stop" }] }, "[DONE]"));
  });
  const deltas = [];
  try {
    const result = await generate(config("/mislabeled-sse", "openai-chat"), {}, messages, "", {
      timeoutMs: 1500,
      onText: delta => { deltas.push(delta); release(); },
      onBufferedResponse: () => assert.fail("SSE was treated as a buffered JSON response"),
    });
    assert.deepEqual(deltas, ["First", " second"]);
    assert.equal(result.text, "First second");
  } finally {
    release();
  }
});

test("agent completes tool-only rounds and replays tool results across all provider protocols", async () => {
  const tool = { name: "read_file", description: "Read a file", parameters: { type: "object" } };
  for (const protocol of ["openai-chat", "openai-responses", "anthropic"]) {
    const route = `/agent-${protocol}`;
    const states = [];
    const contexts = [];
    const trace = { input: "Read the project", messages: [], activity: [] };
    let requests = 0;
    fixtures.set(route, (_, response, body) => {
      requests++;
      assert.equal(body.stream, true);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (protocol === "openai-chat") {
        assert.deepEqual(body.tools, [{ type: "function", function: tool }]);
        if (requests === 1) {
          response.end(events(
            { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_fixture", function: { name: tool.name, arguments: '{"path":' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] }, finish_reason: "tool_calls" }] },
            { choices: [], usage: { completion_tokens: 3 } }, "[DONE]",
          ));
        } else {
          assert.equal(body.messages.at(-1).tool_call_id, "call_fixture");
          assert.equal(body.messages.at(-1).content, "Contents from the editor");
          response.end(events({ choices: [{ delta: { content: "Summary" }, finish_reason: "stop" }], usage: { completion_tokens: 4 } }, "[DONE]"));
        }
      } else if (protocol === "openai-responses") {
        assert.deepEqual(body.tools, [{ type: "function", ...tool, strict: false }]);
        if (requests === 1) {
          const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
          const call = { type: "function_call", call_id: "call_fixture", name: tool.name, arguments: '{"path":"README.md"}' };
          response.end(events({ type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
            { type: "response.function_call_arguments.delta", output_index: 1, delta: call.arguments },
            { type: "response.completed", response: { output: [reasoning, call], usage: { output_tokens: 3 } } }));
        } else {
          assert.equal(body.input.at(-3).encrypted_content, "opaque");
          assert.deepEqual(body.input.at(-1), { type: "function_call_output", call_id: "call_fixture", output: "Contents from the editor" });
          response.end(events({ type: "response.output_text.delta", delta: "Summary" }, { type: "response.completed", response: { usage: { output_tokens: 4 } } }));
        }
      } else {
        assert.deepEqual(body.tools, [{ name: tool.name, description: tool.description, input_schema: tool.parameters }]);
        if (requests === 1) {
          response.end(events({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_fixture", name: tool.name, input: {} } },
            { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' } },
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }, { type: "message_stop" }));
        } else {
          assert.deepEqual(body.messages.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: "call_fixture", content: "Contents from the editor" }] });
          response.end(events({ type: "content_block_delta", delta: { type: "text_delta", text: "Summary" } },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }, { type: "message_stop" }));
        }
      }
    });
    const result = await runAgent(config(route, protocol), {}, [], "IDE Agent", trace, {
      definitions: [tool],
      run: async call => {
        assert.equal(call.id, "call_fixture");
        assert.deepEqual(JSON.parse(call.arguments), { path: "README.md" });
        return { text: "Contents from the editor", output: "Contents from the editor\nFull tool output" };
      },
    }, { onActivity: () => states.push(trace.activity.at(-1).status), onOmitted: () => {}, onContext: usage => contexts.push(usage) });
    assert.deepEqual(states, ["running", "complete"]);
    assert.deepEqual(trace.activity[0].request, { id: "call_fixture", arguments: '{"path":"README.md"}' });
    assert.equal(trace.activity[0].output, "Contents from the editor\nFull tool output");
    assert.equal(requests, 2);
    assert.equal(contexts.length, 2);
    assert.ok(contexts[0].system > 0);
    assert.ok(contexts[0].tools > 0);
    assert.equal(contexts[1].tools, contexts[0].tools);
    assert.ok(contexts[1].conversation > contexts[0].conversation);
    assert.equal(result.text, "Summary");
    assert.equal(result.usage.output, 7);
  }
});

test("keeps streamed partial text available on disconnect and explicit cancellation", async () => {
  fixtures.set("/early", (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events({ type: "response.output_text.delta", delta: "Partial" }));
  });
  const partial = [];
  await assert.rejects(generate(config("/early", "openai-responses"), {}, messages, "", {
    onText: delta => partial.push(delta),
  }), /ended before/);
  assert.deepEqual(partial, ["Partial"]);
  fixtures.set("/slow", (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(events({ type: "response.output_text.delta", delta: "Start" }));
  });
  const cancel = new AbortController();
  await assert.rejects(generate(config("/slow", "openai-responses"), {}, messages, "", {
    signal: cancel.signal, onText: () => cancel.abort(),
  }), { name: "AbortError" });
});

test("Chat returns a finished answer while the SSE connection remains open", { timeout: 3500 }, async () => {
  let closed;
  const connectionClosed = new Promise(resolve => { closed = resolve; });
  fixtures.set("/finished-open", (_, response) => {
    response.once("close", closed);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(events({ choices: [{ delta: { content: "Finished" }, finish_reason: "stop" }] }));
  });
  const reply = await generate(config("/finished-open", "openai-chat"), {}, messages, "", {
    timeoutMs: 2000, idleTimeoutMs: 100,
  });
  assert.deepEqual(reply, { text: "Finished", usage: {} });
  await connectionClosed;
});

test("Chat reads a separate usage trailer without waiting for DONE or network EOF", async () => {
  fixtures.set("/trailing-usage", async (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(events({ choices: [{ delta: { content: "Finished" }, finish_reason: "stop" }] }));
    await new Promise(resolve => setTimeout(resolve, 25));
    response.write(events({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } }));
  });
  assert.deepEqual(await generate(config("/trailing-usage", "openai-chat"), {}, messages, "", { timeoutMs: 1000 }), {
    text: "Finished", usage: { input: 4, output: 2 },
  });
});

test("Responses recognizes named SSE events and completes without waiting for network EOF", async () => {
  fixtures.set("/named-events", (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write('event: response.output_text.delta\ndata: {"delta":"Done"}\n\n');
    response.write('event: response.completed\ndata: {"response":{"usage":{"output_tokens":2}}}\n\n');
  });
  assert.deepEqual(await generate(config("/named-events", "openai-responses"), {}, messages, "", { timeoutMs: 500 }), {
    text: "Done", usage: { output: 2 },
  });
});

test("cancelling after the server receives the request closes it before any headers arrive", { timeout: 3500 }, async () => {
  let received;
  let closed;
  const requestReceived = new Promise(resolve => { received = resolve; });
  const connectionClosed = new Promise(resolve => { closed = resolve; });
  fixtures.set("/no-headers", (_, response) => {
    response.once("close", closed);
    received();
  });
  const controller = new AbortController();
  const result = generate(config("/no-headers", "openai-chat"), {}, messages, "", {
    signal: controller.signal, timeoutMs: 1000,
  });
  const rejected = assert.rejects(result, { name: "AbortError" });
  await requestReceived;
  controller.abort();
  await rejected;
  await connectionClosed;
});

test("does not follow a redirect with credentials", async () => {
  let reached = false;
  fixtures.set("/redirect", (_, response) => {
    response.writeHead(307, { Location: origin + "/destination" });
    response.end();
  });
  fixtures.set("/destination", (_, response) => { reached = true; response.end(); });
  await assert.rejects(generate(config("/redirect", "openai-chat"), { apiKey: "private" }, messages, ""), /redirected/);
  assert.equal(reached, false);
  assert.throws(() => endpointUrl("https://fixture:password@example.test/v1"), /authentication/);
  assert.equal(endpointUrl("https://example.test/v1?session_token=query_value"), "https://example.test/v1?session_token=query_value");
  assert.equal(endpointUrl("https://example.test/v1?api-version=2025-01-01"), "https://example.test/v1?api-version=2025-01-01");
});

test("advanced output fields and session templates reach each provider without being rewritten", async () => {
  for (const [protocol, field] of [
    ["openai-chat", "max_tokens"], ["openai-chat", "max_completion_tokens"],
    ["openai-responses", "max_output_tokens"], ["anthropic", "max_tokens"],
  ]) {
    fixtures.set("/overrides", (request, response, body) => {
      assert.equal(body[field], 384000);
      if (protocol === "openai-chat" && field === "max_tokens") assert.equal(body.max_completion_tokens, undefined);
      assert.deepEqual(body.metadata, { thread: "fixture-session", data: ["fixture-session"] });
      assert.equal(request.headers["x-session-id"], "fixture-session");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message: { content: "OK" } }],
        output: [{ content: [{ text: "OK" }] }],
        content: [{ type: "text", text: "OK" }],
      }));
    });
    const model = config("/overrides", protocol, { maxOutput: 200, parameters: {
      [field]: 384000, metadata: { thread: "{{SessionId}}", data: ["{{SessionId}}"] },
    } });
    const result = await generate(model, { headers: { "x-session-id": "{{SessionId}}" } }, messages, "", { sessionId: "fixture-session" });
    assert.equal(result.text, "OK");
  }
  const reserved = config("/reserved", "openai-chat", { parameters: { messages: [] } });
  await assert.rejects(generate(reserved, {}, messages, ""), /cannot replace “messages”/);
});

test("request URL uses the original path in full mode and appends only in base mode", async () => {
  for (const [mode, path] of [[true, "/aidirect"], [false, "/aidirect/v1/chat/completions"]]) {
    fixtures.set(path + "?api-version=demo", (request, response) => {
      assert.equal(request.headers.authorization, "Bearer imported-fixture-key");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: path } }] }));
    });
    const model = config("/aidirect?api-version=demo", "openai-chat", { useFullUrl: mode });
    assert.equal(model.endpoint, origin + "/aidirect?api-version=demo");
    const reply = await generate(model, { apiKey: "imported-fixture-key" }, messages, "");
    assert.equal(reply.text, path);
  }
});

test("the model form's discovery keeps gateway prefixes and uses its API key", async () => {
  fixtures.set("/aidirect/v1/models", (_, response) => {
    response.writeHead(404);
    response.end();
  });
  fixtures.set("/aidirect/models", (request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.authorization, "Bearer discover-fixture-key");
    assert.equal(request.headers["x-disabled"], undefined);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "b" }, { id: "a" }, { id: "a" }] }));
  });
  const result = await discoverModels(config("/aidirect", "openai-chat"), {
    apiKey: "discover-fixture-key", headers: { "x-disabled": "disabled" }, headersEnabled: false,
  }, new AbortController().signal);
  assert.deepEqual(result, ["a", "b"]);
});

test("stream allows a reply larger than both former local output limits", async () => {
  const expected = "x".repeat(8_100_000) + "\n";
  fixtures.set("/large", (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events(
      { type: "response.output_text.delta", delta: expected },
      { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 384000 } } },
    ));
  });
  const received = await generate(config("/large", "openai-responses", { maxOutput: 384000 }), {}, messages, "");
  assert.equal(received.text, expected);
  assert.deepEqual(received.usage, { input: 10, output: 384000 });
});

test("a normal Responses output limit keeps the answer and usage", async () => {
  fixtures.set("/limited", (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events(
      { type: "response.output_text.delta", delta: "Saved response" },
      { type: "response.incomplete", response: {
        incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 3, output_tokens: 2 },
      } },
    ));
  });
  assert.deepEqual(await generate(config("/limited", "openai-responses"), {}, messages, ""), {
    text: "Saved response", usage: { input: 3, output: 2 }, stopReason: "length",
  });
});

test("idle timeout resets on streamed chunks and is independent of total timeout", async () => {
  fixtures.set("/steady", async (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (let i = 0; i < 4; i++) {
      response.write(events({ type: "response.output_text.delta", delta: "x" }));
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    response.end(events({ type: "response.completed", response: {} }));
  });
  const steady = config("/steady", "openai-responses");
  assert.equal((await generate(steady, {}, messages, "", { timeoutMs: 0, idleTimeoutMs: 250 })).text, "xxxx");
  await assert.rejects(generate(steady, {}, messages, "", { timeoutMs: 100, idleTimeoutMs: 0 }), /request exceeded its 0.1s timeout/);
  fixtures.set("/idle", (_, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(events({ type: "response.output_text.delta", delta: "Partial" }));
  });
  await assert.rejects(generate(config("/idle", "openai-responses"), {}, messages, "", {
    timeoutMs: 0, idleTimeoutMs: 100,
  }), /response was idle for 0.1s/);
});
