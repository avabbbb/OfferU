import { describe, expect, it } from "vitest";
import {
  BackgroundTaskLedger, MemoryBackgroundTaskStore, MemoryAgentRunStore,
  TaskNotifier, executeJobAcquisitionTask, safeRedact, safeRedactText, nowIso, todayIso,
} from "@offeru/core";
import { SqliteCoreStore } from "../src/store";

async function newTask(ledger: BackgroundTaskLedger, conversationId = "conv_abcdef123456") {
  const { task } = await ledger.enqueue({
    kind: "job_acquisition", title: "测试采集", trigger: "manual", dedup_key: "test",
    conversation_id: conversationId, payload: { source_ids: ["shixiseng"], keywords: ["Agent"], max_results: 3 },
  });
  return task;
}

describe("background job acquisition regressions", () => {
  it("does not suppress a terminal notification because the queue acknowledgement mentions the task id", async () => {
    const ledger = new BackgroundTaskLedger(new MemoryBackgroundTaskStore());
    const runs = new MemoryAgentRunStore();
    const task = await newTask(ledger);
    const conversationId = task.conversation_id!;
    const at = nowIso();
    await runs.putConversation({
      id: conversationId, title: "测试", created_at: at, updated_at: at,
      messages: [{ role: "assistant", content: `已提交抓取任务 ${task.id}，等待结果。` }],
    });
    await ledger.claim(task.id);
    const terminal = await ledger.transition(task.id, "completed", {
      result: { outcome_status: "completed", total_fetched: 3, created_count: 3, skipped_count: 0 },
    });
    const notifier = new TaskNotifier({ ledger, runs, isConversationBusy: async () => false });
    await notifier.onTaskTerminal(terminal);
    await notifier.onTaskTerminal(terminal);
    const messages = (await runs.getConversation(conversationId))!.messages;
    expect(messages.filter(message => message.background_task_id === task.id)).toHaveLength(1);
    expect(messages.at(-1)?.content).toContain("新增：3");
  });

  it("does not save fetched jobs after the task is cancelled", async () => {
    const ledger = new BackgroundTaskLedger(new MemoryBackgroundTaskStore());
    const task = await newTask(ledger);
    const store = new SqliteCoreStore(":memory:");
    try {
      let active = true;
      const fetcher = {
        fetch: async () => {
          active = false;
          return [{ title: "Agent 实习", company: "测试", url: "https://www.shixiseng.com/intern/inn_fixture", jd: "测试 JD" }];
        },
      };
      await expect(executeJobAcquisitionTask(store, task, fetcher, { actor: "Agent", now: nowIso(), today: todayIso() }, async () => active)).rejects.toThrow("暂停或取消");
      expect(await store.all("job")).toHaveLength(0);
    } finally { store.close(); }
  });

  it("redacts sensitive credential values even if they resemble machine identifiers", () => {
    const token = "run_abcdef1234567890";
    expect(safeRedact({ authorization: token, task_id: token })).toEqual({
      authorization: "[REDACTED]", task_id: token,
    });
    expect(safeRedactText(`Authorization: ${token}`)).not.toContain(token);
    expect(safeRedactText(`任务 ${token}`)).toContain(token);
  });
});
