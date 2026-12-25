import localforage from "localforage";

import { buildDemoState, type DemoState } from "./seed";
import { CoreError, INITIAL_DATASET_ID, bumpStoreEpoch, recordRow } from "@offeru/core";
import type { ChangeRow, CoreStore, DataRows, Json, PutOptions, RecordType, StoredRecord } from "@offeru/core";

const STATE_KEY = "offeru-demo-state:v1";
const MAX_FALLBACK_RETRIES = 5;

type PersistedDemoState = DemoState & {
  storageRevision?: number;
  lastWriterId?: string;
};

type SyncBroadcastMessage = {
  database: string;
  storageRevision: number;
  writerId: string;
};

type StateSnapshot = {
  records: StoredRecord[];
  changes: ChangeRow[];
  nextRecordId: number;
  nextChangeId: number;
  dataset: string | undefined;
  storageRevision: number | undefined;
  lastWriterId: string | undefined;
  localRevision: number;
};

export interface BrowserDemoStoreOptions {
  /** Called after a sibling tab's newer revision has been reloaded from IndexedDB. */
  onRemoteChange?: () => void;
  /** Override generated writerId (mainly for tests). */
  writerId?: string;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const cloneEnvelope = (state: PersistedDemoState): PersistedDemoState => ({
  ...state,
  records: state.records.slice(),
  changes: state.changes.slice(),
});

function createWriterId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isValidState(saved: unknown): saved is PersistedDemoState {
  return Boolean(
    saved
    && typeof saved === "object"
    && (saved as PersistedDemoState).version === 1
    && Array.isArray((saved as PersistedDemoState).records)
    && Array.isArray((saved as PersistedDemoState).changes),
  );
}

function revisionOf(saved: PersistedDemoState | null | undefined): number {
  const raw = saved?.storageRevision;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function getLockManager(): { request: <T>(name: string, callback: () => Promise<T>) => Promise<T> } | null {
  const locks = typeof globalThis.navigator !== "undefined"
    ? (globalThis.navigator as { locks?: { request?: unknown } }).locks
    : undefined;
  if (locks && typeof locks.request === "function") {
    return locks as { request: <T>(name: string, callback: () => Promise<T>) => Promise<T> };
  }
  return null;
}

function openSyncChannel(name: string, onMessage: (data: unknown) => void): BroadcastChannel | null {
  if (typeof globalThis.BroadcastChannel !== "function") return null;
  try {
    const channel = new globalThis.BroadcastChannel(name);
    channel.addEventListener("message", (event) => onMessage((event as MessageEvent).data));
    return channel;
  } catch {
    return null;
  }
}

/**
 * 内存里的 state 就是「数据库」本身，get/all 直接把里面的对象交出去：冻结之后，
 * 调用方就地改它会立刻抛错，而不是绕过事务改脏数据（回滚也撤不回、下次写盘还会带上）。
 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

export class BrowserDemoStore implements CoreStore {
  private state: PersistedDemoState | null = null;
  private loading: Promise<void> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private txQueue: Promise<unknown> = Promise.resolve();
  private txDirty = false;
  private _version = 1;
  private localRevision = 0;
  private persistScheduled = false;
  private persistWaiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];

  // O(1) read indexes rebuilt lazily when `_indexedVersion !== _version`
  private _indexedVersion = -1;
  private byType = new Map<RecordType, StoredRecord[]>();
  private byTypeId = new Map<RecordType, Map<number, StoredRecord>>();
  private byTypeJob = new Map<RecordType, Map<number, StoredRecord[]>>();

  private readonly storage: LocalForage;
  private readonly database: string;
  private readonly writerId: string;
  private readonly onRemoteChange?: () => void;
  private channel: BroadcastChannel | null;

  /**
   * `database` names the IndexedDB database: "offeru-demo" for the showcase
   * demo (fictional seed), "offeru-local" for the real web app (empty start).
   */
  constructor(
    private readonly initialState: () => DemoState = buildDemoState,
    database = "offeru-demo",
    options: BrowserDemoStoreOptions = {},
  ) {
    this.database = database;
    this.writerId = options.writerId ?? createWriterId();
    this.onRemoteChange = options.onRemoteChange;
    this.storage = localforage.createInstance({ name: database, storeName: "records" });
    this.channel = openSyncChannel(`offeru-idb:${database}`, (data) => this.handleBroadcast(data));
  }

  /** Detach the cross-tab BroadcastChannel listener. */
  close(): void {
    if (!this.channel) return;
    try { this.channel.close(); } catch { /* ignore */ }
    this.channel = null;
  }

  version(): number {
    return this._version;
  }

  private bump(): void {
    this._version += 1;
    bumpStoreEpoch(this);
  }

  private broadcast(storageRevision: number): void {
    if (!this.channel) return;
    const message: SyncBroadcastMessage = {
      database: this.database,
      storageRevision,
      writerId: this.writerId,
    };
    try {
      this.channel.postMessage(message);
    } catch {
      // Ignore closed/unsupported channel errors after persistence has already succeeded.
    }
  }

  private handleBroadcast(raw: unknown): void {
    if (!this.state || !raw || typeof raw !== "object") return;
    const msg = raw as Partial<SyncBroadcastMessage>;
    if (msg.database !== this.database) return;
    if (typeof msg.writerId !== "string" || msg.writerId === this.writerId) return;
    if (typeof msg.storageRevision !== "number" || !Number.isFinite(msg.storageRevision)) return;
    if (msg.storageRevision <= this.localRevision) return;
    let reloaded = false;
    const run = this.txQueue.then(async () => {
      await this.writes;
      const saved = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
      if (isValidState(saved) && revisionOf(saved) > this.localRevision) {
        this.applyLoaded(saved);
        reloaded = true;
      }
    });
    this.txQueue = run.catch(() => undefined);
    void run.then(() => {
      if (reloaded) {
        try { this.onRemoteChange?.(); } catch { /* observer errors must not break sync */ }
      }
    }, () => undefined);
  }

  private applyLoaded(saved: PersistedDemoState): void {
    this.state = saved;
    this.localRevision = revisionOf(saved);
    this.bump();
  }

  private snapshotOf(cur: PersistedDemoState): StateSnapshot {
    return {
      records: cur.records.slice(),
      changes: cur.changes.slice(),
      nextRecordId: cur.nextRecordId,
      nextChangeId: cur.nextChangeId,
      dataset: cur.dataset,
      storageRevision: cur.storageRevision,
      lastWriterId: cur.lastWriterId,
      localRevision: this.localRevision,
    };
  }

  private restoreInto(cur: PersistedDemoState, snap: StateSnapshot): void {
    cur.records = snap.records;
    cur.changes = snap.changes;
    cur.nextRecordId = snap.nextRecordId;
    cur.nextChangeId = snap.nextChangeId;
    if (snap.dataset === undefined) delete cur.dataset;
    else cur.dataset = snap.dataset;
    if (snap.storageRevision === undefined) delete cur.storageRevision;
    else cur.storageRevision = snap.storageRevision;
    if (snap.lastWriterId === undefined) delete cur.lastWriterId;
    else cur.lastWriterId = snap.lastWriterId;
    this.localRevision = snap.localRevision;
    this.bump();
  }

  private persistEnvelope(state: PersistedDemoState): Promise<void> {
    const envelope = cloneEnvelope(state);
    const write = this.writes.then(async () => {
      await this.storage.setItem(STATE_KEY, envelope);
    });
    this.writes = write.catch(() => undefined);
    return write.catch((error) => {
      const reason = error instanceof Error && error.name && error.name !== "Error" ? error.name : String((error as Error)?.message ?? error);
      throw new CoreError(`没存上：浏览器存储写入失败（${reason}）。这次改动已撤回，可以重试。`, "upstream");
    });
  }

  private ensureIndex(): void {
    if (this._indexedVersion === this._version) return;
    this.byType.clear();
    this.byTypeId.clear();
    this.byTypeJob.clear();
    const state = this.current();
    for (const record of state.records) {
      deepFreeze(record);
      let arr = this.byType.get(record.type);
      if (!arr) { arr = []; this.byType.set(record.type, arr); }
      arr.push(record);

      let idMap = this.byTypeId.get(record.type);
      if (!idMap) { idMap = new Map(); this.byTypeId.set(record.type, idMap); }
      idMap.set(record.id, record);

      if (record.job_id !== null && record.job_id !== undefined) {
        let jobMap = this.byTypeJob.get(record.type);
        if (!jobMap) { jobMap = new Map(); this.byTypeJob.set(record.type, jobMap); }
        let jobArr = jobMap.get(record.job_id);
        if (!jobArr) { jobArr = []; jobMap.set(record.job_id, jobArr); }
        jobArr.push(record);
      }
    }
    const cmp = (a: StoredRecord, b: StoredRecord) => String(b.updated_at).localeCompare(String(a.updated_at)) || b.id - a.id;
    for (const arr of this.byType.values()) arr.sort(cmp);
    for (const jobMap of this.byTypeJob.values()) {
      for (const arr of jobMap.values()) arr.sort(cmp);
    }
    this._indexedVersion = this._version;
  }

  async ready(): Promise<Promise<void>> {
    this.loading ??= this.load();
    await this.loading;
  }

  private async load(): Promise<void> {
    const saved = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
    if (isValidState(saved)) {
      this.applyLoaded(saved);
      return;
    }
    const seedOrAdopt = async () => {
      const again = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
      if (isValidState(again)) {
        this.applyLoaded(again);
        return;
      }
      const init: PersistedDemoState = {
        ...this.initialState(),
        storageRevision: 0,
        lastWriterId: this.writerId,
      };
      this.applyLoaded(init);
      await this.storage.setItem(STATE_KEY, cloneEnvelope(init));
    };
    const lockManager = getLockManager();
    if (lockManager) {
      await lockManager.request(`offeru-idb:${this.database}`, seedOrAdopt);
    } else {
      await seedOrAdopt();
    }
  }

  /** Reload latest state from IndexedDB and always bump version/epoch so derived caches invalidate. */
  async reload(): Promise<void> {
    const run = this.txQueue.then(async () => {
      await this.writes;
      const saved = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
      if (isValidState(saved)) {
        this.state = saved;
        this.localRevision = revisionOf(saved);
      }
      this.bump();
    });
    this.txQueue = run.catch(() => undefined);
    return run;
  }

  private current(): PersistedDemoState {
    if (!this.state) throw new Error("Demo store 还没加载");
    return this.state;
  }

  async all(type: RecordType, jobId?: number | null): Promise<StoredRecord[]> {
    this.ensureIndex();
    if (jobId === undefined) return (this.byType.get(type) ?? []).slice();
    if (jobId === null) return (this.byType.get(type) ?? []).filter((r) => r.job_id === null);
    return (this.byTypeJob.get(type)?.get(jobId) ?? []).slice();
  }

  async get(type: RecordType, id: number): Promise<StoredRecord | null> {
    this.ensureIndex();
    return this.byTypeId.get(type)?.get(id) ?? null;
  }

  async first(type: RecordType): Promise<StoredRecord | null> {
    this.ensureIndex();
    const list = this.byType.get(type);
    if (!list || !list.length) return null;
    let best = list[0];
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].id < best.id) best = list[i];
    }
    return best;
  }

  async put(type: RecordType, data: Json, options: PutOptions): Promise<StoredRecord> {
    const state = this.current();
    const clean: Json = {};
    for (const [key, value] of Object.entries(data)) {
      if (["id", "type", "job_id", "created_at", "updated_at"].includes(key)) continue;
      if (value !== null) clean[key] = value;
    }
    const existing = options.id !== undefined ? await this.get(type, options.id) : null;
    if (options.id !== undefined && !existing && !options.restore) throw new Error(`${type} #${options.id} 不存在`);
    if (existing) {
      const merged: StoredRecord = options.replace
        ? {
            ...clean,
            id: existing.id,
            type,
            job_id: options.jobId === undefined ? existing.job_id : options.jobId,
            created_at: existing.created_at,
            updated_at: options.now,
          }
        : {
            ...existing,
            ...clean,
            id: existing.id,
            type,
            job_id: options.jobId === undefined ? existing.job_id : options.jobId,
            created_at: existing.created_at,
            updated_at: options.now,
          };
      for (const key of Object.keys(merged)) {
        if (merged[key] === null && !["job_id"].includes(key)) delete merged[key];
      }
      deepFreeze(merged);
      state.records = state.records.map((record) => (record.id === existing.id ? merged : record));
      this.txDirty = true;
      this.bump();
      return { ...merged };
    }
    const id = options.id ?? state.nextRecordId++;
    if (options.id !== undefined) state.nextRecordId = Math.max(state.nextRecordId, id + 1);
    const record: StoredRecord = {
      ...clean,
      id,
      type,
      job_id: options.jobId ?? null,
      created_at: options.createdAt ?? options.now,
      updated_at: options.now,
    };
    state.records.push(deepFreeze(record));
    this.txDirty = true;
    this.bump();
    return { ...record };
  }

  async remove(type: RecordType, id: number): Promise<void> {
    const state = this.current();
    state.records = state.records.filter((record) => !(record.type === type && record.id === id));
    this.txDirty = true;
    this.bump();
  }

  async changes(limit: number): Promise<ChangeRow[]> {
    const list = this.current().changes;
    return [...list].sort((a, b) => b.id - a.id).slice(0, limit).map((row) => ({ ...row }));
  }

  async getChange(id: number): Promise<ChangeRow | null> {
    return this.current().changes.find((row) => row.id === id) ?? null;
  }

  async lastChange(): Promise<ChangeRow | null> {
    const list = this.current().changes;
    if (!list.length) return null;
    let best = list[0];
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].id > best.id) best = list[i];
    }
    return best;
  }

  async addChange(row: Omit<ChangeRow, "id" | "undone_at">): Promise<number> {
    const state = this.current();
    const id = state.nextChangeId++;
    state.changes.push(deepFreeze({ ...row, id, undone_at: null }));
    this.txDirty = true;
    this.bump();
    return id;
  }

  async updateChange(id: number, patch: Partial<Pick<ChangeRow, "at" | "after" | "undone_at">>): Promise<void> {
    const state = this.current();
    const row = state.changes.find((change) => change.id === id);
    if (!row) throw new Error(`改动 #${id} 不存在`);
    const next = deepFreeze({ ...row, ...patch });
    state.changes = state.changes.map((change) => (change.id === id ? next : change));
    this.txDirty = true;
    this.bump();
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.txQueue.then(async () => {
      const lockManager = getLockManager();
      if (lockManager) {
        let broadcastRev: number | null = null;
        const result = await lockManager.request(`offeru-idb:${this.database}`, async () => {
          const latest = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
          if (isValidState(latest) && revisionOf(latest) > this.localRevision) {
            this.applyLoaded(latest);
          }
          const cur = this.current();
          const snap = this.snapshotOf(cur);
          this.txDirty = false;
          try {
            const value = await fn();
            if (!this.txDirty) return value;
            const nextRev = Math.max(this.localRevision, revisionOf(cur)) + 1;
            cur.storageRevision = nextRev;
            cur.lastWriterId = this.writerId;
            await this.persistEnvelope(cur);
            this.localRevision = nextRev;
            broadcastRev = nextRev;
            return value;
          } catch (error) {
            this.restoreInto(cur, snap);
            throw error;
          }
        });
        if (broadcastRev !== null) this.broadcast(broadcastRev);
        return result;
      }

      // Graceful fallback when navigator.locks is unavailable: compare-and-reload optimistic retry.
      for (let attempt = 0; attempt <= MAX_FALLBACK_RETRIES; attempt += 1) {
        const latest = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
        if (isValidState(latest) && revisionOf(latest) > this.localRevision) {
          this.applyLoaded(latest);
        }
        const cur = this.current();
        const expectedRev = Math.max(this.localRevision, revisionOf(cur));
        const snap = this.snapshotOf(cur);
        this.txDirty = false;
        let value: T;
        try {
          value = await fn();
        } catch (error) {
          this.restoreInto(cur, snap);
          throw error;
        }
        if (!this.txDirty) return value;

        const beforeWrite = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
        if (isValidState(beforeWrite) && revisionOf(beforeWrite) !== expectedRev) {
          this.applyLoaded(beforeWrite);
          continue;
        }

        const nextRev = expectedRev + 1;
        cur.storageRevision = nextRev;
        cur.lastWriterId = this.writerId;
        try {
          await this.persistEnvelope(cur);
        } catch (error) {
          this.restoreInto(cur, snap);
          throw error;
        }

        const afterWrite = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
        if (isValidState(afterWrite) && (revisionOf(afterWrite) !== nextRev || afterWrite.lastWriterId !== this.writerId)) {
          this.applyLoaded(afterWrite);
          continue;
        }

        this.localRevision = nextRev;
        this.broadcast(nextRev);
        return value;
      }
      throw new CoreError("浏览器多个标签页同时写入冲突，请重试。", "conflict");
    });
    this.txQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * Coalesced IndexedDB persistence: bursts of writes share a single microtask flush.
   * A failed IndexedDB write rejects every waiter, so transaction() rolls the memory back
   * and the caller sees the error instead of a success that is gone after a reload.
   */
  flush(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.persistWaiters.push({ resolve, reject });
      if (this.persistScheduled) return;
      this.persistScheduled = true;
      queueMicrotask(() => {
        this.persistScheduled = false;
        const waiters = this.persistWaiters.splice(0, this.persistWaiters.length);
        const stateRef = this.state;
        const write = this.writes.then(async () => {
          if (stateRef) await this.storage.setItem(STATE_KEY, stateRef);
        });
        this.writes = write.catch(() => undefined);
        write.then(
          () => { for (const waiter of waiters) waiter.resolve(); },
          (error) => {
            const reason = error instanceof Error && error.name && error.name !== "Error" ? error.name : String((error as Error)?.message ?? error);
            const failure = new CoreError(`没存上：浏览器存储写入失败（${reason}）。这次改动已撤回，可以重试。`, "upstream");
            for (const waiter of waiters) waiter.reject(failure);
          },
        );
      });
    });
  }

  /** export_data: both "tables", ids ascending. */
  async dumpAll(): Promise<DataRows> {
    const state = this.current();
    return {
      records: [...state.records].sort((a, b) => a.id - b.id).map((record) => recordRow(clone(record))),
      changes: clone([...state.changes].sort((a, b) => a.id - b.id)),
    };
  }

  /** import_data (inside transaction()): replace both tables, ids kept; counters continue after the highest id. */
  async replaceAll(rows: DataRows): Promise<void> {
    const state = this.current();
    state.records = rows.records.map((row) => ({ ...clone(row.data), id: row.id, type: row.type, job_id: row.job_id, created_at: row.created_at, updated_at: row.updated_at }));
    state.changes = clone(rows.changes);
    const top = Math.max(0, ...rows.records.map((row) => row.id), ...rows.changes.map((row) => row.record_id));
    // Ids handed out before the reset / restore are never reused (old chats keyed by a job id).
    state.nextRecordId = Math.max(state.nextRecordId, top + 1);
    state.nextChangeId = Math.max(0, ...rows.changes.map((row) => row.id)) + 1;
    state.dataset = crypto.randomUUID();
    this.txDirty = true;
    this.bump();
  }

  async datasetId(): Promise<string> {
    return this.current().dataset ?? INITIAL_DATASET_ID;
  }

  private async writeWholeState(makeNext: () => PersistedDemoState): Promise<void> {
    const run = this.txQueue.then(async () => {
      const lockManager = getLockManager();
      const exec = async () => {
        const latest = await this.storage.getItem<PersistedDemoState>(STATE_KEY);
        const baseRev = Math.max(this.localRevision, isValidState(latest) ? revisionOf(latest) : 0);
        const nextRev = baseRev + 1;
        const next = makeNext();
        next.storageRevision = nextRev;
        next.lastWriterId = this.writerId;
        await this.persistEnvelope(next);
        this.state = next;
        this.localRevision = nextRev;
        this.bump();
        return nextRev;
      };
      const nextRev = lockManager
        ? await lockManager.request(`offeru-idb:${this.database}`, exec)
        : await exec();
      this.broadcast(nextRev);
    });
    this.txQueue = run.catch(() => undefined);
    return run;
  }

  /** Replace the entire demo state, e.g. after importing a portable data package. */
  async replace(next: DemoState): Promise<void> {
    await this.writeWholeState(() => clone(next));
  }

  async reset(): Promise<void> {
    await this.writeWholeState(() => this.initialState());
  }

  /** Test/debug helper: a copy that cannot mutate the live store. */
  snapshot(): DemoState {
    return clone(this.current());
  }
}

export const demoStore = new BrowserDemoStore();

export async function resetDemoData(): Promise<void> {
  await demoStore.reset();
}
