import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { INITIAL_DATASET_ID, recordRow } from "@offeru/core";
import type {
  ChangeRow,
  CoreStore,
  DataRows,
  Json,
  PutOptions,
  RecordType,
  StoredRecord,
} from "@offeru/core";

type Row = {
  id: number;
  type: RecordType;
  job_id: number | null;
  data: string;
  created_at: string;
  updated_at: string;
};

type ChangeSqlRow = {
  id: number;
  at: string;
  actor: string;
  summary: string;
  type: RecordType;
  record_id: number;
  before: string | null;
  after: string | null;
  undone_at: string | null;
  op?: string | null;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, job_id INTEGER, data TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS records_type ON records(type, updated_at);
CREATE INDEX IF NOT EXISTS records_job ON records(job_id);
CREATE INDEX IF NOT EXISTS records_job_canonical
  ON records(json_extract(data, '$.canonical_key')) WHERE type='job';
CREATE INDEX IF NOT EXISTS records_job_source
  ON records(json_extract(data, '$.source'), json_extract(data, '$.source_job_id')) WHERE type='job';
CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL,
  type TEXT NOT NULL, record_id INTEGER NOT NULL, before TEXT, after TEXT, undone_at TEXT);
-- 新 id = 记录与改动历史里出现过的最大 id + 1（删掉的 id 不复用，撤销靠它）：有索引就是 O(log n)，不用进程内高水位缓存
CREATE INDEX IF NOT EXISTS changes_record ON changes(record_id);
-- 「今天邮箱写了几条」按 actor + 时间范围查，不扫全表，也就不需要结果缓存
CREATE INDEX IF NOT EXISTS changes_actor_at ON changes(actor, at);
CREATE TABLE IF NOT EXISTS acquisition_source_state (
  source TEXT PRIMARY KEY,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  risk_locked_until TEXT,
  cursor TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  last_attempt_at TEXT,
  last_success_at TEXT,
  updated_at TEXT NOT NULL);
-- dataset_id：replaceAll（全清 / 恢复）后换新，同步据此丢弃旧基线；id_floor：被整库替换掉的最大 id，之后的新 id 从它之上开始
CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

function decode(value: string | null): Json | null {
  return value === null ? null : JSON.parse(value) as Json;
}

function recordFromRow(row: Row): StoredRecord {
  return {
    ...JSON.parse(row.data) as Json,
    id: Number(row.id),
    type: row.type,
    job_id: row.job_id === null ? null : Number(row.job_id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  } as StoredRecord;
}

function changeFromRow(row: ChangeSqlRow): ChangeRow {
  return {
    id: Number(row.id),
    at: row.at,
    actor: row.actor,
    summary: row.summary,
    type: row.type,
    record_id: Number(row.record_id),
    before: decode(row.before),
    after: decode(row.after),
    undone_at: row.undone_at,
    ...(row.op ? { op: row.op } : {}),
  };
}

/**
 * SQLite persistence adapter for OfferU core.
 * - Prepared statement caching (zero repeated SQL compilation).
 * - External coherence: every read probes `PRAGMA data_version` (about a microsecond), so a write
 *   committed by any other connection — another handle in this process or `offeru tool` in another
 *   process — invalidates the caches above this store before the next read, with no time window.
 * - Transaction rollback invalidation hook shared with SqliteAgentRunStore.
 * (L1 in-memory table caching is owned uniformly by `HotCachedCoreStore` in `@offeru/core`.)
 */
export class SqliteCoreStore implements CoreStore {
  /** Shared with other table adapters on the same file (agent-store.ts). */
  readonly db: DatabaseSync;
  private readonly isMemory: boolean;
  private queue: Promise<unknown> = Promise.resolve();
  /** Set only inside the async context of the running transaction, so a
   * concurrent caller (another Agent run) queues instead of joining it. */
  private readonly txContext = new AsyncLocalStorage<boolean>();
  private readonly stmts = new Map<string, StatementSync>();
  private readonly rollbackListeners = new Set<() => void>();

  // Coherence epochs (table caching is owned by HotCachedCoreStore)
  private _epoch = 1;
  private _lastDataVersion = -1;
  private combinedExtVersion = 1;
  private closed = false;
  private readonly dataVersionStmt: StatementSync;

  constructor(path: string) {
    this.isMemory = path === ":memory:";
    if (!this.isMemory) mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // The desktop app and `offeru tool` can open the same file at once: wait for a lock instead of failing with SQLITE_BUSY.
    this.db.exec("PRAGMA busy_timeout=5000;");
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA synchronous=NORMAL;");
    this.db.exec("PRAGMA temp_store=MEMORY;");
    this.db.exec("PRAGMA cache_size=-4000;");
    this.db.exec(SCHEMA);
    // changes.op (Agent tool-call key) came later: add it to files made before. No other migration.
    const columns = (this.db.prepare("PRAGMA table_info(changes)").all() as Array<{ name: string }>).map((col) => col.name);
    if (!columns.includes("op")) this.db.exec("ALTER TABLE changes ADD COLUMN op TEXT");
    this.dataVersionStmt = this.db.prepare("PRAGMA data_version");
    if (!this.isMemory) this._lastDataVersion = this.readDataVersion();
  }

  /** Register a listener invalidated when a shared transaction rolls back or an external writer mutates the DB. */
  onInvalidate(listener: () => void): () => void {
    this.rollbackListeners.add(listener);
    return () => { this.rollbackListeners.delete(listener); };
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  private readDataVersion(): number {
    const row = this.dataVersionStmt.get() as { data_version?: number } | undefined;
    return Number(row?.data_version ?? 0);
  }

  /** Detect a commit made by any other connection (this process or another one) since the last probe. */
  private syncExternal(): void {
    if (this.isMemory) return;
    const dv = this.readDataVersion();
    if (dv === this._lastDataVersion) return;
    this._lastDataVersion = dv;
    this.combinedExtVersion += 1;
    this.invalidateAll();
  }

  private invalidateAll(): void {
    this._epoch += 1;
    for (const listener of this.rollbackListeners) listener();
  }

  /** Monotonic cache-coherence epoch (bumps on own writes and on commits from other connections). */
  version(): number {
    this.syncExternal();
    return this._epoch;
  }

  /** Other-connection mutation version for outer L1 caches (HotCachedCoreStore). */
  externalVersion(): number {
    if (this.isMemory) return 1;
    this.syncExternal();
    return this.combinedExtVersion;
  }

  async all(type: RecordType, jobId?: number | null): Promise<StoredRecord[]> {
    this.syncExternal();
    const rows = jobId === undefined
      ? (this.stmt("SELECT * FROM records WHERE type=? ORDER BY updated_at DESC, id DESC").all(type) as Row[])
      : jobId === null
        ? (this.stmt("SELECT * FROM records WHERE type=? AND job_id IS NULL ORDER BY updated_at DESC, id DESC").all(type) as Row[])
        : (this.stmt("SELECT * FROM records WHERE type=? AND job_id=? ORDER BY updated_at DESC, id DESC").all(type, jobId) as Row[]);
    return rows.map(recordFromRow);
  }

  async get(type: RecordType, id: number): Promise<StoredRecord | null> {
    this.syncExternal();
    const row = this.stmt("SELECT * FROM records WHERE type=? AND id=?").get(type, id) as Row | undefined;
    return row ? recordFromRow(row) : null;
  }

  async first(type: RecordType): Promise<StoredRecord | null> {
    this.syncExternal();
    const row = this.stmt("SELECT * FROM records WHERE type=? ORDER BY id LIMIT 1").get(type) as Row | undefined;
    return row ? recordFromRow(row) : null;
  }

  async put(type: RecordType, data: Json, options: PutOptions): Promise<StoredRecord> {
    this.syncExternal();
    const existing = options.id === undefined ? null : await this.get(type, options.id);
    if (options.id !== undefined && !existing && !options.restore) {
      throw new Error(`${type} #${options.id} 不存在`);
    }

    const base = options.replace || !existing ? {} : this.dataOf(existing);
    const merged: Json = { ...base, ...data };
    for (const [key, value] of Object.entries(merged)) {
      if (value === null) delete merged[key];
    }
    delete merged.id;
    delete merged.type;
    delete merged.job_id;
    delete merged.created_at;
    delete merged.updated_at;

    const now = options.now;
    const jobId = options.jobId === undefined ? existing?.job_id ?? null : options.jobId;
    const createdAt = existing?.created_at ?? options.createdAt ?? now;
    const id = existing?.id ?? options.id ?? this.nextRecordId();
    const sqlData = JSON.stringify(merged);

    if (existing) {
      this.stmt("UPDATE records SET job_id=?, data=?, updated_at=? WHERE id=?").run(jobId, sqlData, now, id);
    } else {
      this.stmt("INSERT INTO records(id, type, job_id, data, created_at, updated_at) VALUES (?,?,?,?,?,?)")
        .run(id, type, jobId, sqlData, createdAt, now);
    }
    this._epoch += 1;

    return {
      ...merged,
      id,
      type,
      job_id: jobId,
      created_at: createdAt,
      updated_at: now,
    } as StoredRecord;
  }

  async remove(type: RecordType, id: number): Promise<void> {
    this.stmt("DELETE FROM records WHERE type=? AND id=?").run(type, id);
    this._epoch += 1;
  }

  async changes(limit: number): Promise<ChangeRow[]> {
    const rows = this.stmt("SELECT * FROM changes ORDER BY id DESC LIMIT ?").all(limit) as ChangeSqlRow[];
    return rows.map(changeFromRow);
  }

  async getChange(id: number): Promise<ChangeRow | null> {
    const row = this.stmt("SELECT * FROM changes WHERE id=?").get(id) as ChangeSqlRow | undefined;
    return row ? changeFromRow(row) : null;
  }

  async lastChange(): Promise<ChangeRow | null> {
    this.syncExternal();
    const row = this.stmt("SELECT * FROM changes ORDER BY id DESC LIMIT 1").get() as ChangeSqlRow | undefined;
    return row ? changeFromRow(row) : null;
  }

  async addChange(row: Omit<ChangeRow, "id" | "undone_at">): Promise<number> {
    const result = this.stmt(
      "INSERT INTO changes(at, actor, summary, type, record_id, before, after, op) VALUES (?,?,?,?,?,?,?,?)",
    ).run(
      row.at,
      row.actor,
      row.summary,
      row.type,
      row.record_id,
      row.before === null ? null : JSON.stringify(row.before),
      row.after === null ? null : JSON.stringify(row.after),
      row.op ?? null,
    );
    const id = Number(result.lastInsertRowid);
    this._epoch += 1;
    return id;
  }

  async updateChange(id: number, patch: Partial<Pick<ChangeRow, "at" | "after" | "undone_at">>): Promise<void> {
    const sets: string[] = [];
    const values: Array<string | null> = [];
    if (patch.at !== undefined) { sets.push("at=?"); values.push(patch.at); }
    if (patch.after !== undefined) { sets.push("after=?"); values.push(patch.after === null ? null : JSON.stringify(patch.after)); }
    if (patch.undone_at !== undefined) { sets.push("undone_at=?"); values.push(patch.undone_at); }
    if (!sets.length) return;
    this.stmt(`UPDATE changes SET ${sets.join(", ")} WHERE id=?`).run(...values, id);
    this._epoch += 1;
  }

  /**
   * Serialized BEGIN IMMEDIATE ... COMMIT. node:sqlite is one synchronous
   * connection, so concurrent async callers must queue or their statements
   * would interleave inside each other's transaction.
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    // Transactions never nest (CoreStore contract): fail loudly instead of joining, so a
    // composite write that forgot saveRecordInTx shows up in tests, not as a silent half-commit.
    if (this.txContext.getStore()) throw new Error("事务不能嵌套：已在事务里的写入请用 saveRecordInTx / deleteRecordInTx");
    const run = this.queue.then(() => this.txContext.run(true, async () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        this.invalidateAll();
        throw error;
      }
    }));
    this.queue = run.catch(() => undefined);
    return run;
  }

  inTransaction(): boolean {
    return Boolean(this.txContext.getStore());
  }

  async changeStats(actor: string, since: string): Promise<{ count: number; last: string | null }> {
    const row = this.stmt("SELECT COUNT(*) AS n, MAX(at) AS last FROM changes WHERE actor = ? AND at >= ?")
      .get(actor, since) as { n: number; last: string | null };
    return { count: Number(row.n), last: row.last };
  }

  async dumpAll(): Promise<DataRows> {
    const records = (this.stmt("SELECT * FROM records ORDER BY id").all() as Row[]).map((row) => recordRow(recordFromRow(row)));
    const changes = (this.stmt("SELECT * FROM changes ORDER BY id").all() as ChangeSqlRow[]).map(changeFromRow);
    return { records, changes };
  }

  /**
   * Restore: run inside transaction() so a failed insert leaves the old data. Ids that existed
   * before are never handed out again (old conv_job_<id> chats must not land on a new job), and
   * the dataset id changes so sync starts a fresh baseline instead of pushing deletions.
   */
  async replaceAll(rows: DataRows): Promise<void> {
    const floor = this.nextRecordId() - 1;
    this.db.exec("DELETE FROM records; DELETE FROM changes;");
    const meta = this.stmt("INSERT INTO store_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    meta.run("id_floor", String(floor));
    meta.run("dataset_id", randomUUID());
    const record = this.stmt("INSERT INTO records(id, type, job_id, data, created_at, updated_at) VALUES (?,?,?,?,?,?)");
    for (const row of rows.records) record.run(row.id, row.type, row.job_id, JSON.stringify(row.data), row.created_at, row.updated_at);
    const change = this.stmt("INSERT INTO changes(id, at, actor, summary, type, record_id, before, after, undone_at, op) VALUES (?,?,?,?,?,?,?,?,?,?)");
    for (const row of rows.changes) {
      change.run(row.id, row.at, row.actor, row.summary, row.type, row.record_id,
        row.before === null ? null : JSON.stringify(row.before), row.after === null ? null : JSON.stringify(row.after), row.undone_at, row.op ?? null);
    }
    this.invalidateAll();
  }

  async datasetId(): Promise<string> {
    const row = this.stmt("SELECT value FROM store_meta WHERE key='dataset_id'").get() as { value: string } | undefined;
    return row?.value ?? INITIAL_DATASET_ID;
  }

  /** /api/agent/data/safety/integrity: SQLite's own checks (Python check_database_integrity). */
  async checkIntegrity(): Promise<{ integrity_check: string[]; foreign_key_violations: unknown[][]; user_version: number }> {
    const integrity = (this.stmt("PRAGMA integrity_check").all() as Array<Record<string, unknown>>).map((row) => String(Object.values(row)[0]));
    const foreign = (this.stmt("PRAGMA foreign_key_check").all() as Array<Record<string, unknown>>).map((row) => Object.values(row));
    const version = this.stmt("PRAGMA user_version").get() as Record<string, unknown> | undefined;
    return { integrity_check: integrity, foreign_key_violations: foreign, user_version: Number(version ? Object.values(version)[0] : 0) || 0 };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmts.clear();
    this.db.close();
  }

  private dataOf(record: StoredRecord): Json {
    const { id: _id, type: _type, job_id: _job, created_at: _created, updated_at: _updated, ...data } = record;
    return data;
  }

  /** saveRecord 在写事务里调用；MAX 与随后的 INSERT 之间没有 await，看到的是同一份数据库。 */
  private nextRecordId(): number {
    const row = this.stmt(
      "SELECT MAX(m) AS m FROM (SELECT MAX(id) AS m FROM records UNION ALL SELECT MAX(record_id) AS m FROM changes"
      + " UNION ALL SELECT CAST(value AS INTEGER) AS m FROM store_meta WHERE key='id_floor')",
    ).get() as { m: number | null };
    return Number(row.m ?? 0) + 1;
  }
}

export function openStore(path: string): SqliteCoreStore {
  return new SqliteCoreStore(path);
}
