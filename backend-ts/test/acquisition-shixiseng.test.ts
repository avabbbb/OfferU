import { describe, expect, it } from "vitest";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  MemoryAcquisitionStateStore,
  validateAcquisitionInput,
  type CoreContext,
  type JobAcquisitionFetcher,
} from "@offeru/core";
import { MemoryCoreStore } from "../../packages/sync/src/memory-store";

import { ShixisengAdapter } from "../src/routes/companion/acquisition/adapters/shixiseng";

const ctx: CoreContext = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };

function fakeFetcher(items: Awaited<ReturnType<JobAcquisitionFetcher["fetch"]>>): JobAcquisitionFetcher {
  return { fetch: async () => items };
}

describe("ShixisengAdapter", () => {
  it("maps v1 items to source-local raw jobs", async () => {
    const adapter = new ShixisengAdapter(fakeFetcher([
      {
        title: "AI 产品实习生",
        company: "字节跳动",
        location: "上海",
        url: "https://www.shixiseng.com/intern/inn_abc123?from=search",
        jd: "负责 AI 产品",
        salary: "200/天",
        posted_at: "2026-10-30",
        tags: ["可转正"],
      },
    ]));

    const result = await adapter.fetch({
      keywords: ["AI 产品"],
      location: "上海",
      max_results: 10,
      hire_type: "intern",
    }, ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      source: "shixiseng",
      source_job_id: "inn_abc123",
      title: "AI 产品实习生",
      company: "字节跳动",
      location: "上海",
      hire_type: "intern",
      url: "https://www.shixiseng.com/intern/inn_abc123?from=search",
      posted_at: "2026-10-30",
      posted_at_kind: "refreshed",
    });
    expect(result.items[0].tags).toContain("可转正");
  });

  it("keeps working through AcquisitionService and the job record path", async () => {
    const store = new MemoryCoreStore();
    const registry = new AcquisitionSourceRegistry().register(new ShixisengAdapter(fakeFetcher([
      {
        title: "前端实习生",
        company: "小红书",
        location: "上海",
        url: "https://www.shixiseng.com/intern/inn_front1",
        posted_at: "2026-11-02",
      },
    ])));
    const service = new AcquisitionService({
      store,
      registry,
      state: new MemoryAcquisitionStateStore(),
      consent: () => true,
      sourceEnabled: () => true,
      now: () => ctx.now,
    });

    const result = await service.executeInput(validateAcquisitionInput({
      source_ids: ["shixiseng"],
      query: "前端",
      location: "上海",
    }), ctx);

    expect(result.outcome_status).toBe("completed");
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      source: "shixiseng",
      source_job_id: "inn_front1",
      title: "前端实习生",
      company: "小红书",
      city: "上海",
      posted_at: "2026-11-02",
      posted_at_kind: "refreshed",
    });
    expect(jobs[0].tags).toContain("实习僧");
  });
});
