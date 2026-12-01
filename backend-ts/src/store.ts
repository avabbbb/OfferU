import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { recordRow } from "@offeru/core";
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
CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL,
  type TEXT NOT NULL, record_id INTEGER NOT NULL, before TEXT, after TEXT, undone_at TEXT);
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

function compareRecordsDesc(a: StoredRecord, b: StoredRecord): number {
  if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
  return b.id - a.id;
}

/** Process-local monotonic write counter per normalized SQLite file path (O(1), ~5ns) so multiple
 *  SqliteCoreStore handles on the same DB file see each other's writes with 0ms lag and 0 syscalls. */
const PROCESS_DB_EPOCH = new Map<string, number>();
const PROCESS_DB_REFS = new Map<string, number>();
/** Minimum interval between cross-process `PRAGMA data_version` probes (<=5ms cross-process freshness bound
 *  while keeping hot in-process bursts at 0 SQLite syscalls). */
const CROSS_PROCESS_PRAGMA_WINDOW_MS = 5;

function canonicalDbKey(path: string): string {
  const abs = resolve(path);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/**
 * High-performance SQLite adapter for OfferU core.
 * - Prepared statement caching (zero repeated SQL compilation).
 * - Coherent epoch-versioned structural-sharing read cache (O(1) get/all/first/nextRecordId).
 * - Dual-layer external coherence: 0ms in-process multi-connection path epoch + <=5ms cross-process PRAGMA data_version.
 * - Transaction rollback invalidation hook shared with SqliteAgentRunStore.
 */
export class SqliteCoreStore implements CoreStore {
  /** Shared with other table adapters on the same file (agent-store.ts). */
  readonly db: DatabaseSync;
  private readonly isMemory: boolean;
  private queue: Promise<unknown> = Promise.resolve();
  /** Set only inside the async context of the running transaction, so a
   * concurrent caller (another Agent run) queues instead of joining it. */
  private readonly txContext = new AsyncLocalStorage<boolean>();
  private readonly resolvedPath: string;
  private readonly stmts = new Map<string, StatementSync>();
  private readonly rollbackListeners = new Set<() => void>();

  // Coherent write-through read caches (structural sharing, invalidated on write/rollback/external edit)
  private _epoch = 1;
  private _lastDataVersion = -1;
  private lastPragmaCheckAt = 0;
  private lastSeenPathEpoch = 0;
  private combinedExtVersion = 1;
  private closed = false;
  private readonly typeCache = new Map<RecordType, StoredRecord[]>();
  private readonly idCache = new Map<RecordType, Map<number, StoredRecord>>();
  private readonly jobCache = new Map<RecordType, Map<number, StoredRecord[]>>();
  private readonly firstCache = new Map<RecordType, StoredRecord | null>();
  private lastChangeCache: { valid: boolean; row: ChangeRow | null } = { valid: false, row: null };
  private changeStatsCache = new Map<string, { count: number; last: string | null }>();
  private nextIdHighWater: number | null = null;
  private readonly dataVersionStmt: StatementSync;

  constructor(path: string) {
    this.isMemory = path === ":memory:";
    this.resolvedPath = this.isMemory ? ":memory:" : canonicalDbKey(path);
    if (!this.isMemory) {
      mkdirSync(dirname(path), { recursive: true });
      PROCESS_DB_REFS.set(this.resolvedPath, (PROCESS_DB_REFS.get(this.resolvedPath) ?? 0) + 1);
    }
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
    if (!this.isMemory) {
      this.lastSeenPathEpoch = PROCESS_DB_EPOCH.get(this.resolvedPath) ?? 0;
      this._lastDataVersion = this.readDataVersion();
      this.lastPragmaCheckAt = Date.now();
    }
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

  private bumpPathEpoch(): void {
    if (this.isMemory) return;
    const next = (PROCESS_DB_EPOCH.get(this.resolvedPath) ?? 0) + 1;
    PROCESS_DB_EPOCH.set(this.resolvedPath, next);
    this.lastSeenPathEpoch = next;
  }

  /** Detect writes made by another connection in this process (0ms) or another OS process (<=5ms PRAGMA window). */
  private syncExternal(): void {
    if (this.isMemory) return;
    let changed = false;
    const pathEpoch = PROCESS_DB_EPOCH.get(this.resolvedPath) ?? 0;
    if (pathEpoch !== this.lastSeenPathEpoch) {
      this.lastSeenPathEpoch = pathEpoch;
      changed = true;
    }
    const now = Date.now();
    if (now - this.lastPragmaCheckAt >= CROSS_PROCESS_PRAGMA_WINDOW_MS) {
      this.lastPragmaCheckAt = now;
      const dv = this.readDataVersion();
      if (dv !== this._lastDataVersion) {
        this._lastDataVersion = dv;
        changed = true;
      }
    }
    if (changed) {
      this.combinedExtVersion += 1;
      this.invalidateAll();
    }
  }

  private invalidateAll(): void {
    this._epoch += 1;
    this.typeCache.clear();
    this.idCache.clear();
    this.jobCache.clear();
    this.firstCache.clear();
    this.lastChangeCache = { valid: false, row: null };
    this.changeStatsCache.clear();
    this.nextIdHighWater = null;
    for (const listener of this.rollbackListeners) listener();
  }

  private invalidateType(type: RecordType): void {
    this._epoch += 1;
    this.typeCache.delete(type);
    this.idCache.delete(type);
    this.jobCache.delete(type);
    this.firstCache.delete(type);
  }

  /** Monotonic cache-coherence epoch (0ms in-process, <=5ms cross-process PRAGMA check on file DB). */
  version(): number {
    this.syncExternal();
    return this._epoch;
  }

  /** Cross-connection / cross-process external mutation version for outer L1 caches (HotCachedCoreStore). */
  externalVersion(): number {
    if (this.isMemory) return 1;
    this.syncExternal();
    return this.combinedExtVersion;
  }

  private ensureTypeLoaded(type: RecordType): {
    all: StoredRecord[];
    byId: Map<number, StoredRecord>;
    byJob: Map<number, StoredRecord[]>;
  } {
    this.syncExternal();
    let all = this.typeCache.get(type);
    if (all) {
      return { all, byId: this.idCache.get(type)!, byJob: this.jobCache.get(type)! };
    }
    const rows = this.stmt("SELECT * FROM records WHERE type=? ORDER BY updated_at DESC, id DESC").all(type) as Row[];
    all = new Array<StoredRecord>(rows.length);
    const byId = new Map<number, StoredRecord>();
    const byJob = new Map<number, StoredRecord[]>();
    let minRecord: StoredRecord | null = null;
    for (let i = 0; i < rows.length; i += 1) {
      const rec = recordFromRow(rows[i]);
      all[i] = rec;
      byId.set(rec.id, rec);
      if (minRecord === null || rec.id < minRecord.id) minRecord = rec;
      if (rec.job_id !== null) {
        let list = byJob.get(rec.job_id);
        if (!list) {
          list = [];
          byJob.set(rec.job_id, list);
        }
        list.push(rec);
      }
    }
    this.typeCache.set(type, all);
    this.idCache.set(type, byId);
    this.jobCache.set(type, byJob);
    this.firstCache.set(type, minRecord);
    return { all, byId, byJob };
  }

  async all(type: RecordType, jobId?: number | null): Promise<StoredRecord[]> {
    const bucket = this.ensureTypeLoaded(type);
    if (jobId === undefined) return bucket.all.slice();
    if (jobId === null) return bucket.all.filter((rec) => rec.job_id === null);
    return (bucket.byJob.get(jobId) ?? []).slice();
  }

  async get(type: RecordType, id: number): Promise<StoredRecord | null> {
    this.syncExternal();
    const idMap = this.idCache.get(type);
    if (idMap) return idMap.get(id) ?? null;
    const row = this.stmt("SELECT * FROM records WHERE type=? AND id=?").get(type, id) as Row | undefined;
    return row ? recordFromRow(row) : null;
  }

  async first(type: RecordType): Promise<StoredRecord | null> {
    this.syncExternal();
    if (this.firstCache.has(type)) return this.firstCache.get(type) ?? null;
    const row = this.stmt("SELECT * FROM records WHERE type=? ORDER BY id LIMIT 1").get(type) as Row | undefined;
    const rec = row ? recordFromRow(row) : null;
    this.firstCache.set(type, rec);
    return rec;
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
    if (this.nextIdHighWater !== null && id >= this.nextIdHighWater) {
      this.nextIdHighWater = id;
    }
    this.bumpPathEpoch();

    // Build canonical StoredRecord directly without redundant SQLite SELECT + JSON.parse.
    const written: StoredRecord = {
      ...merged,
      id,
      type,
      job_id: jobId,
      created_at: createdAt,
      updated_at: now,
    } as StoredRecord;

    // Incrementally maintain read cache if loaded; otherwise just bump epoch.
    const cachedAll = this.typeCache.get(type);
    if (cachedAll) {
      const idMap = this.idCache.get(type)!;
      const jobMap = this.jobCache.get(type)!;
      if (existing) {
        const idx = cachedAll.findIndex((r) => r.id === id);
        if (idx >= 0) cachedAll[idx] = written;
        else cachedAll.push(written);
        if (existing.job_id !== null && existing.job_id !== jobId) {
          const oldList = jobMap.get(existing.job_id);
          if (oldList) {
            const oi = oldList.findIndex((r) => r.id === id);
            if (oi >= 0) oldList.splice(oi, 1);
          }
        }
      } else {
        cachedAll.push(written);
      }
      cachedAll.sort(compareRecordsDesc);
      idMap.set(id, written);
      if (jobId !== null) {
        let jList = jobMap.get(jobId);
        if (!jList) { jList = []; jobMap.set(jobId, jList); }
        const ji = jList.findIndex((r) => r.id === id);
        if (ji >= 0) jList[ji] = written;
        else jList.push(written);
        jList.sort(compareRecordsDesc);
      }
      const prevFirst = this.firstCache.get(type);
      if (!prevFirst || written.id <= prevFirst.id) {
        this.firstCache.set(type, written);
      }
      this._epoch += 1;
    } else {
      this.invalidateType(type);
    }

    return written;
  }

  async remove(type: RecordType, id: number): Promise<void> {
    this.stmt("DELETE FROM records WHERE type=? AND id=?").run(type, id);
    this.invalidateType(type);
    this.bumpPathEpoch();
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
    if (this.lastChangeCache.valid) return this.lastChangeCache.row;
    const row = this.stmt("SELECT * FROM changes ORDER BY id DESC LIMIT 1").get() as ChangeSqlRow | undefined;
    const parsed = row ? changeFromRow(row) : null;
    this.lastChangeCache = { valid: true, row: parsed };
    return parsed;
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
    this.lastChangeCache = { valid: true, row: { ...row, id, undone_at: null } };
    this.changeStatsCache.clear();
    if (this.nextIdHighWater !== null && row.record_id > this.nextIdHighWater) {
      this.nextIdHighWater = row.record_id;
    }
    this.bumpPathEpoch();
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
    this.lastChangeCache = { valid: false, row: null };
    this.changeStatsCache.clear();
    this.bumpPathEpoch();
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
        this.bumpPathEpoch();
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

  async changeStats(actor: string, since: string): Promise<{ count: number; last: string | null }> {
    this.syncExternal();
    const key = `${actor}|${since}`;
    const hit = this.changeStatsCache.get(key);
    if (hit) return hit;
    const row = this.stmt("SELECT COUNT(id) AS n, MAX(at) AS last FROM changes WHERE actor = ? AND at >= ?")
      .get(actor, since) as { n: number; last: string | null };
    const stats = { count: Number(row.n), last: row.last };
    this.changeStatsCache.set(key, stats);
    return stats;
  }

  async dumpAll(): Promise<DataRows> {
    const records = (this.stmt("SELECT * FROM records ORDER BY id").all() as Row[]).map((row) => recordRow(recordFromRow(row)));
    const changes = (this.stmt("SELECT * FROM changes ORDER BY id").all() as ChangeSqlRow[]).map(changeFromRow);
    return { records, changes };
  }

  /** Restore: run inside transaction() so a failed insert leaves the old data. */
  async replaceAll(rows: DataRows): Promise<void> {
    this.db.exec("DELETE FROM records; DELETE FROM changes;");
    const record = this.stmt("INSERT INTO records(id, type, job_id, data, created_at, updated_at) VALUES (?,?,?,?,?,?)");
    for (const row of rows.records) record.run(row.id, row.type, row.job_id, JSON.stringify(row.data), row.created_at, row.updated_at);
    const change = this.stmt("INSERT INTO changes(id, at, actor, summary, type, record_id, before, after, undone_at, op) VALUES (?,?,?,?,?,?,?,?,?,?)");
    for (const row of rows.changes) {
      change.run(row.id, row.at, row.actor, row.summary, row.type, row.record_id,
        row.before === null ? null : JSON.stringify(row.before), row.after === null ? null : JSON.stringify(row.after), row.undone_at, row.op ?? null);
    }
    this.invalidateAll();
    this.bumpPathEpoch();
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
    if (!this.isMemory) {
      const remaining = (PROCESS_DB_REFS.get(this.resolvedPath) ?? 1) - 1;
      if (remaining <= 0) {
        PROCESS_DB_REFS.delete(this.resolvedPath);
        PROCESS_DB_EPOCH.delete(this.resolvedPath);
      } else {
        PROCESS_DB_REFS.set(this.resolvedPath, remaining);
      }
    }
    this.db.close();
  }

  private dataOf(record: StoredRecord): Json {
    const { id: _id, type: _type, job_id: _job, created_at: _created, updated_at: _updated, ...data } = record;
    return data;
  }

  private nextRecordId(): number {
    this.syncExternal();
    if (this.nextIdHighWater === null) {
      const row = this.stmt(
        "SELECT MAX(m) AS m FROM (SELECT MAX(id) AS m FROM records UNION ALL SELECT MAX(record_id) AS m FROM changes)",
      ).get() as { m: number | null };
      this.nextIdHighWater = Number(row.m ?? 0);
    }
    this.nextIdHighWater += 1;
    return this.nextIdHighWater;
  }
}

export function openStore(path: string): SqliteCoreStore {
  return new SqliteCoreStore(path);
}
