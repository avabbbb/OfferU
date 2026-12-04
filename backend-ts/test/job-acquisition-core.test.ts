import { describe, expect, it } from "vitest";

import {
  executeJobAcquisitionTask,
  formatAcquisitionSummary,
  listAcquisitionSources,
  validateAcquisitionInput,
  type BackgroundTask,
  type JobAcquisitionFetcher,
} from "@offeru/core";
import { MemoryCoreStore } from "@offeru/sync";

const NOW = "2026-01-01T00:00:00.000Z";
const CTX = { actor: "agent", now: NOW, today: "2026-01-01" };

function task(payload: Record<string, unknown>): BackgroundTask {
  return {
    id: "bgt_abcdef123456",
    kind: "job_acquisition",
    title: "采集",
    trigger: "manual",
    dedup_key: "test",
    status: "queued",
    requires_approval: false,
    approved_at: null,
    executor: "",
    payload,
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

function fetcher(items: Array<{ title: string; company: string; url: string; location?: string; jd?: string }>): JobAcquisitionFetcher {
  return { fetch: async () => items };
}

describe("validateAcquisitionInput", () => {
  it("normalizes query separators, duplicates, location and max_results", () => {
    const input = validateAcquisitionInput({
      source_ids: ["shixiseng", "shixiseng"],
      query: " 产品经理, 运营、AI 产品;运营|数据\n增长 ",
      location: " 上海 ",
      max_results: 10,
    });
    expect(input).toEqual({
      source_ids: ["shixiseng"],
      keywords: ["产品经理", "运营", "AI 产品", "数据", "增长"],
      location: "上海",
      max_results: 10,
    });
    expect(formatAcquisitionSummary(input)).toBe("采集岗位：实习僧｜关键词：产品经理、运营、AI 产品、数据、增长｜城市：上海｜最多 10 条");
  });

  it("rejects invalid sources, empty query, too many keywords and invalid limits", () => {
    expect(() => validateAcquisitionInput({ source_ids: ["boss"], query: "产品" })).toThrow(/仅支持/);
    expect(() => validateAcquisitionInput({ source_ids: [], query: "产品" })).toThrow(/非空数组/);
    expect(() => validateAcquisitionInput({ source_ids: ["shixiseng"], query: " ， " })).toThrow(/关键词/);
    expect(() => validateAcquisitionInput({ source_ids: ["shixiseng"], query: "a,b,c,d,e,f" })).toThrow(/最多 5 个/);
    for (const max of [0, 101, 1.5, true, "30"]) {
      expect(() => validateAcquisitionInput({ source_ids: ["shixiseng"], query: "产品", max_results: max })).toThrow(/max_results/);
    }
  });

  it("lists only the enabled Shixiseng source", () => {
    expect(listAcquisitionSources()).toEqual([
      expect.objectContaining({ id: "shixiseng", label: "实习僧", enabled: true, ready: true }),
    ]);
  });
});

describe("executeJobAcquisitionTask", () => {
  it("writes deduplicated jobs with a unique batch tag", async () => {
    const store = new MemoryCoreStore();
    const result = await executeJobAcquisitionTask(
      store,
      task({ source_ids: ["shixiseng"], query: "产品经理", location: "上海", max_results: 10 }),
      fetcher([
        { title: "产品实习生", company: "A 公司", url: "https://example.com/jobs/1", location: "上海", jd: "JD 1" },
        { title: "产品实习生", company: "A 公司", url: "https://example.com/jobs/1", location: "上海", jd: "JD 1" },
        { title: "运营实习生", company: "B 公司", url: "https://example.com/jobs/2", location: "北京", jd: "JD 2" },
      ]),
      CTX,
    );

    expect(result).toMatchObject({
      outcome_status: "completed",
      total_fetched: 3,
      created_count: 2,
      skipped_count: 1,
      batch_tag: "采集批次:20260101-123456",
    });
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(2);
    const job = jobs.find((item) => item.company === "A 公司");
    expect(job).toMatchObject({
      company: "A 公司",
      title: "产品实习生",
      city: "上海",
      source: "shixiseng",
      status: "saved",
      jd: "JD 1",
    });
    expect(job?.tags).toEqual(["实习僧", "采集批次:20260101-123456"]);

    const again = await executeJobAcquisitionTask(
      store,
      task({ source_ids: ["shixiseng"], query: "产品经理", location: "上海", max_results: 10 }),
      fetcher([
        { title: "产品实习生", company: "A 公司", url: "https://example.com/jobs/1" },
        { title: "运营实习生", company: "B 公司", url: "https://example.com/jobs/2" },
      ]),
      CTX,
    );
    expect(again.created_count).toBe(0);
    expect(again.skipped_count).toBe(2);
    expect(await store.all("job")).toHaveLength(2);
  });

  it("completes with a clear warning on zero results", async () => {
    const store = new MemoryCoreStore();
    const result = await executeJobAcquisitionTask(
      store,
      task({ source_ids: ["shixiseng"], query: "不存在", max_results: 5 }),
      fetcher([]),
      CTX,
    );
    expect(result.outcome_status).toBe("completed");
    expect(result.created_count).toBe(0);
    expect(result.warnings[0]).toContain("没有找到匹配岗位");
  });

  it("throws on fetcher failure so the scheduler marks it failed", async () => {
    const store = new MemoryCoreStore();
    const failing: JobAcquisitionFetcher = {
      fetch: async () => { throw new Error("upstream timeout password=SECRET"); },
    };
    await expect(executeJobAcquisitionTask(
      store,
      task({ source_ids: ["shixiseng"], query: "产品" }),
      failing,
      CTX,
    )).rejects.toThrow(/采集失败/);
  });
});
