import { describe, expect, it, vi } from "vitest";

import { AcquisitionSourceRegistry, type AcquisitionRunContext, type AdapterFetchInput } from "@offeru/core";

import { FeishuAdapter } from "../src/routes/companion/acquisition/adapters/feishu";
import { loadFeishuTenants } from "../src/routes/companion/acquisition/catalogs/feishu";
import { createAcquisitionRuntime } from "../src/routes/companion/acquisition";
import type { BrowserPool, PoolPage } from "../src/routes/companion/acquisition/browser/pool";
import { SqliteCoreStore } from "../src/store";

const ctx: AcquisitionRunContext = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };

function input(overrides: Partial<AdapterFetchInput> = {}): AdapterFetchInput {
  return { keywords: ["算法"], location: "", max_results: 3, hire_type: "any", ...overrides };
}

function job(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    description: `${title} 的职位描述`,
    city_list: [{ name: "广州" }],
    recruit_type: { name: "全职", parent: { name: "社招" } },
    job_category: { name: "研发" },
    publish_time: 1794371851483,
    ...extra,
  };
}

function payload(jobs: unknown[], count = jobs.length) {
  return { code: 0, message: "ok", data: { job_post_list: jobs, count } };
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("FeishuAdapter", () => {
  it("maps direct API rows and paginates", async () => {
    const pages = [
      payload([job("1", "算法工程师"), job("2", "算法专家")], 3),
      payload([job("3", "算法实习生", { recruit_type: { name: "实习", parent: { name: "实习" } } })], 3),
    ];
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return response(pages.shift() ?? payload([]));
    });
    const adapter = new FeishuAdapter({
      tenants: [{ slug: "xiaopeng", name: "小鹏汽车" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 2,
      maxPagesPerTenant: 2,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input(), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toMatchObject({
      source: "feishu",
      source_job_id: "xiaopeng:1",
      title: "算法工程师",
      company: "小鹏汽车",
      location: "广州",
      employment_type: "社招",
      hire_type: "experienced",
      url: "https://xiaopeng.jobs.feishu.cn/index/position/1",
    });
    expect(result.items[0].posted_at).toBe(new Date(1794371851483).toISOString().slice(0, 10));
    expect(result.items[2]).toMatchObject({ hire_type: "intern", employment_type: "实习" });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ keyword: "", limit: 2, offset: 0, portal_type: 6 });
    expect(bodies[1]).toMatchObject({ offset: 2 });
  });

  it("filters keywords client-side", async () => {
    const adapter = new FeishuAdapter({
      tenants: [{ slug: "xiaopeng", name: "小鹏汽车" }],
      fetch: (async () => response(payload([job("1", "算法工程师"), job("2", "行政专员")], 2))) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["算法"] }), ctx);

    expect(result.items.map((item) => item.title)).toEqual(["算法工程师"]);
  });

  it("skips cityless rows when a city was requested", async () => {
    const adapter = new FeishuAdapter({
      tenants: [{ slug: "xiaopeng", name: "小鹏汽车" }],
      fetch: (async () => response(payload([
        job("1", "算法工程师", { city_list: [] }),
        job("2", "算法专家", { city_list: [{ name: "上海" }] }),
      ], 2))) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ location: "上海市", max_results: 5 }), ctx);

    expect(result.items.map((item) => item.source_job_id)).toEqual(["xiaopeng:2"]);
    expect(result.warnings?.join("")).toContain("已跳过 1 条");
  });

  it("falls back to the browser pool on a 405 signature wall", async () => {
    const browserPayload = payload([job("9", "算法架构师")], 1);
    const goto = vi.fn(async () => undefined);
    const evaluate = vi.fn(async () => ({ status: 200, text: JSON.stringify(browserPayload) }));
    const page: PoolPage = {
      goto,
      evaluate: evaluate as PoolPage["evaluate"],
      close: async () => undefined,
    };
    const browserPool: BrowserPool = {
      withPage: async (fn) => fn(page),
      close: async () => undefined,
    };
    const adapter = new FeishuAdapter({
      tenants: [{ slug: "xiaopeng", name: "小鹏汽车" }],
      fetch: (async () => response({}, 405)) as typeof fetch,
      browserPool,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input(), ctx);

    expect(goto).toHaveBeenCalledWith("https://xiaopeng.jobs.feishu.cn/index/", expect.anything());
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(result.items[0]).toMatchObject({ source_job_id: "xiaopeng:9", title: "算法架构师" });
  });

  it("keeps a healthy tenant when another tenant fails", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("bad.jobs.feishu.cn")) return response({}, 500);
      return response(payload([job("1", "算法工程师")], 1));
    });
    const adapter = new FeishuAdapter({
      tenants: [{ slug: "bad", name: "坏租户" }, { slug: "xiaopeng", name: "小鹏汽车" }],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 1 }), ctx);

    expect(result.status).toBe("partial");
    expect(result.items).toHaveLength(1);
    expect(result.warnings?.join("")).toContain("坏租户");
  });

  it("is registered as a ready source in the companion runtime", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = createAcquisitionRuntime({
      store,
      db: store.db,
      fetcher: null,
      sourceEnabled: () => true,
      consent: () => true,
    });
    expect(runtime.sources().find((source) => source.id === "feishu")).toMatchObject({
      label: "飞书招聘",
      ready: true,
      enabled: true,
      requires_login: false,
    });
    store.close();
  });

  it("reports ready=false for an empty catalog", () => {
    const registry = new AcquisitionSourceRegistry().register(new FeishuAdapter({ tenants: [] }));
    expect(registry.list().find((source) => source.id === "feishu")?.ready).toBe(false);
  });

  it("parses the tenant env override", () => {
    expect(loadFeishuTenants("xiaopeng:小鹏汽车, nio ,bad slug:x")).toEqual([
      { slug: "xiaopeng", name: "小鹏汽车" },
      { slug: "nio", name: "nio" },
    ]);
    expect(loadFeishuTenants("bad slug:x")).toEqual([]);
    expect(loadFeishuTenants("")).toHaveLength(4);
  });
});
