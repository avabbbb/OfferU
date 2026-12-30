// W4-6：定时任务到点自动运行并留回执（之前只有手动 run_now / HTTP 触发，next_run_at 从没被读过）。
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_ACTOR, defaultAutonomyPolicy, listCareerSchedules, nowIso, todayIso, upsertCareerSchedule } from "@offeru/core";
import { SqliteBackgroundTaskStore } from "../src/routes/companion/background-store";
import { CompanionAutonomyScheduler } from "../src/routes/companion/scheduler";
import { SqliteCoreStore } from "../src/store";
const stores: SqliteCoreStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(policy = defaultAutonomyPolicy()) {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  const taskStore = new SqliteBackgroundTaskStore(store);
  const scheduler = new CompanionAutonomyScheduler({ store, taskStore, getPolicy: async () => policy, resolveEngine: () => null, autoStart: false });
  const tick = () => scheduler.tick({ manualTrigger: false });
  const runCount = async () => (await listCareerSchedules(store))[0].spec.run_count;
  return { store, taskStore, tick, runCount };
}

/** 几小时前建的「每 1 小时」任务：next_run_at 已经过去了。 */
async function dueSchedule(store: SqliteCoreStore, hoursAgo = 3) {
  const now = nowIso(new Date(Date.now() - hoursAgo * 3600_000));
  const { schedule } = await upsertCareerSchedule(store, { instruction: "每 1 小时帮我做一次今日求职简报", cadence: "interval_hours", interval_hours: 1 }, { actor: "你", now, today: todayIso() });
  expect(schedule.spec.next_run_at < nowIso().slice(0, 16)).toBe(true);
  return schedule;
}

describe("定时任务按 next_run_at 自动触发", () => {
  it("到点后心跳自动运行一次，next_run_at 前移，并留下任务回执和改动记录；同一时间点不重复跑", async () => {
    const { store, taskStore, tick, runCount } = setup();
    const schedule = await dueSchedule(store);
    await tick();
    const [after] = await listCareerSchedules(store);
    // 旧代码：run_count 0，last_run_at null。
    expect(after.spec).toMatchObject({ run_count: 1, last_summary: expect.stringContaining("今日求职简报") });
    expect(after.spec.last_run_at).not.toBeNull();
    expect(after.spec.next_run_at > nowIso().slice(0, 16)).toBe(true);
    const tasks = (await taskStore.listTasksByStatus(["completed"], 50)).filter((task) => task.kind === "career_schedule");
    expect(tasks).toHaveLength(1);
    expect(tasks[0].dedup_key).toBe(`schedule:${schedule.id}:${schedule.spec.next_run_at}`);
    expect(tasks[0].result).toMatchObject({ schedule_id: schedule.id, summary: after.spec.last_summary });
    expect((await store.changes(20)).some((change) => change.record_id === schedule.id && change.actor === AGENT_ACTOR)).toBe(true);
    await tick();
    expect(await runCount()).toBe(1);
  });
  it("不必等定时巡检间隔（tick_minutes）：心跳一到就跑到期的定时任务", async () => {
    const { store, tick, runCount } = setup();
    await tick(); // 本轮巡检已跑过，下一次要 15 分钟后
    await dueSchedule(store, 2);
    const result = await tick();
    expect(result.processed.some((task) => task.kind === "career_schedule" && task.status === "completed")).toBe(true);
    expect(await runCount()).toBe(1);
  });
  it("L0 runs overdue 0-LLM schedules, still blocks custom_prompt; disabled schedules never run", async () => {
    const paused = setup({ ...defaultAutonomyPolicy(), level: "L0" });
    await dueSchedule(paused.store);
    await paused.tick();
    expect(await paused.runCount()).toBe(1);
    const [ran] = await listCareerSchedules(paused.store);
    expect(ran.spec).toMatchObject({ last_run_status: "ok", last_run_error: null, consecutive_failures: 0, retry_after: null });
    expect(ran.spec.last_run_at).not.toBeNull();

    // custom_prompt needs the model → still blocked at L0.
    const past = nowIso(new Date(Date.now() - 3 * 3600_000));
    const custom = await upsertCareerSchedule(paused.store, {
      instruction: "根据我的档案写一段个性求职建议",
      cadence: "interval_hours",
      interval_hours: 1,
      action_kind: "custom_prompt",
    }, { actor: "你", now: past, today: todayIso() });
    await paused.tick();
    const customAfter = (await listCareerSchedules(paused.store)).find((item) => item.id === custom.schedule.id)!;
    expect(customAfter.spec.run_count).toBe(0);

    const { store, tick, runCount } = setup();
    const schedule = await dueSchedule(store);
    await upsertCareerSchedule(store, { id: schedule.id, instruction: schedule.spec.instruction, cadence: "interval_hours", interval_hours: 1, enabled: false }, { actor: "你", now: nowIso(new Date(Date.now() - 3 * 3600_000)), today: todayIso() });
    await tick();
    expect(await runCount()).toBe(0);
  });
});
