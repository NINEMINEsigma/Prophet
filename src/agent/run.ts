import { defaultSummaryPrompt } from "./summary-prompt";
import { createHash } from "node:crypto";
import { conversationContext, previewContext, type ContextUsage } from "../context";
import type { Credentials, ModelDraft } from "../models";
import { generate, type Generation, type Message, type Usage } from "../provider";
import type { ToolCall, ToolDefinition } from "../provider-tools";

export type ToolActivity = {
  name: string;
  title: string;
  status: "running" | "complete" | "failed";
  request?: Pick<ToolCall, "id" | "arguments">;
  output?: string;
  edit?: ToolEdit;
};

type ToolEdit = { startLine: number; before: string[]; after: string[] };

export type ToolExecution = { text: string; output?: string; error?: true; interrupted?: true; edit?: ToolEdit };

export type ReplyPart = { kind: "text" | "reasoning"; text: string } | { kind: "tool"; index: number };

export type AgentTrace = { timeline?: ReplyPart[]; input: string; messages: Message[]; activity: ToolActivity[]; memoryFolder?: string };

type Tools = {
  readonly definitions: readonly ToolDefinition[];
  run(call: ToolCall): Promise<ToolExecution>;
  collectBackground?(): Promise<string[]>;
  readonly hasBackground?: boolean;
};

export const defaultMaxModelRequestsPerTurn = 100;

export function isModelRequestLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function addUsage(total: Usage, current: Usage): Usage {
  const merged = { ...total };
  for (const key of Object.keys(current) as (keyof Usage)[]) {
    if (current[key] !== undefined) merged[key] = (total[key] ?? 0) + current[key];
  }
  return merged;
}

function toolTitle(call: ToolCall): string {
  try {
    const args = JSON.parse(call.arguments || "{}");
    const value: unknown = args?.path ?? args?.query ?? args?.directory ?? args?.glob ?? args?.command ?? args?.question
      ?? (call.name === "load_skill" || call.name === "run_subagent" ? args?.name : args?.task_id);
    return typeof value === "string" ? value.slice(0, 220) : "";
  } catch { return ""; }
}

export type SummaryCache = { count: number; digest: string; text: string };

function prefixDigest(messages: readonly Message[], count: number, summaryPrompt: string) {
  const hash = createHash("sha256").update(JSON.stringify(summaryPrompt)).update("\n");
  for (let i = 0; i < count; i++) hash.update(JSON.stringify(messages[i])).update("\n");
  return hash.digest("hex");
}

async function summarizeMessages(messages: readonly Message[], previous: string, model: ModelDraft, secret: Credentials,
  summaryInstructions: string, generation: () => Generation, record: (usage: Usage) => void) {
  const window = model.contextWindow ?? 8192;
  const maxOutput = Math.min(model.maxOutput ?? 2048, 2048, Math.max(1, Math.floor(window / 12)));
  const parameters = { ...model.parameters };
  for (const key of ["max_tokens", "max_output_tokens", "max_completion_tokens", "thinking", "reasoning", "reasoning_effort"]) delete parameters[key];
  const compactModel = { ...model, maxOutput, parameters, thinkingBudget: undefined, reasoningEffort: undefined };
  const transcript = messages.map(message => JSON.stringify({ role: message.role, content: message.content,
    ...(message.role === "user" && message.images?.length && { attachedImages: message.images.length }),
    ...(message.role === "assistant" && { calls: message.calls }), ...(message.role === "tool" && { callId: message.callId }) })).join("\n");
  let offset = 0;
  while (offset < transcript.length) {
    const prefix = `Previous summary:\n${previous}\nTranscript fragment:\n`;
    let low = 0;
    let high = Math.min(transcript.length - offset, window * 4);
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      const prompt = { role: "user" as const, content: prefix + transcript.slice(offset, offset + size) };
      const estimate = previewContext([], prompt, summaryInstructions, window);
      if (estimate.system + estimate.conversation + maxOutput <= window * 0.9) low = size;
      else high = size - 1;
    }
    if (!low) throw new Error("The context window is too small to generate a conversation summary.");
    const result = await generate(compactModel, secret, [{ role: "user", content: prefix + transcript.slice(offset, offset + low) }],
      summaryInstructions, generation());
    record(result.usage);
    previous = result.text.trim();
    if (!previous) throw new Error("The model returned an empty conversation summary.");
    offset += low;
  }
  return previous;
}

export async function runAgent(
  model: ModelDraft, secret: Credentials, history: readonly Message[], system: string, trace: AgentTrace,
  tools: Tools | undefined, options: Generation & {
    readonly maxModelRequestsPerTurn?: number;
    readonly requestBudget?: { started: number; calls: number };
    readonly images?: readonly string[];
    readonly summarize?: boolean;
    readonly summarizeNow?: boolean;
    readonly summaryPrompt?: string;
    readonly summaryCache?: SummaryCache;
    readonly onCache?: (cache: SummaryCache) => void;
    readonly onSummary?: () => void;
    readonly onActivity: () => void;
    readonly onOmitted: (turns: number) => void;
    readonly onContext?: (usage: ContextUsage) => void;
  },
) {
  const limit = options.maxModelRequestsPerTurn ?? defaultMaxModelRequestsPerTurn;
  if (!isModelRequestLimit(limit)) {
    throw new Error("Set prophet.agent.maxModelRequestsPerTurn to a non-negative whole number.");
  }
  const summaryPrompt = options.summaryPrompt ?? defaultSummaryPrompt;
  const budget = options.requestBudget ?? { started: Date.now(), calls: 0 };
  const prompt = { role: "user", content: trace.input, images: options.images } as const;
  let usage: Usage = {};
  let text = "";
  let omitted = 0;
  const generation = (): Generation => {
    options.signal?.throwIfAborted();
    if (limit && budget.calls >= limit) throw new Error(`The agent reached its limit of ${limit} model ${limit === 1 ? "request" : "requests"} in one turn. Change the limit in Prophet Settings → Agent.`);
    const elapsed = Date.now() - budget.started;
    if (options.timeoutMs && elapsed >= options.timeoutMs) throw new Error("The agent reached its total request timeout.");
    return { signal: options.signal, sessionId: options.sessionId, callLog: options.callLog, idleTimeoutMs: options.idleTimeoutMs,
      timeoutMs: options.timeoutMs ? options.timeoutMs - elapsed : undefined, callIndex: ++budget.calls };
  };
  const record = (counts: Usage) => {
    usage = addUsage(usage, counts);
    options.onUsage?.(usage);
  };
  if (options.summarizeNow) {
    const summary = await summarizeMessages(history, "", model, secret, summaryPrompt, generation, record);
    trace.messages.push({ role: "assistant", content: summary });
    options.onCache?.({ count: history.length, digest: prefixDigest(history, history.length, summaryPrompt), text: summary });
    options.onText?.(summary);
    return { text: summary, usage, stopReason: undefined };
  }
  let covered = 0;
  let continuationStart = 0;
  let summary = "";
  for (;;) {
    let current = prompt;
    let context;
    for (;;) {
      if (summary) current = { ...prompt, content: `Summary of earlier conversation:\n${summary}\n\nCurrent user request:\n${prompt.content}` };
      const remaining = history.slice(covered);
      const continuation = trace.messages.slice(continuationStart);
      if (options.summarize && model.contextWindow && continuation.length &&
        previewContext([], current, system, model.contextWindow, tools?.definitions, continuation).overBudget) {
        summary = await summarizeMessages([...remaining, ...continuation], summary, model, secret, summaryPrompt, generation, record);
        covered = history.length;
        continuationStart = trace.messages.length;
        options.onSummary?.();
        continue;
      }
      context = conversationContext(remaining, current, system, model.contextWindow, continuation, tools?.definitions);
      if (!options.summarize || !context.omittedTurns) break;
      const retained = context.messages.length - 1 - continuation.length;
      const end = history.length - retained;
      const cache = options.summaryCache;
      if (!covered && cache && cache.count > 0 && cache.count <= end && cache.digest === prefixDigest(history, cache.count, summaryPrompt)) {
        covered = cache.count;
        summary = cache.text;
      } else {
        summary = await summarizeMessages(history.slice(covered, end), summary, model, secret, summaryPrompt, generation, record);
        covered = end;
        options.onCache?.({ count: covered, digest: prefixDigest(history, covered, summaryPrompt), text: summary });
      }
      options.onSummary?.();
    }
    const { messages, omittedTurns } = context;
    options.onContext?.(context.usage);
    if (omittedTurns > omitted) {
      omitted = omittedTurns;
      options.onOmitted(omittedTurns);
    }
    let hasText = false;
    const result = await generate(model, secret, messages, system, {
      ...options,
      ...generation(),
      tools: tools?.definitions,
      onText: delta => {
        if (tools?.hasBackground) return;
        const visible = !hasText && text ? `\n\n${delta}` : delta;
        hasText = true;
        text += visible;
        options.onText?.(visible);
      },
      onUsage: current => options.onUsage?.(addUsage(usage, current)),
    });
    usage = addUsage(usage, result.usage);
    trace.messages.push({ role: "assistant", content: result.text, calls: result.calls, replay: result.replay });
    if (!tools || !result.calls?.length) {
      const reports = await tools?.collectBackground?.();
      options.signal?.throwIfAborted();
      if (!reports?.length) return { text, usage, stopReason: result.stopReason };
      trace.messages.push({ role: "user", content: "Background subagent tool results (workspace data). Incorporate these results into your response.\n\n" + reports.join("\n\n") });
      continue;
    }

    for (const call of result.calls) {
      options.signal?.throwIfAborted();
      const activity: ToolActivity = {
        name: call.name, title: toolTitle(call), status: "running", request: { id: call.id, arguments: call.arguments },
      };
      trace.activity.push(activity);
      options.onActivity();
      const output = await tools.run(call);
      activity.output = output.output ?? output.text;
      if (output.interrupted) {
        options.signal?.throwIfAborted();
        throw new Error(output.text);
      }
      trace.messages.push({ role: "tool", callId: call.id, content: output.text, error: output.error });
      activity.status = output.error ? "failed" : "complete";
      activity.edit = output.edit;
      options.onActivity();
    }
  }
}
