import { afterEach, describe, expect, it } from "vitest";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  BackgroundTaskLedger,
  saveRecord,
  sourceDefinition,
  validateAcquisitionInput,
  type CoreContext,
  type RawJob,
} from "@offeru/core";

import { SqliteBackgroundTaskStore } from "../src/routes/companion/background-store";

import { SqliteAcquisitionStateStore } from "../src/acquisition-state-store";
import { SqliteCoreStore } from "../src/store";

const ctx: CoreContext = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };
const stores: SqliteCoreStore[] = [];

afterEach(() => {
  while (stores.length) stores.pop()?.close();
});

function open(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return store;
}

describe("SQLite job indexes", () => {
  it("creates expression indexes for canonical and source-local keys", () => {
    const store = open();
    const names = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>)
      .map((row) => row.name);
    expect(names).toContain("records_job_canonical");
    expect(names).toContain("records_job_source");
  });

  it("stores acquisition source state in its own table", async () => {
    const store = open();
    const names = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>)
      .map((row) => row.name);
    expect(names).toContain("acquisition_source_state");

    const state = new SqliteAcquisitionStateStore(store.db);
    await state.put({
      source: "boss",
      consecutive_failures: 2,
      risk_locked_until: "2026-12-05T16:00:00.000Z",
      cursor: "page-2",
      last_error: "需要验证",
      last_attempt_at: "2026-12-05T10:00:00.000Z",
      last_success_at: null,
      updated_at: "2026-12-05T10:00:00.000Z",
    });

    await expect(state.get("boss")).resolves.toMatchObject({
      source: "boss",
      consecutive_failures: 2,
      risk_locked_until: "2026-12-05T16:00:00.000Z",
      cursor: "page-2",
      last_error: "需要验证",
    });

    await state.put({
      source: "zhilian",
      consecutive_failures: 0,
      risk_locked_until: null,
      cursor: null,
      last_error: "",
      last_attempt_at: null,
      last_success_at: "2026-12-05T10:00:00.000Z",
      updated_at: "2026-12-05T10:00:00.000Z",
    });
    expect((await state.list()).map((row) => row.source)).toEqual(["boss", "zhilian"]);
    await state.delete("boss");
    await expect(state.get("boss")).resolves.toBeNull();
  });

  it("runs the acquisition service inside a SQLite transaction", async () => {
    const store = open();
    const item: RawJob = {
      source: "shixiseng",
      source_job_id: "inn_sqlite1",
      title: "数据实习生",
      company: "美团",
      location: "北京",
      url: "https://www.shixiseng.com/intern/inn_sqlite1",
      jd: "负责数据平台开发与维护，熟悉 SQL 与 TypeScript。",
    };
    const registry = new AcquisitionSourceRegistry().register({
      id: "shixiseng",
      label: sourceDefinition("shixiseng")!.label,
      capabilities: sourceDefinition("shixiseng")!.capabilities,
      fetch: async () => ({ status: "completed", items: [item] }),
    });
    const service = new AcquisitionService({
      store,
      registry,
      state: new SqliteAcquisitionStateStore(store.db),
      consent: () => true,
      sourceEnabled: () => true,
      now: () => ctx.now,
    });

    const result = await service.executeInput(validateAcquisitionInput({
      source_ids: ["shixiseng"],
      query: "数据",
      location: "北京",
    }), ctx);

    expect(result.created_count).toBe(1);
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ source: "shixiseng", source_job_id: "inn_sqlite1" });
  });

  it("selects a missing final notification from the SQLite task store", async () => {
    const store = open();
    const ledger = new BackgroundTaskLedger(new SqliteBackgroundTaskStore(store), () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "sqlite-reconcile",
      conversation_id: "conv_sqlite",
    });
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "waiting_user_action", { result: { outcome_status: "waiting_user_action" } });
    await ledger.markNotificationPending(enqueued.task.id);
    await ledger.patchNotification(enqueued.task.id, { status: "delivered" });
    await ledger.resume(enqueued.task.id);
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "completed", { result: { outcome_status: "completed" } });

    const needing = await ledger.store.listTasksNeedingNotification();
    expect(needing.map((task) => task.id)).toContain(enqueued.task.id);
    const final = await ledger.markNotificationPending(enqueued.task.id);
    expect(final?.notify?.idempotency_key).toContain(":final:");
  });

  it("does not leak acquisition state into the records dump", async () => {
    const store = open();
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "后端", canonical_key: "c:x", source: "shixiseng", source_job_id: "inn_1" } }, ctx);
    const state = new SqliteAcquisitionStateStore(store.db);
    await state.put({
      source: "boss",
      consecutive_failures: 0,
      risk_locked_until: null,
      cursor: null,
      last_error: "",
      last_attempt_at: null,
      last_success_at: null,
      updated_at: ctx.now,
    });
    const rows = await store.dumpAll?.();
    expect(rows?.records).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("acquisition_source_state");
  });
});
