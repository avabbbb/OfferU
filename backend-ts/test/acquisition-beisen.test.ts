import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { AcquisitionSourceRegistry, type AdapterFetchInput, type AcquisitionRunContext } from "@offeru/core";

import { BeisenAdapter } from "../src/routes/companion/acquisition/adapters/beisen";
import { loadBeisenTenants } from "../src/routes/companion/acquisition/catalogs/beisen";
import { createAcquisitionRuntime, envSourceEnabled } from "../src/routes/companion/acquisition";
import { SqliteCoreStore } from "../src/store";

const ctx: AcquisitionRunContext = {
  actor: "agent",
  now: "2026-12-05T10:00:00.000Z",
  today: "2026-12-05",
};

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/acquisition/beisen/${name}`, import.meta.url), "utf8")) as unknown;
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function input(overrides: Partial<AdapterFetchInput> = {}): AdapterFetchInput {
  return {
    keywords: ["算法"],
    location: "",
    max_results: 3,
    hire_type: "campus",
    ...overrides,
  };
}

describe("BeisenAdapter", () => {
  it("maps public job ads, paginates, and sends the documented body", async () => {
    const pages = [fixture("page1.json"), fixture("page2.json")];
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      const body = pages.shift() ?? { Code: 200, Count: 3, Data: [] };
      return response(body);
    });
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 2,
      maxPagesPerTenant: 2,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["设计师"] }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toMatchObject({
      source: "beisen",
      source_job_id: "haige:190853050",
      title: "高级算法设计师（导航）(J11097)",
      company: "海格通信",
      location: "广州",
      employment_type: "校招",
      hire_type: "campus",
      salary: "30-50K",
      posted_at: "2026-08-26",
      url: "https://haige.zhiye.com/campus/detail?jobAdId=190853050",
    });
    expect(result.items[0].jd).toContain("任职要求");
    expect(result.items[0].tags).toEqual(expect.arrayContaining(["北森", "校招", "博士"]));
    expect(result.items[1].posted_at).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: "https://haige.zhiye.com/api/Jobad/GetJobAdPageList",
      body: { Category: ["2"], PageIndex: 0, PageSize: 2 },
    });
    expect(calls[1].body).toMatchObject({ PageIndex: 1 });
  });

  it("filters by city when the ad carries a location", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response(fixture("page1.json"))) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ location: "上海", max_results: 10 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(0);
  });

  it("skips city searches when the live-shaped list has no location", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response(fixture("live-page1.json"))) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ location: "上海", max_results: 5 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(0);
    expect(result.warnings?.join("")).toContain("未返回城市信息");
  });

  it("does not invent salary/date/location for live-shaped rows", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response(fixture("live-page1.json"))) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ location: "", max_results: 5 }), ctx);

    expect(result.items[0]).toMatchObject({ location: "", source_job_id: "haige:190853050" });
    expect(result.items[0].salary).toBeUndefined();
    expect(result.items[0].posted_at).toBeUndefined();
  });

  it("uses the row CategoryId for the type and detail URL", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response({
        Code: 200,
        Count: 1,
        Data: [{ JobAdId: 1, JobAdName: "社招岗", CategoryId: "1", Duty: "d", Require: "r", LocNames: ["广州"] }],
      })) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ hire_type: "campus", keywords: ["社招"], max_results: 1 }), ctx);

    expect(result.items[0]).toMatchObject({
      employment_type: "社招",
      hire_type: "experienced",
      url: "https://haige.zhiye.com/social/detail?jobAdId=1",
    });
  });

  it("queries only Category 3 for an internship search", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return response({ Code: 200, Count: 0, Data: [] });
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ hire_type: "intern", max_results: 5 }), ctx);

    expect(result.items).toHaveLength(0);
    expect(calls[0].Category).toEqual(["3"]);
  });

  it("filters keywords client-side because the live endpoint ignores KeyWord", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return response({
          Code: 200,
          Count: 3,
          Data: [
            { JobAdId: 1, JobAdName: "算法工程师", CategoryId: "1", Duty: "算法", Require: "", LocNames: ["广州"] },
            { JobAdId: 2, JobAdName: "行政专员", CategoryId: "1", Duty: "行政", Require: "", LocNames: ["广州"] },
            { JobAdId: 3, JobAdName: "软件工程师", CategoryId: "1", Duty: "后端", Require: "", LocNames: ["广州"] },
          ],
        });
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ hire_type: "experienced", keywords: ["算法", "软件"], max_results: 5 }), ctx);

    expect(result.items.map((item) => item.title)).toEqual(["算法工程师", "软件工程师"]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("KeyWord");
  });

  it("matches multi-word keywords after whitespace normalization", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response({
        Code: 200,
        Count: 1,
        Data: [{ JobAdId: 10, JobAdName: "AI算法工程师", CategoryId: "2", Duty: "算法研究", Require: "", LocNames: ["广州"] }],
      })) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["AI 算法"], max_results: 1 }), ctx);

    expect(result.items).toHaveLength(1);
  });

  it("keeps the same JobAdId from two tenants distinct", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const slug = String(url).includes("a.zhiye.com") ? "a" : "b";
      return response({
        Code: 200,
        Count: 1,
        Data: [{ JobAdId: 7, JobAdName: "算法工程师", CategoryId: "1", Duty: "算法", Require: "", LocNames: ["广州"] }],
      });
    });
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "a", name: "甲公司" }, { slug: "b", name: "乙公司" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ hire_type: "experienced", max_results: 2 }), ctx);

    expect(result.items.map((item) => item.source_job_id)).toEqual(["a:7", "b:7"]);
  });

  it("counts only keyword-matching rows in the city warning and stops early", async () => {
    const fetchImpl = vi.fn(async () => response({
      Code: 200,
      Count: 2,
      Data: [
        { JobAdId: 11, JobAdName: "行政专员", CategoryId: "2", Duty: "行政", Require: "", LocNames: [] },
        { JobAdId: 12, JobAdName: "算法工程师", CategoryId: "2", Duty: "算法", Require: "", LocNames: [] },
      ],
    }));
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 1,
      maxPagesPerTenant: 3,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["算法"], location: "上海", max_results: 5 }), ctx);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.items).toHaveLength(0);
    expect(result.warnings?.join("")).toContain("已跳过 1 条");
  });

  it("reports ready=false for an empty tenant catalog", () => {
    const registry = new AcquisitionSourceRegistry().register(new BeisenAdapter({ tenants: [] }));
    expect(registry.list().find((source) => source.id === "beisen")?.ready).toBe(false);
  });

  it("uses the intern detail route for Category 3", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response({
        Code: 200,
        Count: 1,
        Data: [{ JobAdId: 7, JobAdName: "算法实习生", CategoryId: "3", Duty: "算法", Require: "", LocNames: ["广州"] }],
      })) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ hire_type: "intern", keywords: ["算法"], max_results: 1 }), ctx);

    expect(result.items[0]).toMatchObject({
      employment_type: "实习",
      hire_type: "intern",
      url: "https://haige.zhiye.com/intern/detail?jobAdId=7",
    });
  });

  it("keeps a healthy tenant when another tenant returns 404", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("bad.zhiye.com")) return response({}, 404);
      return response(fixture("page1.json"));
    });
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "bad", name: "坏租户" }, { slug: "haige", name: "海格通信" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 2 }), ctx);

    expect(result.status).toBe("partial");
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.warnings?.join("")).toContain("坏租户");
    expect(result.warnings?.join("")).toContain("404");
  });

  it("disables a tenant after three consecutive 404s", async () => {
    let badCalls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "bad", name: "坏租户" }, { slug: "haige", name: "海格通信" }],
      fetch: (async (url: string | URL | Request) => {
        if (String(url).includes("bad.zhiye.com")) {
          badCalls += 1;
          return response({}, 404);
        }
        return response(fixture("page1.json"));
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    for (let index = 0; index < 3; index += 1) {
      await adapter.fetch(input({ max_results: 1 }), ctx);
    }
    const fourth = await adapter.fetch(input({ max_results: 1 }), ctx);

    expect(badCalls).toBe(3);
    expect(fourth.status).toBe("partial");
    expect(fourth.warnings?.join("")).toContain("已临时停用");
  });

  it("counts a 200 HTML 404 page as a dead tenant", async () => {
    let badCalls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "dead", name: "死租户" }, { slug: "haige", name: "海格通信" }],
      fetch: (async (url: string | URL | Request) => {
        if (String(url).includes("dead.zhiye.com")) {
          badCalls += 1;
          return new Response("<html><title>Not Found</title></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return response(fixture("page1.json"));
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    for (let index = 0; index < 3; index += 1) {
      await adapter.fetch(input({ max_results: 1 }), ctx);
    }
    const fourth = await adapter.fetch(input({ max_results: 1 }), ctx);

    expect(badCalls).toBe(3);
    expect(fourth.warnings?.join("")).toContain("已临时停用");
  });

  it("returns partial when every tenant is temporarily disabled", async () => {
    let badCalls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "bad", name: "坏租户" }],
      fetch: (async () => {
        badCalls += 1;
        return response({}, 404);
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    for (let index = 0; index < 3; index += 1) {
      await adapter.fetch(input({ max_results: 1 }), ctx);
    }
    const fourth = await adapter.fetch(input({ max_results: 1 }), ctx);

    expect(badCalls).toBe(3);
    expect(fourth.status).toBe("partial");
    expect(fourth.items).toHaveLength(0);
  });

  it("matches 上海市 against a 上海 listing", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response({
        Code: 200,
        Count: 1,
        Data: [{ JobAdId: 8, JobAdName: "算法工程师", CategoryId: "2", Duty: "算法", Require: "", LocNames: ["上海"] }],
      })) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ location: "上海市", max_results: 1 }), ctx);

    expect(result.items).toHaveLength(1);
    expect(result.items[0].location).toBe("上海");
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
    expect(runtime.sources().find((source) => source.id === "beisen")).toMatchObject({
      label: "北森",
      ready: true,
      enabled: true,
      requires_login: false,
    });
    store.close();
  });

  it("can be switched off with OFFERU_ENABLE_BEISEN=false", () => {
    expect(envSourceEnabled("beisen", { OFFERU_ENABLE_BEISEN: "false" })).toBe(false);
    expect(envSourceEnabled("beisen", {})).toBe(true);
  });

  it("parses the tenant env override", () => {
    expect(loadBeisenTenants("haige:海格通信, cnnc ,bad slug:x")).toEqual([
      { slug: "haige", name: "海格通信" },
      { slug: "cnnc", name: "cnnc" },
    ]);
    expect(loadBeisenTenants(" ").length).toBeGreaterThan(0);
    expect(loadBeisenTenants("bad slug:x")).toEqual([]);
    expect(loadBeisenTenants("")).toHaveLength(4);
  });
});
