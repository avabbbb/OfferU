import { afterEach, describe, expect, it } from "vitest";

import {
  BackgroundTaskLedger,
  MemoryAgentRunStore,
  MemoryBackgroundTaskStore,
  TaskNotifier,
  assertTaskTransition,
  checkApprovalFreshness,
  classifyHighRisk,
  formatTaskNotification,
  needsApproval,
  type BackgroundTask,
  type CoreContext,
} from "@offeru/core";
import { defaultAutonomyPolicy } from "@offeru/core";

import { CompanionAutonomyScheduler } from "../src/routes/companion/scheduler";
import { SqliteBackgroundTaskStore } from "../src/routes/companion/background-store";
import { SqliteCoreStore } from "../src/store";

const ctx: CoreContext = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };
const stores: SqliteCoreStore[] = [];

afterEach(() => {
  while (stores.length) stores.pop()?.close();
});

function openSqlite(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return store;
}

function task(partial: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: "bgt_wait1",
    kind: "job_acquisition",
    title: "岗位采集",
    trigger: "manual",
    dedup_key: "job:test",
    status: "waiting_user_action",
    requires_approval: false,
    approved_at: null,
    executor: "",
    payload: { source_ids: ["boss"], keywords: ["算法"], location: "北京" },
    conversation_id: "conv_1",
    result: {
      outcome_status: "waiting_user_action",
      actions_required: [
        { source: "boss", kind: "login_required", message: "请扫码登录 BOSS" },
        { source: "zhilian", kind: "verification_required", message: "请完成滑块验证" },
      ],
    },
    error: "",
    tokens_used: 0,
    attempts: 1,
    recovered_from_crash: false,
    created_at: ctx.now,
    updated_at: ctx.now,
    started_at: ctx.now,
    finished_at: null,
    ...partial,
  };
}

describe("waiting_user_action task state", () => {
  it("allows running -> waiting_user_action -> queued and keeps the task active", () => {
    expect(() => assertTaskTransition("bgt_wait1", "running", "waiting_user_action")).not.toThrow();
    expect(() => assertTaskTransition("bgt_wait1", "waiting_user_action", "queued")).not.toThrow();
    expect(() => assertTaskTransition("bgt_wait1", "waiting_user_action", "completed")).not.toThrow();
  });

  it("refuses to resume a running task and double-claim it", async () => {
    const store = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(store, () => ctx.now);
    const enqueued = await ledger.enqueue({ kind: "job_acquisition", title: "x", trigger: "manual", dedup_key: "resume-running" });
    await ledger.claim(enqueued.task.id);
    await expect(ledger.resume(enqueued.task.id)).rejects.toThrow(/不能恢复|conflict/);
    expect((await store.getTask(enqueued.task.id))?.status).toBe("running");
  });

  it("resume puts a waiting task back in the queue without approval", async () => {
    const store = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(store, () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "wait-state",
      conversation_id: "conv_1",
      payload: { source_ids: ["shixiseng", "boss"], keywords: ["算法"] },
    });
    const claimed = await ledger.claim(enqueued.task.id);
    expect(claimed?.status).toBe("running");
    const waiting = await ledger.transition(enqueued.task.id, "waiting_user_action", { result: { outcome_status: "waiting_user_action" } });
    expect(waiting.finished_at).toBeNull();

    const resumed = await ledger.resume(enqueued.task.id);
    expect(resumed.status).toBe("queued");
    expect(resumed.approved_at).toBeNull();
  });
});

describe("phase-aware notification state", () => {
  it("uses a wait key, then a final key after the task resumes", async () => {
    const store = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(store, () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "notify-phase",
      conversation_id: "conv_1",
      payload: { source_ids: ["shixiseng", "boss"], keywords: ["算法"] },
    });
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "waiting_user_action", { result: { outcome_status: "waiting_user_action" } });

    const wait = await ledger.markNotificationPending(enqueued.task.id);
    expect(wait?.notify?.status).toBe("pending");
    expect(wait?.notify?.idempotency_key).toContain(":wait:");
    expect(wait?.notify?.entry_id).toContain("_wait_");
    await ledger.patchNotification(enqueued.task.id, { status: "delivered" });

    await ledger.resume(enqueued.task.id);
    const claimed = await ledger.claim(enqueued.task.id);
    expect(claimed?.status).toBe("running");
    await ledger.transition(enqueued.task.id, "completed", { result: { outcome_status: "completed" } });
    const final = await ledger.markNotificationPending(enqueued.task.id);
    expect(final?.notify?.status).toBe("pending");
    expect(final?.notify?.idempotency_key).toContain(":final:");
    expect(final?.notify?.entry_id).toContain("_final_");
  });

  it("reconciles a final notification after a crash between transition and notify", async () => {
    const store = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(store, () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "notify-crash",
      conversation_id: "conv_1",
      payload: { source_ids: ["shixiseng"] },
    });
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "waiting_user_action", { result: { outcome_status: "waiting_user_action" } });
    await ledger.markNotificationPending(enqueued.task.id);
    await ledger.patchNotification(enqueued.task.id, { status: "delivered" });

    await ledger.resume(enqueued.task.id);
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "completed", { result: { outcome_status: "completed" } });
    // Simulate the process dying before onTaskTerminal ran.
    const needing = await store.listTasksNeedingNotification();
    expect(needing.map((task) => task.id)).toContain(enqueued.task.id);

    const final = await ledger.markNotificationPending(enqueued.task.id);
    expect(final?.notify?.idempotency_key).toContain(":final:");
  });

  it("delivers a wait that was still pending before the task completed", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "notify-pending-wait",
      conversation_id: "conv_pending",
      payload: { source_ids: ["shixiseng"] },
    });
    await ledger.claim(enqueued.task.id);
    const waitResult = {
      outcome_status: "waiting_user_action",
      batch_tag: "采集批次:20261205-wait01",
      actions_required: [{ source: "shixiseng", kind: "verification_required", message: "请完成验证" }],
    };
    await ledger.transition(enqueued.task.id, "waiting_user_action", { result: waitResult });
    await ledger.markNotificationPending(enqueued.task.id); // pending, not delivered

    await ledger.resume(enqueued.task.id);
    await ledger.claim(enqueued.task.id);
    const completed = await ledger.transition(enqueued.task.id, "completed", {
      result: { outcome_status: "completed", batch_tag: "采集批次:20261205-wait01", created_count: 1 },
    });

    const runs = new MemoryAgentRunStore();
    await runs.putConversation({
      id: "conv_pending",
      title: "采集",
      created_at: ctx.now,
      updated_at: ctx.now,
      messages: [],
    });
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => ctx.now,
      busyDelaysMs: [1],
    });

    // The first delivery is still the wait phase, using its saved payload.
    await notifier.deliverTask(completed);
    const afterWait = (await runs.getConversation("conv_pending"))?.messages ?? [];
    expect(afterWait).toHaveLength(1);
    expect(afterWait[0].content).toContain("等待你的操作");
    expect(afterWait[0].content).toContain("请完成验证");

    // The next reconcile marks and delivers the final phase.
    const final = await ledger.markNotificationPending(enqueued.task.id);
    await notifier.deliverTask(final!);
    const messages = (await runs.getConversation("conv_pending"))?.messages ?? [];
    expect(messages).toHaveLength(2);
    expect(messages[1].content).toContain("已完成");
  });

  it("creates a fresh wait notification after resume and a second wait", async () => {
    const store = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(store, () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "notify-wait-again",
      conversation_id: "conv_1",
    });
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "waiting_user_action", { result: { outcome_status: "waiting_user_action" } });
    const first = await ledger.markNotificationPending(enqueued.task.id);
    await ledger.patchNotification(enqueued.task.id, { status: "delivered" });

    await ledger.resume(enqueued.task.id);
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "waiting_user_action", { result: { outcome_status: "waiting_user_action" } });
    const second = await ledger.markNotificationPending(enqueued.task.id);

    expect(second?.notify?.status).toBe("pending");
    expect(second?.notify?.idempotency_key).toContain(":wait:");
    expect(second?.notify?.idempotency_key).not.toBe(first?.notify?.idempotency_key);
  });

  it("does not redeliver the same wait phase", async () => {
    const store = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(store, () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "notify-phase-2",
      conversation_id: "conv_1",
    });
    await ledger.claim(enqueued.task.id);
    await ledger.transition(enqueued.task.id, "waiting_user_action", { result: {} });
    await ledger.markNotificationPending(enqueued.task.id);
    await ledger.patchNotification(enqueued.task.id, { status: "delivered" });
    const again = await ledger.markNotificationPending(enqueued.task.id);
    expect(again?.notify?.status).toBe("delivered");
  });
});

describe("wait notification text", () => {
  it("lists every pending action with the source label", () => {
    const text = formatTaskNotification(task());
    expect(text).toContain("等待你的操作");
    expect(text).toContain("BOSS 直聘");
    expect(text).toContain("请扫码登录 BOSS");
    expect(text).toContain("智联招聘");
    expect(text).toContain("请完成滑块验证");
  });
});

describe("wait and final notification delivery", () => {
  it("delivers the final message even when the wait message contains failure words", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => ctx.now);
    const enqueued = await ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "wait-final",
      conversation_id: "conv_notify",
      payload: { source_ids: ["shixiseng"], keywords: ["数据"] },
    });
    await ledger.claim(enqueued.task.id);
    const waitResult = {
      outcome_status: "waiting_user_action",
      batch_tag: "采集批次:20261205-abc123",
      warnings: ["实习僧详情补抓失败"],
      actions_required: [{ source: "shixiseng", kind: "verification_required", message: "请完成验证" }],
    };
    const waiting = await ledger.transition(enqueued.task.id, "waiting_user_action", { result: waitResult });

    const runs = new MemoryAgentRunStore();
    await runs.putConversation({
      id: "conv_notify",
      title: "采集",
      created_at: ctx.now,
      updated_at: ctx.now,
      messages: [],
    });
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => ctx.now,
      busyDelaysMs: [1],
    });
    await notifier.onTaskTerminal(waiting);
    expect((await runs.getConversation("conv_notify"))?.messages).toHaveLength(1);

    await ledger.resume(enqueued.task.id);
    await ledger.claim(enqueued.task.id);
    const completed = await ledger.transition(enqueued.task.id, "completed", {
      result: {
        outcome_status: "completed",
        batch_tag: "采集批次:20261205-abc123",
        total_fetched: 3,
        created_count: 2,
        skipped_count: 1,
        warnings: [],
      },
    });
    await notifier.onTaskTerminal(completed);

    const messages = (await runs.getConversation("conv_notify"))?.messages ?? [];
    expect(messages).toHaveLength(2);
    expect(messages[0].content).toContain("等待你的操作");
    expect(messages[1].content).toContain("已完成");
    expect(messages[1].content).toContain("新增：2");
  });
});

describe("run_job_acquisition approval", () => {
  it("is a launch confirmation in edit and full, never a stale-record target", async () => {
    const store = openSqlite();
    const classified = await classifyHighRisk(store, "run_job_acquisition", {
      source_ids: ["shixiseng"],
      query: "AI 产品经理",
    });
    expect(classified).toMatchObject({ highRisk: true, rule: "acquisition", target: null });
    expect(needsApproval("edit", classified)).toBe(true);
    expect(needsApproval("full", classified)).toBe(true);
    expect(needsApproval("read_only", classified)).toBe(false);
    expect(await checkApprovalFreshness(store, "run_job_acquisition", { source_ids: ["shixiseng"], query: "AI" }, null)).toMatchObject({ fresh: true });
  });
});

describe("scheduler waiting_user_action integration", () => {
  it("transitions to waiting_user_action and resumes from the queue", async () => {
    const store = openSqlite();
    const taskStore = new SqliteBackgroundTaskStore(store);
    const scheduler = new CompanionAutonomyScheduler({
      store,
      taskStore,
      getPolicy: async () => defaultAutonomyPolicy(),
      resolveEngine: () => null,
      jobAcquisition: async () => ({
        result: {
          outcome_status: "waiting_user_action",
          actions_required: [{ source: "boss", kind: "login_required", message: "请扫码登录" }],
          source_results: [
            { source: "shixiseng", status: "completed" },
            { source: "boss", status: "waiting_user_action" },
          ],
        },
        tokens_used: 0,
        needs_user_action: true,
      }),
      autoStart: false,
    });

    const enqueued = await scheduler.ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "scheduler-wait",
      conversation_id: "conv_1",
      payload: { source_ids: ["shixiseng", "boss"], keywords: ["算法"] },
    });

    const waiting = await scheduler.runTaskById(enqueued.task.id, { manualTrigger: true });
    expect(waiting.status).toBe("waiting_user_action");
    expect(waiting.result?.outcome_status).toBe("waiting_user_action");
    expect(waiting.payload.pending_source_ids).toEqual(["boss"]);

    // Any resume path (Agent tool, generic task API, future UI) selects only the suspended sources.
    const resumed = await scheduler.ledger.resume(enqueued.task.id);
    expect(resumed.status).toBe("queued");
    expect(resumed.payload.source_ids).toEqual(["boss"]);
    expect(resumed.payload.pending_source_ids).toBeUndefined();
  });

  it("clears an empty pending marker without narrowing the sources", async () => {
    const store = openSqlite();
    const taskStore = new SqliteBackgroundTaskStore(store);
    const scheduler = new CompanionAutonomyScheduler({
      store,
      taskStore,
      getPolicy: async () => defaultAutonomyPolicy(),
      resolveEngine: () => null,
      jobAcquisition: async () => ({ result: { outcome_status: "completed", source_results: [] }, tokens_used: 0, needs_user_action: false }),
      autoStart: false,
    });
    const enqueued = await scheduler.ledger.enqueue({
      kind: "job_acquisition",
      title: "岗位采集",
      trigger: "manual",
      dedup_key: "scheduler-empty-marker",
      payload: { source_ids: ["boss", "zhilian"], pending_source_ids: [] },
    });
    await scheduler.ledger.transition(enqueued.task.id, "waiting_user_action");
    const resumed = await scheduler.ledger.resume(enqueued.task.id);
    expect(resumed.payload.source_ids).toEqual(["boss", "zhilian"]);
    expect(resumed.payload.pending_source_ids).toBeUndefined();
    store.close();
  });
});
