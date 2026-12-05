import { createCipheriv } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { AcquisitionSourceRegistry, type AcquisitionRunContext, type AdapterFetchInput } from "@offeru/core";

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
});
