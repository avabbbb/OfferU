import { describe, expect, it, vi } from "vitest";

import { callCoreTool, listAcquisitionSources, type BackgroundTask } from "@offeru/core";

import { toolDeps } from "../src/tools";
import { SqliteCoreStore } from "../src/store";

function task(): BackgroundTask {
  return {
    id: "bgt_tool1",
    kind: "job_acquisition",
    title: "岗位采集",
    trigger: "manual",
    dedup_key: "tool",
    status: "queued",
    requires_approval: false,
    approved_at: null,
    executor: "",
    payload: {},
    result: null,
    error: "",
    tokens_used: 0,
    attempts: 0,
    recovered_from_crash: false,
    created_at: "2026-12-05T10:00:00.000Z",
    updated_at: "2026-12-05T10:00:00.000Z",
    started_at: null,
    finished_at: null,
  };
}

describe("run_job_acquisition tool contract", () => {
  it("passes multiple sources and the new hints to the companion", async () => {
    const store = new SqliteCoreStore(":memory:");
    const enqueue = vi.fn(async (_input: unknown) => task());
    const deps = toolDeps({
      store,
      jobAcquisition: {
        sources: () => listAcquisitionSources().map((source) => source.id === "boss" ? { ...source, enabled: true, ready: true } : source),
        consent: async () => true,
        enqueue,
        status: async () => ({}),
      },
    }, "agent", undefined, undefined, "conv_42");

    const result = await callCoreTool("run_job_acquisition", {
      source_ids: ["shixiseng", "beisen", "boss"],
      query: "AI 产品经理",
      location: "上海",
      hire_type: "intern",
      include_login_sources: true,
    }, deps) as Record<string, unknown>;

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toMatchObject({
      source_ids: ["shixiseng", "beisen", "boss"],
      keywords: ["AI 产品经理"],
      location: "上海",
      hire_type: "intern",
      include_login_sources: true,
      conversationId: "conv_42",
    });
    expect(result).toMatchObject({ status: "queued", task_id: "bgt_tool1" });
    expect(String(result.summary)).toContain("北森");
    store.close();
  });

  it("keeps include_boss as a compatibility alias", async () => {
    const store = new SqliteCoreStore(":memory:");
    const enqueue = vi.fn(async (_input: unknown) => task());
    const deps = toolDeps({
      store,
      jobAcquisition: {
        sources: () => listAcquisitionSources(),
        enqueue,
        status: async () => ({}),
      },
    }, "agent", undefined, undefined, "conv_43");

    await callCoreTool("run_job_acquisition", {
      source_ids: ["shixiseng"],
      query: "算法",
      include_boss: true,
    }, deps);

    expect(enqueue.mock.calls[0][0]).toMatchObject({ include_login_sources: true, include_boss: true });
    store.close();
  });

  it("rejects unknown sources before enqueueing", async () => {
    const store = new SqliteCoreStore(":memory:");
    const enqueue = vi.fn(async (_input: unknown) => task());
    const deps = toolDeps({
      store,
      jobAcquisition: {
        sources: () => listAcquisitionSources(),
        enqueue,
        status: async () => ({}),
      },
    }, "agent", undefined, undefined, "conv_44");

    await expect(callCoreTool("run_job_acquisition", {
      source_ids: ["shixiseng", "nope"],
      query: "算法",
    }, deps)).rejects.toThrow(/source_ids|未知来源|nope/);
    expect(enqueue).not.toHaveBeenCalled();
    store.close();
  });

  it("rejects a login source without the risk-term consent", async () => {
    const store = new SqliteCoreStore(":memory:");
    const enqueue = vi.fn(async (_input: unknown) => task());
    const deps = toolDeps({
      store,
      jobAcquisition: {
        sources: () => listAcquisitionSources().map((source) => source.id === "boss" ? { ...source, enabled: true, ready: true } : source),
        consent: async () => false,
        enqueue,
        status: async () => ({}),
      },
    }, "agent", undefined, undefined, "conv_45");

    await expect(callCoreTool("run_job_acquisition", {
      source_ids: ["boss"],
      query: "算法",
    }, deps)).rejects.toThrow(/风险说明|同意|登录态/);
    expect(enqueue).not.toHaveBeenCalled();
    store.close();
  });

  it("rejects a disabled login source before enqueueing", async () => {
    const store = new SqliteCoreStore(":memory:");
    const enqueue = vi.fn(async (_input: unknown) => task());
    const deps = toolDeps({
      store,
      jobAcquisition: {
        sources: () => listAcquisitionSources(),
        consent: async () => true,
        enqueue,
        status: async () => ({}),
      },
    }, "agent", undefined, undefined, "conv_46");

    await expect(callCoreTool("run_job_acquisition", {
      source_ids: ["boss"],
      query: "算法",
    }, deps)).rejects.toThrow(/未开启|岗位来源/);
    expect(enqueue).not.toHaveBeenCalled();
    store.close();
  });
});

describe("auto routing and control tool", () => {
  it("routes omitted source_ids and enqueues the chosen sources", async () => {
    const store = new SqliteCoreStore(":memory:");
    const route = vi.fn(async () => ["beisen", "feishu"] as const);
    const enqueue = vi.fn(async (_input: unknown) => task());
    const deps = toolDeps({
      store,
      jobAcquisition: {
        sources: () => listAcquisitionSources(),
        enqueue,
        route: route as never,
        status: async () => ({}),
      },
    }, "agent", undefined, undefined, "conv_auto");
    const result = await callCoreTool("run_job_acquisition", { query: "AI 产品经理", location: "上海" }, deps) as Record<string, unknown>;
    expect(route).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ source_ids: ["beisen", "feishu"] }));
    expect(result.summary).toContain("北森");
    store.close();
  });

  it("resumes and cancels through control_acquisition_task", async () => {
    const store = new SqliteCoreStore(":memory:");
    const control = vi.fn(async ({ action }: { action: string }) => ({ status: action === "resume" ? "queued" : "cancelled" }));
    const deps = toolDeps({
      store,
      jobAcquisition: {
        sources: () => listAcquisitionSources(),
        enqueue: async () => task(),
        status: async () => ({}),
        control: control as never,
      },
    }, "agent", undefined, undefined, "conv_control");
    await expect(callCoreTool("control_acquisition_task", { task_id: "bgt_wait", action: "resume" }, deps)).resolves.toMatchObject({ status: "queued" });
    await expect(callCoreTool("control_acquisition_task", { task_id: "bgt_wait", action: "cancel" }, deps)).resolves.toMatchObject({ status: "cancelled" });
    expect(control).toHaveBeenCalledTimes(2);
    store.close();
  });
});
