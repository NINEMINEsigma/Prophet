import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { memoryUnchanged } from "./agent/memory-update-prompt";
import { lifecycleContext, modelProfile, profileChanged, type ModelProfile } from "./agent/lifecycle";
import { riperRoles, type RiperPhase, type RiperRole } from "./agent/riper-phase";
import type { AgentTrace, ToolActivity } from "./agent/run";
import type { ContextUsage } from "./context";
import type { CallPayload, ModelCall, ModelCallKind } from "./call-record";
import { turnInput } from "./context";
import type { Model } from "./models";
import type { Message, Usage } from "./provider";
import type { ContextMessage } from "./provider-tools";
import { legacySessionRecord, recordSessionInput, sessionContextMessages, sessionSources, traceTurnInputs,
  type SessionChange, type SessionInput, type SessionInputRecord } from "./trace-input";

// Only read the saved assembly fields, never the complete tool/response timelines, for the session view.
const assemblyColumns = `id, sequence, json_extract(agent, '$.sessionInput') AS record,
  json_extract(agent, '$.inputSystem') AS system,
  CASE WHEN json_type(agent, '$.inputSystem') = 'text' THEN (
    SELECT json_group_array(json(j.value)) FROM json_each(agent, '$.inputContext') j
    WHERE json_extract(j.value, '$.source') IN ('skills', 'skill_catalog', 'subagents')
  ) END AS catalogs`;
// Physical sequence orders writes; hidden review branches must not move the edit guard.
const visibleTurn = `json_type(agent, '$.memorySource') IS NOT 'text'`;
const hasAssembly = `(json_type(agent, '$.sessionInput') = 'object' OR json_type(agent, '$.inputSystem') = 'text')
  AND COALESCE(json_extract(agent, '$.summaryOnly'), 0) = 0 AND ${visibleTurn}`;

// A retry can correct the memory-root prefix or separators, but the region and
// entire entry path must identify the file. A basename alone is not evidence.
function memoryReadTarget(item: ToolActivity): string | undefined {
  if (!item.request) return undefined;
  try {
    const args = JSON.parse(item.request.arguments);
    if (typeof args?.path !== "string" || (args.folder !== undefined && typeof args.folder !== "string")) return undefined;
    const path = args.path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    const match = /^(?:(?:\.prophet\/)?memory\/)?((?:profile|people|topics|lessons|events)\/(?:MEMORY\.md|details\/[^/\r\n]+\.md))$/.exec(path);
    return match ? JSON.stringify([args.folder, match[1]]) : undefined;
  } catch {
    return undefined;
  }
}

function memoryReadsResolved(activity: readonly ToolActivity[]): boolean {
  const pending = new Set<string>();
  for (const item of activity) {
    if (item.name !== "read_file") return false;
    if (item.status === "failed") {
      const target = memoryReadTarget(item);
      if (!target) return false;
      pending.add(target);
    } else if (item.status === "complete") {
      if (pending.size) {
        const target = memoryReadTarget(item);
        if (target) pending.delete(target);
      }
    } else return false;
  }
  return pending.size === 0;
}

function assemblyRecord(row: Record<string, unknown>): SessionInputRecord | undefined {
  if (typeof row.record === "string") return JSON.parse(row.record) as SessionInputRecord;
  if (typeof row.system === "string") return legacySessionRecord({ inputSystem: row.system,
    inputContext: typeof row.catalogs === "string" ? JSON.parse(row.catalogs) : undefined });
}

export interface Conversation {
  id: string;
  title: string;
  updated: number;
}

export interface SelectionReference {
  kind?: "selection";
  token: string;
  uri: string;
  text: string;
  start: [number, number];
  end: [number, number];
}

export type ChatReference = SelectionReference
  | { kind: "directory"; token: string; text: string; uri: string }
  | { kind: "file"; token: string; text: string; uri: string }
  | { kind: "conversation"; token: string; text: string; conversation: string };

export interface Attachment {
  images?: string[];
  label?: string;
  text?: string;
  references?: ChatReference[];
}

// RIPER preparation can alternate between planning and review within one reply.
function chatPhases(trace?: AgentTrace) {
  const phases: { at: number; phase: RiperPhase }[] = [];
  if (trace?.riperIsolated) {
    const roles = Object.keys(riperRoles) as RiperRole[];
    trace.timeline?.forEach((part, at) => {
      if (part.kind !== "subagent") return;
      const child = trace.subagents?.[part.index];
      const phase = roles.find(role => riperRoles[role] === child?.name);
      if (phase) phases.push({ at, phase });
    });
    if (!phases.length) {
      for (const request of trace.requests ?? []) {
        const phase = request.riperPhase ?? roles.find(role => riperRoles[role] === request.subagent);
        if (phase && phases.at(-1)?.phase !== phase) phases.push({ at: request.at, phase });
      }
    }
  } else if (trace?.requests?.some(request => request.riperPhase === "execute")) {
    phases.push({ at: 0, phase: "execute" });
  }
  return phases.length ? phases : undefined;
}

export interface Turn {
  id: string;
  phases?: ReturnType<typeof chatPhases>;
  question: string;
  attachment?: Attachment;
  activity?: ToolActivity[];
  timeline?: AgentTrace["timeline"];
  answer: string;
  modelLabel: string;
  status: "running" | "complete" | "cancelled" | "failed" | "interrupted";
  error?: string;
  hasCalls?: boolean;
}

export interface TurnTarget {
  id: string;
  head: string;
}

type CallKind = Exclude<ModelCallKind, "chat">;
type Call = {
  kind: CallKind;
  modelLabel: string;
  status: "complete" | "cancelled" | "failed";
  usage: Usage;
  duration: number;
};

export type ModelCallSummary = ModelCall & { kind: ModelCallKind; sequence: number; turn?: string };

type BranchMessage = { role: "assistant" | "tool" | "context"; content: string; name?: string;
  calls?: { name: string; arguments: string }[] };

function projectBranchMessages(messages: readonly Message[]): BranchMessage[] {
  const projected: BranchMessage[] = [];
  const names = new Map<string, string>();
  for (const message of messages) {
    const { role, content } = message;
    if (role === "assistant") {
      const calls = message.calls?.map(call => {
        names.set(call.id, call.name);
        return { name: call.name, arguments: call.arguments };
      });
      projected.push({ role, content, ...(calls?.length && { calls }) });
    } else if (role === "tool") {
      const name = names.get(message.callId);
      projected.push({ role, content, ...(name && { name }) });
    } else if (role === "context") {
      projected.push({ role, content });
    }
  }
  return projected;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(readonly filename: string) {
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec("PRAGMA busy_timeout = 1500; PRAGMA foreign_keys = ON;");
      this.transaction(() => {
        const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 8) return;
        if (version === 7) return this.createAutoTitleSchema();
        if (version === 5 || version === 6) {
          if (version === 5) this.db.exec("ALTER TABLE discarded_memory_reviews ADD COLUMN messages TEXT");
          return this.createReviewRecordSchema();
        }
        if (version === 4) return this.createMemoryBranchSchema();
        if (version === 1 || version === 2) {
          this.db.exec("ALTER TABLE turns ADD COLUMN agent TEXT;");
        } else if (version === 0) {
          this.db.exec(`
            CREATE TABLE models (id TEXT PRIMARY KEY, definition TEXT NOT NULL) STRICT;
            CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
            CREATE TABLE conversations (
              id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX conversations_workspace ON conversations(workspace, updated DESC);
            CREATE TABLE turns (
              id TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
              sequence INTEGER NOT NULL, question TEXT NOT NULL, attachment TEXT, agent TEXT, answer TEXT NOT NULL DEFAULT '',
              modelLabel TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
              input INTEGER, output INTEGER, cached INTEGER, cacheWrite INTEGER, duration INTEGER,
              UNIQUE (conversation, sequence)
            ) STRICT;
            CREATE TABLE calls (
              id INTEGER PRIMARY KEY, kind TEXT NOT NULL, modelLabel TEXT NOT NULL, status TEXT NOT NULL,
              input INTEGER, output INTEGER, cached INTEGER, cacheWrite INTEGER, duration INTEGER NOT NULL
            ) STRICT;
          `);
        } else if (version !== 3) {
          throw new Error("This Prophet database uses an unsupported schema version.");
        }
        this.db.exec(`
          CREATE TABLE model_call_details (
            sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL, turn TEXT REFERENCES turns(id) ON DELETE CASCADE,
            summary TEXT NOT NULL, payload TEXT
          ) STRICT;
          CREATE INDEX model_call_details_turn ON model_call_details(turn, sequence DESC);
        `);
        this.createMemoryBranchSchema();
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private createMemoryBranchSchema() {
    this.db.exec(`
      CREATE TABLE discarded_memory_reviews (
        id TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        request TEXT NOT NULL, answer TEXT NOT NULL, modelLabel TEXT NOT NULL, error TEXT, messages TEXT
      ) STRICT;
      CREATE INDEX discarded_memory_parent ON discarded_memory_reviews(parent);
      CREATE INDEX retained_memory_parent ON turns(conversation, json_extract(agent, '$.memorySource'), sequence)
        WHERE json_type(agent, '$.memorySource') = 'text';
      CREATE INDEX visible_turn_sequence ON turns(conversation, sequence) WHERE ${visibleTurn};
    `);
    this.createReviewRecordSchema();
  }

  private createReviewRecordSchema() {
    this.db.exec(`
      ALTER TABLE discarded_memory_reviews ADD COLUMN record TEXT;
      CREATE TABLE archived_review_payloads (
        id TEXT PRIMARY KEY, review TEXT NOT NULL REFERENCES discarded_memory_reviews(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX archived_payload_review ON archived_review_payloads(review);
    `);
    this.createAutoTitleSchema();
  }

  private createAutoTitleSchema() {
    // NULL locks the title (including all existing conversations); an empty string
    // is eligible, and a turn UUID permanently consumes that one attempt.
    this.db.exec(`ALTER TABLE conversations ADD COLUMN autoTitleTurn TEXT;
      PRAGMA user_version = 8;`);
  }

  close() {
    this.db.close();
  }

  private transaction<T>(operation: () => T, mode: "IMMEDIATE" | "DEFERRED" = "IMMEDIATE"): T {
    this.db.exec(`BEGIN ${mode}`);
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  backup(destination: string) {
    this.db.prepare("VACUUM INTO ?").run(destination);
  }

  models(): Model[] {
    return this.db.prepare("SELECT definition FROM models ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.definition)) as Model);
  }

  saveModels(models: readonly Model[], previous: readonly Model[] = []) {
    const current = new Map(previous.map(model => [model.id, model]));
    const save = this.db.prepare(`
      INSERT INTO models (id, definition) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET definition = excluded.definition
    `);
    this.transaction(() => {
      for (const model of models) {
        const match = current.get(model.id);
        if (match) this.replaceModel(match, model);
        else save.run(model.id, JSON.stringify(model));
      }
    });
  }

  replaceModel(previous: Model, next: Model) {
    const changed = this.db.prepare("UPDATE models SET definition = ? WHERE id = ? AND definition = ?")
      .run(JSON.stringify(next), previous.id, JSON.stringify(previous));
    if (!changed.changes) throw new Error("This model was changed in another window. Reopen Manage Models to refresh it.");
  }

  removeModel(model: Model) {
    const changed = this.db.prepare("DELETE FROM models WHERE id = ? AND definition = ?")
      .run(model.id, JSON.stringify(model));
    if (!changed.changes) throw new Error("This model was changed in another window. Reopen Manage Models to refresh it.");
  }

  preference(key: string): string | undefined {
    return this.db.prepare("SELECT value FROM preferences WHERE key = ?").get(key)?.value as string | undefined;
  }

  setPreference(key: string, value: string) {
    this.db.prepare(`
      INSERT INTO preferences (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  conversations(workspace: string): Conversation[] {
    return this.db.prepare(`
      SELECT id, title, updated FROM conversations WHERE workspace = ? ORDER BY updated DESC, id
    `).all(workspace) as unknown as Conversation[];
  }

  headTurnId(conversation: string): string | undefined {
    return this.db.prepare(`SELECT id FROM turns WHERE conversation = ? AND ${visibleTurn} ORDER BY sequence DESC LIMIT 1`)
      .get(conversation)?.id as string | undefined;
  }

  turnCount(conversation: string): number {
    return Number(this.db.prepare(`SELECT COUNT(*) AS count FROM turns WHERE conversation = ? AND ${visibleTurn}`).get(conversation)?.count);
  }

  turnPage(conversation: string, limit: number) {
    // The head guards edits to the displayed turns, so it must come from the same snapshot.
    return this.transaction(() => ({
      turns: this.turns(conversation, limit),
      physicalHead: this.headTurnId(conversation),
      count: this.turnCount(conversation),
    }), "DEFERRED");
  }

  turns(conversation: string, limit = -1): Turn[] {
    return this.db.prepare(`
      SELECT id, question, attachment, agent, answer, modelLabel, status, error,
        EXISTS(SELECT 1 FROM model_call_details WHERE turn = recent.id) AS hasCalls FROM (
        SELECT id, question, attachment, agent, answer, modelLabel, status, error, sequence
        FROM turns WHERE conversation = ? AND ${visibleTurn} ORDER BY sequence DESC LIMIT ?
      ) AS recent ORDER BY sequence
    `).all(conversation, limit).map(({ agent, hasCalls, ...row }) => {
      const trace = decodeAgent(agent);
      return {
        ...(row as unknown as Turn),
        phases: chatPhases(trace),
        attachment: decodeAttachment(row.attachment), activity: turnActivity(trace), timeline: replyTimeline(trace, String(row.answer)),
        error: row.error === null ? undefined : String(row.error),
        ...(hasCalls ? { hasCalls: true } : {}),
      };
    });
  }

  referencedChats(conversation: string, before?: string): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT json_extract(r.value, '$.conversation') AS id FROM turns t,
        json_each(t.attachment, '$.references') r
      WHERE t.conversation = ? AND ${visibleTurn} AND json_extract(r.value, '$.kind') = 'conversation'
        AND (? IS NULL OR t.sequence < (SELECT sequence FROM turns WHERE id = ?))
    `).all(conversation, before ?? null, before ?? null);
    return rows.map(row => String(row.id));
  }

  readConversation(workspace: string, id: string, turn: number, offset: number): string {
    const row = this.db.prepare(`
      SELECT question, attachment, agent, answer, status, error FROM turns
      WHERE conversation = (SELECT id FROM conversations WHERE workspace = ? AND id = ?) AND ${visibleTurn}
      ORDER BY sequence LIMIT 1 OFFSET ?
    `).get(workspace, id, turn - 1);
    if (!row) throw new Error("Conversation or turn no longer available.");
    const attachment = decodeAttachment(row.attachment);
    const trace = decodeAgent(row.agent);
    const record = {
      question: promptText(String(row.question), attachment), attachedImages: attachment?.images?.length || undefined,
      messages: trace?.messages.map(message => message.role === "assistant"
        ? { role: message.role, content: message.content, calls: message.calls } : message),
      activity: turnActivity(trace), answer: row.answer, status: row.status, error: row.error,
    };
    const source = JSON.stringify(record, null, 2);
    const end = Math.min(offset + 12000, source.length);
    const count = this.turnCount(id);
    const next = end < source.length ? { turn, offset: end } : turn < count ? { turn: turn + 1, offset: 0 } : null;
    return JSON.stringify({ turn, totalTurns: count, offset, next, content: source.slice(offset, end) });
  }

  answer(conversation: string, id: string): string | undefined {
    return this.db.prepare("SELECT answer FROM turns WHERE conversation = ? AND id = ?")
      .get(conversation, id)?.answer as string | undefined;
  }

  private assemblyChanges(conversation: string, sequence: number, current?: SessionInputRecord): SessionChange[] {
    // Compare with the preceding visible assembly, not the first turn on the page.
    if (!current) return [];
    const prior = this.db.prepare(`SELECT ${assemblyColumns} FROM turns
      WHERE conversation = ? AND sequence < ? AND ${hasAssembly} ORDER BY sequence DESC LIMIT 1`)
      .get(conversation, sequence);
    const previous = prior && assemblyRecord(prior);
    const owners = new Map<string, SessionInputRecord | undefined>();
    const owner = (from: string) => {
      if (!owners.has(from)) owners.set(from, this.readAssemblyRecord(conversation, from, sequence)?.input);
      return owners.get(from);
    };
    return sessionSources.flatMap<SessionChange>(source => {
      let entry = current[source];
      let old = previous?.[source];
      if ("from" in entry) {
        if (entry.from === prior?.id || (old && "from" in old && entry.from === old.from)) return [];
        // Legacy visible turns can reuse content first recorded by an internal review.
        const original = owner(entry.from)?.[source];
        if (!original || "from" in original) return [];
        entry = original;
      }
      if (old && "from" in old) old = owner(old.from)?.[source];
      const before = old && "content" in old ? old.content : null;
      if (entry.content === before) return [];
      return [{ sequence, source, content: entry.content, kind: entry.content === null ? "removed" : previous ? "updated" : "initial" }];
    });
  }

  private memoryBranches(conversation: string, parent: string) {
    // Discarded heads can reuse a sequence; insertion order preserves repeated no-op reviews.
    const rows = this.db.prepare(`
      SELECT id, status, request, answer, modelLabel, error, messages, record, outcome FROM (
        SELECT id, 'complete' AS status, request, answer, modelLabel, error, messages, record, 'unchanged' AS outcome, 0 AS live, rowid AS ordinal
        FROM discarded_memory_reviews WHERE parent = ?
        UNION ALL
        SELECT id, status, question, answer, modelLabel, error, json_extract(agent, '$.messages'), NULL, 'retained', 1, sequence FROM turns
        WHERE conversation = ? AND json_type(agent, '$.memorySource') = 'text' AND json_extract(agent, '$.memorySource') = ?
      ) ORDER BY live, ordinal
    `).all(parent, conversation, parent);
    return rows.map(row => {
      const saved = typeof row.messages === "string" ? JSON.parse(row.messages) : undefined;
      const messages = Array.isArray(saved) ? (row.outcome === "retained"
        ? projectBranchMessages(saved) : saved as BranchMessage[]) : undefined;
      const record = row.outcome === "retained" ? this.projectRecord(conversation, String(row.id), false)
        : typeof row.record === "string" ? JSON.parse(row.record) as NonNullable<ReturnType<Store["projectRecord"]>> : undefined;
      return { ...(record ? { record } : { warning: "The full review record is unavailable." }),
        id: String(row.id), status: String(row.status), request: String(row.request), answer: String(row.answer),
        modelLabel: String(row.modelLabel), ...(typeof row.error === "string" && { error: row.error }),
        ...(messages?.length && { messages }), outcome: row.outcome as "unchanged" | "retained" };
    });
  }

  turnTrace(conversation: string, id: string) {
    const record = this.projectRecord(conversation, id, true);
    return record && { ...record, memoryBranches: this.memoryBranches(conversation, id) };
  }

  lastRiperContext(conversation: string): { phase: RiperPhase; usage: ContextUsage } | undefined {
    const roles = Object.entries(riperRoles) as [RiperRole, string][];
    const row = this.db.prepare(`
      SELECT json_extract(j.value, '$.riperPhase') AS phase, json_extract(j.value, '$.subagent') AS role,
        json_extract(j.value, '$.context') AS usage
      FROM turns, json_each(agent, '$.requests') j
      WHERE conversation = ? AND ${visibleTurn}
        AND json_extract(j.value, '$.purpose') = 'reply' AND json_type(j.value, '$.context') = 'object'
        AND (json_type(j.value, '$.riperPhase') = 'text' OR (json_extract(agent, '$.riperIsolated') = 1
          AND json_extract(j.value, '$.subagent') IN (${roles.map(() => "?").join(", ")})))
      ORDER BY sequence DESC, j.key DESC LIMIT 1
    `).get(conversation, ...roles.map(([, label]) => label));
    const phase = row?.phase === "execute" ? "execute" : roles.find(([key, label]) => key === row?.phase || label === row?.role)?.[0];
    if (phase && typeof row?.usage === "string") return { phase, usage: JSON.parse(row.usage) as ContextUsage };
  }

  private projectRecord(conversation: string, id: string, visibleOnly: boolean) {
    const row = this.db.prepare(`
      SELECT t.question, t.agent, t.answer, t.status, t.error, parent.sequence AS parentSequence,
        (SELECT COUNT(*) FROM turns WHERE conversation = t.conversation AND sequence <= parent.sequence AND ${visibleTurn}) AS visibleSequence,
        json_array_length(t.attachment, '$.images') AS imageCount
      FROM turns t JOIN (SELECT id, conversation, sequence FROM turns WHERE ${visibleTurn}) parent
        ON parent.conversation = t.conversation AND parent.id = ${visibleOnly ? "t.id" : "json_extract(t.agent, '$.memorySource')"}
      WHERE t.conversation = ? AND t.id = ?
    `).get(conversation, id);
    if (!row) return undefined;
    // A review compares against its parent, even if it was queued behind later turns.
    const sequence = Number(row.parentSequence) + (visibleOnly ? 0 : 1);
    const trace = decodeAgent(row.agent);
    const record = trace && !trace.summaryOnly ? trace.sessionInput ?? legacySessionRecord(trace) : undefined;
    const visibleSequence = Number(row.visibleSequence);
    const changes = this.assemblyChanges(conversation, sequence, record).map(change => ({ ...change, sequence: visibleSequence }));
    const inputs = traceTurnInputs(trace);
    const answer = String(row.answer);
    const calls = this.db.prepare(`SELECT sequence, kind, turn, summary, payload IS NOT NULL AS hasPayload
      FROM model_call_details WHERE turn = ? ORDER BY sequence`).all(id)
      .map(call => ({ ...this.callSummary(call), hasPayload: Boolean(call.hasPayload) }));
    let previousPhase: RiperRole | undefined;
    const requests = (trace?.requests ?? []).map(request => {
      if (!trace?.riperIsolated || request.riperPhase) return request;
      const role = (Object.keys(riperRoles) as RiperRole[]).find(key => riperRoles[key] === request.subagent);
      if (!role) return request;
      const start = role !== previousPhase;
      previousPhase = role;
      return { ...request, riperPhase: role, riperStart: start || undefined };
    });
    return {
      sequence: visibleSequence, changes, question: String(row.question), imageCount: Number(row.imageCount ?? 0), input: trace?.input,
      riperIsolated: trace?.riperIsolated,
      ...inputs, requests, subagents: trace?.subagents, timeline: replyTimeline(trace, answer),
      activity: turnActivity(trace) ?? [], answer, status: row.status, error: row.error ?? undefined, calls,
    };
  }

  private target(workspace: string, conversation: string, target: TurnTarget) {
    const row = this.db.prepare(`
      SELECT t.question, t.attachment, t.sequence FROM turns t
      JOIN conversations c ON c.id = t.conversation
      WHERE c.workspace = ? AND c.id = ? AND t.id = ? AND ${visibleTurn}
    `).get(workspace, conversation, target.id);
    if (!row || this.headTurnId(conversation) !== target.head) throw new Error("This conversation changed in another window. Review the latest messages and try again.");
    return {
      question: String(row.question), attachment: decodeAttachment(row.attachment),
      sequence: Number(row.sequence),
    };
  }

  private removeTurns(conversation: string, target: number | string) {
    // Rewind by visible ancestry, not insertion time: a queued review may belong to a surviving parent.
    const where = typeof target === "string" ? "conversation = ? AND id = ?" : `conversation = ? AND sequence >= ?
      AND (${visibleTurn} OR json_extract(agent, '$.memorySource') IN (
        SELECT id FROM turns WHERE conversation = ? AND sequence >= ? AND ${visibleTurn}
      ))`;
    const args = typeof target === "string" ? [conversation, target] : [conversation, target, conversation, target];
    this.db.prepare(`
      INSERT INTO calls (kind, modelLabel, status, input, output, cached, cacheWrite, duration)
      SELECT 'chat', modelLabel, status, input, output, cached, cacheWrite, duration FROM turns
      WHERE ${where} AND duration IS NOT NULL
    `).run(...args);
    this.db.prepare(`DELETE FROM turns WHERE ${where}`).run(...args);
  }

  hasWorkspaceMemory(conversation: string, folder: string, before?: string) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM turns WHERE conversation = ? AND ${visibleTurn} AND status IN ('complete', 'failed')
        AND (? IS NULL OR sequence < (SELECT sequence FROM turns WHERE conversation = ? AND id = ?))
        AND json_extract(agent, '$.memoryFolder') = ? LIMIT 1
    `).get(conversation, before ?? null, conversation, before ?? null, folder));
  }

  turnLifecycle(conversation: string, current: ModelProfile, before?: string): ContextMessage[] {
    const cutoff = before === undefined ? Number.MAX_SAFE_INTEGER : Number(this.db.prepare(
      "SELECT sequence FROM turns WHERE conversation = ? AND id = ?",
    ).get(conversation, before)?.sequence ?? 0);
    return this.lifecycleBefore(conversation, current, cutoff);
  }

  private lifecycleBefore(conversation: string, current: ModelProfile, cutoff: number): ContextMessage[] {
    const lastTurn = (complete: boolean) => this.db.prepare(`
      SELECT sequence, json_extract(agent, '$.modelProfile') AS profile FROM turns
      WHERE conversation = ? AND sequence < ? AND ${visibleTurn} AND COALESCE(json_extract(agent, '$.summaryOnly'), 0) = 0
        AND COALESCE(json_extract(agent, '$.riperIsolated'), 0) = 0
      ${complete ? "AND status = 'complete'" : ""}
      ORDER BY sequence DESC LIMIT 1
    `).get(conversation, cutoff);
    const completed = lastTurn(true);
    const latest = lastTurn(false);
    const attempted = decodeModelProfile(latest?.profile);
    // A failed retry on the new configuration should not consume a switch notice.
    const previous = attempted && profileChanged(attempted, current) ? attempted
      : decodeModelProfile(completed?.profile) ?? attempted;
    const outcomes = this.db.prepare(`
      SELECT t.status, CASE WHEN t.status = 'failed' THEN (
        SELECT json_object('status', json_extract(c.summary, '$.status'), 'kind', json_extract(c.summary, '$.errorKind'),
          'httpStatus', json_extract(c.summary, '$.httpStatus'))
        FROM model_call_details c WHERE c.turn = t.id AND c.kind = 'chat' AND json_extract(c.summary, '$.session') = t.conversation
        ORDER BY c.sequence DESC LIMIT 1
      ) END AS failure FROM turns t
      WHERE t.conversation = ? AND ${visibleTurn} AND t.sequence > ? AND t.sequence < ? AND t.status <> 'complete'
        AND COALESCE(json_extract(t.agent, '$.riperIsolated'), 0) = 0
      ORDER BY t.sequence DESC LIMIT 3
    `).all(conversation, Number(completed?.sequence ?? 0), cutoff).reverse().map(row => ({
      status: row.status, failure: typeof row.failure === "string" ? JSON.parse(row.failure) : undefined,
    }));
    return lifecycleContext(outcomes, previous, current);
  }

  history(conversation: string, includeTools: boolean, before?: string, modelRoute?: string, reviewSource?: string): Message[] {
    return this.db.prepare(`
      SELECT id, question, attachment, agent, answer, status FROM turns
      WHERE conversation = ? AND ${visibleTurn} AND status IN ('complete', 'failed')
        AND (? IS NULL OR sequence < (SELECT sequence FROM turns WHERE conversation = ? AND id = ?))
        AND (? IS NULL OR sequence <= (SELECT sequence FROM turns WHERE conversation = ? AND id = ?
          AND ${visibleTurn} AND status = 'complete'))
      ORDER BY sequence
    `).all(conversation, before ?? null, conversation, before ?? null,
      reviewSource ?? null, conversation, reviewSource ?? null).flatMap<Message>(row => {
      const trace = decodeAgent(row.agent);
      if (trace?.riperIsolated) return [];
      const agent = includeTools ? trace : undefined;
      const attachment = decodeAttachment(row.attachment);
      const question = String(row.question);
      const prompt = trace?.inputContext === undefined
        ? turnInput(agent?.input ?? promptText(question, attachment), attachment?.images)
        : turnInput(trace.input, attachment?.images, agent?.inputContext
          ?.filter(({ source }) => source !== "task" && (row.id === reviewSource || (source !== "skills" && source !== "skill_catalog" && source !== "subagents" && source !== "lifecycle")))
          ?? promptReferences(question, attachment));
      const answer = String(row.answer);
      // A failed trace may end with an assistant tool call whose result was never saved.
      if (row.status === "failed") return [...prompt, { role: "assistant", content: failedTurnReply(answer, agent) }];
      if (!agent?.messages.length) return [...prompt, { role: "assistant", content: answer }];
      const oldRoute = agent.modelProfile?.route;
      // Replay signed/encrypted reasoning only for a known matching model route.
      const messages = modelRoute && oldRoute !== modelRoute
        ? agent.messages.map(message => message.role === "assistant" && message.replay ? { ...message, replay: undefined } : message)
        : agent.messages;
      return [...prompt, ...messages];
    });
  }

  rewind(workspace: string, conversation: string, target: TurnTarget) {
    return this.transaction(() => {
      const turn = this.target(workspace, conversation, target);
      this.removeTurns(conversation, turn.sequence);
      this.db.prepare("UPDATE conversations SET updated = ? WHERE id = ?").run(Date.now(), conversation);
      return turn;
    });
  }

  discardMemoryTurn(conversation: string, id: string, source: string): boolean {
    return this.transaction(() => {
      const review = this.db.prepare(`SELECT answer, agent FROM turns WHERE conversation = ? AND id = ?
        AND status = 'complete' AND json_extract(agent, '$.memorySource') = ?
        AND sequence > (SELECT sequence FROM turns WHERE conversation = ? AND id = ? AND ${visibleTurn} AND status = 'complete')`)
        .get(conversation, id, source, conversation, source);
      if (!review) return false;
      const trace = decodeAgent(review.agent);
      if (!trace || trace.memorySource !== source || !memoryReadsResolved(trace.activity)) return false;
      // The displayed answer can include commentary from earlier tool iterations. Only the final reply decides.
      const final = trace.messages.at(-1);
      const decision = final ? (final.role === "assistant" && !final.calls?.length ? final.content : "") : String(review.answer);
      if (decision.trim() !== memoryUnchanged) return false;
      // A legacy assembly may still depend on this review's stored content.
      if (this.db.prepare(`SELECT 1 FROM turns, json_each(agent, '$.sessionInput') entry
        WHERE conversation = ? AND turns.sequence > (SELECT sequence FROM turns WHERE id = ?)
          AND json_extract(entry.value, '$.from') = ? LIMIT 1`).get(conversation, id, id)) return false;
      // Snapshot while the review still owns its calls and input assembly references.
      const record = this.projectRecord(conversation, id, false);
      if (!record) throw new Error("Missing memory review record.");
      const messages = projectBranchMessages(trace.messages);
      this.db.prepare(`INSERT INTO discarded_memory_reviews (id, parent, request, answer, modelLabel, error, messages, record)
        SELECT id, ?, question, answer, modelLabel, error, ?, ? FROM turns WHERE conversation = ? AND id = ?`)
        .run(source, messages.length ? JSON.stringify(messages) : null, JSON.stringify(record), conversation, id);
      this.db.prepare(`INSERT INTO archived_review_payloads (id, review, sequence, kind, summary, payload)
        SELECT id, turn, sequence, kind, summary, payload FROM model_call_details WHERE turn = ? AND payload IS NOT NULL`).run(id);
      this.removeTurns(conversation, id);
      return true;
    });
  }

  private readAssemblyRecord(conversation: string, id: string, before: number) {
    const row = this.db.prepare(`SELECT ${assemblyColumns}, ${visibleTurn} AS visible FROM turns
      WHERE conversation = ? AND id = ? AND sequence < ?`).get(conversation, id, before);
    return row && { input: assemblyRecord(row), visible: Boolean(row.visible) };
  }

  private prepareSessionInput(conversation: string, candidate: SessionInput, cutoff: number) {
    const last = this.db.prepare(`SELECT ${assemblyColumns} FROM turns
      WHERE conversation = ? AND sequence < ? AND ${hasAssembly} ORDER BY sequence DESC LIMIT 1`).get(conversation, cutoff);
    const prior = last && assemblyRecord(last);
    if (!last || !prior) return recordSessionInput(candidate, undefined, () => undefined);
    const records = new Map<string, SessionInputRecord>();
    const hidden = new Set<string>();
    const session = recordSessionInput(candidate, { id: String(last.id), input: prior }, id => {
      const saved = records.get(id);
      if (saved) return saved;
      const owner = this.readAssemblyRecord(conversation, id, Number(last.sequence));
      if (owner && !owner.visible) hidden.add(id);
      if (owner?.input) records.set(id, owner.input);
      return owner?.input;
    });
    // Resolve legacy references for comparison, but never propagate a hidden owner.
    for (const source of sessionSources) {
      const entry = session.record[source];
      if ("from" in entry && hidden.has(entry.from)) session.record[source] = { content: candidate[source] };
    }
    return session;
  }

  beginTurn(workspace: string, conversation: string, question: string, attachment: Attachment | undefined, model: Model,
    options: { trace?: AgentTrace; sessionInput?: SessionInput; replace?: TurnTarget; memorySource?: string; includeTools?: boolean;
      autoTitle?: boolean; validateInput?: (context: readonly ContextMessage[], system: string | undefined, sessionContext: readonly ContextMessage[]) => void } = {}) {
    const title = Array.from(question.trim().replace(/\s+/g, " ")).slice(0, 70).join("") || (attachment?.images?.length ? "Image message" : "");
    return this.transaction(() => {
      let cutoff = Number.MAX_SAFE_INTEGER;
      if (options.memorySource !== undefined) {
        if (options.replace) throw new Error("A memory review cannot replace a conversation turn.");
        const parent = this.db.prepare(`SELECT t.sequence FROM turns t JOIN conversations c ON c.id = t.conversation
          WHERE c.workspace = ? AND c.id = ? AND t.id = ? AND ${visibleTurn} AND t.status = 'complete'`)
          .get(workspace, conversation, options.memorySource);
        if (!parent) throw new Error("The completed memory review source is no longer available.");
        cutoff = Number(parent.sequence) + 1;
      } else if (options.replace) {
        this.removeTurns(conversation, this.target(workspace, conversation, options.replace).sequence);
      }
      this.db.prepare("INSERT OR IGNORE INTO conversations (id, workspace, title, updated, autoTitleTurn) VALUES (?, ?, ?, ?, ?)")
        .run(conversation, workspace, title, Date.now(), options.autoTitle ? "" : null);
      const updated = this.db.prepare("UPDATE conversations SET updated = ? WHERE id = ? AND workspace = ?")
        .run(Date.now(), conversation, workspace);
      if (!updated.changes) throw new Error("This conversation belongs to a different workspace.");
      // Only foreground requests supersede a running foreground turn in another host.
      if (options.memorySource === undefined) {
        this.db.prepare(`UPDATE turns SET status = 'interrupted' WHERE conversation = ? AND status = 'running' AND ${visibleTurn}`)
          .run(conversation);
      }
      const profile = options.trace && modelProfile(model);
      const lifecycle = profile && !options.trace?.summaryOnly ? this.lifecycleBefore(conversation, profile, cutoff) : [];
      const session = options.trace && !options.trace.summaryOnly && options.sessionInput
        ? this.prepareSessionInput(conversation, options.sessionInput, cutoff) : undefined;
      const initial: AgentTrace | undefined = options.trace ?? (options.memorySource !== undefined
        ? { input: question, messages: [], activity: [] } : undefined);
      const trace = initial && { ...initial, modelProfile: profile, memorySource: options.memorySource,
        ...(session && { sessionInput: session.record, inputSystem: undefined }),
        ...(lifecycle.length && { inputContext: [...lifecycle, ...initial.inputContext ?? []] }) };
      const inputSystem = session?.effective.system ?? trace?.inputSystem;
      const inputContext = trace?.inputContext;
      const sessionContext = session ? sessionContextMessages(session.effective) : [];
      options.validateInput?.(inputContext ?? [], inputSystem, sessionContext);
      const history = this.history(conversation, options.includeTools ?? Boolean(trace), undefined, profile?.route, options.memorySource);
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO turns (id, conversation, sequence, question, attachment, agent, modelLabel, status)
        SELECT ?, ?, COALESCE(MAX(sequence), 0) + 1, ?, ?, ?, ?, 'running' FROM turns WHERE conversation = ?
      `).run(id, conversation, question, attachment ? JSON.stringify(attachment) : null,
        trace ? JSON.stringify(trace) : null, model.label, conversation);
      return { id, history, trace, inputSystem, inputContext, sessionContext };
    });
  }

  checkpoint(id: string, answer: string, usage: Usage, duration: number, status: Turn["status"], error?: string, trace?: AgentTrace) {
    const saved = this.db.prepare(`
      UPDATE turns SET answer = ?, status = ?, error = ?, input = ?, output = ?, cached = ?, cacheWrite = ?, duration = ?,
        agent = CASE WHEN replacement IS NULL THEN agent
          WHEN json_type(agent, '$.memorySource') = 'text' THEN json_set(replacement, '$.memorySource', json_extract(agent, '$.memorySource'))
          ELSE replacement END
      FROM (SELECT ? AS replacement) WHERE id = ? AND status = 'running'
    `).run(answer, status, error ?? null, usage.input ?? null, usage.output ?? null,
      usage.cached ?? null, usage.cacheWrite ?? null, duration, trace ? JSON.stringify({ ...trace, memorySource: undefined }) : null, id);
    return Boolean(saved.changes);
  }

  claimAutomaticTitle(workspace: string, conversation: string, turn: string): boolean {
    // One window can claim the attempt. Do not require the turn to remain the head.
    const result = this.db.prepare(`
      UPDATE conversations SET autoTitleTurn = ? WHERE workspace = ? AND id = ? AND autoTitleTurn = ''
        AND EXISTS (SELECT 1 FROM turns WHERE id = ? AND conversation = conversations.id
          AND status = 'complete' AND ${visibleTurn} AND COALESCE(json_extract(agent, '$.summaryOnly'), 0) = 0)
    `).run(turn, workspace, conversation, turn);
    return Boolean(result.changes);
  }

  applyAutomaticTitle(workspace: string, conversation: string, turn: string, title: string): boolean {
    const result = this.db.prepare(`
      UPDATE conversations SET title = ?, autoTitleTurn = NULL WHERE workspace = ? AND id = ? AND autoTitleTurn = ?
        AND EXISTS (SELECT 1 FROM turns WHERE id = ? AND conversation = conversations.id AND status = 'complete')
    `).run(title, workspace, conversation, turn, turn);
    return Boolean(result.changes);
  }

  renameConversation(workspace: string, id: string, title: string) {
    this.db.prepare("UPDATE conversations SET title = ?, autoTitleTurn = NULL WHERE id = ? AND workspace = ?").run(title, id, workspace);
  }

  deleteConversation(workspace: string, id: string) {
    this.transaction(() => {
      const result = this.db.prepare("DELETE FROM conversations WHERE id = ? AND workspace = ?").run(id, workspace);
      if (result.changes) this.db.prepare("DELETE FROM preferences WHERE key = ?").run(`riper.task.${id}`);
    });
  }

  recordCall(call: Call) {
    this.db.prepare(`
      INSERT INTO calls (kind, modelLabel, status, input, output, cached, cacheWrite, duration)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(call.kind, call.modelLabel, call.status, call.usage.input ?? null, call.usage.output ?? null,
      call.usage.cached ?? null, call.usage.cacheWrite ?? null, call.duration);
  }

  recordModelCall(kind: ModelCallKind, call: ModelCall, payload?: CallPayload, turn?: string) {
    this.db.prepare(`
      INSERT INTO model_call_details (id, kind, turn, summary, payload)
      SELECT ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS(SELECT 1 FROM turns WHERE id = ?)
    `).run(call.id, kind, turn ?? null, JSON.stringify(call), payload ? JSON.stringify(payload) : null, turn ?? null, turn ?? null);
  }

  modelCalls(turn?: string, before?: number): ModelCallSummary[] {
    return this.db.prepare(`
      SELECT sequence, kind, turn, summary FROM model_call_details
      WHERE sequence < ? ${turn ? "AND turn = ?" : ""} ORDER BY sequence DESC LIMIT 51
    `).all(before ?? Number.MAX_SAFE_INTEGER, ...(turn ? [turn] : []))
      .map(row => this.callSummary(row));
  }

  modelCall(id: string, conversation?: string) {
    const row = this.db.prepare(`
      SELECT sequence, kind, turn, summary, payload FROM model_call_details WHERE id = ?
      ${conversation === undefined ? "" : "AND turn IN (SELECT id FROM turns WHERE conversation = ?)"}
    `).get(id, ...(conversation === undefined ? [] : [conversation])) ?? (conversation === undefined ? undefined : this.db.prepare(`
      SELECT a.sequence, a.kind, a.review AS turn, a.summary, a.payload FROM archived_review_payloads a
      JOIN discarded_memory_reviews r ON r.id = a.review JOIN turns t ON t.id = r.parent
      WHERE a.id = ? AND t.conversation = ?
    `).get(id, conversation));
    if (!row) return undefined;
    const payload = typeof row.payload === "string" ? JSON.parse(row.payload) as CallPayload : undefined;
    return { call: this.callSummary(row), payload };
  }

  private callSummary(row: Record<string, unknown>): ModelCallSummary {
    return {
      ...JSON.parse(String(row.summary)) as ModelCall, sequence: Number(row.sequence), kind: row.kind as ModelCallKind,
      turn: typeof row.turn === "string" ? row.turn : undefined,
    };
  }

  usage() {
    return this.db.prepare(`
      WITH records AS (
        SELECT 'chat' AS kind, modelLabel, status, input, output, cached, cacheWrite, duration FROM turns
        UNION ALL
        SELECT kind, modelLabel, status, input, output, cached, cacheWrite, duration FROM calls
      )
      SELECT kind, modelLabel, COUNT(*) AS requests,
        SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END) AS completed,
        SUM(input) AS input, SUM(output) AS output, SUM(cached) AS cached, SUM(cacheWrite) AS cacheWrite,
        ROUND(AVG(duration)) AS avgDuration
      FROM records GROUP BY kind, modelLabel ORDER BY modelLabel, kind
    `).all();
  }
}

function decodeAttachment(value: unknown): Attachment | undefined {
  return typeof value === "string" ? JSON.parse(value) as Attachment : undefined;
}

function decodeAgent(value: unknown): AgentTrace | undefined {
  return typeof value === "string" ? JSON.parse(value) as AgentTrace : undefined;
}

function decodeModelProfile(value: unknown): ModelProfile | undefined {
  return typeof value === "string" ? JSON.parse(value) as ModelProfile : undefined;
}

function failedTurnReply(answer: string, agent?: AgentTrace) {
  const completed = agent?.activity.filter(tool => tool.status === "complete") ?? [];
  const edits = new Set(completed.flatMap(tool =>
    (tool.name === "create_file" || tool.name === "replace_text") && tool.output ? [tool.output] : []));
  const plan = completed.findLast(tool => tool.name === "update_plan")?.output;
  return [
    answer,
    "[The previous attempt ended before a final reply.]",
    edits.size && `Recorded workspace edits:\n${[...edits].join("\n")}`,
    plan && `Last recorded plan:\n${plan}`,
  ].filter(Boolean).join("\n\n");
}

function replyTimeline(trace: AgentTrace | undefined, answer: string): AgentTrace["timeline"] {
  if (!trace || trace.timeline) return trace?.timeline;
  // Reconstruct older turns only when every displayed tool and answer fragment matches.
  const parts: NonNullable<AgentTrace["timeline"]> = [];
  let toolIndex = 0;
  const texts: string[] = [];
  for (const message of trace.messages) {
    if (message.role !== "assistant") continue;
    if (message.content) {
      parts.push({ kind: "text", text: message.content });
      texts.push(message.content);
    }
    for (const call of message.calls ?? []) {
      const tool = trace.activity[toolIndex];
      if (tool?.name !== call.name || (tool.request && tool.request.id !== call.id)) return undefined;
      parts.push({ kind: "tool", index: toolIndex++ });
    }
  }
  return toolIndex === trace.activity.length && texts.join("\n\n") === answer ? parts : undefined;
}

function turnActivity(trace: AgentTrace | undefined) {
  if (!trace || trace.activity.every(tool => tool.request)) return trace?.activity;
  // Older traces saved activity in execution order, with arguments only on assistant messages.
  const calls = trace.messages.flatMap(message => message.role === "assistant" ? message.calls ?? [] : []);
  return trace.activity.map((tool, index) => {
    const call = calls[index];
    return !tool.request && call?.name === tool.name
      ? { ...tool, request: { id: call.id, arguments: call.arguments } } : tool;
  });
}

function referenceText(ref: ChatReference) {
  const label = ref.kind === "directory" ? "Workspace directory" : ref.kind === "file" ? "Workspace file"
    : ref.kind === "conversation" ? "Conversation history" : "Editor selection";
  return `${label} ${ref.token}:\n${ref.text}`;
}

export function promptReferences(question: string, attachment?: Attachment): ContextMessage[] {
  const refs = new Map(attachment?.references?.map(ref => [ref.token, ref]));
  const messages = [...new Set(question.match(/⟦[^⟦⟧]*⟧/gu))].flatMap<ContextMessage>(token => {
    const ref = refs.get(token);
    return ref ? [{ role: "context", source: "reference", content: referenceText(ref) }] : [];
  });
  if (attachment?.label) {
    messages.push({ role: "context", source: "reference", content: `Editor selection (${attachment.label}):\n${attachment.text}` });
  }
  return messages;
}

export function promptText(question: string, attachment?: Attachment): string {
  const refs = new Map(attachment?.references?.map(ref => [ref.token, ref]));
  const expanded = question.replace(/⟦[^⟦⟧]*⟧/gu, token => {
    const ref = refs.get(token);
    return ref ? `\n${referenceText(ref)}\n` : token;
  });
  return attachment?.label ? `${expanded}\n\nEditor selection (${attachment.label}):\n${attachment.text}` : expanded;
}
