import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { appendMcpTools, type McpTool } from "./mcp-client";

type StdioOptions = { command: string; args: string[]; env: Record<string, string>; cwd: string };
type JsonObject = Record<string, unknown>;
const windows = process.platform === "win32";
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function environment(explicit: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.create(null);
  const keys = windows ? ["PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"] : ["PATH", "HOME", "TMPDIR"];
  for (const key of keys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(explicit)) env[windows ? key.toUpperCase() : key] = value;
  return env;
}

// Frame bytes before decoding: a read may split either a UTF-8 character or CRLF.
async function* messages(stdout: Readable): AsyncGenerator<JsonObject> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fragments: Buffer[] = [];
  let size = 0;
  let total = 0;
  for await (const chunk of stdout) {
    const bytes: Buffer = chunk;
    total += bytes.length;
    if (total > 8 * 1024 * 1024) throw new Error("MCP discovery exceeds size limit");
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      size += end - start;
      if (size > 2 * 1024 * 1024) throw new Error("MCP message exceeds size limit");
      fragments.push(bytes.subarray(start, end));
      if (newline < 0) break;
      let message: unknown;
      try { message = JSON.parse(decoder.decode(Buffer.concat(fragments, size))); }
      catch { throw new Error("Invalid MCP JSON line"); }
      if (!object(message) || message.jsonrpc !== "2.0") throw new Error("Invalid MCP JSON-RPC message");
      fragments = [];
      size = 0;
      start = newline + 1;
      yield message;
    }
  }
  throw new Error("MCP stdout ended before a response");
}

export async function discoverStdioTools(options: StdioOptions, signal: AbortSignal, timeoutMs: number): Promise<McpTool[]> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new RangeError("Invalid MCP timeoutMs");
  const expires = performance.now() + timeoutMs;
  let closed = false;
  function ensureActive() {
    if (closed || signal.aborted) throw new Error("MCP discovery cancelled");
    if (performance.now() >= expires) throw new Error("MCP discovery timed out");
  }
  ensureActive();
  function launch() {
    try {
      return spawn(options.command, options.args, {
        cwd: options.cwd, env: environment(options.env), shell: false, windowsHide: true,
        detached: !windows, stdio: ["pipe", "pipe", "ignore"],
      });
    } catch { throw new Error("Cannot start MCP server"); }
  }
  const child = launch();
  const pid = child.pid;
  const lines = messages(child.stdout);
  let fail!: (err: Error) => void;
  const failure = new Promise<never>((_, reject) => { fail = reject; });
  const abort = () => fail(new Error("MCP discovery cancelled"));
  const ioError = () => fail(new Error("MCP server transport failed"));
  child.on("error", ioError);
  child.stdin.on("error", ioError);
  child.stdout.on("error", ioError);
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => fail(new Error("MCP discovery timed out")), timeoutMs);

  function write(fields: JsonObject): Promise<void> {
    ensureActive();
    return new Promise((resolve, reject) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n", err => {
        if (err) reject(new Error("MCP server write failed")); else resolve();
      });
    });
  }
  let nextId = 1;
  async function request(method: string, params: JsonObject): Promise<JsonObject> {
    const id = nextId++;
    await write({ method, params, id });
    for (;;) {
      ensureActive();
      const item = await lines.next();
      if (item.done) throw new Error("Missing MCP response");
      const msg = item.value;
      if (typeof msg.method === "string" && !("result" in msg) && !("error" in msg)) {
        if (!("id" in msg)) continue; // Notifications don't complete a pending request.
        if (typeof msg.id !== "string" && typeof msg.id !== "number") throw new Error("Invalid MCP request ID");
        await write(msg.method === "ping" ? { id: msg.id, result: {} } :
          { id: msg.id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      if (msg.id !== id || "method" in msg || "error" in msg || !object(msg.result)) throw new Error("Invalid or failed MCP response");
      return msg.result;
    }
  }
  async function discover() {
    const init = await request("initialize", { protocolVersion: versions[0], capabilities: {}, clientInfo: { name: "prophet", version: "1" } });
    if (typeof init.protocolVersion !== "string" || !versions.includes(init.protocolVersion)) throw new Error("Unsupported MCP protocol version");
    await write({ method: "notifications/initialized" });
    const tools: McpTool[] = [];
    if (object(init.capabilities) && !("tools" in init.capabilities)) return tools;
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 64; page++) {
      const result = await request("tools/list", cursor === undefined ? {} : { cursor });
      appendMcpTools(tools, result.tools);
      ensureActive();
      if (result.nextCursor === undefined) return tools;
      if (typeof result.nextCursor !== "string" || seen.has(result.nextCursor)) throw new Error("Invalid or repeated MCP cursor");
      cursor = result.nextCursor;
      seen.add(cursor);
    }
    throw new Error("MCP discovery exceeds page limit");
  }
  function terminate(sig: NodeJS.Signals) {
    if (!pid) return false;
    try {
      // Target only this invocation's process group, even if its leader has exited.
      return windows ? child.kill(sig) : process.kill(-pid, sig);
    } catch { return false; }
  }
  try {
    return await Promise.race([discover(), failure]);
  } finally {
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    child.stdin.destroy();
    child.stdout.destroy();
    if (terminate("SIGTERM")) {
      await new Promise<void>(resolve => setTimeout(resolve, 250));
      terminate("SIGKILL");
    }
  }
}
