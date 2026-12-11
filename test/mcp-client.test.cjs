const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { discoverMcpTools } = require("../dist/mcp-client");

async function discoveryFixture(t, firstPageTools) {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") return res.writeHead(200).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    calls.push(method);
    let result;
    if (method === "initialize") {
      res.setHeader("Mcp-Session-Id", "fixture");
      result = { protocolVersion: params.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } };
    } else if (req.headers["mcp-session-id"] !== "fixture") {
      return res.writeHead(400).end();
    } else if (method === "notifications/initialized") {
      return res.writeHead(202).end();
    } else if (method === "tools/list") {
      result = params?.cursor === "second" ? { tools: [] } : {
        tools: firstPageTools, nextCursor: "second",
      };
    } else {
      return res.writeHead(400).end();
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { url: new URL(`http://127.0.0.1:${server.address().port}/mcp`), calls };
}

test("MCP discovery preserves optional schemas across paginated session discovery", async t => {
  const inputSchema = { type: "object", properties: { count: { enum: [0, 1, null] } }, additionalProperties: false };
  const expected = [{ name: "example", description: "Example", inputSchema }, { name: "other" }];
  const { url, calls } = await discoveryFixture(t, expected);
  assert.deepEqual(await discoverMcpTools(url, new AbortController().signal), expected);
  assert.deepEqual(calls, ["initialize", "notifications/initialized", "tools/list", "tools/list"]);
});

test("MCP discovery rejects non-object and unsafe nested input schemas", async t => {
  for (const inputSchema of [null, [], "object", JSON.parse('{"anyOf":[{"__proto__":{}}]}')]) {
    const { url } = await discoveryFixture(t, [{ name: "example", inputSchema }]);
    await assert.rejects(discoverMcpTools(url, new AbortController().signal), /inputSchema/);
  }
});

test("MCP discovery validates timeout milliseconds before contacting the endpoint", async t => {
  const { url, calls } = await discoveryFixture(t, []);
  const { signal } = new AbortController();
  for (const timeout of [999, 120001, 1000.5, NaN, Infinity, "30000", null]) {
    await assert.rejects(discoverMcpTools(url, signal, timeout), /timeoutMs/);
  }
  assert.deepEqual(calls, []);
  for (const timeout of [1000, 120000]) assert.deepEqual(await discoverMcpTools(url, signal, timeout), []);
});
