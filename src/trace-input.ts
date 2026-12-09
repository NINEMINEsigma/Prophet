import type { ContextMessage } from "./provider-tools";

const catalogSources = ["skill_catalog", "subagents"] as const;
export const sessionSources = ["system", ...catalogSources] as const;
type Source = typeof sessionSources[number];

export type SessionInput = Record<Source, string | null> & { system: string };
type Entry = { content: string | null; changed?: true } | { from: string };
export type SessionInputRecord = Record<Source, Entry>;
type TurnInput = { inputSystem?: string; inputContext?: readonly ContextMessage[]; sessionInput?: SessionInputRecord };

export function recordSessionInput(candidate: SessionInput, prior: { id: string; input: SessionInputRecord } | undefined,
  read: (id: string) => SessionInputRecord | undefined) {
  const effective = { ...candidate };
  const entry = (source: Source): Entry => {
    const content = candidate[source];
    if (!prior) return { content };
    const previous = prior.input[source];
    const from = "from" in previous ? previous.from : prior.id;
    const original = "from" in previous ? read(from)?.[source] : previous;
    if (!original || "from" in original) throw new Error("A saved session input record is missing.");
    if (original.content !== content) return { content, changed: true };
    if (original.content === null) return { content: null };
    // Reference the original record directly, never a previous turn's reference.
    effective[source] = original.content;
    return { from };
  };
  const record = { system: entry("system"), skill_catalog: entry("skill_catalog"), subagents: entry("subagents") };
  return { record, effective };
}

export function sessionContextMessages(input: SessionInput): ContextMessage[] {
  return catalogSources.flatMap<ContextMessage>(source => {
    const content = input[source];
    return content === null ? [] : [{ role: "context", source, content }];
  });
}

export function assembleTurnContext(messages: readonly ContextMessage[], input: SessionInput): ContextMessage[] {
  return [...messages, ...sessionContextMessages(input)];
}

// Older releases saved the catalog and explicitly requested instructions in one skills message.
// Split only the known serialized array; never interpret arbitrary skill text as session metadata.
function legacyCatalog(content: string) {
  const prefix = "Available workspace skills\n\n";
  if (!content.startsWith(prefix)) return undefined;
  const end = content.indexOf("\n\n", prefix.length);
  const catalog = end === -1 ? content : content.slice(0, end);
  try {
    if (Array.isArray(JSON.parse(catalog.slice(prefix.length)))) {
      return { catalog, instructions: end === -1 ? "" : content.slice(end + 2) };
    }
  } catch { /* Not a known catalog snapshot. */ }
}

function legacyInputs(turn: TurnInput) {
  const perTurn: ContextMessage[] = [];
  let skills: string | null = null;
  let subagents: string | null = null;
  for (const message of turn.inputContext ?? []) {
    if (message.source === "subagents") subagents = message.content;
    else if (message.source === "skill_catalog") skills = message.content;
    else if (message.source === "skills") {
      const split = legacyCatalog(message.content);
      if (!split) perTurn.push(message);
      else {
        skills = split.catalog;
        if (split.instructions) perTurn.push({ ...message, content: split.instructions });
      }
    } else perTurn.push(message);
  }
  return { perTurn, skills, subagents };
}

export function legacySessionRecord(turn: TurnInput): SessionInputRecord | undefined {
  if (turn.inputSystem === undefined) return undefined;
  const { skills, subagents } = legacyInputs(turn);
  return { system: { content: turn.inputSystem }, skill_catalog: { content: skills }, subagents: { content: subagents } };
}

export function traceTurnInputs(turn?: TurnInput) {
  const record = turn?.sessionInput;
  return {
    inputContext: !record && turn?.inputSystem !== undefined && turn.inputContext ? legacyInputs(turn).perTurn : turn?.inputContext,
    reusedInput: record && sessionSources.some(source => "from" in record[source]),
  };
}

export type SessionChange = { sequence: number; source: Source; content: string | null; kind: "initial" | "updated" | "removed" };

