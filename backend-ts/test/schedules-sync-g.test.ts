// Module G Part G-4: atomic confirm route, unified skills route, schedules catch-up/L0/receipts,
// BYOA auth filtering, sync conflict resolution/CORS diagnostics, and SyncNotifyingStore wiring.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultAutonomyPolicy,
  isHotCachedStore,
  listCareerSchedules,
  recordCareerScheduleFailure,
  saveRecord,
  upsertCareerSchedule,
  withHotCache,
  type CoreContext,
} from "@offeru/core";
import { MemoryCoreStore, MemoryS3, MemoryStateStore, S3BlobStore, SyncEngine } from "@offeru/sync";

import { createApp } from "../src/app";
import { CompanionSync, SyncNotifyingStore } from "../src/sync";
import { SqliteCoreStore } from "../src/store";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function openStore(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

function openDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "offeru-wave-g-sync-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const USER: CoreContext = { actor: "你", now: "2026-12-26T10:00:00.000Z", today: "2026-12-26" };

function appFor(store: SqliteCoreStore, extra: Record<string, unknown> = {}) {
  const app = createApp({ store, runtime: "node", storage: "sqlite", ...extra } as never);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  return { app, call };
}

describe("G-4 confirm-fact route delegates to atomic saveAndConfirmMemory", () => {
  it("blocks Agent, strips suffix, applies optional edits, and preserves or clears job scope only with promote_global", async () => {
    const store = openStore();
    const job = (await saveRecord(store, { type: "job", data: { company: "测试", title: "后端实习生" } }, USER)).record;
    const pending = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "原候选",
        body: "做了压测（源自面试复盘 #11，待本人核实确认）",
        job_id: job.id,
        confirmed: false,
      },
    }, USER)).record;
    const { call } = appFor(store);
    const denied = await call("POST", `/api/agent/memories/${pending.id}/confirm-fact`, undefined, { "x-offeru-actor": "Agent" });
    expect(denied.status).toBe(403);
    const before = (await store.changes(100)).length;
    const promoted = await call("POST", `/api/agent/memories/${pending.id}/confirm-fact`, {
      title: "压测确认",
      body: "做了 10 轮压测（源自面试复盘 #11，待本人核实确认）",
      mode: "实习",
      promote_global: true,
    });
    expect(promoted.status).toBe(200);
    expect(promoted.body.record).toMatchObject({
      confirmed: true,
      title: "压测确认",
      body: "做了 10 轮压测",
      mode: "实习",
      job_id: null,
    });
    expect(promoted.body.change_id).toBeTypeOf("number");
    expect((await store.changes(100)).length).toBe(before + 1);

    const scoped = (await saveRecord(store, {
      type: "memory",
      data: { kind: "project", title: "岗位事实", body: "事实正文（源自面试复盘 #12，待本人核实确认）", job_id: job.id, confirmed: false },
    }, USER)).record;
    const kept = await call("POST", `/api/agent/memories/${scoped.id}/confirm-fact`);
    expect(kept.status).toBe(200);
    expect(kept.body.record).toMatchObject({ confirmed: true, job_id: job.id, body: "事实正文" });
  });
});

describe("G-4 unified skills route", () => {
  it("projects both user_skill and distilled skill docs into one canonical list", async () => {
    const store = openStore();
    await saveRecord(store, {
      type: "doc",
      data: {
        kind: "user_skill",
        title: "我的写法技能",
        body: "- 先写结论",
        enabled: true,
        skill_meta: { description: "写法指导", applies_to: ["tailor_resume"], match: { company: [], role: ["产品经理"] }, version: "2" },
      },
    }, USER);
    await saveRecord(store, {
      type: "doc",
      data: {
        kind: "skill",
        title: "蒸馏专长",
        body: "只引用证据",
        skill_spec: {
          skill_id: "distilled_v1",
          when: "评估岗位时",
          keywords: ["评测"],
          example: "评估",
          version: 3,
          status: "active",
          source_feedback_ids: [],
          failure_attributions: [],
          feedback_quotes: [],
          eval_report: { rubric_vector: { factuality: 95 } },
        },
      },
    }, USER);
    const { call } = appFor(store);
    const res = await call("GET", "/api/agent/skills/unified");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.skills.map((item: any) => item.source).sort()).toEqual(["skill", "user_skill"]);
    expect(res.body.skills.find((item: any) => item.source === "skill")).toMatchObject({ title: "蒸馏专长", factuality_score: 95 });
    expect(res.body.skills.find((item: any) => item.source === "user_skill")).toMatchObject({ title: "我的写法技能", enabled: true });
  });
});

describe("G-4 schedules: L0 0-LLM, receipts, backoff and catch-up", () => {
  it("persists failure receipts/backoff and catch-up runs overdue enabled 0-LLM schedules once", async () => {
    const store = openStore();
    const past = new Date(Date.now() - 3 * 3600_000);
    const pastIso = new Date(past.getTime() - past.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
    const daily = await upsertCareerSchedule(store, {
      instruction: "每 1 小时帮我做一次今日求职简报",
      cadence: "interval_hours",
      interval_hours: 1,
    }, { actor: "你", now: pastIso, today: USER.today });
    const custom = await upsertCareerSchedule(store, {
      instruction: "根据我的档案写一段个性求职建议",
      cadence: "interval_hours",
      interval_hours: 1,
      action_kind: "custom_prompt",
    }, { actor: "你", now: pastIso, today: USER.today });
    const disabled = await upsertCareerSchedule(store, {
      instruction: "每天早上 9 点初筛并聚焦今天最值得投的 2 个岗位",
      cadence: "daily",
      time_of_day: "09:00",
      enabled: false,
    }, { actor: "你", now: pastIso, today: USER.today });

    const { call } = appFor(store);
    const first = await call("POST", "/api/agent/schedules/catch-up");
    expect(first.status).toBe(200);
    expect(first.body.executed).toHaveLength(1);
    expect(first.body.executed[0]).toMatchObject({ schedule_id: daily.schedule.id, action_kind: "daily_briefing" });
    expect(first.body.skipped.map((item: any) => item.schedule_id)).toEqual(expect.arrayContaining([custom.schedule.id, disabled.schedule.id]));
    const schedules = await listCareerSchedules(store);
    const dailyAfter = schedules.find((item) => item.id === daily.schedule.id)!;
    expect(dailyAfter.spec).toMatchObject({ run_count: 1, last_run_status: "ok", last_run_error: null, consecutive_failures: 0, retry_after: null });
    expect(dailyAfter.spec.next_run_at > first.body.now).toBe(true);
    expect(schedules.find((item) => item.id === custom.schedule.id)!.spec.run_count).toBe(0);
    expect(schedules.find((item) => item.id === disabled.schedule.id)!.spec.run_count).toBe(0);
    const second = await call("POST", "/api/agent/schedules/catch-up");
    expect(second.body.executed).toEqual([]);
    expect((await listCareerSchedules(store)).find((item) => item.id === daily.schedule.id)!.spec.run_count).toBe(1);

    const failed = await recordCareerScheduleFailure(store, daily.schedule.id, "boom", { actor: "助手", now: "2026-12-26T12:00:00", today: "2026-12-26" });
    expect(failed?.spec).toMatchObject({ last_run_status: "failed", last_run_error: "boom", consecutive_failures: 1 });
    expect(failed?.spec.retry_after).toMatch(/^2026-12-26T12:0[5-9]$/);
    // L0 policy itself is no longer a reason to skip explicit 0-LLM schedules.
    expect(defaultAutonomyPolicy().level).toBe("L2");
  });
});

describe("G-4 BYOA status auth filtering", () => {
  it("uses probeExecutors and excludes unauthenticated / non-headless hosts from failover_chain", async () => {
    const store = openStore();
    const descriptors = [
      { id: "agy", name: "agy", executable: "agy", available: true, headless_supported: true, auth_status: "unauthenticated" as const },
      { id: "claude", name: "claude", executable: "claude", available: true, headless_supported: true, auth_status: "ready" as const },
      { id: "codex", name: "codex", executable: "codex", available: true, headless_supported: true, auth_status: "unknown" as const },
      { id: "gemini", name: "gemini", executable: "gemini", available: true, headless_supported: false, auth_status: "unknown" as const },
      { id: "omp", name: "omp", executable: null, available: false, headless_supported: true, auth_status: "unknown" as const },
    ];
    const probeExecutors = vi.fn(async () => descriptors);
    const listExecutors = vi.fn(() => []);
    const { call } = appFor(store, {
      superAgent: { listExecutors, probeExecutors, engine: () => null },
    });
    const res = await call("GET", "/api/agent/byoa/status");
    expect(res.status).toBe(200);
    expect(probeExecutors).toHaveBeenCalledTimes(1);
    expect(listExecutors).not.toHaveBeenCalled();
    expect(res.body.super_agents).toHaveLength(5);
    expect(res.body.failover_chain).toEqual(["claude", "codex"]);
  });
});

describe("G-4 sync routes + conflict resolution + CORS diagnostics", () => {
  it("returns 501 for missing sync/optional methods, enforces USER_ACTOR on resolve, validates body", async () => {
    const store = openStore();
    const noSync = appFor(store);
    expect((await noSync.call("POST", "/api/sync/conflicts/resolve", { uid: "u1", choice: "local" })).status).toBe(501);
    expect((await noSync.call("POST", "/api/sync/diagnose-cors", { origin: "http://127.0.0.1:7410" })).status).toBe(501);

    const minimal = { status: async () => ({}), configure: async () => ({}), syncNow: async () => ({ result: {}, status: {} }) };
    const minimalApp = appFor(store, { sync: minimal });
    expect((await minimalApp.call("POST", "/api/sync/conflicts/resolve", { uid: "u1", choice: "local" })).status).toBe(501);
    expect((await minimalApp.call("POST", "/api/sync/diagnose-cors", { origin: "http://127.0.0.1:7410" })).status).toBe(501);

    const resolved = vi.fn(async (uid: string, choice: string) => ({ uid, choice, resolved: true }));
    const diagnosed = vi.fn(async (input: Record<string, unknown>) => ({ ok: true, origin: input.origin }));
    const fullApp = appFor(store, {
      sync: { ...minimal, resolveConflict: resolved, diagnoseCors: diagnosed },
    });
    const denied = await fullApp.call("POST", "/api/sync/conflicts/resolve", { uid: "u1", choice: "local" }, { "x-offeru-actor": "Agent" });
    expect(denied.status).toBe(403);
    const invalid = await fullApp.call("POST", "/api/sync/conflicts/resolve", { uid: "u1", choice: "weird" });
    expect(invalid.status).toBe(400);
    const ok = await fullApp.call("POST", "/api/sync/conflicts/resolve", { uid: "u1", choice: "local" });
    expect(ok.status).toBe(200);
    expect(resolved).toHaveBeenCalledWith("u1", "local");
    const cors = await fullApp.call("POST", "/api/sync/diagnose-cors", { endpoint: "https://acc.r2.cloudflarestorage.com", bucket: "b" }, { Origin: "http://127.0.0.1:7410" });
    expect(cors.status).toBe(200);
    expect(diagnosed).toHaveBeenCalledWith(expect.objectContaining({ bucket: "b", origin: "http://127.0.0.1:7410" }));
  });

  it("persists unresolved conflicts from a real sync, resolves with audited change row, and reports status", async () => {
    const store = openStore();
    const s3 = new MemoryS3();
    const dir = openDir();
    const bucket = { endpoint: "https://s3.mock.local", bucket: s3.bucket, region: "auto", accessKeyId: s3.accessKeyId, secretAccessKey: "the-secret-key", prefix: "offeru" };
    const sync = new CompanionSync(store, dir, { fetch: s3.fetch, kdfIterations: 1000 });
    const { call } = appFor(store, { sync });
    expect((await call("POST", "/api/sync/configure", { ...bucket, passphrase: "a long sync passphrase" })).status).toBe(200);

    const job = (await saveRecord(store, { type: "job", data: { company: "测试", title: "后端", city: "北京" } }, USER)).record;
    expect((await call("POST", "/api/sync/now")).status).toBe(200);

    const webStore = new MemoryCoreStore();
    const webState = new MemoryStateStore();
    const webEngine = new SyncEngine({
      store: webStore,
      blobs: new S3BlobStore(bucket, s3.fetch),
      state: webState,
      passphrase: "a long sync passphrase",
      kdfIterations: 1000,
    });
    await webEngine.sync();
    const webJob = (await webStore.all("job"))[0];
    await saveRecord(store, { type: "job", id: job.id, data: { city: "上海" } }, { actor: "你", now: "2026-12-26T10:05:00.000Z", today: "2026-12-26" });
    await saveRecord(webStore, { type: "job", id: webJob.id, data: { city: "深圳" } }, { actor: "你", now: "2026-12-26T10:10:00.000Z", today: "2026-12-26" });
    await webEngine.sync();
    const pulled = await call("POST", "/api/sync/now");
    expect(pulled.status).toBe(200);
    expect(pulled.body.result.conflicts).toBe(1);
    expect(pulled.body.result.unresolved_conflicts).toHaveLength(1);
    const status = await call("GET", "/api/sync/status");
    expect(status.body.unresolved_conflicts).toHaveLength(1);
    const conflict = status.body.unresolved_conflicts[0];
    expect(conflict).toMatchObject({ type: "job", winner: "remote" });
    expect(conflict.fields).toContain("city");
    expect(conflict.local.data.city).toBe("上海");
    expect(conflict.remote.data.city).toBe("深圳");

    const resolve = await call("POST", "/api/sync/conflicts/resolve", { uid: conflict.uid, choice: "local" });
    expect(resolve.status).toBe(200);
    expect(resolve.body.unresolved_conflicts).toEqual([]);
    expect((await store.get("job", job.id))?.city).toBe("上海");
    const change = (await store.changes(100)).find((row) => row.summary.includes("解决同步冲突"));
    expect(change).toMatchObject({ actor: "你", type: "job" });
    expect((await call("GET", "/api/sync/status")).body.unresolved_conflicts).toEqual([]);
  });
});

describe("G-4 SyncNotifyingStore wrapper", () => {
  it("notifies only after committed mutations, rolls back dirty state, and forwards all 7 optional methods", async () => {
    const inner = openStore();
    const onMutation = vi.fn();
    const notifying = new SyncNotifyingStore(inner, onMutation);
    expect(notifying.externalVersion).toBeTypeOf("function");
    expect(notifying.replaceAll).toBeTypeOf("function");
    expect(notifying.datasetId).toBeTypeOf("function");
    expect(notifying.checkIntegrity).toBeTypeOf("function");
    expect(notifying.dumpAll).toBeTypeOf("function");
    expect(notifying.changeStats).toBeTypeOf("function");
    expect(notifying.version).toBeTypeOf("function");
    expect(notifying.externalVersion?.()).toBe(inner.externalVersion?.());
    expect(await notifying.datasetId?.()).toBe(await inner.datasetId?.());
    expect(notifying.version?.()).toBe(inner.version?.());

    await notifying.put("job", { company: "测试", title: "通知" }, { now: "2026-12-26T10:00:00.000Z" });
    expect(onMutation).toHaveBeenCalledTimes(1);
    await expect(notifying.transaction(async () => {
      await notifying.put("job", { company: "回滚", title: "不通知" }, { now: "2026-12-26T10:01:00.000Z" });
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(onMutation).toHaveBeenCalledTimes(1);
    await notifying.transaction(async () => {
      await notifying.put("job", { company: "提交", title: "通知一次" }, { now: "2026-12-26T10:02:00.000Z" });
    });
    expect(onMutation).toHaveBeenCalledTimes(2);

    const rows = await notifying.dumpAll?.();
    expect(rows?.records.length).toBe(2);
    await notifying.replaceAll?.(rows!);
    expect(onMutation).toHaveBeenCalledTimes(3);
    const integrity = await notifying.checkIntegrity?.();
    expect(integrity?.integrity_check).toEqual(["ok"]);
    const stats = await notifying.changeStats?.("你", "1970-01-01");
    expect(stats?.count).toBeGreaterThanOrEqual(0);

    const hot = withHotCache(notifying);
    expect(isHotCachedStore(hot)).toBe(true);
    expect(hot.inner).toBe(notifying);
    await hot.put("job", { company: "缓存外层", title: "通知" }, { now: "2026-12-26T10:03:00.000Z" });
    expect(onMutation).toHaveBeenCalledTimes(4);
  });
});
