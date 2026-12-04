import { describe, expect, it } from "vitest";

import {
  BackgroundTaskLedger,
  MemoryAgentRunStore,
  MemoryBackgroundTaskStore,
  TaskNotifier,
  formatTaskNotification,
  type AgentRunStore,
  type BackgroundTask,
} from "@offeru/core";

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-01T00:00:02.000Z";

function seedConversation(runs: MemoryAgentRunStore, id = "conv_test") {
  return runs.putConversation({
    id,
    title: "测试会话",
    created_at: NOW,
    updated_at: NOW,
    messages: [{ role: "user", content: "帮我找岗位" }],
  });
}

async function enqueueTask(
  ledger: BackgroundTaskLedger,
  conversationId = "conv_test",
): Promise<BackgroundTask> {
  const { task } = await ledger.enqueue({
    kind: "job_acquisition",
    title: "实习僧岗位采集",
    trigger: "manual",
    dedup_key: `job:${conversationId}:${Math.random()}`,
    conversation_id: conversationId,
    payload: { source_ids: ["shixiseng"], keywords: ["产品经理"], location: "上海", max_results: 30 },
  });
  return task;
}

async function terminalTask(
  ledger: BackgroundTaskLedger,
  status: "completed" | "failed" = "completed",
  conversationId = "conv_test",
): Promise<BackgroundTask> {
  const task = await enqueueTask(ledger, conversationId);
  await ledger.transition(task.id, "running");
  return ledger.transition(task.id, status, {
    result: status === "completed"
      ? {
        outcome_status: "completed",
        total_fetched: 5,
        created_count: 4,
        skipped_count: 1,
        batch_tag: `采集批次:20260101-${task.id.slice(-6).toLowerCase()}`,
        warnings: [],
      }
      : { outcome_status: "failed", total_fetched: 0, created_count: 0, skipped_count: 0 },
    error: status === "failed" ? "页面超时 password=SUPERSECRET123" : "",
  });
}

describe("TaskNotifier", () => {
  it("writes exactly one durable assistant message and entry", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => NOW);
    const runs = new MemoryAgentRunStore();
    await seedConversation(runs);
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });

    const completed = await terminalTask(ledger);
    const delivered = await notifier.onTaskTerminal(completed);
    expect(delivered?.notify?.status).toBe("delivered");

    const conversation = await runs.getConversation("conv_test");
    expect(conversation?.messages).toHaveLength(2);
    expect(conversation?.messages[1]).toMatchObject({
      role: "assistant",
      background_task_id: completed.id,
    });
    expect(conversation?.messages[1].content).toContain("总抓取：5");
    expect(conversation?.messages[1].content).toContain("新增：4");
    expect(conversation?.messages[1].content).toContain(`批次：${String((completed.result as { batch_tag?: string }).batch_tag)}`);

    const entries = await runs.listConversationEntries("conv_test");
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe(`entry_bg_notify_${completed.id}`);
    expect(entries[0].data).toMatchObject({ role: "assistant" });

    await notifier.deliverPending(NOW);
    await notifier.deliverPending(LATER);
    const again = await runs.getConversation("conv_test");
    expect(again?.messages).toHaveLength(2);
    expect(await runs.listConversationEntries("conv_test")).toHaveLength(1);
  });

  it("does not duplicate a completion the creating Agent already reported", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => NOW);
    const runs = new MemoryAgentRunStore();
    const completed = await terminalTask(ledger);
    await runs.putConversation({
      id: "conv_test",
      title: "测试会话",
      created_at: NOW,
      updated_at: NOW,
      messages: [
        { role: "user", content: "找岗位" },
        {
          role: "assistant",
          content: `采集完成，批次：${String((completed.result as { batch_tag?: string }).batch_tag)}，新建 3 条、跳过 0 条。`,
        },
      ],
    });
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });

    const delivered = await notifier.onTaskTerminal(completed);
    expect(delivered?.notify?.status).toBe("delivered");
    expect((await runs.getConversation("conv_test"))?.messages).toHaveLength(2);
    expect(await runs.listConversationEntries("conv_test")).toHaveLength(0);
  });

  it("backs off while the conversation is busy and delivers after it is idle", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => NOW);
    const runs = new MemoryAgentRunStore();
    await seedConversation(runs);
    let busy = true;
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => busy,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });

    const completed = await terminalTask(ledger);
    const waiting = await notifier.onTaskTerminal(completed);
    expect(waiting?.notify?.status).toBe("pending");
    expect(waiting?.notify?.busy_retries).toBe(1);
    expect(waiting?.notify?.next_attempt_at).toBe("2026-01-01T00:00:01.000Z");
    expect((await runs.getConversation("conv_test"))?.messages).toHaveLength(1);

    await notifier.deliverPending(NOW);
    expect((await runs.getConversation("conv_test"))?.messages).toHaveLength(1);

    busy = false;
    await notifier.deliverPending(LATER);
    expect((await runs.getConversation("conv_test"))?.messages).toHaveLength(2);
    expect((await ledger.store.getTask(completed.id))?.notify?.status).toBe("delivered");
  });

  it("marks a deleted conversation failed_permanent instead of leaking", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => NOW);
    const runs = new MemoryAgentRunStore();
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });

    const completed = await terminalTask(ledger, "completed", "conv_missing");
    const result = await notifier.onTaskTerminal(completed);
    expect(result?.notify?.status).toBe("failed_permanent");
    expect(result?.notify?.last_error).toContain("会话已删除");
  });

  it("notifies failed tasks with a redacted error", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => NOW);
    const runs = new MemoryAgentRunStore();
    await seedConversation(runs);
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });

    const failed = await terminalTask(ledger, "failed");
    await notifier.onTaskTerminal(failed);
    const conversation = await runs.getConversation("conv_test");
    expect(conversation?.messages).toHaveLength(2);
    expect(conversation?.messages[1].content).toContain("失败");
    expect(conversation?.messages[1].content).not.toContain("SUPERSECRET123");
  });

  it("repairs entry-only and message-only states without duplicating", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => NOW);
    const runs = new MemoryAgentRunStore();
    await seedConversation(runs);
    const notifier = new TaskNotifier({
      ledger,
      runs,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
    });

    const completed = await terminalTask(ledger);
    const pending = await ledger.markNotificationPending(completed.id);
    expect(pending?.notify?.entry_id).toBeTruthy();
    const entryId = pending!.notify!.entry_id;
    await runs.appendConversationEntry("conv_test", {
      id: entryId,
      kind: "message",
      data: { role: "assistant", content: "旧内容" },
    });

    await notifier.deliverTask(pending!);
    const conversation = await runs.getConversation("conv_test");
    expect(conversation?.messages).toHaveLength(2);
    expect(await runs.listConversationEntries("conv_test")).toHaveLength(1);

    const second = await terminalTask(ledger);
    const secondPending = await ledger.markNotificationPending(second.id);
    const notificationId = secondPending!.notify!.idempotency_key;
    await runs.putConversation({
      id: "conv_test",
      title: "测试会话",
      created_at: NOW,
      updated_at: NOW,
      messages: [
        ...(conversation?.messages ?? []),
        { role: "assistant", content: "旧消息", notification_id: notificationId, background_task_id: second.id },
      ],
    });

    await notifier.deliverTask(secondPending!);
    expect(await runs.listConversationEntries("conv_test")).toHaveLength(2);
    const final = await runs.getConversation("conv_test");
    expect(final?.messages.filter((message) => message.notification_id === notificationId)).toHaveLength(1);
  });

  it("marks delivery failed_permanent after three storage errors", async () => {
    const taskStore = new MemoryBackgroundTaskStore();
    const ledger = new BackgroundTaskLedger(taskStore, () => NOW);
    const task = await terminalTask(ledger);
    const pending = await ledger.markNotificationPending(task.id);
    const failingRuns = {
      transaction: async () => { throw new Error("disk full"); },
    } as unknown as AgentRunStore;
    const notifier = new TaskNotifier({
      ledger,
      runs: failingRuns,
      isConversationBusy: async () => false,
      now: () => NOW,
      busyDelaysMs: [1_000],
      maxDeliveryAttempts: 3,
    });

    await notifier.deliverTask(pending!);
    await notifier.deliverTask((await ledger.store.getTask(task.id))!);
    await notifier.deliverTask((await ledger.store.getTask(task.id))!);
    const final = await ledger.store.getTask(task.id);
    expect(final?.notify?.status).toBe("failed_permanent");
    expect(final?.notify?.delivery_attempts).toBe(3);
    expect(final?.notify?.last_error).toContain("disk full");
  });

  it("formats a safe summary without raw JD or credentials", () => {
    const task = {
      id: "bgt_test",
      kind: "job_acquisition",
      title: "采集",
      trigger: "manual",
      dedup_key: "x",
      status: "completed",
      requires_approval: false,
      approved_at: null,
      executor: "rules_only",
      payload: { source_ids: ["shixiseng"], keywords: ["产品"], location: "上海" },
      result: {
        outcome_status: "completed",
        total_fetched: 5,
        created_count: 5,
        skipped_count: 0,
        batch_tag: "采集批次:20260101-abcdef",
        warnings: [],
        raw_description: "SECRET JD",
      },
      error: "",
      tokens_used: 0,
      attempts: 1,
      recovered_from_crash: false,
      created_at: NOW,
      updated_at: NOW,
      started_at: NOW,
      finished_at: NOW,
    } satisfies BackgroundTask;
    const message = formatTaskNotification(task);
    expect(message).toContain("总抓取：5");
    expect(message).not.toContain("SECRET JD");
  });
});
