import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { AcquisitionSourceRegistry, type AdapterFetchInput, type AcquisitionRunContext, type TenantHealth } from "@offeru/core";

import { BEISEN_DISPLAY_FIELDS, BeisenAdapter, RETRY_DELAYS_MS, cityMatches } from "../src/routes/companion/acquisition/adapters/beisen";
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

function createHealthStore(): {
  records: Map<string, TenantHealth>;
  get(key: string): Promise<TenantHealth | null>;
  put(health: TenantHealth): Promise<void>;
} {
  const records = new Map<string, TenantHealth>();
  return {
    records,
    async get(key: string) {
      return records.get(key) ?? null;
    },
    async put(health: TenantHealth) {
      records.set(health.key, { ...health });
    },
  };
}

function fixtureRows(count: number, location = "广州"): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    JobAdId: index + 1,
    JobAdName: `算法工程师${index + 1}`,
    CategoryId: "2",
    Duty: `负责算法研发与模型优化工作（${index + 1}）。`,
    Require: `本科及以上学历，计算机相关专业（${index + 1}）。`,
    LocNames: [location],
    PostDate: "2026-09-01T10:00:00",
    Salary: "20-30K",
  }));
}

function slugFromUrl(url: string | URL | Request): string {
  return new URL(String(url)).hostname.split(".")[0];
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
    expect(calls[0].body.DisplayFields).toEqual([
      "JobAdName", "Duty", "Require", "Category", "Kind", "LocId", "PostDate", "Salary", "Degree", "YearsOfWorking",
    ]);
    expect(calls[1].body).toMatchObject({ PageIndex: 1 });
    expect(calls[1].body.DisplayFields).toEqual([...BEISEN_DISPLAY_FIELDS]);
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

  it("replays a real DisplayFields response preserving Duty/Require and extracting LocNames/PostDate/Salary", async () => {
    const payload = fixture("display-cnnc.json") as {
      Data: Array<Record<string, unknown>>;
    };
    const bodies: Array<Record<string, unknown>> = [];
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "cnnc", name: "中国核工业集团" }],
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return response(payload);
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({
      keywords: [],
      location: "",
      hire_type: "campus",
      max_results: 50,
    }), ctx);

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      Category: ["2"],
      PageIndex: 0,
      PageSize: 50,
      DisplayFields: [
        "JobAdName", "Duty", "Require", "Category", "Kind", "LocId", "PostDate", "Salary", "Degree", "YearsOfWorking",
      ],
    });
    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(payload.Data.length);
    const positiveFloor = result.items.filter((item) => (item.jd ?? "").length >= 15 && Boolean(item.location));
    expect(positiveFloor.length).toBeGreaterThanOrEqual(10);
    const byId = new Map(result.items.map((item) => [item.source_job_id, item]));
    for (const row of payload.Data) {
      const id = String(row.JobAdId);
      const item = byId.get(`cnnc:${id}`);
      expect(item).toBeTruthy();
      const duty = String(row.Duty).trim();
      const require = String(row.Require).trim();
      expect(item!.jd).toContain(duty);
      expect(item!.jd).toContain(require);
      expect(item).toMatchObject({
        source: "beisen",
        source_job_id: `cnnc:${id}`,
        title: String(row.JobAdName),
        company: "中国核工业集团",
        location: (row.LocNames as string[]).join("、"),
        posted_at: String(row.PostDate).slice(0, 10),
        salary: String(row.Salary),
        employment_type: "校招",
        hire_type: "campus",
      });
    }
  });

  it("matches city/province segments cleanly without district false positives", () => {
    expect(cityMatches("江苏省·苏州市·吴中区", "苏州")).toBe(true);
    expect(cityMatches("江苏省·苏州市·吴中区", "苏州市")).toBe(true);
    expect(cityMatches("江苏省·苏州市·吴中区", "江苏")).toBe(true);
    expect(cityMatches("江苏省·苏州市·吴中区", "北京")).toBe(false);
    expect(cityMatches("江苏省·苏州市·吴中区", "吴中")).toBe(false);
    expect(cityMatches("江苏省·苏州市·吴中区", "吴中区")).toBe(false);
    expect(cityMatches("吴中区", "苏州")).toBe(false);
    expect(cityMatches("吴中区", "吴中")).toBe(false);
    expect(cityMatches("广东省·广州市/深圳市", "广州")).toBe(true);
    expect(cityMatches("广东省·广州市/深圳市", "深圳市")).toBe(true);
    expect(cityMatches("广东省·广州市/深圳市", "珠海")).toBe(false);
    expect(cityMatches("上海市", "上海")).toBe(true);
    expect(cityMatches("上海", "上海市")).toBe(true);
    expect(cityMatches("北京市", "上海")).toBe(false);
  });

  it("filters a 省·市·区 listing by its city segment", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => response({
        Code: 200,
        Count: 2,
        Data: [
          {
            JobAdId: 1,
            JobAdName: "算法工程师（苏州）",
            CategoryId: "2",
            Duty: "负责融合算法研究。",
            Require: "硕士及以上学历。",
            LocNames: ["江苏省·苏州市·吴中区"],
          },
          {
            JobAdId: 2,
            JobAdName: "算法工程师（广州）",
            CategoryId: "2",
            Duty: "负责融合算法研究。",
            Require: "硕士及以上学历。",
            LocNames: ["广东省·广州市"],
          },
        ],
      })) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["算法"], location: "苏州", max_results: 5 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items.map((item) => item.source_job_id)).toEqual(["haige:1"]);
    expect(result.items[0].location).toBe("江苏省·苏州市·吴中区");
  });

  it("retries a transient 429 with backoff and returns the job", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => {
        calls += 1;
        if (calls === 1) return response({}, 429);
        return response(fixture("page1.json"));
      }) as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); },
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["设计师"], max_results: 3 }), ctx);

    expect(calls).toBe(2);
    expect(sleeps).toEqual([RETRY_DELAYS_MS[0]]);
    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(2);
    expect(result.warnings?.join("")).not.toContain("失败");
  });

  it("retries 5xx responses with exponential backoff", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => {
        calls += 1;
        if (calls === 1) return response({}, 500);
        if (calls === 2) return response({}, 503);
        return response(fixture("page1.json"));
      }) as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); },
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["设计师"], max_results: 3 }), ctx);

    expect(calls).toBe(3);
    expect(sleeps).toEqual([RETRY_DELAYS_MS[0], RETRY_DELAYS_MS[1]]);
    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(2);
  });

  it("warns after retry exhaustion and keeps other healthy tenants", async () => {
    const sleeps: number[] = [];
    let badCalls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "bad", name: "坏租户" }, { slug: "haige", name: "海格通信" }],
      fetch: (async (url: string | URL | Request) => {
        if (String(url).includes("bad.zhiye.com")) {
          badCalls += 1;
          return response({}, 429);
        }
        return response(fixture("page1.json"));
      }) as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); },
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["设计师"], max_results: 2 }), ctx);

    expect(badCalls).toBe(3);
    expect(sleeps).toEqual([500, 1500]);
    expect(result.status).toBe("partial");
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((item) => item.company === "海格通信")).toBe(true);
    expect(result.warnings?.join("")).toContain("坏租户");
    expect(result.warnings?.join("")).toContain("429");
  });

  it("fails when the only tenant's 500 retries are exhausted", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "bad", name: "坏租户" }],
      fetch: (async () => {
        calls += 1;
        return response({}, 503);
      }) as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); },
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["设计师"], max_results: 2 }), ctx);

    expect(calls).toBe(3);
    expect(sleeps).toEqual([500, 1500]);
    expect(result.status).toBe("failed");
    expect(result.items).toHaveLength(0);
    expect(result.warnings?.join("")).toContain("坏租户");
    expect(result.warnings?.join("")).toContain("503");
  });

  it("does not retry 4xx responses or Beisen business errors", async () => {
    const sleeps400: number[] = [];
    let calls400 = 0;
    const adapter400 = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => {
        calls400 += 1;
        return response({}, 400);
      }) as typeof fetch,
      sleep: async (ms) => { sleeps400.push(ms); },
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    const result400 = await adapter400.fetch(input({ max_results: 1 }), ctx);
    expect(calls400).toBe(1);
    expect(sleeps400).toEqual([]);
    expect(result400.status).toBe("failed");
    expect(result400.warnings?.join("")).toContain("HTTP 400");

    const sleepsBiz: number[] = [];
    let callsBiz = 0;
    const adapterBiz = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => {
        callsBiz += 1;
        return response({ Code: 500, Message: "busy" });
      }) as typeof fetch,
      sleep: async (ms) => { sleepsBiz.push(ms); },
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    const resultBiz = await adapterBiz.fetch(input({ max_results: 1 }), ctx);
    expect(callsBiz).toBe(1);
    expect(sleepsBiz).toEqual([]);
    expect(resultBiz.status).toBe("failed");
    expect(resultBiz.warnings?.join("")).toContain("busy");
  });

  it("stops retrying when the run is aborted during backoff", async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    let calls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: (async () => {
        calls += 1;
        controller.abort();
        return response({}, 429);
      }) as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); },
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    await expect(adapter.fetch(input({ max_results: 1 }), { ...ctx, signal: controller.signal }))
      .rejects.toThrow("采集已取消");
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("collects fairly across four healthy tenants with round-robin quotas", async () => {
    const tenants = [
      { slug: "t1", name: "公司一" },
      { slug: "t2", name: "公司二" },
      { slug: "t3", name: "公司三" },
      { slug: "t4", name: "公司四" },
    ];
    const adapter = new BeisenAdapter({
      tenants,
      fetch: (async () => response({ Code: 200, Count: 20, Data: fixtureRows(20) })) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["算法"], max_results: 20 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(20);
    const counts = new Map<string, number>();
    for (const item of result.items) {
      counts.set(item.company, (counts.get(item.company) ?? 0) + 1);
    }
    expect(counts).toEqual(new Map([
      ["公司一", 5],
      ["公司二", 5],
      ["公司三", 5],
      ["公司四", 5],
    ]));
    expect(new Set(result.items.map((item) => item.source_job_id)).size).toBe(20);
  });

  it("redistributes leftover slots when a tenant has fewer rows", async () => {
    const available: Record<string, number> = { a: 3, b: 12, c: 12 };
    const adapter = new BeisenAdapter({
      tenants: [
        { slug: "a", name: "甲" },
        { slug: "b", name: "乙" },
        { slug: "c", name: "丙" },
      ],
      fetch: (async (url: string | URL | Request) => {
        const slug = slugFromUrl(url);
        const rows = fixtureRows(available[slug] ?? 0);
        return response({ Code: 200, Count: rows.length, Data: rows });
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["算法"], max_results: 12 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(12);
    const counts = new Map<string, number>();
    for (const item of result.items) {
      counts.set(item.company, (counts.get(item.company) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({ 甲: 3, 乙: 5, 丙: 4 });
  });

  it("warns explicitly when a tenant returns 0 matching rows", async () => {
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "empty", name: "空租户" }, { slug: "haige", name: "海格通信" }],
      fetch: (async (url: string | URL | Request) => {
        if (String(url).includes("empty.zhiye.com")) {
          return response({ Code: 200, Count: 0, Data: [] });
        }
        return response(fixture("page1.json"));
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["算法"], max_results: 3 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items.length).toBeGreaterThan(0);
    const warning = result.warnings?.join("") ?? "";
    expect(warning).toContain("空租户");
    expect(warning).toContain("返回 0 条匹配岗位");
  });

  it("calls a dynamic tenants provider on each fetch", async () => {
    const hosts: string[] = [];
    let current = [{ slug: "a", name: "甲公司" }];
    const adapter = new BeisenAdapter({
      tenants: () => current,
      fetch: (async (url: string | URL | Request) => {
        hosts.push(slugFromUrl(url));
        return response({ Code: 200, Count: 1, Data: fixtureRows(1) });
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    expect(adapter.ready()).toBe(true);
    const first = await adapter.fetch(input({ keywords: ["算法"], max_results: 1 }), ctx);
    expect(first.items[0].company).toBe("甲公司");

    current = [{ slug: "b", name: "乙公司" }];
    const second = await adapter.fetch(input({ keywords: ["算法"], max_results: 1 }), ctx);
    expect(second.items[0].company).toBe("乙公司");
    expect(hosts).toEqual(["a", "b"]);

    current = [];
    expect(adapter.ready()).toBe(false);
  });

  it("returns partial with preserved items and a resumable cursor at ctx.deadline_at", async () => {
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const adapter = new BeisenAdapter({
        tenants: [{ slug: "a", name: "甲公司" }, { slug: "b", name: "乙公司" }],
        fetch: (async (url: string | URL | Request) => {
          const slug = slugFromUrl(url);
          clock += 1_000;
          const rows = fixtureRows(1).map((row) => ({ ...row, JobAdName: `算法工程师${slug}` }));
          return response({ Code: 200, Count: 1, Data: rows });
        }) as typeof fetch,
        pageSize: 50,
        maxPagesPerTenant: 1,
        requestIntervalMs: 0,
      });

      const deadlineAt = clock + 500;
      const first = await adapter.fetch(input({ keywords: ["算法"], max_results: 2 }), {
        ...ctx,
        deadline_at: deadlineAt,
      });

      expect(first.status).toBe("partial");
      expect(first.items).toHaveLength(1);
      expect(first.items[0].company).toBe("甲公司");
      expect(first.cursor).toBeTruthy();
      expect(JSON.parse(first.cursor!)).toMatchObject({ tenant: "b", category: 2, page: 0 });
      expect(first.warnings?.join("")).toContain("超时");

      const second = await adapter.fetch(input({
        keywords: ["算法"],
        max_results: 2,
        cursor: first.cursor,
      }), ctx);
      expect(second.status).toBe("completed");
      expect(second.items.map((item) => item.company)).toEqual(["乙公司"]);
      expect(second.cursor).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("returns a page cursor when the deadline hits mid-tenant and resumes from it", async () => {
    let clock = 2_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      let calls = 0;
      const adapter = new BeisenAdapter({
        tenants: [{ slug: "a", name: "甲公司" }],
        fetch: (async () => {
          calls += 1;
          clock += 600;
          const id = calls;
          return response({
            Code: 200,
            Count: 3,
            Data: [{
              JobAdId: id,
              JobAdName: `算法工程师${id}`,
              CategoryId: "2",
              Duty: "负责算法研发与模型优化工作。",
              Require: "本科及以上学历，计算机相关专业。",
              LocNames: ["广州"],
            }],
          });
        }) as typeof fetch,
        pageSize: 1,
        maxPagesPerTenant: 3,
        requestIntervalMs: 0,
      });

      const first = await adapter.fetch(input({ keywords: ["算法"], max_results: 3 }), {
        ...ctx,
        deadline_at: 2_000_500,
      });
      expect(first.status).toBe("partial");
      expect(first.items.map((item) => item.source_job_id)).toEqual(["a:1"]);
      expect(JSON.parse(first.cursor!)).toMatchObject({ tenant: "a", category: 2, page: 1 });
      expect(first.warnings?.join("")).toContain("超时");

      const second = await adapter.fetch(input({
        keywords: ["算法"],
        max_results: 3,
        cursor: first.cursor,
      }), ctx);
      expect(second.status).toBe("completed");
      expect(second.items.map((item) => item.source_job_id)).toEqual(["a:2", "a:3"]);
      expect(second.cursor).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("returns an immediate resumable partial when the deadline has already passed", async () => {
    const fetchImpl = vi.fn(async () => response(fixture("page1.json")));
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "haige", name: "海格通信" }],
      fetch: fetchImpl as unknown as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: ["设计师"], max_results: 2 }), {
      ...ctx,
      deadline_at: Date.now() - 1_000,
    });

    expect(result.status).toBe("partial");
    expect(result.items).toHaveLength(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.cursor).toBeTruthy();
    expect(JSON.parse(result.cursor!)).toMatchObject({ tenant: "haige", category: 2, page: 0 });
    expect(result.warnings?.join("")).toContain("超时");
  });

  it("persists a 404 streak through ctx.tenant_health across adapter instances", async () => {
    const health = createHealthStore();
    let badCalls = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("bad.zhiye.com")) {
        badCalls += 1;
        return response({}, 404);
      }
      return response(fixture("page1.json"));
    }) as typeof fetch;
    const tenants = [{ slug: "bad", name: "坏租户" }, { slug: "haige", name: "海格通信" }];
    const options = {
      tenants,
      fetch: fetchImpl,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    };
    const firstAdapter = new BeisenAdapter(options);
    const runCtx: AcquisitionRunContext = {
      ...ctx,
      now: "2026-12-25T00:00:00.000Z",
      tenant_health: health,
    };

    for (let index = 0; index < 3; index += 1) {
      await firstAdapter.fetch(input({ keywords: ["设计师"], max_results: 1 }), runCtx);
    }
    expect(badCalls).toBe(3);
    const stored = health.records.get("beisen:bad");
    expect(stored).toBeTruthy();
    expect(stored).toMatchObject({
      key: "beisen:bad",
      failures: 3,
      last_error: expect.stringContaining("404"),
      updated_at: "2026-12-25T00:00:00.000Z",
    });
    expect(stored!.cooldown_until).toBe("2027-01-01T00:00:00.000Z");
    expect(health.records.get("beisen:haige")?.failures).toBe(0);
    expect(health.records.get("beisen:haige")?.cooldown_until).toBeNull();

    const secondAdapter = new BeisenAdapter(options);
    const fourth = await secondAdapter.fetch(input({ keywords: ["设计师"], max_results: 1 }), runCtx);
    expect(badCalls).toBe(3);
    expect(fourth.status).toBe("partial");
    expect(fourth.items.length).toBeGreaterThan(0);
    expect(fourth.items.every((item) => item.company === "海格通信")).toBe(true);
    expect(fourth.warnings?.join("")).toContain("已临时停用");
  });

  it("persists 200-HTML 404 pages as dead-tenant failures", async () => {
    const health = createHealthStore();
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "dead", name: "死租户" }],
      fetch: (async () => new Response("<html><title>Not Found</title></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    const runCtx: AcquisitionRunContext = {
      ...ctx,
      now: "2026-12-25T00:00:00.000Z",
      tenant_health: health,
    };

    for (let index = 0; index < 3; index += 1) {
      await adapter.fetch(input({ max_results: 1 }), runCtx);
    }

    expect(health.records.get("beisen:dead")).toMatchObject({
      key: "beisen:dead",
      failures: 3,
      cooldown_until: "2027-01-01T00:00:00.000Z",
    });
  });

  it("resumes a cooled-down tenant once cooldown expires and resets persisted health", async () => {
    const health = createHealthStore();
    health.records.set("beisen:bad", {
      key: "beisen:bad",
      failures: 3,
      cooldown_until: "2027-01-01T00:00:00.000Z",
      last_error: "HTTP 404",
      updated_at: "2026-12-25T00:00:00.000Z",
    });
    let runNow = "2026-12-31T23:59:59.000Z";
    let calls = 0;
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "bad", name: "死租户" }],
      fetch: (async () => {
        calls += 1;
        if (runNow < "2027-01-01T00:00:00.000Z") return response({}, 404);
        return response({ Code: 200, Count: 1, Data: fixtureRows(1) });
      }) as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const during = await adapter.fetch(input({ max_results: 1 }), {
      ...ctx,
      now: runNow,
      tenant_health: health,
    });
    expect(during.status).toBe("partial");
    expect(during.items).toHaveLength(0);
    expect(during.warnings?.join("")).toContain("已临时停用");
    expect(calls).toBe(0);

    runNow = "2027-01-01T00:00:01.000Z";
    const after = await adapter.fetch(input({ max_results: 1 }), {
      ...ctx,
      now: runNow,
      tenant_health: health,
    });
    expect(calls).toBe(1);
    expect(after.status).toBe("completed");
    expect(after.items).toHaveLength(1);
    expect(health.records.get("beisen:bad")).toMatchObject({
      key: "beisen:bad",
      failures: 0,
      cooldown_until: null,
      updated_at: "2027-01-01T00:00:01.000Z",
    });
  });

  it("uses an injected adapter clock for persisted cooldown expiry", async () => {
    const health = createHealthStore();
    health.records.set("beisen:bad", {
      key: "beisen:bad",
      failures: 3,
      cooldown_until: "2027-01-01T00:00:00.000Z",
      last_error: "HTTP 404",
      updated_at: "2026-12-25T00:00:00.000Z",
    });
    const adapter = new BeisenAdapter({
      tenants: [{ slug: "bad", name: "死租户" }],
      fetch: (async () => response({ Code: 200, Count: 1, Data: fixtureRows(1) })) as typeof fetch,
      now: () => new Date("2027-01-02T00:00:00.000Z"),
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 1 }), {
      ...ctx,
      now: "2026-12-05T10:00:00.000Z",
      tenant_health: health,
    });

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(1);
    expect(health.records.get("beisen:bad")).toMatchObject({
      failures: 0,
      cooldown_until: null,
      updated_at: "2027-01-02T00:00:00.000Z",
    });
  });
});
