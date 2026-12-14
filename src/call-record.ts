import { randomUUID } from "node:crypto";
import type { Credentials, ModelDraft } from "./models";
import { asObject } from "./models";
import type { Usage } from "./provider";

export type ModelCallKind = "chat" | "title" | "inline" | "commit" | "test";
export type ModelCallStatus = "complete" | "cancelled" | "failed";

export interface ModelCall {
  id: string;
  session: string;
  round: number;
  modelLabel: string;
  model: string;
  protocol: ModelDraft["protocol"];
  endpoint: string;
  url?: string;
  reasoningEffort?: string;
  thinkingBudget?: number;
  status: ModelCallStatus;
  httpStatus?: number;
  finishReason?: string;
  errorKind?: "configuration" | "transport" | "http" | "provider" | "timeout";
  error?: string;
  createdAt: number;
  duration: number;
  ttfb?: number;
  ttfr?: number;
  ttft?: number;
  usage: Usage;
  total?: number;
  reasoning?: number;
  messages: number;
  tools: number;
  detailed: boolean;
  requestBytes?: number;
  responseBytes: number;
  responseChunks: number;
  format?: "SSE" | "JSON";
}

export interface CallPayload {
  headers?: Record<string, string>;
  request?: string;
  requestTruncated?: boolean;
  response?: string;
  responseTruncated?: boolean;
}

export interface CallLog {
  readonly detailed: boolean;
  save(call: ModelCall, payload?: CallPayload): void;
}

const payloadLimit = 1024 * 1024;
const sensitiveField = /^(?:authorization|proxy-authorization|cookie|set-cookie|x[-_]api[-_]key|api[-_]?key|token|(?:access|refresh|id)[-_]?token|client[-_]?secret|password|secret)$/i;
const publicHeaders = new Set(["accept", "content-type", "anthropic-version"]);

function tokenCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export class CallRecording {
  private readonly started = performance.now();
  private readonly call: ModelCall;
  private readonly payload?: CallPayload;
  private readonly secrets = new Set<string>();
  private responseBuffer?: Buffer;
  private capturedBytes = 0;
  private responseIncomplete = false;

  constructor(model: ModelDraft, credentials: Credentials, session: string, round: number, messages: number, tools: number,
    private readonly log: CallLog) {
    this.remember(credentials.apiKey);
    this.call = {
      id: randomUUID(), session, round, modelLabel: this.redact(model.label), model: this.redact(model.model), protocol: model.protocol,
      endpoint: this.safeUrl(model.endpoint), reasoningEffort: model.reasoningEffort, thinkingBudget: model.thinkingBudget,
      status: "failed", createdAt: Date.now(), duration: 0, usage: {}, messages, tools, detailed: log.detailed,
      responseBytes: 0, responseChunks: 0, errorKind: "configuration",
    };
    if (log.detailed) this.payload = {};
  }

  private remember(value: string | undefined) {
    if (!value) return;
    this.secrets.add(value);
    this.secrets.add(JSON.stringify(value).slice(1, -1));
    this.secrets.add(encodeURIComponent(value.toWellFormed()));
  }

  private redact(value: string) {
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) value = value.replaceAll(secret, "[redacted]");
    return value;
  }

  private safeUrl(value: string) {
    if (!URL.canParse(value)) return "Invalid endpoint";
    const url = new URL(value);
    this.remember(url.username);
    this.remember(url.password);
    for (const [name, param] of [...url.searchParams]) {
      if (sensitiveField.test(name) || param.length >= 8) this.remember(param);
      url.searchParams.set(name, "[redacted]");
    }
    url.username = url.password = "";
    return this.redact(url.href);
  }

  private elapsed() {
    return Math.round(performance.now() - this.started);
  }

  request(url: string, headers: Iterable<[string, string]>, body: string, customHeaders?: Record<string, string>) {
    const custom = new Set(Object.keys(customHeaders ?? {}).map(name => name.toLowerCase()));
    const headersToSave = Object.fromEntries(Array.from(headers, ([name, value]) => {
      if (publicHeaders.has(name) && !custom.has(name)) return [name, value];
      if (sensitiveField.test(name) || value.length >= 8) this.remember(value);
      return [name, "[redacted]"];
    }));
    this.call.url = this.safeUrl(url);
    this.call.endpoint = this.redact(this.call.endpoint);
    this.call.errorKind = "transport";
    this.call.requestBytes = Buffer.byteLength(body);
    if (!this.payload) return;
    this.payload.headers = headersToSave;
    const filtered = this.redact(JSON.stringify(JSON.parse(body), (key, value) => {
      if ((key === "url" || key === "file_data") && typeof value === "string" && value.startsWith("data:video/")) return "[inline video omitted]";
      return sensitiveField.test(key) ? "[redacted]" : value;
    }));
    const bytes = Buffer.from(filtered);
    this.payload.request = bytes.subarray(0, payloadLimit).toString();
    this.payload.requestTruncated = bytes.length > payloadLimit;
  }

  response(status: number) {
    this.call.httpStatus = status;
    this.call.ttfb = this.elapsed();
    this.call.errorKind = status >= 200 && status < 300 ? "provider" : "http";
  }

  chunk(data: Uint8Array) {
    if (!data.length) return;
    this.call.responseBytes += data.length;
    this.call.responseChunks++;
    if (!this.payload || this.capturedBytes >= payloadLimit) return;
    const saved = data.subarray(0, payloadLimit - this.capturedBytes);
    this.responseBuffer ??= Buffer.alloc(payloadLimit);
    this.responseBuffer.set(saved, this.capturedBytes);
    this.capturedBytes += saved.length;
  }

  get detailed() { return this.log.detailed; }

  truncateResponse() {
    this.responseIncomplete = true;
  }

  timeout() {
    this.call.errorKind = "timeout";
  }

  setFormat(format: ModelCall["format"]) {
    this.call.format = format;
  }

  validResponse() {
    this.call.ttfr ??= this.elapsed();
  }

  text(delta: string) {
    this.validResponse();
    if (delta.trim()) this.call.ttft ??= this.elapsed();
  }

  usage(counts: Usage, raw: Record<string, unknown>) {
    this.call.usage = counts;
    this.call.total = tokenCount(raw.total_tokens) ?? this.call.total;
    const output = asObject(raw.output_tokens_details ?? raw.completion_tokens_details);
    this.call.reasoning = tokenCount(output.reasoning_tokens) ?? tokenCount(raw.reasoning_tokens) ?? this.call.reasoning;
  }

  finishReason(value: unknown) {
    if (typeof value === "string" && value) this.call.finishReason = this.redact(value);
  }

  finish(status: ModelCallStatus, error?: unknown) {
    this.call.status = status;
    this.call.duration = this.elapsed();
    if (status === "failed") this.call.error = this.redact(error instanceof Error ? error.message : "Model request failed.");
    else this.call.errorKind = undefined;
    if (this.payload && this.responseBuffer) {
      this.payload.responseTruncated = this.responseIncomplete || this.capturedBytes < this.call.responseBytes;
      const text = this.responseBuffer.toString("utf8", 0, this.capturedBytes);
      const limit = this.payload.responseTruncated ? text.length - Math.max(0, ...Array.from(this.secrets, value => value.length - 1)) : text.length;
      this.payload.response = this.redact(text.slice(0, Math.max(0, limit)));
    }
    this.log.save(this.call, this.payload);
  }
}
