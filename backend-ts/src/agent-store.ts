// SQLite rows for Agent runs, in the same offeru.db file and on the same
// connection / transaction queue as SqliteCoreStore (user decision
// 2026-11-15). All rules live in @offeru/core (AgentRunState,
// AgentConversations); this adapter only stores JSON rows.
//
// Performance optimizations:
//   - Prepared statement cache (zero repeated SQL compilation across 100 concurrent agents).
//   - Bounded LRU read caches for hot runs & conversations (coherent with SqliteCoreStore
//     rollback and external-writer PRAGMA data_version invalidation).

import type { StatementSync } from "node:sqlite";

import type {
  AgentInputRequest,
  AgentRun,
  AgentRunEvent,
  AgentRunStore,
  ChatMessage,
  Conversation,
  ConversationEntry,
  ConversationEntryInput,
  ConversationEntryKind,
  Json,
} from "@offeru/core";
import { CoreError, nowUtc, randomHex } from "@offeru/core";

import type { SqliteCoreStore } from "./store";

export const AGENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL DEFAULT '', conversation_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS agent_runs_conversation ON agent_runs(conversation_id, updated_at);
CREATE INDEX IF NOT EXISTS agent_runs_task ON agent_runs(task_id, updated_at);
CREATE INDEX IF NOT EXISTS agent_runs_status ON agent_runs(status);
CREATE TABLE IF NOT EXISTS agent_run_events (
  event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL,
  timestamp TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(run_id, sequence));
CREATE TABLE IF NOT EXISTS agent_input_requests (
  request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS agent_input_requests_run ON agent_input_requests(run_id, status);
CREATE TABLE IF NOT EXISTS agent_sessions (
  run_id TEXT PRIMARY KEY, messages TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_conversations (
  id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, messages TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS agent_conversations_updated ON agent_conversations(updated_at);
CREATE TABLE IF NOT EXISTS agent_conversation_entries (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  created_at TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(conversation_id, seq));
CREATE INDEX IF NOT EXISTS agent_conversation_entries_conv ON agent_conversation_entries(conversation_id, seq);
`;

type DataRow = { data: string };

const MAX_RUN_CACHE = 256;
const MAX_CONV_CACHE = 256;

function cloneRun(run: AgentRun): AgentRun {
  return {
    ...run,
    llm_runtime: { ...run.llm_runtime },
    recovery_cursor: { ...run.recovery_cursor },
    final_result: { ...run.final_result },
  };
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class SqliteAgentRunStore implements AgentRunStore {
  private readonly db: SqliteCoreStore["db"];
  private readonly stmts = new Map<string, StatementSync>();
  private readonly runCache = new Map<string, AgentRun>();
  private readonly convCache = new Map<string, Conversation>();

  constructor(private readonly core: SqliteCoreStore) {
    this.db = core.db;
    this.db.exec(AGENT_SCHEMA);
    this.core.onInvalidate(() => {
      this.runCache.clear();
      this.convCache.clear();
    });
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  async getRun(id: string): Promise<AgentRun | null> {
    this.core.version();
    const hit = this.runCache.get(id);
    if (hit) return cloneRun(hit);
    const row = this.stmt("SELECT data FROM agent_runs WHERE id=?").get(id) as DataRow | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.data) as AgentRun;
    lruSet(this.runCache, id, parsed, MAX_RUN_CACHE);
    return cloneRun(parsed);
  }

  async putRun(run: AgentRun): Promise<void> {
    this.stmt(`INSERT INTO agent_runs(id, task_id, conversation_id, status, created_at, updated_at, data)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, conversation_id=excluded.conversation_id,
        status=excluded.status, updated_at=excluded.updated_at, data=excluded.data`)
      .run(run.id, run.task_id || "", run.conversation_id || "", run.status, run.created_at, run.updated_at, JSON.stringify(run));
    lruSet(this.runCache, run.id, cloneRun(run), MAX_RUN_CACHE);
  }

  async listRuns(filter: { conversation_id?: string; task_id?: string; status?: string[]; limit: number }): Promise<AgentRun[]> {
    const where: string[] = [];
    const values: Array<string | number> = [];
    if (filter.conversation_id) { where.push("conversation_id=?"); values.push(filter.conversation_id); }
    if (filter.task_id) { where.push("task_id=?"); values.push(filter.task_id); }
    if (filter.status?.length) { where.push(`status IN (${filter.status.map(() => "?").join(",")})`); values.push(...filter.status); }
    const sql = `SELECT data FROM agent_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, rowid DESC LIMIT ?`;
    return (this.stmt(sql).all(...values, filter.limit) as DataRow[]).map((row) => JSON.parse(row.data) as AgentRun);
  }

  async putEvent(event: AgentRunEvent): Promise<void> {
    try {
      this.stmt("INSERT INTO agent_run_events(event_id, run_id, sequence, type, timestamp, payload) VALUES (?,?,?,?,?,?)")
        .run(event.event_id, event.run_id, event.sequence, event.type, event.timestamp, JSON.stringify(event.payload ?? {}));
    } catch (cause) {
      if (String((cause as Error)?.message || "").includes("UNIQUE")) throw new CoreError(`事件序号 ${event.sequence} 重复`, "conflict");
      throw cause;
    }
  }

  async listEvents(runId: string, afterSequence: number, limit: number): Promise<AgentRunEvent[]> {
    const rows = this.stmt("SELECT * FROM agent_run_events WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT ?")
      .all(runId, afterSequence, limit) as Array<Omit<AgentRunEvent, "payload"> & { payload: string }>;
    return rows.map((row) => ({
      event_id: row.event_id,
      run_id: row.run_id,
      sequence: Number(row.sequence),
      type: row.type,
      timestamp: row.timestamp,
      payload: JSON.parse(row.payload),
    }));
  }

  async getInputRequest(requestId: string): Promise<AgentInputRequest | null> {
    const row = this.stmt("SELECT data FROM agent_input_requests WHERE request_id=?").get(requestId) as DataRow | undefined;
    return row ? JSON.parse(row.data) as AgentInputRequest : null;
  }

  async putInputRequest(request: AgentInputRequest): Promise<void> {
    this.stmt(`INSERT INTO agent_input_requests(request_id, run_id, status, created_at, data) VALUES (?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET status=excluded.status, data=excluded.data`)
      .run(request.request_id, request.run_id, request.status, request.created_at, JSON.stringify(request));
  }

  async listInputRequests(runId: string): Promise<AgentInputRequest[]> {
    return (this.stmt("SELECT data FROM agent_input_requests WHERE run_id=? ORDER BY created_at, rowid").all(runId) as DataRow[])
      .map((row) => JSON.parse(row.data) as AgentInputRequest);
  }

  async getSession(runId: string): Promise<ChatMessage[] | null> {
    const row = this.stmt("SELECT messages FROM agent_sessions WHERE run_id=?").get(runId) as { messages: string } | undefined;
    return row ? JSON.parse(row.messages) as ChatMessage[] : null;
  }

  async putSession(runId: string, messages: ChatMessage[]): Promise<void> {
    this.stmt(`INSERT INTO agent_sessions(run_id, messages, updated_at) VALUES (?,?,?)
      ON CONFLICT(run_id) DO UPDATE SET messages=excluded.messages, updated_at=excluded.updated_at`)
      .run(runId, JSON.stringify(messages), new Date().toISOString());
  }

  async listConversations(): Promise<Conversation[]> {
    return (this.stmt("SELECT * FROM agent_conversations ORDER BY updated_at DESC").all() as Array<Omit<Conversation, "messages"> & { messages: string }>)
      .map((row) => ({ id: row.id, title: row.title, created_at: row.created_at, updated_at: row.updated_at, messages: JSON.parse(row.messages) }));
  }

  async getConversation(id: string): Promise<Conversation | null> {
    this.core.version();
    const hit = this.convCache.get(id);
    if (hit) return { ...hit, messages: hit.messages.slice() };
    const row = this.stmt("SELECT * FROM agent_conversations WHERE id=?").get(id) as (Omit<Conversation, "messages"> & { messages: string }) | undefined;
    if (!row) return null;
    const parsed: Conversation = { id: row.id, title: row.title, created_at: row.created_at, updated_at: row.updated_at, messages: JSON.parse(row.messages) };
    lruSet(this.convCache, id, parsed, MAX_CONV_CACHE);
    return { ...parsed, messages: parsed.messages.slice() };
  }

  async putConversation(conversation: Conversation): Promise<void> {
    this.stmt(`INSERT INTO agent_conversations(id, title, created_at, updated_at, messages) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at, messages=excluded.messages`)
      .run(conversation.id, conversation.title, conversation.created_at, conversation.updated_at, JSON.stringify(conversation.messages));
    lruSet(this.convCache, conversation.id, { ...conversation, messages: conversation.messages.slice() }, MAX_CONV_CACHE);
  }

  async deleteConversation(id: string): Promise<boolean> {
    this.convCache.delete(id);
    return Number(this.stmt("DELETE FROM agent_conversations WHERE id=?").run(id).changes) > 0;
  }

  private appendConversationEntrySync(conversationId: string, entry: ConversationEntryInput): ConversationEntry {
    const row = this.stmt(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM agent_conversation_entries WHERE conversation_id=?",
    ).get(conversationId) as { max_seq: number };
    const seq = Number(row.max_seq || 0) + 1;
    const record: ConversationEntry = {
      id: entry.id || `entry_${randomHex(24)}`,
      conversation_id: conversationId,
      seq,
      kind: entry.kind,
      created_at: entry.created_at || nowUtc(),
      data: entry.data ?? {},
    };
    try {
      this.stmt(
        "INSERT INTO agent_conversation_entries(id, conversation_id, seq, kind, created_at, data) VALUES (?,?,?,?,?,?)",
      ).run(record.id, record.conversation_id, record.seq, record.kind, record.created_at, JSON.stringify(record.data));
    } catch (cause) {
      if (String((cause as Error)?.message || "").includes("UNIQUE")) {
        throw new CoreError(`对话条目冲突（id=${record.id}, seq=${record.seq}）`, "conflict");
      }
      throw cause;
    }
    return JSON.parse(JSON.stringify(record)) as ConversationEntry;
  }

  async appendConversationEntry(conversationId: string, entry: ConversationEntryInput): Promise<ConversationEntry> {
    if (this.core.inTransaction()) return this.appendConversationEntrySync(conversationId, entry);
    return this.transaction(async () => this.appendConversationEntrySync(conversationId, entry));
  }

  async listConversationEntries(conversationId: string): Promise<ConversationEntry[]> {
    const rows = this.stmt(
      "SELECT id, conversation_id, seq, kind, created_at, data FROM agent_conversation_entries WHERE conversation_id=? ORDER BY seq ASC",
    ).all(conversationId) as Array<{ id: string; conversation_id: string; seq: number; kind: ConversationEntryKind; created_at: string; data: string }>;
    return rows.map((row) => ({
      id: row.id,
      conversation_id: row.conversation_id,
      seq: Number(row.seq),
      kind: row.kind,
      created_at: row.created_at,
      data: JSON.parse(row.data) as Json,
    }));
  }

  async deleteConversationEntries(conversationId: string): Promise<void> {
    this.stmt("DELETE FROM agent_conversation_entries WHERE conversation_id=?").run(conversationId);
  }

  /** Same queue as record writes: one connection, one writer at a time. */
  transaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.core.transaction(fn);
  }
}
