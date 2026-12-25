// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sharedDisk = vi.hoisted(() => ({
  dbs: new Map<string, Map<string, string>>(),
  writes: new Map<string, number>(),
  fail: false,
  onBeforeSetItem: null as null | ((db: string, key: string, value: unknown) => Promise<void> | void),
}));

vi.mock("localforage", () => {
  const createInstance = (opts?: { name?: string }) => {
    const dbName = opts?.name ?? "default";
    if (!sharedDisk.dbs.has(dbName)) sharedDisk.dbs.set(dbName, new Map());
    return {
      getItem: async (key: string) => {
        const raw = sharedDisk.dbs.get(dbName)?.get(key);
        return raw !== undefined ? JSON.parse(raw) : null;
      },
      setItem: async (key: string, value: unknown) => {
        if (sharedDisk.onBeforeSetItem) await sharedDisk.onBeforeSetItem(dbName, key, value);
        sharedDisk.writes.set(dbName, (sharedDisk.writes.get(dbName) ?? 0) + 1);
        if (sharedDisk.fail) throw new DOMException("模拟写盘失败", "QuotaExceededError");
        sharedDisk.dbs.get(dbName)!.set(key, JSON.stringify(value));
        return value;
      },
    };
  };
  return { default: { createInstance } };
});

import { createApp } from "@offeru/backend/app";
import { getStoreEpoch, isHotCachedStore, saveRecord, seedSampleCareerWorkspace, undoChange } from "@offeru/core";
import { BrowserDemoStore } from "./store";
import { classifyLocalRecords } from "@/lib/local/pairMerge";
import type { DemoState } from "./seed";

const empty = (): DemoState => ({ version: 1, records: [], changes: [], nextRecordId: 1, nextChangeId: 1 });
const ctx = { actor: "你", now: "2026-12-25T12:00:00+08:00", today: "2026-12-25" };

/** Minimal FIFO Web Locks mock for deterministic cross-instance concurrency tests. */
function installMockWebLocks() {
  const tails = new Map<string, Promise<unknown>>();
  let acquisitions = 0;
  const locks = {
    request: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      acquisitions += 1;
      const prev = tails.get(name) ?? Promise.resolve();
      const next = prev.then(() => fn());
      tails.set(name, next.catch(() => undefined));
      return next;
    },
  };
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
  return { getAcquisitions: () => acquisitions };
}

function removeMockWebLocks() {
  Object.defineProperty(globalThis.navigator, "locks", { value: undefined, configurable: true });
}

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  private listeners = new Set<(event: MessageEvent) => void>();
  private closed = false;

  constructor(public readonly name: string) {
    let group = MockBroadcastChannel.channels.get(name);
    if (!group) {
      group = new Set();
      MockBroadcastChannel.channels.set(name, group);
    }
    group.add(this);
  }

  addEventListener(type: string, handler: (event: MessageEvent) => void) {
    if (type === "message") this.listeners.add(handler);
  }

  removeEventListener(type: string, handler: (event: MessageEvent) => void) {
    if (type === "message") this.listeners.delete(handler);
  }

  postMessage(data: unknown) {
    if (this.closed) return;
    const group = MockBroadcastChannel.channels.get(this.name);
    if (!group) return;
    for (const peer of group) {
      if (peer === this || peer.closed) continue;
      const event = { data } as MessageEvent;
      peer.onmessage?.(event);
      for (const listener of peer.listeners) listener(event);
    }
  }

  close() {
    this.closed = true;
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

const origBroadcastChannel = globalThis.BroadcastChannel;

beforeEach(() => {
  sharedDisk.dbs.clear();
  sharedDisk.writes.clear();
  sharedDisk.fail = false;
  sharedDisk.onBeforeSetItem = null;
  MockBroadcastChannel.channels.clear();
  globalThis.BroadcastChannel = MockBroadcastChannel as unknown as typeof BroadcastChannel;
});

afterEach(() => {
  removeMockWebLocks();
  globalThis.BroadcastChannel = origBroadcastChannel;
});

describe("BrowserDemoStore multi-tab concurrency (A04)", () => {
  it("serializes dual-instance same-type job creation with navigator.locks and preserves distinct IDs and undo history", async () => {
    const webLocks = installMockWebLocks();
    const db = "mt-locks";
    const tabA = new BrowserDemoStore(empty, db);
    const tabB = new BrowserDemoStore(empty, db);
    await Promise.all([tabA.ready(), tabB.ready()]);

    const [savedA, savedB] = await Promise.all([
      saveRecord(tabA, { type: "job", data: { company: "字节跳动", title: "后端实习" } }, ctx),
      saveRecord(tabB, { type: "job", data: { company: "米哈游", title: "AI 工程实习" } }, ctx),
    ]);

    expect(webLocks.getAcquisitions()).toBeGreaterThanOrEqual(2);
    expect(savedA.record.id).not.toBe(savedB.record.id);

    const fresh = new BrowserDemoStore(empty, db);
    await fresh.ready();
    const jobs = await fresh.all("job");
    expect(jobs.map((j) => j.company).sort()).toEqual(["字节跳动", "米哈游"]);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(2);

    const changes = await fresh.changes(10);
    expect(changes).toHaveLength(2);
    expect(changes[0].id).not.toBe(changes[1].id);

    const targetChange = changes.find((c) => c.record_id === savedA.record.id)!;
    await undoChange(fresh, { change_id: targetChange.id }, ctx);
    expect((await fresh.all("job")).map((j) => j.company)).toEqual(["米哈游"]);

    tabA.close();
    tabB.close();
    fresh.close();
  });

  it("falls back to compare-and-reload retry when navigator.locks is unavailable", async () => {
    removeMockWebLocks();
    const db = "mt-fallback";
    const tabA = new BrowserDemoStore(empty, db);
    const tabB = new BrowserDemoStore(empty, db);
    await Promise.all([tabA.ready(), tabB.ready()]);

    let injected = false;
    const savedA = await tabA.transaction(async () => {
      // Simulate another tab committing revision +1 while tabA is mid-transaction before persisting.
      if (!injected) {
        injected = true;
        const diskMap = sharedDisk.dbs.get(db)!;
        const current = JSON.parse(diskMap.get("offeru-demo-state:v1")!);
        current.records.push({
          id: current.nextRecordId++,
          type: "job",
          job_id: null,
          company: "并发标签页",
          title: "前端实习",
          status: "saved",
          created_at: ctx.now,
          updated_at: ctx.now,
        });
        current.changes.push({
          id: current.nextChangeId++,
          at: ctx.now,
          actor: "你",
          summary: "新建岗位「并发标签页」",
          type: "job",
          record_id: 1,
          before: null,
          after: { company: "并发标签页", title: "前端实习" },
          undone_at: null,
        });
        current.storageRevision = (current.storageRevision ?? 0) + 1;
        current.lastWriterId = "external-peer";
        diskMap.set("offeru-demo-state:v1", JSON.stringify(current));
      }
      return tabA.put("job", { company: "本标签页", title: "后端实习", status: "saved" }, { now: ctx.now });
    });

    expect(savedA.id).toBe(2);
    const fresh = new BrowserDemoStore(empty, db);
    await fresh.ready();
    expect((await fresh.all("job")).map((j) => [j.id, j.company]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [1, "并发标签页"],
      [2, "本标签页"],
    ]);

    tabA.close();
    tabB.close();
    fresh.close();
  });

  it("throws a clear CoreError when fallback retry budget is exhausted", async () => {
    removeMockWebLocks();
    const db = "mt-exhaust";
    const tabA = new BrowserDemoStore(empty, db);
    await tabA.ready();

    let attempts = 0;
    const origGet = sharedDisk.dbs.get(db)!;
    await expect(
      tabA.transaction(async () => {
        attempts += 1;
        const cur = JSON.parse(origGet.get("offeru-demo-state:v1")!);
        cur.storageRevision = (cur.storageRevision ?? 0) + 1;
        cur.lastWriterId = `rival-${attempts}`;
        origGet.set("offeru-demo-state:v1", JSON.stringify(cur));
        return tabA.put("job", { company: "冲突岗", title: "后端", status: "saved" }, { now: ctx.now });
      }),
    ).rejects.toThrow(/同时写入冲突|冲突/);

    expect(attempts).toBeGreaterThanOrEqual(5);
    tabA.close();
  });

  it("rolls back cleanly without bumping storageRevision or broadcasting when fn() throws", async () => {
    installMockWebLocks();
    const db = "mt-rollback";
    const onRemoteChange = vi.fn();
    const tabA = new BrowserDemoStore(empty, db);
    const tabB = new BrowserDemoStore(empty, db, { onRemoteChange });
    await Promise.all([tabA.ready(), tabB.ready()]);

    const initialRaw = JSON.parse(sharedDisk.dbs.get(db)!.get("offeru-demo-state:v1")!);
    const initialRev = initialRaw.storageRevision ?? 0;

    await expect(
      tabA.transaction(async () => {
        await tabA.put("job", { company: "未提交", title: "测试" }, { now: ctx.now });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const afterRaw = JSON.parse(sharedDisk.dbs.get(db)!.get("offeru-demo-state:v1")!);
    expect(afterRaw.storageRevision ?? 0).toBe(initialRev);
    expect(afterRaw.records).toEqual([]);
    expect(await tabA.all("job")).toEqual([]);
    await Promise.resolve();
    expect(onRemoteChange).not.toHaveBeenCalled();

    tabA.close();
    tabB.close();
  });

  it("syncs peer tabs over BroadcastChannel and always bumps version() + store epoch on reload()", async () => {
    installMockWebLocks();
    const db = "mt-bc";
    const onRemoteChange = vi.fn();
    const tabA = new BrowserDemoStore(empty, db);
    const tabB = new BrowserDemoStore(empty, db, { onRemoteChange });
    await Promise.all([tabA.ready(), tabB.ready()]);

    await saveRecord(tabA, { type: "job", data: { company: "小红书", title: "服务端实习" } }, ctx);
    await vi.waitFor(() => expect(onRemoteChange).toHaveBeenCalledTimes(1));
    expect((await tabB.all("job")).map((j) => j.company)).toEqual(["小红书"]);

    const beforeVer = tabB.version();
    const beforeEpoch = getStoreEpoch(tabB);
    await tabB.reload();
    expect(tabB.version()).toBeGreaterThan(beforeVer);
    expect(getStoreEpoch(tabB)).toBeGreaterThan(beforeEpoch);

    tabA.close();
    tabB.close();
  });
});

describe("duplicate withHotCache removal (A04)", () => {
  it("skips withHotCache for indexeddb apps while keeping it for sqlite", () => {
    const idbStore = new BrowserDemoStore(empty, "no-hot-idb");
    const sqliteStore = new BrowserDemoStore(empty, "keep-hot-sqlite");
    const idbDeps = { store: idbStore, runtime: "browser" as const, storage: "indexeddb" as const };
    const sqliteDeps = { store: sqliteStore, runtime: "node" as const, storage: "sqlite" as const };

    createApp(idbDeps);
    createApp(sqliteDeps);

    expect(isHotCachedStore(idbDeps.store)).toBe(false);
    expect(isHotCachedStore(sqliteDeps.store)).toBe(true);

    idbStore.close();
    sqliteStore.close();
  });
});

describe("sample workspace classification (A03 P1)", () => {
  it("classifies real seedSampleCareerWorkspace() output as untouched_demo_seed, then has_user_data after a user edit", async () => {
    const db = "mt-sample-classify";
    const store = new BrowserDemoStore(empty, db);
    await store.ready();

    const seeded = await seedSampleCareerWorkspace(store, ctx);
    expect(seeded.seeded).toBe(true);

    const afterSeed = store.snapshot();
    // Confirm the real seed really produces updated_at > created_at via ingestJobEmails / sample_pack tagging.
    expect(afterSeed.records.some((r) => r.updated_at !== r.created_at)).toBe(true);
    expect(classifyLocalRecords(afterSeed.records, afterSeed.changes).kind).toBe("untouched_demo_seed");

    const sampleJob = afterSeed.records.find((r) => r.type === "job")!;
    await saveRecord(store, { type: "job", id: sampleJob.id, data: { notes: "用户手动补充的笔记" } }, {
      ...ctx,
      now: "2026-12-25T12:05:00+08:00",
    });

    const afterEdit = store.snapshot();
    expect(classifyLocalRecords(afterEdit.records, afterEdit.changes).kind).toBe("has_user_data");

    store.close();
  });
});
