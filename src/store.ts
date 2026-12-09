import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lifecycleContext, modelProfile, profileChanged, type ModelProfile } from "./agent/lifecycle";
import type { AgentTrace, ToolActivity } from "./agent/run";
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
const hasAssembly = `(json_type(agent, '$.sessionInput') = 'object' OR json_type(agent, '$.inputSystem') = 'text')
  AND COALESCE(json_extract(agent, '$.summaryOnly'), 0) = 0`;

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

export interface Turn {
  id: string;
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

type CallKind = "inline" | "commit" | "test";
type Call = {
  kind: CallKind;
  modelLabel: string;
  status: "complete" | "cancelled" | "failed";
  usage: Usage;
  duration: number;
};

export type ModelCallSummary = ModelCall & { kind: ModelCallKind; sequence: number; turn?: string };

export class Store {
  private readonly db: DatabaseSync;

  constructor(readonly filename: string) {
    if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec("PRAGMA busy_timeout = 1500; PRAGMA foreign_keys = ON;");
      this.transaction(() => {
        const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 4) return;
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
          PRAGMA user_version = 4;
        `);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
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

  turnCount(conversation: string): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS count FROM turns WHERE conversation = ?").get(conversation)?.count);
  }

  turns(conversation: string, limit = -1): Turn[] {
    return this.db.prepare(`
      SELECT id, question, attachment, agent, answer, modelLabel, status, error,
        EXISTS(SELECT 1 FROM model_call_details WHERE turn = recent.id) AS hasCalls FROM (
        SELECT id, question, attachment, agent, answer, modelLabel, status, error, sequence
        FROM turns WHERE conversation = ? ORDER BY sequence DESC LIMIT ?
      ) AS recent ORDER BY sequence
    `).all(conversation, limit).map(({ agent, hasCalls, ...row }) => {
      const trace = decodeAgent(agent);
      return {
        ...(row as unknown as Turn),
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
      WHERE t.conversation = ? AND json_extract(r.value, '$.kind') = 'conversation'
        AND (? IS NULL OR t.sequence < (SELECT sequence FROM turns WHERE id = ?))
    `).all(conversation, before ?? null, before ?? null);
    return rows.map(row => String(row.id));
  }

  readConversation(workspace: string, id: string, turn: number, offset: number): string {
    const row = this.db.prepare(`
      SELECT question, attachment, agent, answer, status, error FROM turns
      WHERE conversation = (SELECT id FROM conversations WHERE workspace = ? AND id = ?)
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
    // A reference is reuse, not an event. For inline values (including legacy snapshots),
    // compare with the preceding recorded state, not the first turn on the visible page.
    if (!current || !sessionSources.some(source => {
      const entry = current[source];
      return "content" in entry && (entry.content !== null || entry.changed);
    })) return [];
    const prior = this.db.prepare(`SELECT ${assemblyColumns} FROM turns
      WHERE conversation = ? AND sequence < ? AND ${hasAssembly} ORDER BY sequence DESC LIMIT 1`)
      .get(conversation, sequence);
    const previous = prior && assemblyRecord(prior);
    const owners = new Map<string, SessionInputRecord | undefined>();
    return sessionSources.flatMap<SessionChange>(source => {
      const entry = current[source];
      if ("from" in entry) return [];
      let old = previous?.[source];
      if (old && "from" in old) {
        if (!owners.has(old.from)) owners.set(old.from, this.readAssemblyRecord(conversation, old.from, Number(prior?.sequence)));
        old = owners.get(old.from)?.[source];
      }
      const before = old && "content" in old ? old.content : null;
      if (entry.content === before) return [];
      return [{ sequence, source, content: entry.content, kind: entry.content === null ? "removed" : previous ? "updated" : "initial" }];
    });
  }

  turnTrace(conversation: string, id: string) {
    const row = this.db.prepare(`
      SELECT sequence, question, agent, answer, status, error,
        json_array_length(attachment, '$.images') AS imageCount
      FROM turns WHERE conversation = ? AND id = ?
    `).get(conversation, id);
    if (!row) return undefined;
    const sequence = Number(row.sequence);
    const trace = decodeAgent(row.agent);
    const record = trace && !trace.summaryOnly ? trace.sessionInput ?? legacySessionRecord(trace) : undefined;
    const changes = this.assemblyChanges(conversation, sequence, record);
    const inputs = traceTurnInputs(trace);
    const answer = String(row.answer);
    const calls = this.db.prepare("SELECT sequence, kind, turn, summary FROM model_call_details WHERE turn = ? ORDER BY sequence")
      .all(id).map(record => this.callSummary(record));
    return {
      sequence, changes, question: String(row.question), imageCount: Number(row.imageCount ?? 0), input: trace?.input,
      ...inputs, requests: trace?.requests ?? [], timeline: replyTimeline(trace, answer),
      activity: turnActivity(trace) ?? [], answer, status: row.status, error: row.error ?? undefined, calls,
    };
  }

  private target(workspace: string, conversation: string, target: TurnTarget) {
    const row = this.db.prepare(`
      SELECT t.question, t.attachment, t.sequence FROM turns t
      JOIN conversations c ON c.id = t.conversation
      WHERE c.workspace = ? AND c.id = ? AND t.id = ? AND ? = (
        SELECT id FROM turns WHERE conversation = c.id ORDER BY sequence DESC LIMIT 1
      )
    `).get(workspace, conversation, target.id, target.head);
    if (!row) throw new Error("This conversation changed in another window. Review the latest messages and try again.");
    return {
      question: String(row.question), attachment: decodeAttachment(row.attachment),
      sequence: Number(row.sequence),
    };
  }

  private removeTurns(conversation: string, sequence: number) {
    this.db.prepare(`
      INSERT INTO calls (kind, modelLabel, status, input, output, cached, cacheWrite, duration)
      SELECT 'chat', modelLabel, status, input, output, cached, cacheWrite, duration FROM turns
      WHERE conversation = ? AND sequence >= ? AND duration IS NOT NULL
    `).run(conversation, sequence);
    this.db.prepare("DELETE FROM turns WHERE conversation = ? AND sequence >= ?").run(conversation, sequence);
  }

  hasWorkspaceMemory(conversation: string, folder: string, before?: string) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM turns WHERE conversation = ? AND status IN ('complete', 'failed')
        AND (? IS NULL OR sequence < (SELECT sequence FROM turns WHERE conversation = ? AND id = ?))
        AND json_extract(agent, '$.memoryFolder') = ? LIMIT 1
    `).get(conversation, before ?? null, conversation, before ?? null, folder));
  }

  turnLifecycle(conversation: string, current: ModelProfile, before?: string): ContextMessage[] {
    const cutoff = before === undefined ? Number.MAX_SAFE_INTEGER : Number(this.db.prepare(
      "SELECT sequence FROM turns WHERE conversation = ? AND id = ?",
    ).get(conversation, before)?.sequence ?? 0);
    const lastTurn = (complete: boolean) => this.db.prepare(`
      SELECT sequence, json_extract(agent, '$.modelProfile') AS profile FROM turns
      WHERE conversation = ? AND sequence < ? AND COALESCE(json_extract(agent, '$.summaryOnly'), 0) = 0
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
      WHERE t.conversation = ? AND t.sequence > ? AND t.sequence < ? AND t.status <> 'complete'
      ORDER BY t.sequence DESC LIMIT 3
    `).all(conversation, Number(completed?.sequence ?? 0), cutoff).reverse().map(row => ({
      status: row.status, failure: typeof row.failure === "string" ? JSON.parse(row.failure) : undefined,
    }));
    return lifecycleContext(outcomes, previous, current);
  }

  history(conversation: string, includeTools: boolean, before?: string, modelRoute?: string): Message[] {
    return this.db.prepare(`
      SELECT question, attachment, agent, answer, status FROM turns
      WHERE conversation = ? AND status IN ('complete', 'failed')
        AND (? IS NULL OR sequence < (SELECT sequence FROM turns WHERE conversation = ? AND id = ?))
      ORDER BY sequence
    `).all(conversation, before ?? null, conversation, before ?? null).flatMap<Message>(row => {
      const trace = decodeAgent(row.agent);
      const agent = includeTools ? trace : undefined;
      const attachment = decodeAttachment(row.attachment);
      const question = String(row.question);
      const prompt = trace?.inputContext === undefined
        ? turnInput(agent?.input ?? promptText(question, attachment), attachment?.images)
        : turnInput(trace.input, attachment?.images, agent?.inputContext
          ?.filter(({ source }) => source !== "skills" && source !== "skill_catalog" && source !== "subagents" && source !== "lifecycle")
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

  private readAssemblyRecord(conversation: string, id: string, before: number) {
    const row = this.db.prepare(`SELECT ${assemblyColumns} FROM turns
      WHERE conversation = ? AND id = ? AND sequence < ?`).get(conversation, id, before);
    return row && assemblyRecord(row);
  }

  private prepareSessionInput(conversation: string, candidate: SessionInput) {
    const last = this.db.prepare(`SELECT ${assemblyColumns} FROM turns
      WHERE conversation = ? AND ${hasAssembly} ORDER BY sequence DESC LIMIT 1`).get(conversation);
    const prior = last && assemblyRecord(last);
    if (!last || !prior) return recordSessionInput(candidate, undefined, () => undefined);
    const records = new Map<string, SessionInputRecord>();
    return recordSessionInput(candidate, { id: String(last.id), input: prior }, id => {
      const saved = records.get(id);
      if (saved) return saved;
      const input = this.readAssemblyRecord(conversation, id, Number(last.sequence));
      if (input) records.set(id, input);
      return input;
    });
  }

  beginTurn(workspace: string, conversation: string, question: string, attachment: Attachment | undefined, model: Model,
    options: { trace?: AgentTrace; sessionInput?: SessionInput; replace?: TurnTarget; includeTools?: boolean;
      validateInput?: (context: readonly ContextMessage[], system: string | undefined, sessionContext: readonly ContextMessage[]) => void } = {}) {
    const title = Array.from(question.trim().replace(/\s+/g, " ")).slice(0, 70).join("") || (attachment?.images?.length ? "Image message" : "");
    return this.transaction(() => {
      if (options.replace) this.removeTurns(conversation, this.target(workspace, conversation, options.replace).sequence);
      this.db.prepare("INSERT OR IGNORE INTO conversations VALUES (?, ?, ?, ?)")
        .run(conversation, workspace, title, Date.now());
      const updated = this.db.prepare("UPDATE conversations SET updated = ? WHERE id = ? AND workspace = ?")
        .run(Date.now(), conversation, workspace);
      if (!updated.changes) throw new Error("This conversation belongs to a different workspace.");
      // A new request can resume a conversation left open in another extension host.
      this.db.prepare("UPDATE turns SET status = 'interrupted' WHERE conversation = ? AND status = 'running'")
        .run(conversation);
      const profile = options.trace && modelProfile(model);
      const lifecycle = profile && !options.trace?.summaryOnly ? this.turnLifecycle(conversation, profile) : [];
      const session = options.trace && !options.trace.summaryOnly && options.sessionInput
        ? this.prepareSessionInput(conversation, options.sessionInput) : undefined;
      const trace = options.trace && { ...options.trace, modelProfile: profile,
        ...(session && { sessionInput: session.record, inputSystem: undefined }),
        ...(lifecycle.length && { inputContext: [...lifecycle, ...options.trace.inputContext ?? []] }) };
      const inputSystem = session?.effective.system ?? trace?.inputSystem;
      const inputContext = trace?.inputContext;
      const sessionContext = session ? sessionContextMessages(session.effective) : [];
      options.validateInput?.(inputContext ?? [], inputSystem, sessionContext);
      const history = this.history(conversation, options.includeTools ?? Boolean(trace), undefined, profile?.route);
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
      UPDATE turns SET answer = ?, status = ?, error = ?, input = ?, output = ?, cached = ?, cacheWrite = ?, duration = ?, agent = COALESCE(?, agent)
      WHERE id = ? AND status = 'running'
    `).run(answer, status, error ?? null, usage.input ?? null, usage.output ?? null,
      usage.cached ?? null, usage.cacheWrite ?? null, duration, trace ? JSON.stringify(trace) : null, id);
    return Boolean(saved.changes);
  }

  renameConversation(workspace: string, id: string, title: string) {
    this.db.prepare("UPDATE conversations SET title = ? WHERE id = ? AND workspace = ?").run(title, id, workspace);
  }

  deleteConversation(workspace: string, id: string) {
    this.db.prepare("DELETE FROM conversations WHERE id = ? AND workspace = ?").run(id, workspace);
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
    `).get(id, ...(conversation === undefined ? [] : [conversation]));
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
