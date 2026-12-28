import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BOARD_FOLLOWUP_STALE_APPLIED_MS,
  BOARD_FOLLOWUP_UPCOMING_INTERVIEW_MS,
  BOARD_SYNC_MAX_BODY_BYTES,
  BOARD_SYNC_MAX_HISTORY,
  BOARD_SYNC_MAX_ITEMS,
  BOARD_SYNC_MAX_UNMATCHED_CREATED,
  CONSENT_VERSION,
  CoreError,
  MemoryAcquisitionStateStore,
  buildFollowupDraft,
  computeBoardFollowupQueue,
  emptyAcquisitionState,
  reconcileBoardActivities,
  saveRecord,
  todayIso,
  undoChange,
  USER_ACTOR,
  type BoardActivityItem,
  type ConsentStore,
  type CoreContext,
  type StoredRecord,
} from "@offeru/core";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import type { BoardActivitySyncResult } from "../src/app-context";
import { createAppServer } from "../src/server";
import { BOSS_MUTATION_URL_PATTERNS, createBossActivitySync, extractBossActivityFromHtml } from "../src/routes/companion/board-followup";
import { BoardBrowserSidecar, type BoardCookie, type BoardDriver, type BoardPage } from "../src/routes/companion/acquisition/board/sidecar";
import { SqliteCoreStore } from "../src/store";

const TOKEN = "ingest-token-1234567890abcdef";
const EXT = { "content-type": "application/json", origin: "chrome-extension://ext", "x-offeru-ingest-token": TOKEN };
const LOCAL = { "content-type": "application/json" };
const NOW = "2026-12-27T12:00:00";
const NOW_Z = "2026-12-27T12:00:00.000Z";
const TODAY = "2026-12-27";

const userCtx = (overrides: Partial<CoreContext> = {}): CoreContext => ({
  actor: USER_ACTOR,
  now: NOW,
  today: TODAY,
  ...overrides,
});

async function seedJob(store: SqliteCoreStore, data: Record<string, unknown> = {}): Promise<StoredRecord> {
  return (await saveRecord(store, {
    type: "job",
    data: { company: "字节跳动", title: "后端开发工程师", status: "saved", ...data },
  }, userCtx())).record;
}

async function seedProfile(store: SqliteCoreStore, data: Record<string, unknown> = {}): Promise<StoredRecord> {
  return (await saveRecord(store, { type: "profile", data: { name: "张三", ...data } }, userCtx())).record;
}

function item(overrides: Partial<BoardActivityItem> = {}): BoardActivityItem {
  return {
    platform: "boss",
    board_status: "delivered",
    company: "字节跳动",
    title: "后端开发工程师",
    ...overrides,
  };
}

function json(body: unknown): string {
  return JSON.stringify(body);
}

function buildApp(overrides: Record<string, unknown> = {}) {
  const store = new SqliteCoreStore(":memory:");
  const llmCalls = { count: 0 };
  const app = createApp({
    store,
    runtime: "node",
    storage: "sqlite",
    pairingToken: () => "pairing-token-1234567890abcdef",
    ingestToken: () => TOKEN,
    llm: () => {
      llmCalls.count += 1;
      return null;
    },
    ...overrides,
  } as Parameters<typeof createApp>[0]);
  return { app, store, llmCalls };
}

function post(app: ReturnType<typeof createApp>, path: string, headers: Record<string, string>, body?: unknown) {
  return app.request(path, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : json(body),
  });
}

describe("board activity reconciler (core)", () => {
  it("enforces strict input bounds: count, enums, overlong fields, unknown fields and 128 KB body", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const tooMany = Array.from({ length: BOARD_SYNC_MAX_ITEMS + 1 }, (_, index) => item({ company: `公司-${index}` }));
      await expect(reconcileBoardActivities(store, tooMany, userCtx())).rejects.toMatchObject({ code: "invalid" });
      await expect(reconcileBoardActivities(store, [item({ platform: "linkedin" as never })], userCtx())).rejects.toMatchObject({ code: "invalid" });
      await expect(reconcileBoardActivities(store, [item({ board_status: "hired" as never })], userCtx())).rejects.toMatchObject({ code: "invalid" });
      await expect(reconcileBoardActivities(store, [item({ hr_name: "x".repeat(81) })], userCtx())).rejects.toMatchObject({ code: "invalid" });
      await expect(reconcileBoardActivities(store, [item({ last_message: "x".repeat(501) })], userCtx())).rejects.toMatchObject({ code: "invalid" });
      await expect(reconcileBoardActivities(store, [{ ...item(), extra: true } as unknown as BoardActivityItem], userCtx())).rejects.toMatchObject({ code: "invalid" });
      await expect(reconcileBoardActivities(store, [item({ interview_at: "not-a-date" })], userCtx())).rejects.toMatchObject({ code: "invalid" });
      await expect(reconcileBoardActivities(store, [item({ company: "" })], userCtx())).rejects.toMatchObject({ code: "invalid" });
      expect(await store.all("job")).toEqual([]);

      const prefix = "https://www.zhipin.com/";
      const bigUrl = prefix + "a".repeat(2000 - prefix.length);
      const bigItems: BoardActivityItem[] = Array.from({ length: BOARD_SYNC_MAX_ITEMS }, (_, index) => ({
        platform: "boss",
        board_status: "delivered",
        company: `${index}`.padStart(4, "0") + "c".repeat(196),
        title: `${index}`.padStart(4, "0") + "t".repeat(196),
        url: bigUrl,
        hr_name: "h".repeat(80),
        last_message: "m".repeat(500),
      }));
      expect(Buffer.byteLength(JSON.stringify(bigItems))).toBeGreaterThan(BOARD_SYNC_MAX_BODY_BYTES);
      await expect(reconcileBoardActivities(store, bigItems, userCtx())).rejects.toMatchObject({ code: "invalid" });
      expect(await store.all("job")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("dedupes by normalized URL and company+role, advances only forward and writes board_sync history capped at 20", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const job = await seedJob(store, {
        url: "https://www.zhipin.com/job_detail/abc123.html?lid=old&securityId=old",
      });
      const first = await reconcileBoardActivities(store, [item({
        board_status: "delivered",
        url: "https://www.zhipin.com/job_detail/abc123.html?lid=new&securityId=new",
        hr_name: "王经理",
      })], userCtx());
      expect(first).toMatchObject({ ok: true, created: 0, updated: 1, skipped: 0 });
      const afterDelivered = await store.get("job", job.id);
      expect(afterDelivered).toMatchObject({ status: "applied", applied_at: TODAY });
      expect((afterDelivered as { board_sync?: Record<string, unknown> }).board_sync).toMatchObject({
        platform: "boss",
        board_status: "delivered",
        hr_name: "王经理",
      });
      expect(((afterDelivered as { board_sync?: { history?: unknown[] } }).board_sync)?.history).toHaveLength(1);

      // Same company+role without url matches the same job (no duplicate); replied keeps applied.
      const second = await reconcileBoardActivities(store, [item({
        board_status: "replied",
        hr_name: "王经理",
        last_message: "方便发一下简历吗？",
      })], userCtx());
      expect(second).toMatchObject({ created: 0, updated: 1 });
      expect(await store.all("job")).toHaveLength(1);
      const afterReplied = await store.get("job", job.id);
      expect(afterReplied?.status).toBe("applied");
      expect((afterReplied as { board_sync?: Record<string, unknown> }).board_sync).toMatchObject({
        board_status: "replied",
        hr_name: "王经理",
        last_message: "方便发一下简历吗？",
      });
      expect(((afterReplied as { board_sync?: { history?: unknown[] } }).board_sync)?.history).toHaveLength(2);

      const third = await reconcileBoardActivities(store, [item({ board_status: "interview" })], userCtx());
      expect(third).toMatchObject({ created: 0, updated: 1 });
      expect((await store.get("job", job.id))?.status).toBe("interview");

      // Never regress a later test/interview status on a delivered/viewed update.
      const testJob = await seedJob(store, { title: "测试岗位", status: "test" });
      await reconcileBoardActivities(store, [item({ company: "字节跳动", title: "测试岗位", board_status: "delivered" })], userCtx());
      expect((await store.get("job", testJob.id))?.status).toBe("test");

      // History is capped at 20 entries, newest first.
      for (let index = 0; index < BOARD_SYNC_MAX_HISTORY + 5; index += 1) {
        await reconcileBoardActivities(store, [item({ board_status: "replied", last_message: `msg-${index}` })], userCtx());
      }
      const capped = await store.get("job", job.id);
      const history = (capped as { board_sync?: { history?: Array<{ last_message?: string }> } }).board_sync?.history ?? [];
      expect(history).toHaveLength(BOARD_SYNC_MAX_HISTORY);
      expect(history[0]?.last_message).toBe(`msg-${BOARD_SYNC_MAX_HISTORY + 4}`);
      expect(history[history.length - 1]?.last_message).toBe("msg-5");
    } finally {
      store.close();
    }
  });

  it("creates unmatched jobs only for delivered/replied/interview and caps creation at 10 per call", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const statuses = ["delivered", "replied", "interview"] as const;
      const many: BoardActivityItem[] = Array.from({ length: 15 }, (_, index) => item({
        company: `公司-${index}`,
        title: `岗位-${index}`,
        board_status: statuses[index % statuses.length]!,
        ...(index % statuses.length === 2 ? { interview_at: `2026-12-29T1${index % 10}:00` } : {}),
      }));
      const capped = await reconcileBoardActivities(store, many, userCtx());
      expect(capped.created).toBe(BOARD_SYNC_MAX_UNMATCHED_CREATED);
      expect(capped.skipped).toBe(15 - BOARD_SYNC_MAX_UNMATCHED_CREATED);
      expect(capped.items.filter((entry) => entry.action === "skipped").every((entry) => entry.reason === "unmatched_creation_cap")).toBe(true);
      const jobs = await store.all("job");
      expect(jobs).toHaveLength(BOARD_SYNC_MAX_UNMATCHED_CREATED);
      expect(jobs.every((job) => job.status === "applied" || job.status === "interview")).toBe(true);
      expect(jobs.every((job) => (job as { board_sync?: { platform?: string } }).board_sync?.platform === "boss")).toBe(true);
      expect(jobs.every((job) => typeof job.applied_at === "string")).toBe(true);
      // Interview items created interview events linked to their new jobs.
      expect((await store.all("event")).filter((event) => event.kind === "interview").length).toBeGreaterThanOrEqual(1);

      const skipped = await reconcileBoardActivities(store, [
        item({ company: "无记录A", title: "岗位A", board_status: "greeted" }),
        item({ company: "无记录B", title: "岗位B", board_status: "viewed" }),
        item({ company: "无记录C", title: "岗位C", board_status: "rejected" }),
      ], userCtx());
      expect(skipped.created).toBe(0);
      expect(skipped.skipped).toBe(3);
      expect(skipped.items.map((entry) => entry.reason)).toEqual(["unmatched_not_created", "unmatched_not_created", "unmatched_not_created"]);
      expect(await store.all("job")).toHaveLength(BOARD_SYNC_MAX_UNMATCHED_CREATED);

      // Re-running the same company+role matches existing jobs instead of creating duplicates.
      const again = await reconcileBoardActivities(store, [item({ company: "公司-0", title: "岗位-0", board_status: "replied" })], userCtx());
      expect(again.created).toBe(0);
      expect(again.updated).toBe(1);
      expect(await store.all("job")).toHaveLength(BOARD_SYNC_MAX_UNMATCHED_CREATED);
    } finally {
      store.close();
    }
  });

  it("routes rejected through pending_confirmation (never silent rejection) and forces actor 插件", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const applied = await seedJob(store, { status: "applied" });
      const result = await reconcileBoardActivities(store, [item({
        board_status: "rejected",
        hr_name: "王经理",
        last_message: "岗位方向不太匹配",
      })], userCtx({ actor: USER_ACTOR }));
      expect(result.pending_confirmation).toBe(1);
      expect(result.items[0]).toMatchObject({ action: "pending_confirmation", pending_confirmation: true, job_id: applied.id });
      const after = await store.get("job", applied.id);
      expect(after?.status).toBe("applied");
      expect(after?.pending_confirmation).toMatchObject({
        kind: "job_status",
        to: "rejected",
        from: "applied",
        requested_by: "插件",
      });
      expect((after as { board_sync?: Record<string, unknown> }).board_sync).toMatchObject({
        board_status: "rejected",
        last_message: "岗位方向不太匹配",
      });
      const changes = await store.changes(20);
      expect(changes.some((change) => change.actor === "插件" && change.op?.startsWith("ext_board_sync:"))).toBe(true);

      const offerJob = await seedJob(store, { status: "offer", company: "别家", title: "Offer 岗位" });
      const frozen = await reconcileBoardActivities(store, [item({ company: "别家", title: "Offer 岗位", board_status: "rejected" })], userCtx());
      expect(frozen.pending_confirmation).toBe(0);
      const offerAfter = await store.get("job", offerJob.id);
      expect(offerAfter?.status).toBe("offer");
      expect(offerAfter?.pending_confirmation).toBeUndefined();
      expect((offerAfter as { board_sync?: Record<string, unknown> }).board_sync).toMatchObject({ board_status: "rejected" });
    } finally {
      store.close();
    }
  });

  it("creates and deduplicates interview events within ±30 minutes and is 1-click undoable as a batch", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const job = await seedJob(store);
      const first = await reconcileBoardActivities(store, [item({
        board_status: "interview",
        interview_at: "2026-12-29T10:00:00",
      })], userCtx());
      expect(first.items[0]?.interview_event_id).toBeGreaterThan(0);
      let events = await store.all("event", job.id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: "interview", at: "2026-12-29T10:00:00", job_id: job.id });
      expect(events[0]?.done).not.toBe(true);
      expect((await store.get("job", job.id))?.status).toBe("interview");

      const nearby = await reconcileBoardActivities(store, [item({
        board_status: "interview",
        interview_at: "2026-12-29T10:28:00",
      })], userCtx());
      expect(nearby.items[0]?.interview_event_id).toBe(first.items[0]?.interview_event_id);
      events = await store.all("event", job.id);
      expect(events).toHaveLength(1);

      const later = await reconcileBoardActivities(store, [item({
        board_status: "interview",
        interview_at: "2026-12-29T10:31:00",
      })], userCtx());
      expect(later.items[0]?.interview_event_id).not.toBe(first.items[0]?.interview_event_id);
      expect(await store.all("event", job.id)).toHaveLength(2);

      // Single sync with job + event writes shares op ext_board_sync:<id>; one undo reverts both.
      const freshJob = await seedJob(store, { title: "撤销岗位" });
      const synced = await reconcileBoardActivities(store, [item({
        company: "字节跳动",
        title: "撤销岗位",
        board_status: "interview",
        interview_at: "2026-12-30T09:00:00",
      })], userCtx());
      expect(synced.change_ids.length).toBeGreaterThanOrEqual(2);
      const syncChanges = (await store.changes(100)).filter((change) => change.actor === "插件" && change.op === synced.op);
      expect(syncChanges.length).toBeGreaterThanOrEqual(2);
      expect(synced.op.startsWith("ext_board_sync:")).toBe(true);
      expect((await store.get("job", freshJob.id))?.status).toBe("interview");
      await undoChange(store, { change_id: synced.change_ids[0] }, userCtx({ now: "2026-12-27T12:01:00" }));
      const reverted = await store.get("job", freshJob.id);
      expect(reverted?.status).toBe("saved");
      expect((reverted as { board_sync?: unknown }).board_sync).toBeUndefined();
      expect((reverted as { applied_at?: unknown }).applied_at).toBeUndefined();
      expect(await store.all("event", freshJob.id)).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("board follow-up queue and grounded drafts (core)", () => {
  it("surfaces hr_replied, stale_applied (>= 3d) and upcoming_interview (<= 48h) bounded and ordered", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const replied = await seedJob(store, {
        company: "回复公司", title: "回复岗位", status: "applied", applied_at: "2026-11-01",
        board_sync: { platform: "boss", board_status: "replied", synced_at: "2026-12-27T10:00:00", hr_name: "王经理", last_message: "发一下简历", history: [] },
      });
      const stale = await seedJob(store, {
        company: "沉默公司", title: "沉默岗位", status: "applied",
        applied_at: new Date(Date.parse(NOW_Z) - BOARD_FOLLOWUP_STALE_APPLIED_MS - 60_000).toISOString().slice(0, 10),
      });
      await seedJob(store, {
        company: "新鲜公司", title: "新鲜岗位", status: "applied",
        applied_at: new Date(Date.parse(NOW_Z) - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      });
      const interviewJob = await seedJob(store, {
        company: "面试公司", title: "面试岗位", status: "interview",
        board_sync: { platform: "liepin", board_status: "interview", synced_at: "2026-12-27T09:00:00", history: [] },
      });
      const endedInterviewJob = await seedJob(store, { company: "结束公司", title: "结束岗位", status: "rejected" });
      const soon = await saveRecord(store, {
        type: "event",
        data: { title: "面试：面试公司 · 面试岗位", kind: "interview", at: new Date(Date.parse(NOW_Z) + BOARD_FOLLOWUP_UPCOMING_INTERVIEW_MS - 60_000).toISOString(), job_id: interviewJob.id },
      }, userCtx());
      await saveRecord(store, {
        type: "event",
        data: { title: "太远面试", kind: "interview", at: new Date(Date.parse(NOW_Z) + BOARD_FOLLOWUP_UPCOMING_INTERVIEW_MS + 60_000).toISOString(), job_id: interviewJob.id },
      }, userCtx());
      await saveRecord(store, {
        type: "event",
        data: { title: "已完成面试", kind: "interview", at: new Date(Date.parse(NOW_Z) + 60 * 60 * 1000).toISOString(), job_id: interviewJob.id, done: true },
      }, userCtx());
      await saveRecord(store, {
        type: "event",
        data: { title: "过期面试", kind: "interview", at: new Date(Date.parse(NOW_Z) - 60 * 60 * 1000).toISOString(), job_id: interviewJob.id },
      }, userCtx());
      await saveRecord(store, {
        type: "event",
        data: { title: "结束岗位面试", kind: "interview", at: new Date(Date.parse(NOW_Z) + 60 * 60 * 1000).toISOString(), job_id: endedInterviewJob.id },
      }, userCtx());

      const jobs = await store.all("job");
      const events = await store.all("event");
      const queue = computeBoardFollowupQueue(jobs, events, NOW_Z);
      const kinds = queue.map((entry) => entry.kind);
      expect(kinds[0]).toBe("upcoming_interview");
      expect(queue.find((entry) => entry.kind === "upcoming_interview")).toMatchObject({
        job_id: interviewJob.id,
        company: "面试公司",
        title: "面试岗位",
        platform: "liepin",
        board_status: "interview",
        draft_kind: "interview_confirm",
        event_id: soon.record.id,
      });
      const hrEntries = queue.filter((entry) => entry.kind === "hr_replied");
      expect(hrEntries).toHaveLength(1);
      expect(hrEntries[0]).toMatchObject({
        job_id: replied.id, company: "回复公司", title: "回复岗位", platform: "boss",
        board_status: "replied", hr_name: "王经理", last_message: "发一下简历", draft_kind: "followup",
      });
      const staleEntries = queue.filter((entry) => entry.kind === "stale_applied");
      expect(staleEntries).toHaveLength(1);
      expect(staleEntries[0]).toMatchObject({ job_id: stale.id, company: "沉默公司", title: "沉默岗位", draft_kind: "followup" });
      // Replied old job is only flagged hr_replied, not stale_applied; ended jobs are excluded.
      expect(queue.some((entry) => entry.job_id === endedInterviewJob.id)).toBe(false);
      expect(queue.some((entry) => entry.company === "新鲜公司")).toBe(false);
      expect(queue.every((entry) => entry.id && entry.reason && entry.status)).toBe(true);

      const many = Array.from({ length: 60 }, (_, index) => ({
        id: index + 1, type: "job", job_id: null, created_at: "", updated_at: "",
        company: `C${index}`, title: `T${index}`, status: "applied", applied_at: "2026-12-01",
      } as unknown as StoredRecord));
      expect(computeBoardFollowupQueue(many, [], NOW_Z)).toHaveLength(50);
      expect(() => computeBoardFollowupQueue([], [], "not-a-time")).toThrow(CoreError);
    } finally {
      store.close();
    }
  });

  it("builds 0-Token grounded copy-only Chinese drafts without inventing metrics or sending", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const job = await seedJob(store, {
        company: "字节跳动",
        title: "后端开发工程师",
        status: "applied",
        board_sync: {
          platform: "boss",
          board_status: "replied",
          synced_at: NOW,
          hr_name: "王经理",
          last_message: "方便发一下简历吗？",
          interview_at: "2026-12-29T10:00:00",
          history: [],
        },
      });
      const profile = await seedProfile(store, { name: "张三" });
      const greet = buildFollowupDraft(job, profile, "greet");
      expect(greet).toMatchObject({ kind: "greet", job_id: job.id, platform: "boss", copy_only: true, auto_send: false });
      expect(greet.body).toContain("王经理");
      expect(greet.body).toContain("张三");
      expect(greet.body).toContain("字节跳动");
      expect(greet.body).toContain("后端开发工程师");
      expect(greet.grounded_fields).toEqual(expect.arrayContaining(["job.company", "job.title", "profile.name", "job.board_sync.hr_name"]));
      expect(greet.body).not.toMatch(/\d/);

      const followup = buildFollowupDraft(job, profile, "followup");
      expect(followup.body).toContain("方便发一下简历吗？");
      expect(followup.grounded_fields).toEqual(expect.arrayContaining(["job.board_sync.last_message"]));
      expect(followup.body).not.toMatch(/\d/);

      const confirm = buildFollowupDraft(job, profile, "interview_confirm");
      expect(confirm.body).toContain("2026-12-29T10:00:00");
      expect(confirm.grounded_fields).toEqual(expect.arrayContaining(["job.board_sync.interview_at"]));
      // Real date numbers are the only digits in the interview confirmation draft.
      expect(confirm.body.replace(/2026-12-29T10:00:00/g, "")).not.toMatch(/\d/);

      const bareJob = await seedJob(store, { company: "未命名公司", title: "普通岗位", status: "saved" });
      const zero = await buildFollowupDraft(bareJob, { ...profile, name: "" } as StoredRecord, "followup");
      expect(zero.body).toContain("未命名公司");
      expect(zero.body).not.toContain("张三");
      expect(zero.grounded_fields).not.toContain("profile.name");
      expect(zero.grounded_fields).not.toContain("job.board_sync.last_message");
      expect(zero.body).not.toMatch(/\d/);
      const noTime = await buildFollowupDraft(bareJob, profile, "interview_confirm");
      expect(noTime.body).not.toMatch(/\d/);
      expect(noTime.grounded_fields).not.toContain("job.board_sync.interview_at");

      expect(() => buildFollowupDraft(job, profile, "spam" as never)).toThrow(CoreError);
      // Draft generation itself never writes records/changes.
      expect((await store.changes(100)).filter((change) => change.actor === "插件")).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("board follow-up HTTP routes", () => {
  it("syncs status via extension token, supports 1-click undo and validates strict bounds", async () => {
    const { app, store, llmCalls } = buildApp();
    try {
      const job = await seedJob(store);
      const validItem = item({
        board_status: "delivered",
        url: "https://www.zhipin.com/job_detail/api1.html",
        hr_name: "王经理",
        last_message: "请发简历",
      });

      const denied = await post(app, "/api/boards/sync-status", { "content-type": "application/json", origin: "chrome-extension://ext" }, { items: [validItem] });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ reason: "needs_pairing" });

      // HTTP sync-status uses the real clock (todayIso()), so bracket the call to avoid midnight flakes.
      const beforeToday = todayIso();
      const ok = await post(app, "/api/boards/sync-status", EXT, { items: [validItem] });
      const afterToday = todayIso();
      expect(ok.status).toBe(200);
      const result = await ok.json() as { ok: boolean; change_ids: number[]; updated: number; op: string };
      expect(result).toMatchObject({ ok: true, updated: 1 });
      expect(result.op).toMatch(/^ext_board_sync:/);
      expect(result.change_ids.length).toBeGreaterThanOrEqual(1);
      const updated = await store.get("job", job.id);
      expect(updated).toMatchObject({ status: "applied" });
      expect([beforeToday, afterToday]).toContain(updated?.applied_at);
      expect((updated as { board_sync?: Record<string, unknown> }).board_sync).toMatchObject({
        platform: "boss", board_status: "delivered", hr_name: "王经理", last_message: "请发简历",
      });
      const syncChange = (await store.changes(50)).find((change) => change.id === result.change_ids[0]);
      expect(syncChange).toMatchObject({ actor: "插件", op: result.op });
      expect(llmCalls.count).toBe(0);

      const undo = await post(app, "/api/tools/undo", LOCAL, { change_id: result.change_ids[0] });
      expect(undo.status).toBe(200);
      const reverted = await store.get("job", job.id);
      expect(reverted?.status).toBe("saved");
      expect((reverted as { board_sync?: unknown }).board_sync).toBeUndefined();

      const invalidBodies: unknown[] = [
        { items: [], extra: 1 },
        { items: [{ ...validItem, extra: 1 }] },
        { items: [item({ platform: "linkedin" as never })] },
        { items: [item({ board_status: "hired" as never })] },
        { items: [item({ hr_name: "x".repeat(81) })] },
        { items: [item({ last_message: "x".repeat(501) })] },
        { items: Array.from({ length: BOARD_SYNC_MAX_ITEMS + 1 }, (_, index) => item({ company: `公司-${index}` })) },
        { items: "not-an-array" },
      ];
      for (const body of invalidBodies) {
        const res = await post(app, "/api/boards/sync-status", EXT, body);
        expect(res.status, json(body).slice(0, 80)).toBe(400);
      }
      const huge = await post(app, "/api/boards/sync-status", EXT, "x".repeat(BOARD_SYNC_MAX_BODY_BYTES + 1024));
      expect(huge.status).toBe(400);
      expect((await huge.json() as { detail: string }).detail).toContain("128 KB");
      expect((await post(app, "/api/boards/sync-status", EXT, "{bad json")).status).toBe(400);
    } finally {
      store.close();
    }
  });

  it("serves bounded follow-up queue and grounded drafts without writing or calling a model", async () => {
    const { app, store, llmCalls } = buildApp();
    try {
      const job = await seedJob(store, {
        company: "字节跳动",
        title: "后端开发工程师",
        status: "applied",
        applied_at: "2026-12-20",
        board_sync: {
          platform: "boss", board_status: "replied", synced_at: NOW, hr_name: "王经理",
          last_message: "方便发一下简历吗？", history: [],
        },
      });
      await seedProfile(store, { name: "张三" });
      const upcomingJob = await seedJob(store, { company: "面试公司", title: "面试岗位", status: "interview" });
      await saveRecord(store, {
        type: "event",
        // HTTP feed uses the real clock, so anchor the interview one hour from now.
        data: { title: "面试", kind: "interview", at: new Date(Date.now() + 60 * 60 * 1000).toISOString(), job_id: upcomingJob.id },
      }, userCtx());

      const changesBefore = (await store.changes(100)).length;
      const feed = await app.request("/api/boards/followups");
      expect(feed.status).toBe(200);
      const feedBody = await feed.json() as {
        items: Array<{ kind: string; job_id: number; draft_kind: string }>;
        counts: Record<string, number>;
        generated_at: string;
      };
      expect(feedBody.generated_at).toBeTruthy();
      expect(feedBody.items.some((entry) => entry.kind === "hr_replied" && entry.job_id === job.id)).toBe(true);
      expect(feedBody.items.some((entry) => entry.kind === "upcoming_interview" && entry.job_id === upcomingJob.id)).toBe(true);
      expect(feedBody.counts.hr_replied).toBeGreaterThanOrEqual(1);
      expect(feedBody.counts.upcoming_interview).toBeGreaterThanOrEqual(1);

      const draft = await post(app, "/api/boards/followups/draft", LOCAL, { job_id: job.id, kind: "followup" });
      expect(draft.status).toBe(200);
      const draftBody = await draft.json() as { kind: string; copy_only: boolean; auto_send: boolean; body: string; subject: string };
      expect(draftBody).toMatchObject({ kind: "followup", copy_only: true, auto_send: false });
      expect(draftBody.body).toContain("字节跳动");
      expect(draftBody.body).toContain("后端开发工程师");
      expect(draftBody.body).toContain("方便发一下简历吗？");
      expect(draftBody.subject).toContain("字节跳动");

      expect((await post(app, "/api/boards/followups/draft", LOCAL, { job_id: 99999, kind: "greet" })).status).toBe(404);
      expect((await post(app, "/api/boards/followups/draft", LOCAL, { job_id: job.id, kind: "spam" })).status).toBe(400);
      expect((await post(app, "/api/boards/followups/draft", LOCAL, { job_id: String(job.id), kind: "greet" })).status).toBe(400);
      expect((await post(app, "/api/boards/followups/draft", LOCAL, { job_id: job.id, kind: "greet", extra: true })).status).toBe(400);
      expect((await store.changes(100)).length).toBe(changesBefore);
      expect(llmCalls.count).toBe(0);
    } finally {
      store.close();
    }
  });

  it("returns 501 for companion BOSS sync without a service and delegates when injected", async () => {
    const noService = buildApp();
    try {
      const res = await post(noService.app, "/api/companion/boards/boss/sync-activity", LOCAL);
      expect(res.status).toBe(501);
    } finally {
      noService.store.close();
    }

    const fakeResult: BoardActivitySyncResult = {
      ok: true,
      source: "boss",
      status: "completed",
      items: [],
      message: "ok",
    };
    const sync = vi.fn(async () => fakeResult);
    const withService = buildApp({ boardActivitySync: { sync } });
    try {
      const res = await post(withService.app, "/api/companion/boards/boss/sync-activity", LOCAL);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(fakeResult);
      expect(sync).toHaveBeenCalledTimes(1);
      const evil = await post(withService.app, "/api/companion/boards/boss/sync-activity", { "content-type": "application/json", origin: "https://evil.example" });
      expect(evil.status).toBe(403);
      expect(sync).toHaveBeenCalledTimes(1);
    } finally {
      withService.store.close();
    }
  });
});

const agreedConsent: ConsentStore = {
  load: async () => ({ version: CONSENT_VERSION, agreed_at: "2026-12-27T00:00:00Z" }),
  save: async () => undefined,
};
const noConsent: ConsentStore = { load: async () => null, save: async () => undefined };

function makePage(options: {
  cookies?: BoardCookie[];
  content?: string;
  url?: string;
  gotoError?: Error;
} = {}) {
  const click = vi.fn();
  const evaluate = vi.fn();
  const goto = vi.fn(async () => {
    if (options.gotoError) throw options.gotoError;
  });
  const page = {
    goto,
    waitForResponse: vi.fn(async () => {
      throw new Error("waitForResponse should not be needed");
    }),
    waitForTimeout: vi.fn(async () => undefined),
    cookies: vi.fn(async () => options.cookies ?? [{ name: "wt2", value: "ok" }]),
    url: () => options.url ?? "https://www.zhipin.com/web/geek/chat",
    content: vi.fn(async () => options.content ?? ""),
    hasSelector: vi.fn(async () => false),
    click,
    evaluate,
  } as unknown as BoardPage;
  return { page, goto, click, evaluate };
}

function makeSidecar(page: BoardPage) {
  const calls: Array<{ source: string; options: Record<string, unknown> | undefined }> = [];
  const withPage = vi.fn(async (source: string, fn: (page: BoardPage) => Promise<unknown>, options?: Record<string, unknown>) => {
    calls.push({ source, options });
    return await fn(page);
  });
  return {
    sidecar: { withPage } as unknown as Pick<BoardBrowserSidecar, "withPage">,
    withPage,
    calls,
  };
}

const BOSS_HTML = `
<ul class="chat-list">
  <li class="chat-item">
    <a href="https://www.zhipin.com/job_detail/b1.html"><span class="job-name">后端开发工程师</span></a>
    <span class="company-name">字节跳动</span><span class="hr-name">王经理</span>
    <span class="status-text">已回复</span><p class="last-message">方便发简历吗</p>
  </li>
  <li class="chat-item">
    <a href="https://www.zhipin.com/job_detail/b2.html"><span class="job-name">基础架构实习生</span></a>
    <span class="company-name">美团</span><span class="hr-name">李女士</span>
    <span class="status-text">已投递</span>
  </li>
</ul>`;

describe("companion verified BOSS activity sync", () => {
  it("enforces consent (403), env source enable, and persisted risk lock before opening a page", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const page = makePage({ content: BOSS_HTML });
      const consentless = makeSidecar(page.page);
      const noConsentSync = createBossActivitySync({
        store,
        sidecar: consentless.sidecar,
        consent: noConsent,
        sourceEnabled: () => true,
      });
      await expect(noConsentSync.sync()).rejects.toMatchObject({ code: "forbidden" });
      expect(consentless.withPage).not.toHaveBeenCalled();

      const disabledSidecar = makeSidecar(page.page);
      const disabledSync = createBossActivitySync({
        store,
        sidecar: disabledSidecar.sidecar,
        consent: agreedConsent,
        sourceEnabled: () => false,
      });
      await expect(disabledSync.sync()).rejects.toMatchObject({ code: "forbidden" });
      expect(disabledSidecar.withPage).not.toHaveBeenCalled();

      // Default gate reads envSourceEnabled("boss") (default-off).
      const previous = process.env.OFFERU_ENABLE_BOSS;
      try {
        delete process.env.OFFERU_ENABLE_BOSS;
        const envSidecar = makeSidecar(page.page);
        const envSync = createBossActivitySync({ store, sidecar: envSidecar.sidecar, consent: agreedConsent });
        await expect(envSync.sync()).rejects.toMatchObject({ code: "forbidden" });
        expect(envSidecar.withPage).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.OFFERU_ENABLE_BOSS;
        else process.env.OFFERU_ENABLE_BOSS = previous;
      }

      const state = new MemoryAcquisitionStateStore();
      await state.put({
        ...emptyAcquisitionState("boss", NOW_Z),
        risk_locked_until: "2026-12-28T00:00:00.000Z",
      });
      const lockedSidecar = makeSidecar(page.page);
      const lockedSync = createBossActivitySync({
        store,
        sidecar: lockedSidecar.sidecar,
        consent: agreedConsent,
        state,
        sourceEnabled: () => true,
        now: () => NOW_Z,
      });
      const locked = await lockedSync.sync();
      expect(locked).toMatchObject({
        ok: false,
        source: "boss",
        status: "waiting_user_action",
        action_required: { source: "boss", kind: "risk_locked", locked_until: "2026-12-28T00:00:00.000Z" },
      });
      expect(lockedSidecar.withPage).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("returns immediate waiting_user_action on login expiry / verification / CAPTCHA with zero clicks or evaluate", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      // Login cookie missing: does not navigate at all.
      const loggedOutPage = makePage({ cookies: [] });
      const loggedOutSidecar = makeSidecar(loggedOutPage.page);
      const loggedOut = await createBossActivitySync({
        store, sidecar: loggedOutSidecar.sidecar, consent: agreedConsent, sourceEnabled: () => true,
      }).sync();
      expect(loggedOut).toMatchObject({
        ok: false, status: "waiting_user_action", items: [],
        action_required: { source: "boss", kind: "login_required", login_url: expect.stringContaining("zhipin.com") },
      });
      expect(loggedOutPage.goto).not.toHaveBeenCalled();
      expect(loggedOutPage.click).not.toHaveBeenCalled();
      expect(loggedOutPage.evaluate).not.toHaveBeenCalled();
      expect(loggedOutSidecar.withPage).toHaveBeenCalledTimes(1);

      // CAPTCHA / verification markers: single navigation, zero clicks/evaluate, zero bypass.
      const captchaPage = makePage({ content: '<div class="geetest_panel">请完成滑动验证</div>' });
      const captchaSidecar = makeSidecar(captchaPage.page);
      const captcha = await createBossActivitySync({
        store, sidecar: captchaSidecar.sidecar, consent: agreedConsent, sourceEnabled: () => true,
      }).sync();
      expect(captcha).toMatchObject({
        ok: false, status: "waiting_user_action",
        action_required: { source: "boss", kind: "verification_required" },
      });
      expect(captchaPage.goto).toHaveBeenCalledTimes(1);
      expect(captchaPage.click).not.toHaveBeenCalled();
      expect(captchaPage.evaluate).not.toHaveBeenCalled();
      expect(captchaSidecar.withPage).toHaveBeenCalledTimes(1);
      expect(captchaSidecar.calls[0]).toMatchObject({ source: "boss" });
      expect(captchaSidecar.calls[0]?.options?.blockedUrlPatterns).toEqual(BOSS_MUTATION_URL_PATTERNS);

      // Stale cookie redirect to login page / login DOM -> login_required.
      const loginPage = makePage({ url: "https://www.zhipin.com/web/user/?ka=header-login", content: "<div>请登录</div>" });
      const loginSidecar = makeSidecar(loginPage.page);
      const loginRequired = await createBossActivitySync({
        store, sidecar: loginSidecar.sidecar, consent: agreedConsent, sourceEnabled: () => true,
      }).sync();
      expect(loginRequired).toMatchObject({
        ok: false, status: "waiting_user_action",
        action_required: { source: "boss", kind: "login_required" },
      });
      expect(loginPage.click).not.toHaveBeenCalled();
      expect(loginPage.evaluate).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it("pulls rendered BOSS cards read-only via one blocked page and feeds the reconciler", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const page = makePage({ content: BOSS_HTML });
      const sidecar = makeSidecar(page.page);
      const sync = createBossActivitySync({
        store, sidecar: sidecar.sidecar, consent: agreedConsent, sourceEnabled: () => true,
      });
      const result = await sync.sync();
      expect(result).toMatchObject({ ok: true, source: "boss", status: "completed" });
      expect(result.items).toHaveLength(2);
      expect(result.synced).toMatchObject({ ok: true, created: 2, total: 2 });
      expect(sidecar.withPage).toHaveBeenCalledTimes(1);
      expect(page.goto).toHaveBeenCalledTimes(1);
      expect(page.click).not.toHaveBeenCalled();
      expect(page.evaluate).not.toHaveBeenCalled();
      const blocked = sidecar.calls[0]?.options?.blockedUrlPatterns as string[] | undefined;
      expect(blocked).toEqual(expect.arrayContaining(["*addFriend*", "*send*", "*apply*", "*deliver*", "*submit*"]));
      expect(sidecar.calls[0]?.options?.headless).toBe(true);

      const jobs = await store.all("job");
      expect(jobs).toHaveLength(2);
      expect(jobs.map((job) => job.company).sort()).toEqual(["字节跳动", "美团"]);
      expect(jobs.find((job) => job.company === "字节跳动")).toMatchObject({
        status: "applied",
        board_sync: { platform: "boss", board_status: "replied", hr_name: "王经理", last_message: "方便发简历吗" },
      });
      expect(jobs.every((job) => job.status === "applied")).toBe(true);
      const changes = await store.changes(50);
      expect(changes.filter((change) => change.actor === "插件" && change.op?.startsWith("ext_board_sync:")).length).toBeGreaterThanOrEqual(2);

      // The HTTP route maps consent failure to 403 honestly.
      const appWithoutConsent = createApp({
        store,
        runtime: "node",
        storage: "sqlite",
        pairingToken: () => "pairing-token-1234567890abcdef",
        ingestToken: () => TOKEN,
        boardActivitySync: createBossActivitySync({
          store, sidecar: sidecar.sidecar, consent: noConsent, sourceEnabled: () => true,
        }),
      });
      expect((await post(appWithoutConsent, "/api/companion/boards/boss/sync-activity", LOCAL)).status).toBe(403);
    } finally {
      store.close();
    }
  });

  it("extracts BOSS cards from rendered HTML attributes/selectors and ignores unreadable rows", () => {
    const extracted = extractBossActivityFromHtml(BOSS_HTML);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]).toMatchObject({
      platform: "boss",
      board_status: "replied",
      company: "字节跳动",
      title: "后端开发工程师",
      hr_name: "王经理",
      last_message: "方便发简历吗",
      url: "https://www.zhipin.com/job_detail/b1.html",
    });
    expect(extractBossActivityFromHtml('<div class="chat-item"><span class="company-name">缺岗位</span></div>')).toEqual([]);
  });

  it("honors boardActivitySync overrides outside autonomyScheduler and creates a fallback otherwise", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-f5-server-"));
    const previousData = process.env.OFFERU_DATA_DIR;
    const previousDb = process.env.OFFERU_DB_PATH;
    process.env.OFFERU_DATA_DIR = dir;
    process.env.OFFERU_DB_PATH = join(dir, "offeru.db");
    const start = async (overrides: Record<string, unknown>) => {
      const store = new SqliteCoreStore(":memory:");
      const server = createAppServer(store, overrides as Parameters<typeof createAppServer>[1]);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      return {
        base: `http://127.0.0.1:${port}`,
        close: async () => {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          store.close();
        },
      };
    };
    try {
      const nullSync = await start({ boardActivitySync: null, autonomyScheduler: null });
      try {
        expect((await fetch(`${nullSync.base}/api/companion/boards/boss/sync-activity`, { method: "POST" })).status).toBe(501);
      } finally {
        await nullSync.close();
      }
      const fakeSync = vi.fn(async () => ({ ok: true, source: "boss", status: "completed", items: [], message: "wired" }));
      const injected = await start({ boardActivitySync: { sync: fakeSync }, autonomyScheduler: null });
      try {
        const res = await fetch(`${injected.base}/api/companion/boards/boss/sync-activity`, { method: "POST" });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ message: "wired" });
        expect(fakeSync).toHaveBeenCalledTimes(1);
      } finally {
        await injected.close();
      }
      // autonomyScheduler override alone still gets the companion boardActivitySync fallback (403 without consent).
      const fallback = await start({ autonomyScheduler: null });
      try {
        expect((await fetch(`${fallback.base}/api/companion/boards/boss/sync-activity`, { method: "POST" })).status).toBe(403);
      } finally {
        await fallback.close();
      }
    } finally {
      if (previousData === undefined) delete process.env.OFFERU_DATA_DIR;
      else process.env.OFFERU_DATA_DIR = previousData;
      if (previousDb === undefined) delete process.env.OFFERU_DB_PATH;
      else process.env.OFFERU_DB_PATH = previousDb;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("sidecar forwards blockedUrlPatterns only when non-empty and omits it otherwise", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-board-blocked-"));
    try {
      const seen: Array<{ headless: boolean; blockedUrlPatterns?: readonly string[] }> = [];
      const driver: BoardDriver = {
        openPersistent: async (_profileDir, options) => {
          seen.push(options);
          const page = makePage({ cookies: [], content: "" }).page;
          return {
            newPage: async () => page,
            cookies: async () => [],
            close: async () => undefined,
          };
        },
      };
      const sidecar = new BoardBrowserSidecar(dir, { driver });
      await sidecar.withPage("boss", async () => undefined, { blockedUrlPatterns: ["*send*", "*apply*"] });
      expect(seen[0]).toMatchObject({ headless: false, blockedUrlPatterns: ["*send*", "*apply*"] });
      await sidecar.withPage("boss", async () => undefined);
      expect(seen[1]?.blockedUrlPatterns).toBeUndefined();
      await sidecar.withPage("boss", async () => undefined, { blockedUrlPatterns: [] });
      expect(seen[2]?.blockedUrlPatterns).toBeUndefined();
      expect(BOSS_MUTATION_URL_PATTERNS.map((pattern) => pattern.trim())).toEqual(
        expect.arrayContaining(["*addFriend*", "*send*", "*apply*", "*deliver*", "*submit*"]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
