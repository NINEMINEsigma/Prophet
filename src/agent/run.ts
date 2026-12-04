import { conversationContext, type ContextUsage } from "../context";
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

export type AgentTrace = { input: string; messages: Message[]; activity: ToolActivity[] };

type Tools = {
  readonly definitions: readonly ToolDefinition[];
  run(call: ToolCall): Promise<ToolExecution>;
};

export const defaultMaxModelRequestsPerTurn = 100;

export function isModelRequestLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function addUsage(total: Usage, current: Usage): Usage {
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
      ?? (call.name === "load_skill" ? args?.name : undefined);
    return typeof value === "string" ? value.slice(0, 220) : "";
  } catch { return ""; }
}

export async function runAgent(
  model: ModelDraft, secret: Credentials, history: readonly Message[], system: string, trace: AgentTrace,
  tools: Tools | undefined, options: Generation & {
    readonly maxModelRequestsPerTurn?: number;
    readonly onActivity: () => void;
    readonly onOmitted: (turns: number) => void;
    readonly onContext?: (usage: ContextUsage) => void;
  },
) {
  const limit = options.maxModelRequestsPerTurn ?? defaultMaxModelRequestsPerTurn;
  if (!isModelRequestLimit(limit)) {
    throw new Error("Set prophet.agent.maxModelRequestsPerTurn to a non-negative whole number.");
  }
  const started = Date.now();
  const prompt = { role: "user", content: trace.input } as const;
  let usage: Usage = {};
  let text = "";
  let omitted = 0;
  for (let round = 0; limit === 0 || round < limit; round++) {
    options.signal?.throwIfAborted();
    const elapsed = Date.now() - started;
    if (options.timeoutMs && elapsed >= options.timeoutMs) throw new Error("The agent reached its total request timeout.");
    const context = conversationContext(history, prompt, system, model.contextWindow, trace.messages, tools?.definitions);
    const { messages, omittedTurns } = context;
    options.onContext?.(context.usage);
    if (omittedTurns > omitted) {
      omitted = omittedTurns;
      options.onOmitted(omittedTurns);
    }
    let hasText = false;
    const result = await generate(model, secret, messages, system, {
      ...options,
      timeoutMs: options.timeoutMs ? options.timeoutMs - elapsed : options.timeoutMs,
      tools: tools?.definitions,
      callIndex: round + 1,
      onText: delta => {
        const visible = !hasText && text ? `\n\n${delta}` : delta;
        hasText = true;
        text += visible;
        options.onText?.(visible);
      },
      onUsage: current => options.onUsage?.(addUsage(usage, current)),
    });
    usage = addUsage(usage, result.usage);
    trace.messages.push({ role: "assistant", content: result.text, calls: result.calls, replay: result.replay });
    if (!tools || !result.calls?.length) return { text, usage, stopReason: result.stopReason };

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
  throw new Error(`The agent reached its limit of ${limit} model ${limit === 1 ? "request" : "requests"} in one turn. Change the limit in Prophet Settings → Agent.`);
}
