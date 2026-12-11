const protocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const discoveryTimeoutMs = 30_000;
const cleanupTimeoutMs = 1_000;
const maxResponseBytes = 2 * 1024 * 1024;
const maxDiscoveryBytes = 8 * 1024 * 1024;
const maxPages = 64;

type ObjectValue = Record<string, unknown>;
export type McpTool = { name: string; description?: string; inputSchema?: ObjectValue };

// The wire parser supplies JSON values. Reject unsafe keys at any depth before
// passing schemas to consumers that may merge them into other objects.
function readInputSchema(schema: unknown): ObjectValue {
  if (!isObject(schema)) throw new Error("Invalid MCP tool inputSchema");
  const pending: unknown[] = [schema];
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype" ||
          (typeof child === "number" && !Number.isFinite(child))) throw new Error("Unsafe MCP tool inputSchema");
      if (child !== null && typeof child === "object") pending.push(child);
    }
  }
  return schema;
}

function isObject(value: unknown): value is ObjectValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function appendMcpTools(tools: McpTool[], page: unknown): void {
  if (!Array.isArray(page)) throw new Error("Invalid MCP tools list");
  for (const tool of page) {
    if (!isObject(tool) || typeof tool.name !== "string" || !tool.name ||
        (tool.description !== undefined && typeof tool.description !== "string")) throw new Error("Invalid MCP tool metadata");
    const metadata: McpTool = { name: tool.name };
    if (tool.description !== undefined) metadata.description = tool.description;
    if (tool.inputSchema !== undefined) metadata.inputSchema = readInputSchema(tool.inputSchema);
    tools.push(metadata);
  }
}

function rpcResult(message: unknown, id: number, stream: boolean): ObjectValue | undefined {
  if (!isObject(message) || message.jsonrpc !== "2.0") {
    throw new Error("Invalid MCP JSON-RPC message");
  }
  if (message.id !== id || "method" in message) {
    if (stream) return undefined;
    throw new Error("Unexpected MCP response ID or method");
  }
  if ("error" in message) {
    const detail = isObject(message.error) && typeof message.error.message === "string"
      ? message.error.message.slice(0, 512) : "Unknown error";
    throw new Error(`MCP request ${id} failed: ${detail}`);
  }
  if (!isObject(message.result)) throw new Error("Missing MCP result");
  return message.result;
}

// Consume complete SSE lines incrementally, including CRLF split between reads.
function sseParser(id: number) {
  let fragments: string[] = [];
  let data: string[] = [];
  let event = "";
  let afterCr = false;
  return (chunk: string): ObjectValue | undefined => {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (afterCr) {
        afterCr = false;
        if (ch === "\n") { start = i + 1; continue; }
      }
      if (ch !== "\r" && ch !== "\n") continue;
      afterCr = ch === "\r";
      fragments.push(chunk.slice(start, i));
      const line = fragments.join("");
      fragments = [];
      start = i + 1;
      if (!line) {
        if ((!event || event === "message") && data.some(Boolean)) {
          const result = rpcResult(JSON.parse(data.join("\n")), id, true);
          if (result) return result;
        }
        data = [];
        event = "";
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") data.push(value);
        if (field === "event") event = value;
      }
    }
    if (start < chunk.length) fragments.push(chunk.slice(start));
    return undefined;
  };
}

async function readResult(response: Response, id: number, charge: (bytes: number) => void): Promise<ObjectValue> {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json" && type !== "text/event-stream") throw new Error("Unsupported MCP response type");
  if (!response.body) throw new Error("Empty MCP response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parseEvent = type === "text/event-stream" ? sseParser(id) : undefined;
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        bytes += value.byteLength;
        if (bytes > maxResponseBytes) throw new Error("MCP response exceeds size limit");
        charge(value.byteLength);
      }
      const text = decoder.decode(value, { stream: !done });
      if (parseEvent) {
        const result = parseEvent(text);
        if (result) return result;
      } else if (text) parts.push(text);
      if (done) break;
    }
    if (parseEvent) throw new Error("MCP stream ended without a matching response");
    return rpcResult(JSON.parse(parts.join("")), id, false)!;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function discoverMcpTools(endpoint: URL, signal: AbortSignal, timeoutMs = discoveryTimeoutMs): Promise<McpTool[]> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
    throw new RangeError("MCP timeoutMs must be an integer between 1000 and 120000");
  }
  const url = endpoint.href;
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") throw new Error("MCP requires HTTP or HTTPS");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let session: string | null = null;
  let version: string | undefined;
  let nextId = 1;
  let totalBytes = 0;
  function headers() {
    const values: Record<string, string> = { Accept: "application/json, text/event-stream" };
    if (session) values["Mcp-Session-Id"] = session;
    if (version) values["MCP-Protocol-Version"] = version;
    return values;
  }
  async function post(method: string, params?: ObjectValue, id?: number) {
    deadline.throwIfAborted();
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: deadline,
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
    });
    try {
      if (!response.ok) throw new Error(`MCP ${method} returned HTTP ${response.status}`);
      if (method === "initialize") session = response.headers.get("Mcp-Session-Id");
      if (id === undefined) {
        if (response.status !== 202) throw new Error(`Unexpected MCP notification status ${response.status}`);
        return {};
      }
      return await readResult(response, id, bytes => {
        totalBytes += bytes;
        if (totalBytes > maxDiscoveryBytes) throw new Error("MCP discovery exceeds size limit");
      });
    } finally {
      void response.body?.cancel().catch(() => {});
    }
  }
  try {
    const init: ObjectValue = await post("initialize", {
      protocolVersion: protocolVersions[0], capabilities: {}, clientInfo: { name: "prophet", version: "1" },
    }, nextId++);
    if (typeof init.protocolVersion !== "string" || !protocolVersions.includes(init.protocolVersion)) {
      throw new Error("Unsupported MCP protocol version");
    }
    version = init.protocolVersion;
    await post("notifications/initialized");
    if (isObject(init.capabilities) && !("tools" in init.capabilities)) return [];
    const tools: McpTool[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result: ObjectValue = await post("tools/list", cursor === undefined ? {} : { cursor }, nextId++);
      appendMcpTools(tools, result.tools);
      if (result.nextCursor === undefined) return tools;
      if (typeof result.nextCursor !== "string" || cursors.has(result.nextCursor)) throw new Error("Invalid or repeated MCP cursor");
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    throw new Error("MCP discovery exceeds page limit");
  } finally {
    // Cleanup must remain possible after cancellation and must not mask the discovery outcome.
    if (session) {
      try {
        const response = await fetch(url, { method: "DELETE", headers: headers(), redirect: "error", signal: AbortSignal.timeout(cleanupTimeoutMs) });
        void response.body?.cancel().catch(() => {});
      } catch { /* Session termination is best effort. */ }
    }
  }
}
