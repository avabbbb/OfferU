import { describe, expect, it, vi } from "vitest";

import { AcquisitionSourceRegistry, type AcquisitionRunContext, type AdapterFetchInput, type TenantHealth } from "@offeru/core";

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

  it("resolves dynamic tenant providers per fetch and keeps ready() safe", async () => {
    let tenants = [{ slug: "alpha", name: "Alpha" }];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const slug = new URL(String(url)).hostname.split(".")[0];
      return response(payload([job(`${slug}-1`, "算法工程师")], 1));
    });
    const adapter = new FeishuAdapter({
      tenants: () => tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    expect(adapter.ready()).toBe(true);
    expect((await adapter.fetch(input({ max_results: 5 }), ctx)).items.map((item) => item.company)).toEqual(["Alpha"]);

    tenants = [{ slug: "beta", name: "Beta" }];
    expect((await adapter.fetch(input({ max_results: 5 }), ctx)).items.map((item) => item.company)).toEqual(["Beta"]);

    tenants = [];
    expect(adapter.ready()).toBe(false);
    const throwing = new FeishuAdapter({
      tenants: () => { throw new Error("catalog down"); },
      fetch: fetchImpl as typeof fetch,
    });
    expect(throwing.ready()).toBe(false);
  });

  it("round-robins across four healthy tenants and redistributes leftover slots", async () => {
    const tenants = [
      { slug: "t1", name: "T1" },
      { slug: "t2", name: "T2" },
      { slug: "t3", name: "T3" },
      { slug: "t4", name: "T4" },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const slug = new URL(String(url)).hostname.split(".")[0];
      const count = slug === "t1" ? 1 : 3;
      return response(payload(
        Array.from({ length: count }, (_, index) => job(`${slug}-${index}`, `算法工程师${index}`)),
        count,
      ));
    });
    const adapter = new FeishuAdapter({
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 7 }), ctx);
    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(7);
    const counts = new Map<string, number>();
    for (const item of result.items) counts.set(item.company, (counts.get(item.company) ?? 0) + 1);
    expect(counts.size).toBe(4);
    for (const tenant of tenants) expect(counts.get(tenant.name) ?? 0).toBeGreaterThanOrEqual(1);
    expect(counts.get("T1")).toBe(1);
    expect(counts.get("T2")).toBe(2);
    expect(counts.get("T3")).toBe(2);
    expect(counts.get("T4")).toBe(2);
  });

  it("warns explicitly when a tenant returns 0 rows", async () => {
    const tenants = [
      { slug: "empty", name: "EmptyCo" },
      { slug: "ok", name: "GoodCo" },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const slug = new URL(String(url)).hostname.split(".")[0];
      if (slug === "empty") return response(payload([], 0));
      return response(payload([job("1", "算法工程师")], 1));
    });
    const adapter = new FeishuAdapter({
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 5 }), ctx);
    expect(result.items).toHaveLength(1);
    expect(result.warnings?.join("\n")).toContain("EmptyCo（empty）返回 0 条岗位");
  });

  it("returns partial results with a resumable cursor at deadline", async () => {
    const tenants = [
      { slug: "a", name: "A" },
      { slug: "b", name: "B" },
    ];
    const calls: string[] = [];
    const makeFetch = (onFirst?: () => void) => vi.fn(async (url: string | URL | Request) => {
      const slug = new URL(String(url)).hostname.split(".")[0];
      calls.push(slug);
      const result = response(payload(
        [1, 2, 3].map((n) => job(`${slug}${n}`, `算法工程师${n}`)),
        3,
      ));
      onFirst?.();
      return result;
    });
    const liveCtx: AcquisitionRunContext = { ...ctx };
    let mutated = false;
    const first = new FeishuAdapter({
      tenants,
      fetch: makeFetch(() => {
        if (mutated) return;
        mutated = true;
        liveCtx.deadline_at = Date.now() - 1;
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const partial = await first.fetch(input({ max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["a:a1"]);
    expect(partial.cursor).toBeTruthy();
    expect(JSON.parse(partial.cursor ?? "{}")).toBeTruthy();
    expect(partial.warnings?.join("")).toMatch(/超时|时间上限/);

    const resumeFetch = makeFetch();
    const second = new FeishuAdapter({
      tenants,
      fetch: resumeFetch as unknown as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    const resumed = await second.fetch(input({ max_results: 20, cursor: partial.cursor }), ctx);
    expect(resumed.status).toBe("completed");
    expect(resumed.items.map((item) => item.source_job_id)).toEqual(["a:a2", "b:b1", "a:a3", "b:b2", "b:b3"]);
  });

  it("resumes an all-done timeout cursor as completed and clears it", async () => {
    const liveCtx: AcquisitionRunContext = { ...ctx };
    let mutated = false;
    const fetchImpl = vi.fn(async () => {
      const result = response(payload([job("1", "算法工程师")], 1));
      if (!mutated) {
        mutated = true;
        liveCtx.deadline_at = Date.now() - 1;
      }
      return result;
    });
    const adapter = new FeishuAdapter({
      tenants: [{ slug: "x", name: "X" }],
      fetch: fetchImpl as unknown as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const partial = await adapter.fetch(input({ max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["x:1"]);
    expect(partial.cursor).toBeTruthy();
    const parsed = JSON.parse(partial.cursor ?? "{}") as { tenants?: Array<{ done?: boolean }> };
    expect(parsed.tenants?.[0]?.done).toBe(true);

    const resumed = await adapter.fetch(input({ max_results: 5, cursor: partial.cursor }), ctx);
    expect(resumed.status).toBe("completed");
    expect(resumed.items).toEqual([]);
    expect(resumed.cursor).toBeNull();
  });

  it("pauses only the rate-limited tenant and skips it during cooldown", async () => {
    const map = new Map<string, TenantHealth>();
    const tenantHealth = {
      get: async (key: string) => map.get(key) ?? null,
      put: async (health: TenantHealth) => { map.set(health.key, health); },
    };
    const tenants = [
      { slug: "rate", name: "RateCo" },
      { slug: "ok", name: "OkCo" },
    ];
    let rateCalls = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const slug = new URL(String(url)).hostname.split(".")[0];
      if (slug === "rate") {
        rateCalls += 1;
        return response({}, 429);
      }
      return response(payload([job("1", "算法工程师")], 1));
    });
    const adapter = new FeishuAdapter({
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    const liveCtx: AcquisitionRunContext = { ...ctx, tenant_health: tenantHealth };

    const first = await adapter.fetch(input({ max_results: 3 }), liveCtx);
    expect(first.items.map((item) => item.company)).toEqual(["OkCo"]);
    expect(first.warnings?.join("\n")).toContain("RateCo");
    const health = map.get("feishu:rate");
    expect(health?.failures).toBe(1);
    expect(Date.parse(health?.cooldown_until ?? "")).toBeGreaterThan(Date.now());
    const callsAfterFirst = rateCalls;

    const second = await adapter.fetch(input({ max_results: 3 }), liveCtx);
    expect(second.items.map((item) => item.company)).toEqual(["OkCo"]);
    expect(rateCalls).toBe(callsAfterFirst);
    expect(second.warnings?.join("\n")).toContain("冷却");
  });
});
