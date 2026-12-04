import { describe, expect, it } from "vitest";

import {
  BackgroundTaskLedger,
  MemoryAgentRunStore,
  MemoryBackgroundTaskStore,
  TaskNotifier,
  defaultAutonomyPolicy,
} from "@offeru/core";

import { SqliteBackgroundTaskStore } from "../src/routes/companion/background-store";
import { CompanionAutonomyScheduler } from "../src/routes/companion/scheduler";
import { SqliteCoreStore } from "../src/store";

const NOW = "2026-01-01T00:00:00.000Z";

async function enqueue(
  ledger: BackgroundTaskLedger,
  dedupKey: string,
  conversationId = "conv_test",
) {
  const { task } = await ledger.enqueue({
    kind: "job_acquisition",
    title: "采集",
    trigger: "manual",
    dedup_key: dedupKey,
    conversation_id: conversationId,
    payload: { source_ids: ["shixiseng"] },
  });
  return task;
}

describe("BackgroundTaskLedger claim/recovery", () => {
  it("claims a queued task exactly once under concurrency", async () => {
    const ledger = new BackgroundTaskLedger(new MemoryBackgroundTaskStore(), () => NOW);
    const task = await enqueue(ledger, "claim:1");
    const [first, second] = await Promise.all([ledger.claim(task.id), ledger.claim(task.id)]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const claimed = (first ?? second)!;
    expect(claimed.status).toBe("running");
    expect(claimed.attempts).toBe(1);
  });

  it("requeues interrupted runs twice and fails on the third attempt", async () => {
    const ledger = new BackgroundTaskLedger(new MemoryBackgroundTaskStore(), () => NOW);
    const task = await enqueue(ledger, "recover:1");
    await ledger.transition(task.id, "running");
    const first = await ledger.recoverInterrupted({ maxAttempts: 3 });
    expect(first[0].status).toBe("queued");

    await ledger.transition(task.id, "running");
    const second = await ledger.recoverInterrupted({ maxAttempts: 3 });
    expect(second[0].status).toBe("queued");

    await ledger.transition(task.id, "running");
    const third = await ledger.recoverInterrupted({ maxAttempts: 3 });
    expect(third[0].status).toBe("failed");
    expect(third[0].error).toContain("超过最大重试次数");
  });
});

describe("CompanionAutonomyScheduler", () => {
  it("serializes concurrent ticks", async () => {
    const core = new SqliteCoreStore(":memory:");
    const scheduler = new CompanionAutonomyScheduler({
      store: core,
      taskStore: new MemoryBackgroundTaskStore(),
      getPolicy: async () => defaultAutonomyPolicy(),
      resolveEngine: () => null,
    });
    const [a, b] = await Promise.all([
      scheduler.tick({ manualTrigger: true }),
      scheduler.tick({ manualTrigger: true }),
    ]);
    const skipped = [a, b].filter((result) => result.skipped_reason === "已有后台任务在执行");
    expect(skipped).toHaveLength(1);
  });

  it("delivers a job acquisition terminal notification through the scheduler", async () => {
    const core = new SqliteCoreStore(":memory:");
    const taskStore = new MemoryBackgroundTaskStore();
    const runs = new MemoryAgentRunStore();
    await runs.putConversation({
      id: "conv_sched",
      title: "测试",
      created_at: NOW,
      updated_at: NOW,
      messages: [{ role: "user", content: "找岗位" }],
    });
    const scheduler = new CompanionAutonomyScheduler({
      store: core,
      taskStore,
      getPolicy: async () => defaultAutonomyPolicy(),
      resolveEngine: () => null,
      jobAcquisition: async () => ({
        result: {
          outcome_status: "completed",
          total_fetched: 2,
          created_count: 2,
          skipped_count: 0,
          batch_tag: "采集批次:20260101-abcdef",
          warnings: [],
        },
        tokens_used: 0,
      }),
    });
    const notifier = new TaskNotifier({
      ledger: scheduler.ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });
    scheduler.setNotifier(notifier);

    const { task } = await scheduler.ledger.enqueue({
      kind: "job_acquisition",
      title: "采集",
      trigger: "manual",
      dedup_key: "scheduler:job:1",
      conversation_id: "conv_sched",
      payload: { source_ids: ["shixiseng"], keywords: ["产品"] },
    });
    const completed = await scheduler.runTaskById(task.id, { manualTrigger: true });
    expect(completed.status).toBe("completed");
    const conversation = await runs.getConversation("conv_sched");
    expect(conversation?.messages).toHaveLength(2);
    expect(conversation?.messages[1].content).toContain("总抓取：2");
  });

  it("marks a missing job executor as failed, not completed", async () => {
    const core = new SqliteCoreStore(":memory:");
    const taskStore = new MemoryBackgroundTaskStore();
    const scheduler = new CompanionAutonomyScheduler({
      store: core,
      taskStore,
      getPolicy: async () => defaultAutonomyPolicy(),
      resolveEngine: () => null,
    });
    const { task } = await scheduler.ledger.enqueue({
      kind: "job_acquisition",
      title: "采集",
      trigger: "manual",
      dedup_key: "scheduler:no-executor:1",
      payload: { source_ids: ["shixiseng"] },
    });
    const result = await scheduler.runTaskById(task.id, { manualTrigger: true });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("未启用实习僧采集执行器");
  });

  it("backfills a terminal task that crashed before notification-pending", async () => {
    const core = new SqliteCoreStore(":memory:");
    const taskStore = new MemoryBackgroundTaskStore();
    const runs = new MemoryAgentRunStore();
    await runs.putConversation({
      id: "conv_restart",
      title: "测试",
      created_at: NOW,
      updated_at: NOW,
      messages: [{ role: "user", content: "找岗位" }],
    });
    const scheduler = new CompanionAutonomyScheduler({
      store: core,
      taskStore,
      getPolicy: async () => defaultAutonomyPolicy(),
      resolveEngine: () => null,
    });
    const notifier = new TaskNotifier({
      ledger: scheduler.ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });
    scheduler.setNotifier(notifier);

    const { task } = await scheduler.ledger.enqueue({
      kind: "job_acquisition",
      title: "采集",
      trigger: "manual",
      dedup_key: "scheduler:restart:1",
      conversation_id: "conv_restart",
      payload: { source_ids: ["shixiseng"] },
    });
    await scheduler.ledger.transition(task.id, "running");
    await scheduler.ledger.transition(task.id, "completed", {
      result: { outcome_status: "completed", total_fetched: 1, created_count: 1, skipped_count: 0, warnings: [] },
    });
    expect((await taskStore.getTask(task.id))?.notify).toBeUndefined();

    await scheduler.recoverOnStartup();
    const conversation = await runs.getConversation("conv_restart");
    expect(conversation?.messages).toHaveLength(2);
    expect((await taskStore.getTask(task.id))?.notify?.status).toBe("delivered");
  });
});

describe("SqliteBackgroundTaskStore", () => {
  it("migrates a pre-P8b table before creating the conversation index", () => {
    const core = new SqliteCoreStore(":memory:");
    core.db.exec(`
      CREATE TABLE background_tasks (
        id TEXT PRIMARY KEY,
        dedup_key TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX background_tasks_status ON background_tasks(status, updated_at);
      CREATE INDEX background_tasks_dedup ON background_tasks(dedup_key, status);
    `);
    expect(() => new SqliteBackgroundTaskStore(core)).not.toThrow();
    const columns = core.db.prepare("PRAGMA table_info(background_tasks)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "conversation_id")).toBe(true);
  });

  it("does not starve pending notifications beyond the newest page", async () => {
    const core = new SqliteCoreStore(":memory:");
    const store = new SqliteBackgroundTaskStore(core);
    const ledger = new BackgroundTaskLedger(store, () => NOW);
    for (let index = 0; index < 51; index += 1) {
      const task = await enqueue(ledger, `pending:${index}`, `conv_${index}`);
      await ledger.transition(task.id, "running");
      await ledger.transition(task.id, "completed", { result: { outcome_status: "completed" } });
      await ledger.markNotificationPending(task.id);
    }
    expect(await store.listPendingNotifications(100)).toHaveLength(51);
  });

  it("persists conversation_id and supports claim/list queries", async () => {
    const core = new SqliteCoreStore(":memory:");
    const store = new SqliteBackgroundTaskStore(core);
    const ledger = new BackgroundTaskLedger(store, () => NOW);
    const task = await enqueue(ledger, "sqlite:1", "conv_sqlite");

    const stored = await store.getTask(task.id);
    expect(stored?.conversation_id).toBe("conv_sqlite");
    expect(await store.listTasksByConversation("conv_sqlite")).toHaveLength(1);

    const claimed = await ledger.claim(task.id);
    expect(claimed?.status).toBe("running");
    expect(await ledger.claim(task.id)).toBeNull();
    expect((await store.getTask(task.id))?.attempts).toBe(1);

    const pending = await ledger.markNotificationPending(task.id);
    expect(pending?.notify?.status).toBe("pending");
    expect(await store.listPendingNotifications()).toHaveLength(1);
  });
});
