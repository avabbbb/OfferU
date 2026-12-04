import { describe, expect, it } from "vitest";

import {
  AGENT_TOOL_SPECS,
  buildApprovalPreview,
  callCoreTool,
  classifyHighRisk,
  isModelVisibleInReadOnly,
  type BackgroundTask,
} from "@offeru/core";
import { MemoryCoreStore } from "@offeru/sync";

const NOW = "2026-01-01T00:00:00.000Z";
const CTX = { actor: "agent", now: NOW, today: "2026-01-01" };

function task(): BackgroundTask {
  return {
    id: "bgt_tool123456",
    kind: "job_acquisition",
    title: "采集",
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
    created_at: NOW,
    updated_at: NOW,
    started_at: null,
    finished_at: null,
  };
}

describe("job acquisition tools", () => {
  it("registers both tools and keeps status read-only", () => {
    const names = AGENT_TOOL_SPECS.map((spec) => spec.name);
    expect(names).toContain("run_job_acquisition");
    expect(names).toContain("job_acquisition_status");
    expect(isModelVisibleInReadOnly("job_acquisition_status")).toBe(true);
    expect(isModelVisibleInReadOnly("run_job_acquisition")).toBe(false);
  });

  it("enqueues a validated acquisition and returns queued", async () => {
    const enqueued: unknown[] = [];
    const store = new MemoryCoreStore();
    const result = await callCoreTool("run_job_acquisition", {
      source_ids: ["shixiseng"],
      query: "产品经理,运营",
      location: "上海",
      max_results: 5,
    }, {
      store,
      ctx: CTX,
      conversationId: "conv_tool",
      jobAcquisition: {
        sources: () => [],
        enqueue: async (input) => {
          enqueued.push(input);
          return task();
        },
        status: async () => ({ tasks: [] }),
      },
    });
    expect(result).toMatchObject({ status: "queued", task_id: "bgt_tool123456", created_count: 0, skipped_count: 0 });
    expect(enqueued).toEqual([expect.objectContaining({ conversationId: "conv_tool", keywords: ["产品经理", "运营"] })]);
  });

  it("rejects unsupported sources and missing adapters", async () => {
    const store = new MemoryCoreStore();
    const deps = {
      store,
      ctx: CTX,
      jobAcquisition: {
        sources: () => [],
        enqueue: async () => task(),
        status: async () => ({ tasks: [] }),
      },
    };
    await expect(callCoreTool("run_job_acquisition", { source_ids: ["boss"], query: "产品" }, deps))
      .rejects.toThrow(/仅支持/);
    await expect(callCoreTool("run_job_acquisition", { source_ids: ["shixiseng"], query: "产品" }, {
      store,
      ctx: CTX,
    })).rejects.toThrow(/不支持后台采集/);
  });

  it("classifies run_job_acquisition as high risk in edit mode", async () => {
    const store = new MemoryCoreStore();
    const args = { source_ids: ["shixiseng"], query: "产品经理", location: "上海", max_results: 30 };
    const classified = await classifyHighRisk(store, "run_job_acquisition", args);
    expect(classified).toMatchObject({ highRisk: true, rule: "job_acquisition" });
    const preview = await buildApprovalPreview(store, "run_job_acquisition", args);
    expect(preview.rule).toBe("job_acquisition");
    expect(preview.action_label).toContain("采集岗位：实习僧");
    expect(preview.preview_lines.join("\n")).toContain("关键词：产品经理");
    expect(preview.preview_lines.join("\n")).toContain("城市：上海");
  });
});
