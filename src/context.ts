import type { Message } from "./provider";
import type { ContextMessage, ToolDefinition } from "./provider-tools";

export interface ContextUsage {
  window?: number;
  system: number;
  tools: number;
  conversation: number;
  // Included in conversation, exposed separately for the task-file breakdown.
  task?: number;
  omittedTurns: number;
  overBudget: boolean;
}

// Match local-cursor-server's text estimate and proportional context reserve.
function textTokens(value: string): number {
  const trimmed = value.trim();
  let characters = 0;
  let lines = 0;
  for (const character of trimmed) {
    characters++;
    if (character === "\n") lines++;
  }
  return Math.ceil(characters / 4) + lines;
}

const imageTokens = (url: string) => /^data:image\/(?:gif|webp);/.test(url)
  ? Math.min(32768, Math.max(1024, Math.ceil(url.length / 4096))) : 1024;

const messageTokens = (message: Message) => 8 + textTokens(message.content)
  + (message.role === "user" ? (message.images ?? []).reduce((sum, url) => sum + imageTokens(url), 0) : 0)
  + (message.role === "tool" ? (message.image ? imageTokens(message.image) : 0) + (message.video ? 4096 : 0) + (message.audio ? Math.ceil(message.audio.length / 2000) : 0) : 0) + (message.role === "assistant"
  ? (message.calls ? textTokens(JSON.stringify(message.calls)) : 0) + (message.replay ? textTokens(JSON.stringify(message.replay)) : 0)
  : 0);
const contextBudget = (window: number) => window - Math.floor(window / 10);
const conversationTokens = (messages: readonly Message[]) => messages.reduce((sum, message) => sum + messageTokens(message), 0);

export function turnInput(content: string, images?: readonly string[], injections?: readonly ContextMessage[]): Message[] {
  return [{ role: "user", content, ...(images?.length && { images }) }, ...injections ?? []];
}

function promptTokens(system: string, tools?: readonly ToolDefinition[]) {
  const tokens = textTokens(system);
  // Preserve the estimate for the combined system prompt and serialized tool definitions.
  return { system: tokens, tools: tools ? textTokens(`${system}\n\n${JSON.stringify(tools)}`) - tokens : 0 };
}

function contextError(tokens: number, window: number) {
  return new Error(`This request is estimated at ${tokens.toLocaleString()} input tokens, beyond the selected model's ${window.toLocaleString()}-token context window after its reserve. Shorten the input or use a model with a larger context window.`);
}

export function requireContext(messages: readonly Message[], system: string, window: number | undefined, tools?: readonly ToolDefinition[],
  sessionContext: readonly ContextMessage[] = []) {
  if (window === undefined) return;
  const { usage } = contextPlan(sessionContext, [], messages, system, window, tools);
  if (usage.overBudget) throw contextError(usage.system + usage.tools + usage.conversation, window);
}

function contextPlan(
  sessionContext: readonly ContextMessage[], history: readonly Message[], current: readonly Message[], system: string,
  window: number | undefined, tools?: readonly ToolDefinition[],
): { first: number; usage: ContextUsage } {
  const overhead = promptTokens(system, tools);
  const taskTokens = (messages: readonly Message[]) => conversationTokens(messages.filter(message => message.role === "context" && message.source === "task"));
  const task = taskTokens(sessionContext) + taskTokens(current);
  const breakdown = { ...overhead, ...(task > 0 && { task }) };
  let conversation = conversationTokens(sessionContext) + conversationTokens(current);
  if (window === undefined) {
    return { first: 0, usage: { ...breakdown, conversation: conversation + conversationTokens(history), omittedTurns: 0, overBudget: false } };
  }
  let remaining = contextBudget(window) - overhead.system - overhead.tools - conversation;
  const overBudget = remaining < 0;
  const starts = history.flatMap((message, index) => message.role === "user" ? [index] : []);
  let retained = starts.length;
  let first = history.length;
  while (retained > 0 && remaining > 0) {
    const start = starts[retained - 1];
    const tokens = conversationTokens(history.slice(start, first));
    if (tokens > remaining) break;
    remaining -= tokens;
    conversation += tokens;
    retained--;
    first = start;
  }
  return { first, usage: { window, ...breakdown, conversation, omittedTurns: retained, overBudget } };
}

export function previewContext(
  history: readonly Message[], prompt: Message | readonly Message[], system: string, window: number | undefined, tools?: readonly ToolDefinition[],
  continuation: readonly Message[] = [], sessionContext: readonly ContextMessage[] = [],
): ContextUsage {
  const input = "role" in prompt ? [prompt] : prompt;
  return contextPlan(sessionContext, history, [...input, ...continuation], system, window, tools).usage;
}

export function conversationContext(
  history: readonly Message[], prompt: Message | readonly Message[], system: string, window: number | undefined,
  continuation: readonly Message[] = [], tools?: readonly ToolDefinition[], sessionContext: readonly ContextMessage[] = [],
) {
  const input = "role" in prompt ? [prompt] : prompt;
  const current = [...input, ...continuation];
  const { first, usage } = contextPlan(sessionContext, history, current, system, window, tools);
  if (window !== undefined && usage.overBudget) throw contextError(usage.system + usage.tools + usage.conversation, window);
  return { messages: [...sessionContext, ...history.slice(first), ...current], historyMessages: history.length - first,
    omittedTurns: usage.omittedTurns, usage };
}
