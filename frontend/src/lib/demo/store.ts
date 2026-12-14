import localforage from "localforage";

import { buildDemoState, type DemoState } from "./seed";
import { CoreError, INITIAL_DATASET_ID, recordRow } from "@offeru/core";
import type { ChangeRow, CoreStore, DataRows, Json, PutOptions, RecordType, StoredRecord } from "@offeru/core";

const STATE_KEY = "offeru-demo-state:v1";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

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
  private state: DemoState | null = null;
  private loading: Promise<void> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private txQueue: Promise<unknown> = Promise.resolve();
  private _version = 1;
  private persistScheduled = false;
  private persistWaiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];

  // O(1) read indexes rebuilt lazily when `_indexedVersion !== _version`
  private _indexedVersion = -1;
  private byType = new Map<RecordType, StoredRecord[]>();
  private byTypeId = new Map<RecordType, Map<number, StoredRecord>>();
  private byTypeJob = new Map<RecordType, Map<number, StoredRecord[]>>();

  private readonly storage: LocalForage;

  /**
   * `database` names the IndexedDB database: "offeru-demo" for the showcase
   * demo (fictional seed), "offeru-local" for the real web app (empty start).
   */
  constructor(private readonly initialState: () => DemoState = buildDemoState, database = "offeru-demo") {
    this.storage = localforage.createInstance({ name: database, storeName: "records" });
  }

  version(): number {
    return this._version;
  }

  private bump(): void {
    this._version += 1;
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
    const saved = await this.storage.getItem<DemoState>(STATE_KEY);
    if (saved && saved.version === 1 && Array.isArray(saved.records) && Array.isArray(saved.changes)) {
      this.state = saved;
      this.bump();
      return;
    }
    this.state = this.initialState();
    this.bump();
    await this.storage.setItem(STATE_KEY, this.state);
  }

  private current(): DemoState {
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
    this.bump();
    return { ...record };
  }

  async remove(type: RecordType, id: number): Promise<void> {
    const state = this.current();
    state.records = state.records.filter((record) => !(record.type === type && record.id === id));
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
    this.bump();
    return id;
  }

  async updateChange(id: number, patch: Partial<Pick<ChangeRow, "at" | "after" | "undone_at">>): Promise<void> {
    const state = this.current();
    const row = state.changes.find((change) => change.id === id);
    if (!row) throw new Error(`改动 #${id} 不存在`);
    const next = deepFreeze({ ...row, ...patch });
    state.changes = state.changes.map((change) => (change.id === id ? next : change));
    this.bump();
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.txQueue.then(async () => {
      const cur = this.current();
      const snapRecords = cur.records.slice();
      const snapChanges = cur.changes.slice();
      const snapNextRecordId = cur.nextRecordId;
      const snapNextChangeId = cur.nextChangeId;
      try {
        const result = await fn();
        await this.flush();
        return result;
      } catch (error) {
        cur.records = snapRecords;
        cur.changes = snapChanges;
        cur.nextRecordId = snapNextRecordId;
        cur.nextChangeId = snapNextChangeId;
        this.bump();
        throw error;
      }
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
    this.bump();
  }

  async datasetId(): Promise<string> {
    return this.current().dataset ?? INITIAL_DATASET_ID;
  }

  /** Replace the entire demo state, e.g. after importing a portable data package. */
  async replace(next: DemoState): Promise<Promise<void>> {
    await this.writes;
    this.state = clone(next);
    this.bump();
    await this.storage.setItem(STATE_KEY, this.state);
  }

  async reset(): Promise<Promise<void>> {
    await this.writes;
    this.state = this.initialState();
    this.bump();
    await this.storage.setItem(STATE_KEY, this.state);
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
