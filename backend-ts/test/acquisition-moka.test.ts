import { createCipheriv } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { AcquisitionSourceRegistry, jobUrlKey, type AcquisitionRunContext, type AdapterFetchInput, type TenantHealth } from "@offeru/core";

import { MokaAdapter } from "../src/routes/companion/acquisition/adapters/moka";
import { loadMokaTenants } from "../src/routes/companion/acquisition/catalogs/moka";
import { createAcquisitionRuntime, envSourceEnabled } from "../src/routes/companion/acquisition";
import { SqliteCoreStore } from "../src/store";

const ctx: AcquisitionRunContext = { actor: "agent", now: "2026-12-06T10:00:00.000Z", today: "2026-12-06" };
const IV = Buffer.from("de7c21ed8d6f50fe", "utf8");
const KEY = "0dd380dfddd01404";

function input(overrides: Partial<AdapterFetchInput> = {}): AdapterFetchInput {
  return { keywords: ["算法"], location: "", max_results: 5, hire_type: "any", ...overrides };
}

function encrypt(plain: unknown): { data: string; necromancer: string } {
  const cipher = createCipheriv("aes-128-cbc", Buffer.from(KEY, "utf8"), IV);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plain), "utf8")), cipher.final()]);
  return { data: ciphertext.toString("base64"), necromancer: KEY };
}

function envelope(plain: unknown): Response {
  return new Response(JSON.stringify(encrypt(plain)), { status: 200, headers: { "content-type": "application/json" } });
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function job(id: string, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    commitment: "全职",
    department: { name: "AI 院" },
    locations: [{ cityName: "拱墅区", provinceName: "浙江" }],
    jobDescription: "职位描述",
    createdAt: "2026-06-25T14:23:06",
    ...extra,
  };
}

describe("MokaAdapter", () => {
  it("decrypts and maps the encrypted list payload", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return envelope({
        code: 0,
        success: true,
        data: {
          jobStats: { total: 1 },
          jobs: [job("abc", "算法工程师", { jobDescription: "<p>负责模型训练</p>" })],
        },
      });
    });
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input(), ctx);

    expect(result.status).toBe("completed");
    expect(result.items[0]).toMatchObject({
      source: "moka",
      source_job_id: "high-flyer:140576:abc",
      title: "算法工程师",
      company: "DeepSeek",
      location: "杭州",
      jd: "负责模型训练",
      posted_at: "2026-06-25",
      employment_type: "全职",
      hire_type: "experienced",
      url: "https://app.mokahr.com/social-recruitment/high-flyer/140576#/job/abc",
    });
    expect(bodies[0]).toMatchObject({ orgId: "high-flyer", siteId: "140576", keyword: "算法", limit: 50, offset: 0, site: "social" });
  });

  it("paginates and sends offsets", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const pages = [
      { code: 0, success: true, data: { jobStats: { total: 3 }, jobs: [job("1", "算法工程师"), job("2", "算法专家")] } },
      { code: 0, success: true, data: { jobStats: { total: 3 }, jobs: [job("3", "算法实习生", { commitment: "实习" })] } },
    ];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return envelope(pages.shift());
    });
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 2,
      maxPagesPerTenant: 2,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ max_results: 3 }), ctx);

    expect(result.items).toHaveLength(3);
    expect(result.items[2].hire_type).toBe("intern");
    expect(bodies[1].offset).toBe(2);
  });

  it("filters by city and skips cityless rows", async () => {
    const fetchImpl = vi.fn(async () => envelope({
      code: 0,
      success: true,
      data: {
        jobStats: { total: 2 },
        jobs: [
          job("1", "算法工程师", { locations: [{ cityName: "上海", provinceName: "上海" }] }),
          job("2", "算法专家", { locations: [] }),
        ],
      },
    }));
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ location: "上海市", max_results: 5 }), ctx);

    expect(result.items.map((item) => item.source_job_id)).toEqual(["high-flyer:140576:1"]);
    expect(result.warnings?.join("")).toContain("已跳过 1 条");
  });

  it("maps live district/province pairs to canonical cities", async () => {
    const fetchImpl = vi.fn(async () => envelope({
      code: 0,
      success: true,
      data: {
        jobStats: { total: 3 },
        jobs: [
          job("hz", "算法工程师", { locations: [{ cityName: "拱墅区", provinceName: "浙江" }] }),
          job("sz", "算法专家", { locations: [{ cityName: "南山区", provinceName: "广东" }] }),
          job("bj", "算法研究员", { locations: [{ cityName: "海淀区", provinceName: "北京市" }] }),
        ],
      },
    }));
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    for (const [city, id] of [["杭州", "hz"], ["深圳", "sz"], ["北京", "bj"]] as const) {
      const result = await adapter.fetch(input({ location: city, max_results: 5 }), ctx);
      expect(result.items.map((item) => item.source_job_id)).toEqual([`high-flyer:140576:${id}`]);
      expect(result.items[0].location).toBe(city);
    }
  });

  it("enriches empty list JD from the detail endpoint", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      if (String(url).endsWith("/website/job")) {
        return envelope({ code: 0, success: true, data: { job: job("abc", "算法工程师", { jobDescription: "<p>详情 JD</p>" }) } });
      }
      return envelope({ code: 0, success: true, data: { jobStats: { total: 1 }, jobs: [job("abc", "算法工程师", { jobDescription: "" })] } });
    });
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 1,
    });

    const result = await adapter.fetch(input(), ctx);

    expect(result.items[0].jd).toBe("详情 JD");
    expect(bodies.some((body) => body.jobId === "abc")).toBe(true);
  });

  it("reports tenant failures as partial", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.orgId === "bad") return response({ code: 703002, msg: "未找到对应的官网", success: false });
      return envelope({ code: 0, success: true, data: { jobStats: { total: 1 }, jobs: [job("1", "算法工程师")] } });
    });
    const adapter = new MokaAdapter({
      tenants: [
        { org: "bad", siteId: "1", name: "坏租户", site: "social" },
        { org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" },
      ],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ max_results: 1 }), ctx);

    expect(result.status).toBe("partial");
    expect(result.items).toHaveLength(1);
    expect(result.warnings?.join("")).toContain("坏租户");
  });

  it("falls back to plaintext envelopes for endpoints that return them", async () => {
    const fetchImpl = vi.fn(async () => response({ code: 0, data: { jobStats: { total: 1 }, jobs: [job("1", "算法工程师")] } }));
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ max_results: 1 }), ctx);
    expect(result.items).toHaveLength(1);
  });

  it("filters by hire_type", async () => {
    const fetchImpl = vi.fn(async () => envelope({
      code: 0,
      success: true,
      data: {
        jobStats: { total: 2 },
        jobs: [
          job("full", "算法工程师", { commitment: "全职" }),
          job("intern", "算法实习生", { commitment: "实习" }),
        ],
      },
    }));
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ hire_type: "intern", max_results: 5 }), ctx);
    expect(result.items.map((item) => item.title)).toEqual(["算法实习生"]);
  });

  it("retries a 429 once and then succeeds", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return response({ error: "rate limited" }, 429);
      return envelope({ code: 0, success: true, data: { jobStats: { total: 1 }, jobs: [job("1", "算法工程师")] } });
    });
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ max_results: 1 }), ctx);
    expect(calls).toBe(2);
    expect(result.items).toHaveLength(1);
  });

  it("reports ready=false for an empty catalog and honors the env switch", () => {
    const registry = new AcquisitionSourceRegistry().register(new MokaAdapter({ tenants: [] }));
    expect(registry.list().find((source) => source.id === "moka")?.ready).toBe(false);
    expect(envSourceEnabled("moka", { OFFERU_ENABLE_MOKA: "false" })).toBe(false);
    expect(envSourceEnabled("moka", {})).toBe(true);
  });

  it("is registered as a ready source", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = createAcquisitionRuntime({ store, db: store.db, fetcher: null, sourceEnabled: () => true, consent: () => true });
    expect(runtime.sources().find((source) => source.id === "moka")).toMatchObject({
      label: "Moka",
      ready: true,
      enabled: true,
      requires_login: false,
    });
    store.close();
  });

  it("parses env overrides and invalid lists", () => {
    expect(loadMokaTenants("high-flyer:140576:DeepSeek, moonshot:148506:月之暗面:campus")).toEqual([
      { org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" },
      { org: "moonshot", siteId: "148506", name: "月之暗面", site: "campus" },
    ]);
    expect(loadMokaTenants("bad:not-a-number:X")).toEqual([]);
    expect(loadMokaTenants(" ")).toHaveLength(5);
    expect(loadMokaTenants(" ").some((tenant) => tenant.site === "campus")).toBe(true);
  });

  it("resolves dynamic tenant providers per fetch and keeps ready() safe", async () => {
    let tenants = [{ org: "alpha", siteId: "1", name: "Alpha", site: "social" as const }];
    const fetchImpl = vi.fn(async () => envelope({
      code: 0,
      success: true,
      data: { jobStats: { total: 1 }, jobs: [job("1", "算法工程师")] },
    }));
    const adapter = new MokaAdapter({
      tenants: () => tenants,
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });
    expect(adapter.ready()).toBe(true);
    expect((await adapter.fetch(input({ max_results: 5 }), ctx)).items.map((item) => item.company)).toEqual(["Alpha"]);

    tenants = [{ org: "beta", siteId: "2", name: "Beta", site: "social" }];
    expect((await adapter.fetch(input({ max_results: 5 }), ctx)).items.map((item) => item.company)).toEqual(["Beta"]);
    tenants = [];
    expect(adapter.ready()).toBe(false);
    const throwing = new MokaAdapter({
      tenants: () => { throw new Error("catalog down"); },
      fetch: fetchImpl as typeof fetch,
    });
    expect(throwing.ready()).toBe(false);
  });

  it("round-robins quotas across five healthy tenants", async () => {
    const tenants = Array.from({ length: 5 }, (_, index) => ({
      org: `org${index}`,
      siteId: String(index + 1),
      name: `Company${index}`,
      site: "social" as const,
    }));
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const org = String(body.orgId);
      return envelope({
        code: 0,
        success: true,
        data: {
          jobStats: { total: 3 },
          jobs: [1, 2, 3].map((n) => job(`${org}-${n}`, `算法工程师${n}`)),
        },
      });
    });
    const adapter = new MokaAdapter({
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ max_results: 7 }), ctx);
    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(7);
    const counts = new Map<string, number>();
    for (const item of result.items) counts.set(item.company, (counts.get(item.company) ?? 0) + 1);
    expect(counts.size).toBe(5);
    for (const tenant of tenants) expect(counts.get(tenant.name) ?? 0).toBeGreaterThanOrEqual(1);
    expect(counts.get("Company0")).toBe(2);
    expect(counts.get("Company1")).toBe(2);
    expect(counts.get("Company4")).toBe(1);
  });

  it("warns when a tenant returns 0 rows", async () => {
    const tenants = [
      { org: "empty", siteId: "1", name: "EmptyCo", site: "social" as const },
      { org: "ok", siteId: "2", name: "GoodCo", site: "social" as const },
    ];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.orgId === "empty") {
        return envelope({ code: 0, success: true, data: { jobStats: { total: 0 }, jobs: [] } });
      }
      return envelope({ code: 0, success: true, data: { jobStats: { total: 1 }, jobs: [job("1", "算法工程师")] } });
    });
    const adapter = new MokaAdapter({
      tenants,
      fetch: fetchImpl as typeof fetch,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const result = await adapter.fetch(input({ max_results: 5 }), ctx);
    expect(result.items.map((item) => item.company)).toEqual(["GoodCo"]);
    expect(result.warnings?.join("\n")).toContain("EmptyCo（empty/1）返回 0 条岗位");
  });

  it("prefilters known_keys before any detail fetch", async () => {
    const knownUrl = "https://app.mokahr.com/social-recruitment/high-flyer/140576#/job/known";
    for (const knownKey of [jobUrlKey(knownUrl), "moka:high-flyer:140576:known", "high-flyer:140576:known"]) {
      const detailCalls: string[] = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (String(url).endsWith("/website/job")) {
          detailCalls.push(String(body.jobId));
          return envelope({ code: 0, success: true, data: { job: job("known", "算法工程师", { jobDescription: "足够长的详情职位描述内容" }) } });
        }
        return envelope({
          code: 0,
          success: true,
          data: { jobStats: { total: 1 }, jobs: [job("known", "算法工程师", { jobDescription: "" })] },
        });
      });
      const adapter = new MokaAdapter({
        tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
        fetch: fetchImpl as typeof fetch,
        sleep: async () => undefined,
        pageSize: 50,
        maxPagesPerTenant: 1,
        requestIntervalMs: 0,
      });
      const result = await adapter.fetch(input({ max_results: 5 }), { ...ctx, known_keys: new Set([knownKey]) });
      expect(detailCalls).toHaveLength(0);
      expect(result.items).toHaveLength(0);
    }

    const detailCalls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (String(url).endsWith("/website/job")) {
        detailCalls.push(String(body.jobId));
        return envelope({
          code: 0,
          success: true,
          data: { job: job("fresh", "算法专家", { jobDescription: "岗位职责：负责算法模型训练与推理优化，要求熟悉 Python。" }) },
        });
      }
      return envelope({
        code: 0,
        success: true,
        data: {
          jobStats: { total: 2 },
          jobs: [
            job("known", "算法工程师", { jobDescription: "" }),
            job("fresh", "算法专家", { jobDescription: "" }),
          ],
        },
      });
    });
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    const result = await adapter.fetch(input({ max_results: 5 }), { ...ctx, known_keys: new Set([jobUrlKey(knownUrl)]) });
    expect(detailCalls).toEqual(["fresh"]);
    expect(result.items.map((item) => item.source_job_id)).toEqual(["high-flyer:140576:fresh"]);
    expect((result.items[0].jd ?? "").trim().length).toBeGreaterThanOrEqual(15);
  });

  it("fetches full JDs by default without the old global cap and drops empty failures", async () => {
    const detailCalls: string[] = [];
    const listJobs = Array.from({ length: 8 }, (_, index) => job(`j${index}`, `算法工程师${index}`, { jobDescription: "" }));
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (String(url).endsWith("/website/job")) {
        const jobId = String(body.jobId);
        detailCalls.push(jobId);
        return envelope({
          code: 0,
          success: true,
          data: {
            job: job(jobId, `算法工程师${jobId}`, {
              jobDescription: `岗位职责：${jobId} 负责算法模型训练、评估与推理优化，要求熟悉 Python 和机器学习。`,
            }),
          },
        });
      }
      return envelope({ code: 0, success: true, data: { jobStats: { total: listJobs.length }, jobs: listJobs } });
    });
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 8 }), ctx);
    expect(detailCalls).toHaveLength(8);
    expect(result.items).toHaveLength(8);
    const withFullJd = result.items.filter((item) => (item.jd ?? "").trim().length >= 15);
    expect(withFullJd.length / result.items.length).toBeGreaterThanOrEqual(0.8);
    expect(result.items.filter((item) => (item.jd ?? "").trim().length === 0)).toHaveLength(0);
  });

  it("drops candidates whose required detail fetch fails", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (String(url).endsWith("/website/job")) {
        if (body.jobId === "bad") return response({ error: "not found" }, 404);
        return envelope({
          code: 0,
          success: true,
          data: { job: job("good", "算法专家", { jobDescription: "岗位职责：负责推荐算法与模型训练，要求熟悉深度学习。" }) },
        });
      }
      return envelope({
        code: 0,
        success: true,
        data: {
          jobStats: { total: 2 },
          jobs: [
            job("bad", "算法工程师", { jobDescription: "" }),
            job("good", "算法专家", { jobDescription: "" }),
          ],
        },
      });
    });
    const adapter = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 5 }), ctx);
    expect(result.items.map((item) => item.source_job_id)).toEqual(["high-flyer:140576:good"]);
    expect((result.items[0].jd ?? "").trim().length).toBeGreaterThanOrEqual(15);
    expect(result.warnings?.join("\n")).toContain("详情补全失败 1 条");
  });

  it("isolates tenant 429 cooldown and skips only that tenant on the next run", async () => {
    const map = new Map<string, TenantHealth>();
    const tenantHealth = {
      get: async (key: string) => map.get(key) ?? null,
      put: async (health: TenantHealth) => { map.set(health.key, health); },
    };
    const tenants = [
      { org: "bad", siteId: "1", name: "Bad", site: "social" as const },
      { org: "good", siteId: "2", name: "Good", site: "social" as const },
    ];
    let badCalls = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.orgId === "bad") {
        badCalls += 1;
        return response({ error: "rate limited" }, 429);
      }
      return envelope({ code: 0, success: true, data: { jobStats: { total: 1 }, jobs: [job("1", "算法工程师")] } });
    });
    const adapter = new MokaAdapter({
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });
    const liveCtx: AcquisitionRunContext = { ...ctx, tenant_health: tenantHealth };

    const first = await adapter.fetch(input({ max_results: 3 }), liveCtx);
    expect(first.items.map((item) => item.company)).toEqual(["Good"]);
    expect(first.warnings?.join("\n")).toContain("Bad");
    expect(first.warnings?.join("\n")).toContain("429");
    const health = map.get("moka:bad/1");
    expect(health?.failures).toBe(1);
    expect(Date.parse(health?.cooldown_until ?? "")).toBeGreaterThan(Date.now());
    expect(map.get("moka:good/2")).toBeUndefined();
    const badCallsAfterFirst = badCalls;

    const second = await adapter.fetch(input({ max_results: 3 }), liveCtx);
    expect(second.items.map((item) => item.company)).toEqual(["Good"]);
    expect(badCalls).toBe(badCallsAfterFirst);
    expect(second.warnings?.join("\n")).toContain("冷却");
  });

  it("isolates detail 429 to the affected tenant", async () => {
    const map = new Map<string, TenantHealth>();
    const tenantHealth = {
      get: async (key: string) => map.get(key) ?? null,
      put: async (health: TenantHealth) => { map.set(health.key, health); },
    };
    const tenants = [
      { org: "bad", siteId: "1", name: "Bad", site: "social" as const },
      { org: "good", siteId: "2", name: "Good", site: "social" as const },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (String(url).endsWith("/website/job")) {
        if (body.orgId === "bad") return response({ error: "rate limited" }, 429);
        return envelope({
          code: 0,
          success: true,
          data: { job: job("good1", "算法工程师", { jobDescription: "岗位职责：负责算法模型训练与评估，要求熟悉 Python。" }) },
        });
      }
      const id = body.orgId === "bad" ? "bad1" : "good1";
      return envelope({
        code: 0,
        success: true,
        data: { jobStats: { total: 1 }, jobs: [job(id, "算法工程师", { jobDescription: "" })] },
      });
    });
    const adapter = new MokaAdapter({
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 3 }), { ...ctx, tenant_health: tenantHealth });
    expect(result.items.map((item) => item.company)).toEqual(["Good"]);
    expect(map.get("moka:bad/1")?.cooldown_until).toBeTruthy();
    expect(map.get("moka:good/2")).toBeUndefined();
  });

  it("returns partial results with a resumable cursor at deadline and handles all-done resume", async () => {
    const singleCtx: AcquisitionRunContext = { ...ctx };
    let singleMutated = false;
    const singleFetch = vi.fn(async () => {
      const result = envelope({
        code: 0,
        success: true,
        data: { jobStats: { total: 1 }, jobs: [job("only", "算法工程师")] },
      });
      if (!singleMutated) {
        singleMutated = true;
        singleCtx.deadline_at = Date.now() - 1;
      }
      return result;
    });
    const single = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: singleFetch as unknown as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });
    const allDonePartial = await single.fetch(input({ max_results: 5 }), singleCtx);
    expect(allDonePartial.status).toBe("partial");
    expect(allDonePartial.items.map((item) => item.source_job_id)).toEqual(["high-flyer:140576:only"]);
    const allDoneCursor = JSON.parse(allDonePartial.cursor ?? "{}") as { tenants?: Array<{ done?: boolean }> };
    expect(allDoneCursor.tenants?.[0]?.done).toBe(true);
    const allDoneResumed = await single.fetch(input({ max_results: 5, cursor: allDonePartial.cursor }), ctx);
    expect(allDoneResumed.status).toBe("completed");
    expect(allDoneResumed.items).toEqual([]);
    expect(allDoneResumed.cursor).toBeNull();

    const liveCtx: AcquisitionRunContext = { ...ctx };
    const listJobs = [1, 2, 3].map((n) => job(`j${n}`, `算法工程师${n}`));
    let mutated = false;
    const makeFetch = (onFirst?: () => void) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      const result = envelope({
        code: 0,
        success: true,
        data: { jobStats: { total: listJobs.length }, jobs: listJobs },
      });
      onFirst?.();
      return result;
    });
    const first = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: makeFetch(() => {
        if (mutated) return;
        mutated = true;
        liveCtx.deadline_at = Date.now() - 1;
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });

    const partial = await first.fetch(input({ max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["high-flyer:140576:j1"]);
    expect(partial.cursor).toBeTruthy();
    const parsedCursor = JSON.parse(partial.cursor ?? "{}") as { tenants?: Array<{ keyword?: number; page?: number; row?: number }> };
    expect(parsedCursor.tenants?.[0]).toMatchObject({ keyword: 0, page: 0, row: 1 });
    expect(partial.warnings?.join("")).toMatch(/超时|时间上限/);

    const second = new MokaAdapter({
      tenants: [{ org: "high-flyer", siteId: "140576", name: "DeepSeek", site: "social" }],
      fetch: makeFetch() as unknown as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
      maxDetails: 0,
    });
    const resumed = await second.fetch(input({ max_results: 10, cursor: partial.cursor }), ctx);
    expect(resumed.items.map((item) => item.source_job_id)).toEqual(["high-flyer:140576:j2", "high-flyer:140576:j3"]);
  });

});
