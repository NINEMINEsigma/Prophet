import { randomUUID } from "node:crypto";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { EnvHttpProxyAgent, fetch, Headers, type Response } from "undici";
import { CallRecording, type CallLog } from "./call-record";
import { asObject, requestUrl, type Credentials, type ModelDraft } from "./models";
import { projectMessages, projectTools, ToolOutput, type Message, type Replay, type ToolCall, type ToolDefinition } from "./provider-tools";
export type { Message } from "./provider-tools";

export interface Usage {
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
}

export interface Generation {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly sessionId?: string;
  readonly onText?: (delta: string) => void;
  readonly onReasoning?: (delta: string) => void;
  readonly onBufferedResponse?: () => void;
  readonly onUsage?: (usage: Usage) => void;
  readonly tools?: readonly ToolDefinition[];
  readonly callLog?: CallLog;
  readonly callIndex?: number;
}

// These are the provider defaults in local-cursor-server. Keep transport timeouts
// disabled so the request and stream deadlines below are the only application timers.
export const providerDefaults = { timeoutMs: 60 * 60 * 1000, idleTimeoutMs: 30 * 60 * 1000 };
// Some compatible gateways send finish_reason and leave the SSE connection open.
// This wait is only for optional usage after the model has already finished.
const chatUsageWaitMs = 1000;
const transport = new EnvHttpProxyAgent({
  headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 0 },
});

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    operation.then(
      value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

const reservedParameters = new Set([
  "model", "stream", "messages", "input", "tools", "system", "instructions", "prompt_cache_key",
]);

function sessionValues(value: unknown, session: string): unknown {
  if (typeof value === "string") return value.replaceAll("{{SessionId}}", session);
  if (Array.isArray(value)) return value.map(item => sessionValues(item, session));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sessionValues(item, session)]));
  }
  return value;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asObject) : [];
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function usageFrom(protocol: ModelDraft["protocol"], value: unknown): Usage {
  const usage = asObject(value);
  switch (protocol) {
    case "openai-chat":
      return {
        input: number(usage.prompt_tokens),
        output: number(usage.completion_tokens),
        cached: number(asObject(usage.prompt_tokens_details).cached_tokens),
      };
    case "openai-responses":
      return {
        input: number(usage.input_tokens),
        output: number(usage.output_tokens),
        cached: number(asObject(usage.input_tokens_details).cached_tokens),
      };
    case "anthropic": {
      return {
        input: number(usage.input_tokens),
        output: number(usage.output_tokens),
        cached: number(usage.cache_read_input_tokens),
        cacheWrite: number(usage.cache_creation_input_tokens),
      };
    }
  }
}

function request(model: ModelDraft, secret: Credentials, messages: readonly Message[], system: string, session: string,
  tools?: readonly ToolDefinition[]) {
  const headers = providerHeaders(model.protocol, secret, session,
    { "content-type": "application/json", accept: "text/event-stream, application/json" });
  const extra = model.parametersEnabled === false ? {} : asObject(sessionValues(model.parameters, session));
  for (const key of Object.keys(extra)) {
    if (reservedParameters.has(key)) throw new Error(`Request parameters cannot replace “${key}”. Remove that field from the model's advanced parameters.`);
  }
  const body: Record<string, unknown> = { model: model.model, stream: true, tools: projectTools(model.protocol, tools) };
  const input = projectMessages(model.protocol, messages);
  switch (model.protocol) {
    case "openai-chat":
      Object.assign(body, {
        messages: system ? [{ role: "system", content: system }, ...input] : input,
        ...(model.includeUsage === false ? {} : { stream_options: { include_usage: true } }),
        ...("max_tokens" in extra ? {} : { max_completion_tokens: model.maxOutput }),
        reasoning_effort: model.reasoningEffort,
      });
      break;
    case "openai-responses":
      Object.assign(body, {
        input,
        instructions: system || undefined,
        max_output_tokens: model.maxOutput,
        reasoning: model.reasoningEffort ? { effort: model.reasoningEffort, summary: "auto" } : undefined,
        include: tools?.length ? ["reasoning.encrypted_content"] : undefined,
        store: false,
      });
      break;
    case "anthropic":
      Object.assign(body, {
        messages: input, system: system || undefined, max_tokens: model.maxOutput ?? 65_000,
        thinking: model.thinkingBudget !== undefined ? { type: "enabled", budget_tokens: model.thinkingBudget }
          : model.reasoningEffort ? { type: "adaptive", display: "summarized" } : undefined,
        output_config: model.reasoningEffort ? { effort: model.reasoningEffort } : undefined,
      });
      break;
  }
  const payload = { ...body, ...extra };
  return {
    headers, body: JSON.stringify(payload),
    expectChatUsage: model.protocol === "openai-chat" && asObject(payload.stream_options).include_usage === true,
  };
}

function providerHeaders(protocol: ModelDraft["protocol"], secret: Credentials, session: string,
  defaults: Record<string, string> = { accept: "application/json" }) {
  const headers = new Headers(defaults);
  if (protocol === "anthropic") {
    if (secret.apiKey) headers.set("x-api-key", secret.apiKey);
    headers.set("anthropic-version", "2023-06-01");
  } else if (secret.apiKey) {
    headers.set("authorization", `Bearer ${secret.apiKey}`);
  }
  if (secret.headersEnabled !== false) {
    for (const [name, value] of Object.entries(secret.headers ?? {})) headers.set(name, value.replaceAll("{{SessionId}}", session));
  }
  return headers;
}

export type VideoInput = { bytes: Buffer; mime: string; question: string };


export async function discoverModels(model: Pick<ModelDraft, "endpoint" | "protocol">, secret: Credentials, signal: AbortSignal) {
  const url = new URL(model.endpoint);
  const path = url.pathname.replace(/\/+$/, "");
  const parent = /\/(?:chat\/completions|responses|messages|completions)$/i.test(path)
    ? path.replace(/\/(?:chat\/completions|responses|messages|completions)$/i, "") : undefined;
  const paths = /\/models?$/i.test(path) ? [path] : parent !== undefined ? [`${parent}/models`]
    : /\/v\d+$/.test(path) ? [`${path}/models`] : [`${path}/v1/models`, `${path}/models`];
  url.search = "";
  const headers = providerHeaders(model.protocol, secret, randomUUID());
  let failure = "获取模型失败，请检查服务地址和连接。";
  for (const candidate of paths) {
    url.pathname = candidate;
    try {
      signal.throwIfAborted();
      const response = await abortable(fetch(url, { dispatcher: transport, headers, redirect: "manual", signal }), signal);
      if (response.ok) {
        const data = asObject(await abortable(response.json(), signal));
        if (Array.isArray(data.data)) return [...new Set(objects(data.data).map(item => text(item.id)).filter(Boolean))].sort();
        failure = "获取模型失败，服务返回的模型列表格式无法识别。";
      } else {
        failure = `获取模型失败，服务返回 HTTP ${response.status}。`;
        void response.body?.cancel().catch(() => undefined);
      }
    } catch {
      signal.throwIfAborted();
      failure = "获取模型失败，请检查服务地址和响应格式。";
    }
  }
  throw new Error(failure);
}

function parse(value: string): Record<string, unknown> {
  try {
    const result: unknown = JSON.parse(value);
    if (asObject(result) === result) return asObject(result);
  } catch {
    // Provider bodies may contain credentials or request content.
  }
  throw new Error("The model service returned invalid JSON.");
}

function isModelEvent(protocol: ModelDraft["protocol"], data: Record<string, unknown>, kind: string | undefined) {
  switch (protocol) {
    case "openai-chat": {
      const delta = asObject(objects(data.choices)[0]?.delta);
      return [delta.content, delta.refusal, delta.reasoning, delta.reasoning_content].some(value => typeof value === "string")
        || objects(delta.tool_calls).length > 0;
    }
    case "openai-responses":
      return Boolean(kind && /^response\.(?:output_text|refusal|reasoning(?:_summary)?_text|function_call_arguments)\.delta$/.test(kind))
        || (kind === "response.output_item.added" && ["function_call", "reasoning"].includes(text(asObject(data.item).type)));
    case "anthropic":
      return kind === "content_block_start" || kind === "content_block_delta";
  }
}

export class MediaRequestError extends Error {}

function serviceDiagnostic(raw: string | Record<string, unknown>, secret: Credentials) {
  let detail = text(raw).trim();
  if (detail.startsWith("<")) return "";
  if (typeof raw !== "string" || /^[{[]/.test(detail)) {
    let data: Record<string, unknown>;
    try {
      data = typeof raw === "string" ? asObject(JSON.parse(detail)) : raw;
    } catch { return ""; }
    const response = asObject(data.response);
    const failure = response.error ?? data.error;
    const error = asObject(failure);
    const message = text(error.message) || text(failure) || text(response.message) || text(data.message)
      || text(error.detail) || text(data.detail);
    const fields = [error.type, error.code ?? data.code, error.param ?? data.param, message];
    detail = [...new Set(fields.filter(value => typeof value === "number" || text(value).trim()))].join(" · ");
  }
  for (const value of [secret.apiKey, ...Object.values(secret.headers ?? {})]) {
    if (value) detail = detail.replaceAll(value, "[redacted]");
  }
  return detail.replace(/data:[^\s]+|https?:\/\/\S+|Bearer\s+\S+|sk-[\w-]+|[\w+/=-]{64,}/gi, "[redacted]")
    .replace(/\s+/g, " ").slice(0, 480);
}

async function recordHttpFailure(body: NonNullable<Response["body"]>, recording: CallRecording | undefined, signal: AbortSignal) {
  const chunks: Buffer[] = [];
  const reader = body.getReader();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(500)]);
  let bytes = 0;
  try {
    while (bytes < 64 * 1024) {
      const chunk = await abortable(reader.read(), deadline);
      if (chunk.done) break;
      const part = chunk.value.subarray(0, 64 * 1024 - bytes);
      chunks.push(Buffer.from(part));
      bytes += part.length;
      recording?.chunk(part);
    }
  } catch {
    // Keep the HTTP failure even when the diagnostic body is unavailable.
  } finally {
    if (deadline.aborted || bytes >= 64 * 1024) recording?.truncateResponse();
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function generate(
  model: ModelDraft, secret: Credentials, messages: readonly Message[], system: string, options: Generation = {},
): ReturnType<typeof generateResponse> {
  const session = options.sessionId ?? randomUUID();
  const recording = options.callLog && new CallRecording(model, secret, session, options.callIndex ?? 1,
    messages.length, options.tools?.length ?? 0, options.callLog);
  let failure: { error: unknown } | undefined;
  try {
    return await generateResponse(model, secret, messages, system, options, session, recording);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      recording?.finish(failure ? options.signal?.aborted ? "cancelled" : "failed" : "complete", failure?.error);
    } catch {
      console.warn("Prophet could not save a model call.");
    }
  }
}

async function generateResponse(
  model: ModelDraft, secret: Credentials, messages: readonly Message[], system: string, options: Generation,
  session: string, recording?: CallRecording,
): Promise<{ text: string; usage: Usage; stopReason?: "length" | "incomplete"; calls?: ToolCall[]; replay?: Replay }> {
  const { headers, body, expectChatUsage } = request(model, secret, messages, system, session, options.tools);
  const url = requestUrl(model);
  recording?.request(url, headers, body, secret.headersEnabled !== false ? secret.headers : undefined);
  const toolOutput = options.tools?.length ? new ToolOutput(model.protocol) : undefined;
  const deadline = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const chatUsageWait = new AbortController();
  const readSignal = AbortSignal.any([signal, chatUsageWait.signal]);
  const timeout = options.timeoutMs ?? providerDefaults.timeoutMs;
  const idleTimeout = options.idleTimeoutMs ?? providerDefaults.idleTimeoutMs;
  const total = timeout ? setTimeout(() => deadline.abort(new Error(`The model request exceeded its ${timeout / 1000}s timeout.`)), timeout).unref() : undefined;
  let idle: NodeJS.Timeout | undefined;
  let usageTimer: NodeJS.Timeout | undefined;
  let result = "";
  let stopReason: "length" | "incomplete" | undefined;
  const counters: Usage = {};
  let usage: Usage = {};
  let completed = false;
  let chatFinished = false;
  const append = (delta: string) => {
    if (!delta) return;
    recording?.text(delta);
    result += delta;
    options.onText?.(delta);
  };
  const record = (value: unknown) => {
    const counts = usageFrom(model.protocol, value);
    for (const key of Object.keys(counts) as (keyof Usage)[]) {
      if (counts[key] !== undefined) counters[key] = counts[key];
    }
    usage = { ...counters };
    if (model.protocol === "anthropic" && counters.input !== undefined) {
      usage.input = counters.input + (counters.cached ?? 0) + (counters.cacheWrite ?? 0);
    }
    recording?.usage(usage, asObject(value));
    options.onUsage?.(usage);
  };
  const rejectError = (data: Record<string, unknown>, kind?: string) => {
    if (data.error || kind === "error" || kind === "response.failed" || data.status === "failed") {
      const detail = serviceDiagnostic(data, secret);
      throw new Error(detail ? `Model service error: ${detail}` : "The model service reported a generation error without details.");
    }
  };

  const reasoning = (value: unknown) => {
    if (typeof value === "string" && value) options.onReasoning?.(value);
  };
  const shownReasoningParts = new Set<string>();
  const reasoningPart = (key: string, value: unknown, delta = false) => {
    if (typeof value !== "string" || !value) return;
    const shown = shownReasoningParts.has(key);
    // Keep deltas within a part contiguous, but never run separate summaries together.
    if (!shown || delta) reasoning((!shown && shownReasoningParts.size ? "\n\n" : "") + value);
    shownReasoningParts.add(key);
  };
  const finishResponses = (response: Record<string, unknown>, incomplete: boolean) => {
    if (recording && objects(response.output).some(item => item.type === "function_call" || item.type === "reasoning")) {
      recording.validResponse();
    }
    const needsText = !result;
    objects(response.output).forEach((item, i) => {
      if (item.type === "reasoning") {
        objects(item.summary).forEach((part, j) => reasoningPart(`${i}/${j}`, part.text));
      } else if (needsText) {
        for (const part of objects(item.content)) append(text(part.text) || text(part.refusal));
      }
    });
    record(response.usage);
    recording?.finishReason(asObject(response.incomplete_details).reason ?? response.status ?? (incomplete ? "incomplete" : "completed"));
    if (incomplete) {
      stopReason = asObject(response.incomplete_details).reason === "max_output_tokens" ? "length" : "incomplete";
    }
    completed = true;
  };

  const onEvent = (event: EventSourceMessage) => {
    if (completed) return;
    if (event.data.trim() === "[DONE]") {
      completed = true;
      return;
    }
    const data = parse(event.data);
    const kind = text(data.type) || event.event;
    rejectError(data, kind);
    if (recording && isModelEvent(model.protocol, data, kind)) recording.validResponse();
    toolOutput?.event(data, kind);
    switch (model.protocol) {
      case "openai-chat": {
        const choice = objects(data.choices)[0];
        recording?.finishReason(choice?.finish_reason);
        const delta = asObject(choice?.delta);
        reasoning(delta.reasoning_content || delta.reasoning);
        append(text(asObject(choice?.delta).content) || text(asObject(choice?.delta).refusal));
        if (choice?.finish_reason === "length") stopReason = "length";
        if (choice?.finish_reason === "content_filter") stopReason = "incomplete";
        if (data.usage) record(data.usage);
        const finalUsage = number(asObject(data.usage).completion_tokens) !== undefined;
        if (choice?.finish_reason && !chatFinished) {
          chatFinished = true;
          clearTimeout(idle);
          idle = undefined;
          clearTimeout(total);
          if (expectChatUsage && !finalUsage) {
            usageTimer = setTimeout(() => chatUsageWait.abort(), chatUsageWaitMs).unref();
          } else {
            completed = true;
          }
        } else if (chatFinished && finalUsage) {
          completed = true;
        }
        break;
      }
      case "openai-responses":
        if (kind === "response.reasoning_summary_text.delta" || kind === "response.reasoning_summary_text.done"
          || kind === "response.reasoning_summary_part.done") {
          const key = `${data.output_index ?? 0}/${data.summary_index ?? 0}`;
          reasoningPart(key, data.delta ?? data.text ?? asObject(data.part).text, kind.endsWith(".delta"));
        }
        if (kind === "response.output_text.delta" || kind === "response.refusal.delta") append(text(data.delta));
        if (kind === "response.completed" || kind === "response.incomplete") {
          finishResponses(asObject(data.response), kind === "response.incomplete");
        }
        break;
      case "anthropic":
        if (kind === "content_block_start" && asObject(data.content_block).type === "thinking") {
          reasoningPart(String(data.index ?? 0), asObject(data.content_block).thinking);
        }
        if (kind === "content_block_delta" && asObject(data.delta).type === "thinking_delta") {
          reasoningPart(String(data.index ?? 0), asObject(data.delta).thinking, true);
        }
        if (kind === "message_start") record(asObject(data.message).usage);
        if (kind === "content_block_start" && asObject(data.content_block).type === "text") {
          append(text(asObject(data.content_block).text));
        }
        if (kind === "content_block_delta" && asObject(data.delta).type === "text_delta") {
          append(text(asObject(data.delta).text));
        }
        if (kind === "message_delta") {
          record(data.usage);
          recording?.finishReason(asObject(data.delta).stop_reason);
          if (asObject(data.delta).stop_reason === "max_tokens") stopReason = "length";
        }
        if (kind === "message_stop") completed = true;
        break;
    }
  };

  try {
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await abortable(fetch(url, {
        headers, body, dispatcher: transport, method: "POST", redirect: "manual", signal,
      }), signal);
    } catch {
      signal.throwIfAborted();
      throw new Error("Could not connect to the model endpoint. Check the address, TLS and network connection.");
    }
    recording?.response(response.status);
    if (!response.ok || !response.body) {
      const mediaFailure = [400, 413, 415, 422].includes(response.status) && messages.some(m => m.role === "tool" && m.video);
      const raw = response.body ? await recordHttpFailure(response.body, !mediaFailure && recording?.detailed ? recording : undefined, signal) : "";
      const detail = serviceDiagnostic(raw, secret);
      if (mediaFailure) {
        if (recording?.detailed && detail) recording.chunk(Buffer.from(detail));
        throw new MediaRequestError(`${model.protocol} HTTP ${response.status} on request containing video.${detail ? ` Service diagnostic (untrusted): ${detail}` : ""}`);
      }
      if (response.status >= 300 && response.status < 400) {
        throw new Error("The endpoint redirected the request. Configure its final URL.");
      }
      throw new Error(`The model endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : "."}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let isJson: boolean | undefined;
    let json = "";
    let prefix = "";
    const parser = createParser({ onEvent });
    if (idleTimeout) {
      idle = setTimeout(() => deadline.abort(new Error(`The model response was idle for ${idleTimeout / 1000}s.`)), idleTimeout).unref();
    }
    try {
      while (!completed) {
        const chunk = await abortable(reader.read(), readSignal).catch(error => {
          if (chatUsageWait.signal.aborted && !signal.aborted) return undefined;
          throw error;
        });
        if (!chunk) break;
        signal.throwIfAborted();
        if (chunk.done) break;
        idle?.refresh();
        recording?.chunk(chunk.value);
        let decoded = decoder.decode(chunk.value, { stream: true });
        if (isJson === undefined) {
          prefix += decoded;
          const first = prefix.trimStart()[0];
          if (first === undefined) continue;
          // Gateways may label SSE as JSON. Both formats can be identified from
          // their first non-whitespace character without buffering an SSE event.
          isJson = first === "{" || first === "[";
          recording?.setFormat(isJson ? "JSON" : "SSE");
          decoded = prefix;
          prefix = "";
        }
        if (isJson) json += decoded;
        else parser.feed(decoded);
      }
      if (isJson) {
        const data = parse(json + decoder.decode());
        rejectError(data, text(data.type));
        toolOutput?.finish(data);
        options.onBufferedResponse?.();
        switch (model.protocol) {
          case "openai-chat": {
            const choice = objects(data.choices)[0];
            const message = asObject(choice?.message);
            recording?.finishReason(choice?.finish_reason);
            if (objects(message.tool_calls).length) recording?.validResponse();
            reasoning(message.reasoning_content || message.reasoning);
            append(text(message.content) || text(message.refusal));
            if (choice?.finish_reason === "length") stopReason = "length";
            if (choice?.finish_reason === "content_filter") stopReason = "incomplete";
            break;
          }
          case "openai-responses":
            finishResponses(data, data.status === "incomplete");
            break;
          case "anthropic":
            recording?.finishReason(data.stop_reason);
            if (objects(data.content).length) recording?.validResponse();
            for (const [index, item] of objects(data.content).entries()) {
              if (item.type === "thinking") reasoningPart(String(index), item.thinking);
              if (item.type === "text") append(text(item.text));
            }
            if (data.stop_reason === "max_tokens") stopReason = "length";
            break;
        }
        if (model.protocol !== "openai-responses") record(data.usage);
        completed = true;
      } else if (!completed) {
        parser.feed(decoder.decode() + "\n\n");
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    signal.throwIfAborted();
    if (!completed && !chatFinished) throw new Error("The model stream ended before its completion event.");
    const tools = stopReason ? undefined : toolOutput?.result();
    if (!result && !tools?.calls.length) {
      throw new Error(stopReason === "length" ? "The model reached its output token limit before returning text." : "The model service returned no text.");
    }
    return { text: result, usage, ...(stopReason && { stopReason }), ...(tools?.calls.length && { calls: tools.calls }),
      ...(tools?.replay && { replay: tools.replay }) };
  } catch (error) {
    if (options.signal?.aborted) throw new DOMException("Request cancelled.", "AbortError");
    if (deadline.signal.aborted) {
      recording?.timeout();
      throw deadline.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
    clearTimeout(usageTimer);
    deadline.abort();
  }
}


