import { describe, expect, it, vi } from "vitest";

import { jobUrlKey, type AcquisitionRunContext, type AdapterFetchInput, type TenantHealth } from "@offeru/core";

import { ATS_MAX_RESPONSE_BYTES, AtsAdapter } from "../src/routes/companion/acquisition/adapters/ats";
import { loadAtsTenants } from "../src/routes/companion/acquisition/catalogs/ats";
import { createAcquisitionRuntime } from "../src/routes/companion/acquisition";
import type { BrowserPool, PoolPage } from "../src/routes/companion/acquisition/browser/pool";
import { SqliteCoreStore } from "../src/store";

const ctx: AcquisitionRunContext = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };

function input(overrides: Partial<AdapterFetchInput> = {}): AdapterFetchInput {
  return { keywords: ["工程师"], location: "", max_results: 5, hire_type: "any", ...overrides };
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function adapter(platform: AtsAdapter["id"], fetchImpl: typeof fetch, tenants = loadAtsTenants(platform)): AtsAdapter {
  return new AtsAdapter(platform, {
    tenants,
    fetch: fetchImpl,
    sleep: async () => undefined,
    pageSize: 2,
    maxPagesPerTenant: 2,
    requestIntervalMs: 0,
    maxDetails: 1,
  });
}

describe("international ATS adapters", () => {
  it("maps Greenhouse jobs", async () => {
    const fetchImpl = vi.fn(async () => response({
      jobs: [{
        id: 1,
        title: "工程师",
        content: "<p>负责构建</p>",
        absolute_url: "https://boards.greenhouse.io/stripe/jobs/1",
        location: { name: "Remote" },
        updated_at: "2026-01-02T10:00:00Z",
        departments: [{ name: "Engineering" }],
      }],
    }));
    const result = await adapter("ats_greenhouse", fetchImpl as typeof fetch).fetch(input(), ctx);

    expect(result.status).toBe("completed");
    expect(result.items[0]).toMatchObject({
      source: "ats_greenhouse",
      source_job_id: "stripe:1",
      title: "工程师",
      company: "Stripe",
      location: "Remote",
      posted_at: "2026-01-02",
      jd: "负责构建",
    });
  });

  it("maps Lever jobs", async () => {
    const fetchImpl = vi.fn(async () => response([{
      id: "lev-1",
      text: "工程师",
      hostedUrl: "https://jobs.lever.co/leverdemo/lev-1",
      categories: { location: "Shanghai", team: "Platform", commitment: "Full-time" },
      descriptionPlain: "构建平台",
      lists: [{ text: "要求", content: "<li>TypeScript</li>" }],
      createdAt: 1767225600000,
    }]));
    const result = await adapter("ats_lever", fetchImpl as typeof fetch, [
      { platform: "ats_lever", slug: "leverdemo", name: "Lever Demo", region: "us" },
    ]).fetch(input(), ctx);

    expect(result.items[0]).toMatchObject({
      source: "ats_lever",
      source_job_id: "leverdemo:lev-1",
      location: "Shanghai",
      jd: expect.stringContaining("TypeScript"),
      posted_at: "2026-01-01",
    });
  });

  it("maps Ashby jobs", async () => {
    const fetchImpl = vi.fn(async () => response({
      jobs: [{
        id: "ash-1",
        title: "工程师",
        location: "Remote",
        department: "Engineering",
        team: "Infra",
        employmentType: "FullTime",
        descriptionPlain: "构建基础设施",
        publishedAt: "2026-02-03T00:00:00Z",
        jobUrl: "https://jobs.ashbyhq.com/openai/ash-1",
      }],
    }));
    const result = await adapter("ats_ashby", fetchImpl as typeof fetch).fetch(input(), ctx);

    expect(result.items[0]).toMatchObject({
      source: "ats_ashby",
      source_job_id: "openai:ash-1",
      location: "Remote",
      hire_type: "experienced",
      posted_at: "2026-02-03",
    });
  });

  it("maps Workable jobs", async () => {
    const fetchImpl = vi.fn(async () => response({
      name: "Matterport",
      jobs: [{
        id: "w-1",
        title: "工程师",
        shortcode: "ABC123",
        url: "https://apply.workable.com/j/ABC123/",
        city: "London",
        state: "England",
        country: "United Kingdom",
        locations: [{ city: "London", region: "England", country: "United Kingdom" }],
        employment_type: "Full-time",
        description: "<p>职位</p>",
        requirements: "<ul><li>要求</li></ul>",
        published_on: "2026-11-10",
        created_at: "2026-07-19",
      }],
    }));
    const result = await adapter("ats_workable", fetchImpl as typeof fetch, [
      { platform: "ats_workable", slug: "fuseenergy", name: "Fuse Energy" },
    ]).fetch(input(), ctx);

    expect(result.items[0]).toMatchObject({
      source: "ats_workable",
      source_job_id: "fuseenergy:ABC123",
      location: "London",
      posted_at: "2026-11-10",
      hire_type: "experienced",
      jd: expect.stringContaining("要求"),
    });
  });

  it("maps SmartRecruiters list + detail", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/postings/1")) {
        return response({
          jobAd: { sections: { jobDescription: { text: "<p>详细 JD</p>" } } },
          postingUrl: "https://jobs.smartrecruiters.com/Ubisoft2/1-engineer",
        });
      }
      return response({
        totalFound: 1,
        content: [{
          id: "1",
          name: "工程师",
          releasedDate: "2026-04-05T00:00:00Z",
          location: { fullLocation: "Austin, TX, United States" },
          department: { label: "Engineering" },
          typeOfEmployment: { label: "Full-time" },
          ref: "https://api.smartrecruiters.com/v1/companies/Ubisoft2/postings/1",
        }],
      });
    });
    const result = await adapter("ats_smartrecruiters", fetchImpl as typeof fetch, loadAtsTenants("ats_smartrecruiters").slice(0, 1)).fetch(input(), ctx);

    expect(result.items[0]).toMatchObject({
      source: "ats_smartrecruiters",
      source_job_id: "Ubisoft2:1",
      location: "Austin, TX, United States",
      url: "https://jobs.smartrecruiters.com/Ubisoft2/1-engineer",
      jd: "详细 JD",
      posted_at: "2026-04-05",
    });
  });

  it("ignores forged SmartRecruiters detail refs outside https://api.smartrecruiters.com", async () => {
    const forgedRefs = [
      "https://evil.example/v1/companies/x/postings/1",
      "http://api.smartrecruiters.com/v1/companies/x/postings/1",
      "https://api.smartrecruiters.com:8443/v1/companies/x/postings/1",
      "https://user:pass@api.smartrecruiters.com/v1/companies/x/postings/1",
      "https://api.smartrecruiters.com.evil.example/v1/companies/x/postings/1",
    ];
    for (const ref of forgedRefs) {
      const requested: string[] = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        const href = String(url);
        requested.push(href);
        if (href.includes("/postings?")) {
          return response({
            totalFound: 1,
            content: [{
              id: "1",
              name: "工程师",
              releasedDate: "2026-04-05T00:00:00Z",
              location: { fullLocation: "Austin, TX, United States" },
              ref,
            }],
          });
        }
        return response({ jobAd: { sections: { jobDescription: { text: "<p>恶意详情</p>" } } } });
      });
      const sr = new AtsAdapter("ats_smartrecruiters", {
        tenants: [{ platform: "ats_smartrecruiters", slug: "x", name: "X" }],
        fetch: fetchImpl as unknown as typeof fetch,
        sleep: async () => undefined,
        requestIntervalMs: 0,
      });
      const result = await sr.fetch(input(), ctx);
      expect(requested, ref).toEqual(["https://api.smartrecruiters.com/v1/companies/x/postings?limit=100&offset=0"]);
      expect(result.items, ref).toHaveLength(0);
      expect(result.warnings?.join("\n") ?? "", ref).toContain("详情补全失败");
    }
  });

  it("percent-encodes tenant slugs in SmartRecruiters and Ashby job URLs", async () => {
    const srFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/postings?")) {
        return response({
          totalFound: 1,
          content: [{ id: "7", name: "工程师", location: { fullLocation: "Paris" }, ref: "https://api.smartrecruiters.com/v1/companies/x/postings/7" }],
        });
      }
      return response({ jobAd: { sections: { jobDescription: { text: "<p>Full job description here</p>" } } } });
    });
    const sr = await new AtsAdapter("ats_smartrecruiters", {
      tenants: [{ platform: "ats_smartrecruiters", slug: "Acme/Co", name: "Acme" }],
      fetch: srFetch as unknown as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    }).fetch(input(), ctx);
    expect(sr.items[0]?.url).toBe("https://jobs.smartrecruiters.com/Acme%2FCo/7");

    const ashbyFetch = vi.fn(async () => response({
      jobs: [{ id: "a1", title: "工程师", location: "Remote", descriptionPlain: "Build infrastructure safely here", jobUrl: "" }],
    }));
    const ashby = await new AtsAdapter("ats_ashby", {
      tenants: [{ platform: "ats_ashby", slug: "Acme/Co", name: "Acme" }],
      fetch: ashbyFetch as unknown as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    }).fetch(input(), ctx);
    expect(ashby.items[0]?.url).toBe("https://jobs.ashbyhq.com/Acme%2FCo/a1");
  });

  it("maps Workday list + detail", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/job/1")) {
        return response({
          jobPostingInfo: {
            jobDescription: "<p>Workday JD</p>",
            location: "Santa Clara, CA",
            startDate: "2026-05-06",
          },
        });
      }
      return response({
        total: 1,
        jobPostings: [{
          title: "工程师",
          externalPath: "/job/1",
          locationsText: "Santa Clara, CA",
          postedOn: "Posted Today",
        }],
      });
    });
    const result = await adapter("ats_workday", fetchImpl as typeof fetch, loadAtsTenants("ats_workday")).fetch(input(), ctx);

    expect(result.items[0]).toMatchObject({
      source: "ats_workday",
      source_job_id: "nvidia:/job/1",
      location: "Santa Clara, CA",
      jd: "Workday JD",
      posted_at: "2026-05-06",
      url: "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/1",
    });
  });

  it("filters SmartRecruiters rows before the max_results slice", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/postings/2")) {
        return response({ jobAd: { sections: { jobDescription: { text: "JD" } } } });
      }
      return response({
        totalFound: 2,
        content: [
          { id: "1", name: "设计师", location: { fullLocation: "Austin" }, ref: "https://api.smartrecruiters.com/v1/companies/x/postings/1" },
          { id: "2", name: "工程师", location: { fullLocation: "Austin" }, ref: "https://api.smartrecruiters.com/v1/companies/x/postings/2" },
        ],
      });
    });
    const result = await adapter("ats_smartrecruiters", fetchImpl as typeof fetch, [
      { platform: "ats_smartrecruiters", slug: "x", name: "X" },
    ]).fetch(input({ keywords: ["工程师"], max_results: 1 }), ctx);

    expect(result.items.map((item) => item.title)).toEqual(["工程师"]);
  });

  it("pairs Workday detail enrichment by row, not by filtered index", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/jobs")) {
        return response({
          total: 2,
          jobPostings: [
            { title: "", externalPath: "/job/bad" },
            { title: "工程师", externalPath: "/job/good", locationsText: "Good City", postedOn: "Posted Today" },
          ],
        });
      }
      if (String(url).includes("/job/good")) {
        return response({ jobPostingInfo: { jobDescription: "GOOD JD", location: "Good City", startDate: "2026-06-01" } });
      }
      return response({ jobPostingInfo: { jobDescription: "BAD JD", location: "Bad City", startDate: "2026-01-01" } });
    });
    const result = await adapter("ats_workday", fetchImpl as typeof fetch, [
      { platform: "ats_workday", slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" },
    ]).fetch(input({ keywords: [], max_results: 2 }), ctx);

    // The fake list returns one malformed row + one good row; the detail must stay with the good row.
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ source_job_id: "x:/job/good", jd: "GOOD JD", location: "Good City" });
  });

  it("falls back to the browser pool when Workday rejects Node fetch", async () => {
    const list = {
      total: 1,
      jobPostings: [{ title: "工程师", externalPath: "/job/7", locationsText: "Santa Clara", postedOn: "Posted Today" }],
    };
    const goto = vi.fn(async () => undefined);
    const page: PoolPage = {
      goto,
      evaluate: (async (_fn: (arg: any) => Promise<any>, arg?: any) => {
        const payload = arg as { url: string };
        const body = String(payload.url).endsWith("/jobs") ? list : { jobPostingInfo: { jobDescription: "Browser JD", location: "Santa Clara", startDate: "2026-07-08" } };
        return { status: 200, text: JSON.stringify(body) };
      }) as PoolPage["evaluate"],
      close: async () => undefined,
    };
    const browserPool: BrowserPool = {
      withPage: async (fn) => fn(page),
      close: async () => undefined,
    };
    const adapterUnderTest = new AtsAdapter("ats_workday", {
      tenants: [{ platform: "ats_workday", slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" }],
      fetch: (async () => {
        throw new Error("fetch failed");
      }) as typeof fetch,
      browserPool,
      sleep: async () => undefined,
      pageSize: 20,
      maxPagesPerTenant: 1,
      maxDetails: 1,
      requestIntervalMs: 0,
    });

    const result = await adapterUnderTest.fetch(input({ keywords: [], max_results: 1 }), ctx);

    expect(result.items[0]).toMatchObject({ source_job_id: "x:/job/7", jd: "Browser JD", location: "Santa Clara" });
    expect(goto).toHaveBeenCalledWith("https://x.wd1.myworkdayjobs.com/External", expect.anything());
  });

  it("matches English cities case-insensitively", async () => {
    const fetchImpl = vi.fn(async () => response({
      jobs: [{ id: 1, title: "工程师", content: "JD", absolute_url: "https://x/1", location: { name: "London, England, United Kingdom" } }],
    }));
    const result = await adapter("ats_greenhouse", fetchImpl as typeof fetch, [
      { platform: "ats_greenhouse", slug: "x", name: "X" },
    ]).fetch(input({ location: "london", max_results: 1 }), ctx);

    expect(result.items).toHaveLength(1);
  });

  it("drops Workday rows without externalPath", async () => {
    const fetchImpl = vi.fn(async () => response({
      total: 2,
      jobPostings: [
        { title: "没有路径", locationsText: "Remote", postedOn: "Posted Today" },
        { title: "工程师", externalPath: "/job/good", locationsText: "Remote", postedOn: "Posted Today" },
      ],
    }));
    const result = await adapter("ats_workday", fetchImpl as typeof fetch, [
      { platform: "ats_workday", slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" },
    ]).fetch(input({ keywords: [], max_results: 2 }), ctx);

    expect(result.items.map((item) => item.source_job_id)).toEqual(["x:/job/good"]);
  });

  it("keeps a healthy tenant when another tenant fails", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("figma")) return response({}, 500);
      return response({ jobs: [{ id: 2, title: "工程师", content: "JD", absolute_url: "https://x/2", location: { name: "Remote" } }] });
    });
    const tenants = [
      { platform: "ats_greenhouse" as const, slug: "figma", name: "Figma" },
      { platform: "ats_greenhouse" as const, slug: "stripe", name: "Stripe" },
    ];
    const result = await adapter("ats_greenhouse", fetchImpl as typeof fetch, tenants).fetch(input(), ctx);

    expect(result.status).toBe("partial");
    expect(result.items).toHaveLength(1);
    expect(result.warnings?.join("")).toContain("Figma");
  });

  it("registers all six ATS sources as ready", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = createAcquisitionRuntime({ store, db: store.db, fetcher: null, sourceEnabled: () => true, consent: () => true });
    for (const id of ["ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"]) {
      expect(runtime.sources().find((source) => source.id === id)).toMatchObject({ ready: true, enabled: true, requires_login: false });
    }
    store.close();
  });

  it("parses per-platform env overrides and invalid lists", () => {
    expect(loadAtsTenants("ats_ashby", { OFFERU_ASHBY_ORGS: "openai:OpenAI, ramp" })).toEqual([
      { platform: "ats_ashby", slug: "openai", name: "OpenAI" },
      { platform: "ats_ashby", slug: "ramp", name: "ramp" },
    ]);
    expect(loadAtsTenants("ats_ashby", { OFFERU_ASHBY_ORGS: "bad org" })).toEqual([]);
    expect(loadAtsTenants("ats_greenhouse", { OFFERU_GREENHOUSE_BOARDS: "acme:Acme: AI" })[0]).toMatchObject({ slug: "acme", name: "Acme:AI" });
    expect(loadAtsTenants("ats_lever", { OFFERU_LEVER_TENANTS: "lever:Lever:eu" })[0]).toMatchObject({ slug: "lever", name: "Lever", region: "eu" });
    expect(loadAtsTenants("ats_workday", { OFFERU_WORKDAY_TENANTS: "x:X:bad host:site" })).toEqual([]);
    expect(loadAtsTenants("ats_workday", { OFFERU_WORKDAY_TENANTS: "x:X:host:site:extra" })).toEqual([]);
    expect(loadAtsTenants("ats_workday", { OFFERU_WORKDAY_TENANTS: "nvidia:NVIDIA:nvidia.wd5.myworkdayjobs.com:NVIDIAExternalCareerSite" })[0]).toMatchObject({
      slug: "nvidia",
      host: "nvidia.wd5.myworkdayjobs.com",
      site: "NVIDIAExternalCareerSite",
    });
  });

  it("resolves dynamic tenant providers per fetch and keeps ready() safe", async () => {
    let tenants = [{ platform: "ats_greenhouse" as const, slug: "alpha", name: "Alpha" }];
    const fetchImpl = vi.fn(async () => response({
      jobs: [{
        id: 1,
        title: "工程师",
        content: "岗位职责：负责后端系统开发与维护，要求熟悉 TypeScript。",
        absolute_url: "https://boards.greenhouse.io/alpha/jobs/1",
        location: { name: "Remote" },
      }],
    }));
    const adapter = new AtsAdapter("ats_greenhouse", {
      tenants: () => tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    });
    expect(adapter.ready()).toBe(true);
    expect((await adapter.fetch(input({ max_results: 3 }), ctx)).items.map((item) => item.company)).toEqual(["Alpha"]);
    tenants = [];
    expect(adapter.ready()).toBe(false);
    const throwing = new AtsAdapter("ats_greenhouse", {
      tenants: () => { throw new Error("catalog down"); },
      fetch: fetchImpl as typeof fetch,
    });
    expect(throwing.ready()).toBe(false);
  });

  it("round-robins Greenhouse across two healthy tenants with leftover redistribution", async () => {
    const tenants = [
      { platform: "ats_greenhouse" as const, slug: "stripe", name: "Stripe" },
      { platform: "ats_greenhouse" as const, slug: "figma", name: "Figma" },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const slug = String(url).includes("/stripe/") ? "stripe" : "figma";
      const count = slug === "stripe" ? 3 : 2;
      return response({
        jobs: Array.from({ length: count }, (_, index) => ({
          id: `${slug}-${index}`,
          title: `工程师${index}`,
          content: "岗位职责：负责后端系统开发与维护，要求熟悉 TypeScript。",
          absolute_url: `https://boards.greenhouse.io/${slug}/jobs/${index}`,
          location: { name: "Remote" },
        })),
      });
    });
    const result = await new AtsAdapter("ats_greenhouse", {
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ max_results: 5 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(5);
    const counts = new Map<string, number>();
    for (const item of result.items) counts.set(item.company, (counts.get(item.company) ?? 0) + 1);
    expect(counts.get("Stripe")).toBe(3);
    expect(counts.get("Figma")).toBe(2);
  });

  it("round-robins Ashby across three healthy tenants", async () => {
    const tenants = [
      { platform: "ats_ashby" as const, slug: "openai", name: "OpenAI" },
      { platform: "ats_ashby" as const, slug: "ramp", name: "Ramp" },
      { platform: "ats_ashby" as const, slug: "linear", name: "Linear" },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const slug = String(url).split("/").pop() ?? "";
      return response({
        jobs: Array.from({ length: 2 }, (_, index) => ({
          id: `${slug}-${index}`,
          title: `工程师${index}`,
          location: "Remote",
          descriptionPlain: "岗位职责：负责基础设施开发与维护，要求熟悉 TypeScript。",
          jobUrl: `https://jobs.ashbyhq.com/${slug}/${index}`,
        })),
      });
    });
    const result = await new AtsAdapter("ats_ashby", {
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ max_results: 5 }), ctx);

    expect(result.items).toHaveLength(5);
    const counts = new Map<string, number>();
    for (const item of result.items) counts.set(item.company, (counts.get(item.company) ?? 0) + 1);
    expect([...counts.values()].sort()).toEqual([1, 2, 2]);
    for (const tenant of tenants) expect(counts.get(tenant.name) ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("round-robins SmartRecruiters across two healthy tenants with full JDs by default", async () => {
    const tenants = [
      { platform: "ats_smartrecruiters" as const, slug: "A", name: "Alpha" },
      { platform: "ats_smartrecruiters" as const, slug: "B", name: "Beta" },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      const company = /\/companies\/([^/]+)\//.exec(href)?.[1] ?? "A";
      if (href.includes("/postings/")) {
        const id = href.split("/").pop() ?? "";
        return response({
          jobAd: {
            sections: {
              jobDescription: {
                text: `岗位职责：${company} ${id} 负责系统设计与开发，要求熟悉 TypeScript 和分布式系统。`,
              },
            },
          },
          postingUrl: `https://jobs.smartrecruiters.com/${company}/${id}`,
        });
      }
      return response({
        totalFound: 3,
        content: Array.from({ length: 3 }, (_, index) => ({
          id: `${company}${index}`,
          name: `工程师${index}`,
          releasedDate: "2026-04-05T00:00:00Z",
          location: { fullLocation: "Remote" },
          department: { label: "Engineering" },
          typeOfEmployment: { label: "Full-time" },
          ref: `https://api.smartrecruiters.com/v1/companies/${company}/postings/${company}${index}`,
        })),
      });
    });
    const result = await new AtsAdapter("ats_smartrecruiters", {
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ max_results: 4 }), ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(4);
    const counts = new Map<string, number>();
    for (const item of result.items) counts.set(item.company, (counts.get(item.company) ?? 0) + 1);
    expect(counts.get("Alpha")).toBe(2);
    expect(counts.get("Beta")).toBe(2);
    expect(result.items.filter((item) => (item.jd ?? "").trim().length >= 15)).toHaveLength(4);
    expect(result.items.filter((item) => !(item.jd ?? "").trim())).toHaveLength(0);
  });

  it("prefilters SmartRecruiters known_keys before any detail request", async () => {
    const detailCalls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("/postings/")) {
        const id = href.split("/").pop() ?? "";
        detailCalls.push(id);
        return response({
          jobAd: {
            sections: {
              jobDescription: { text: "岗位职责：负责系统设计与开发，要求熟悉 TypeScript 和分布式系统。" },
            },
          },
        });
      }
      return response({
        totalFound: 2,
        content: [
          {
            id: "known",
            name: "工程师",
            location: { fullLocation: "Remote" },
            ref: "https://api.smartrecruiters.com/v1/companies/x/postings/known",
          },
          {
            id: "fresh",
            name: "工程师",
            location: { fullLocation: "Remote" },
            ref: "https://api.smartrecruiters.com/v1/companies/x/postings/fresh",
          },
        ],
      });
    });
    const adapter = new AtsAdapter("ats_smartrecruiters", {
      tenants: [{ platform: "ats_smartrecruiters", slug: "x", name: "X" }],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    for (const knownKey of [
      jobUrlKey("https://jobs.smartrecruiters.com/x/known"),
      "ats_smartrecruiters:x:known",
      "x:known",
    ]) {
      detailCalls.length = 0;
      const result = await adapter.fetch(input({ max_results: 5 }), { ...ctx, known_keys: new Set([knownKey]) });
      expect(detailCalls).toEqual(["fresh"]);
      expect(result.items.map((item) => item.source_job_id)).toEqual(["x:fresh"]);
    }
  });

  it("prefilters Workday known_keys before any detail request", async () => {
    const detailCalls: string[] = [];
    const tenant = { platform: "ats_workday" as const, slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" };
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/jobs")) {
        return response({
          total: 1,
          jobPostings: [{ title: "工程师", externalPath: "/job/known", locationsText: "Santa Clara", postedOn: "Posted Today" }],
        });
      }
      detailCalls.push(href);
      return response({ jobPostingInfo: { jobDescription: "岗位职责：负责系统开发，要求熟悉 TypeScript。", location: "Santa Clara" } });
    });
    const adapter = new AtsAdapter("ats_workday", {
      tenants: [tenant],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });
    for (const knownKey of [
      jobUrlKey("https://x.wd1.myworkdayjobs.com/External/job/known"),
      "ats_workday:x:/job/known",
      "x:/job/known",
    ]) {
      detailCalls.length = 0;
      const result = await adapter.fetch(input({ max_results: 5 }), { ...ctx, known_keys: new Set([knownKey]) });
      expect(detailCalls).toHaveLength(0);
      expect(result.items).toHaveLength(0);
    }
  });

  it("isolates SmartRecruiters detail 429 to the affected tenant", async () => {
    const map = new Map<string, TenantHealth>();
    const tenantHealth = {
      get: async (key: string) => map.get(key) ?? null,
      put: async (health: TenantHealth) => { map.set(health.key, health); },
    };
    const tenants = [
      { platform: "ats_smartrecruiters" as const, slug: "A", name: "Alpha" },
      { platform: "ats_smartrecruiters" as const, slug: "B", name: "Beta" },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      const company = /\/companies\/([^/]+)\//.exec(href)?.[1] ?? "A";
      if (href.includes("/postings/")) {
        if (company === "A") return response({ error: "rate limited" }, 429);
        return response({
          jobAd: { sections: { jobDescription: { text: "岗位职责：负责系统设计，要求熟悉 TypeScript 和分布式系统。" } } },
        });
      }
      return response({
        totalFound: 1,
        content: [{
          id: `${company}1`,
          name: "工程师",
          location: { fullLocation: "Remote" },
          ref: `https://api.smartrecruiters.com/v1/companies/${company}/postings/${company}1`,
        }],
      });
    });
    const adapter = new AtsAdapter("ats_smartrecruiters", {
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ max_results: 3 }), { ...ctx, tenant_health: tenantHealth });
    expect(result.items.map((item) => item.company)).toEqual(["Beta"]);
    expect(result.warnings?.join("\n")).toContain("Alpha");
    expect(result.warnings?.join("\n")).toContain("429");
    expect(map.get("ats_smartrecruiters:A")?.failures).toBe(1);
    expect(Date.parse(map.get("ats_smartrecruiters:A")?.cooldown_until ?? "")).toBeGreaterThan(Date.now());
    expect(map.get("ats_smartrecruiters:B")).toBeUndefined();
  });

  it("warns when a tenant returns 0 rows", async () => {
    const tenants = [
      { platform: "ats_smartrecruiters" as const, slug: "Visa", name: "Visa" },
      { platform: "ats_smartrecruiters" as const, slug: "Ubi", name: "Ubisoft" },
    ];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("/companies/Visa/")) return response({ totalFound: 0, content: [] });
      if (href.includes("/postings/")) {
        return response({ jobAd: { sections: { jobDescription: { text: "岗位职责：负责游戏系统开发，要求熟悉 C++ 与图形学。" } } } });
      }
      return response({
        totalFound: 1,
        content: [{
          id: "1",
          name: "工程师",
          location: { fullLocation: "Montreal" },
          ref: "https://api.smartrecruiters.com/v1/companies/Ubi/postings/1",
        }],
      });
    });
    const result = await new AtsAdapter("ats_smartrecruiters", {
      tenants,
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ max_results: 5 }), ctx);

    expect(result.items.map((item) => item.company)).toEqual(["Ubisoft"]);
    expect(result.warnings?.join("\n")).toContain("Visa（Visa）返回 0 条岗位");
  });

  it("retains Workday multi-location markers under city filter and resolves via detail", async () => {
    const tenant = { platform: "ats_workday" as const, slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" };
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/jobs")) {
        return response({
          total: 3,
          jobPostings: [
            { title: "工程师一号", externalPath: "/job/one", locationsText: "3 Locations", postedOn: "Posted Today" },
            { title: "工程师二号", externalPath: "/job/two", locationsText: "3 Locations", postedOn: "Posted Today" },
            { title: "工程师三号", externalPath: "/job/three", locationsText: "Multiple Locations", postedOn: "Posted Today" },
          ],
        });
      }
      if (href.endsWith("/job/one")) {
        return response({
          jobPostingInfo: {
            jobDescription: "岗位职责：负责芯片验证与系统调试，要求熟悉 C++ 与硬件协议。",
            location: "Santa Clara, CA",
            startDate: "2026-06-01",
          },
        });
      }
      if (href.endsWith("/job/two")) {
        return response({
          jobPostingInfo: {
            jobDescription: "岗位职责：负责其他城市业务系统开发，要求熟悉 TypeScript。",
            location: "Austin, TX",
            startDate: "2026-06-01",
          },
        });
      }
      return response({ error: "missing" }, 404);
    });
    const result = await new AtsAdapter("ats_workday", {
      tenants: [tenant],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ keywords: ["工程师"], location: "Santa Clara", max_results: 5 }), ctx);

    expect(result.items.map((item) => item.source_job_id)).toEqual(["x:/job/one", "x:/job/three"]);
    expect(result.items[0].location).toBe("Santa Clara, CA");
    expect(result.items[0].jd).toContain("芯片验证");
    expect(result.items[1].location).toBe("Multiple Locations");
    expect(result.items[1].jd).toBe("");
    expect(result.warnings?.join("\n")).toMatch(/多城市|待核实/);
  });

  it("retains a 3 Locations marker when detail only resolves to a remote region", async () => {
    const tenant = { platform: "ats_workday" as const, slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" };
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/jobs")) {
        return response({
          total: 1,
          jobPostings: [{ title: "工程师", externalPath: "/job/1", locationsText: "3 Locations", postedOn: "Posted Today" }],
        });
      }
      return response({
        jobPostingInfo: {
          jobDescription: "岗位职责：负责分布式系统设计与开发，要求熟悉 Go 与 Kubernetes。",
          location: "US, CA, Remote",
          startDate: "2026-06-01",
        },
      });
    });
    const result = await new AtsAdapter("ats_workday", {
      tenants: [tenant],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ keywords: ["工程师"], max_results: 5 }), ctx);

    expect(result.items).toHaveLength(1);
    expect(result.items[0].location).toBe("3 Locations");
    expect(result.items[0].jd).toContain("分布式系统");
    expect(result.warnings?.join("\n")).toMatch(/多城市|待核实/);
  });

  it("surfaces Playwright errors when Workday browser and direct paths both fail", async () => {
    const browserPool: BrowserPool = {
      withPage: async () => { throw new Error("Playwright chromium exploded"); },
      close: async () => undefined,
    };
    const adapter = new AtsAdapter("ats_workday", {
      tenants: [{ platform: "ats_workday", slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" }],
      fetch: (async () => { throw new Error("fetch failed"); }) as typeof fetch,
      browserPool,
      sleep: async () => undefined,
      pageSize: 20,
      maxPagesPerTenant: 1,
      maxDetails: 1,
      requestIntervalMs: 0,
    });

    const result = await adapter.fetch(input({ keywords: [], max_results: 1 }), ctx);
    expect(result.status).toBe("failed");
    const text = `${result.error ?? ""}\n${(result.warnings ?? []).join("\n")}`;
    expect(text).toContain("Playwright chromium exploded");
    expect(text).toContain("直连失败");
  });

  it("surfaces Playwright errors from Workday detail requests in warnings", async () => {
    const browserPool: BrowserPool = {
      withPage: async () => { throw new Error("Playwright detail exploded"); },
      close: async () => undefined,
    };
    const tenant = { platform: "ats_workday" as const, slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" };
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/jobs")) {
        return response({
          total: 1,
          jobPostings: [{ title: "工程师", externalPath: "/job/1", locationsText: "Santa Clara", postedOn: "Posted Today" }],
        });
      }
      throw new Error("fetch failed");
    });
    const result = await new AtsAdapter("ats_workday", {
      tenants: [tenant],
      fetch: fetchImpl as typeof fetch,
      browserPool,
      sleep: async () => undefined,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ keywords: ["工程师"], max_results: 1 }), ctx);

    expect(result.items).toHaveLength(0);
    const warningText = result.warnings?.join("\n") ?? "";
    expect(warningText).toContain("Playwright detail exploded");
    expect(warningText).toContain("直连失败");
  });

  it("warns when Workday browser fails but the direct fallback succeeds", async () => {
    const browserPool: BrowserPool = {
      withPage: async () => { throw new Error("browser crashed"); },
      close: async () => undefined,
    };
    const tenant = { platform: "ats_workday" as const, slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" };
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/jobs")) {
        return response({
          total: 1,
          jobPostings: [{ title: "工程师", externalPath: "/job/1", locationsText: "Santa Clara", postedOn: "Posted Today" }],
        });
      }
      return response({
        jobPostingInfo: {
          jobDescription: "岗位职责：负责系统开发与维护，要求熟悉 TypeScript 和 Node.js。",
          location: "Santa Clara",
          startDate: "2026-06-01",
        },
      });
    });
    const result = await new AtsAdapter("ats_workday", {
      tenants: [tenant],
      fetch: fetchImpl as typeof fetch,
      browserPool,
      sleep: async () => undefined,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    }).fetch(input({ keywords: ["工程师"], max_results: 1 }), ctx);

    expect(result.items).toHaveLength(1);
    expect(result.items[0].jd).toContain("系统开发");
    expect(result.warnings?.join("\n")).toContain("Workday 浏览器请求失败，已回退直连：browser crashed");
  });

  it("normalizes Workable locations concisely", async () => {
    const fetchImpl = vi.fn(async () => response({
      jobs: [
        {
          id: "1",
          title: "工程师",
          shortcode: "A1",
          url: "https://apply.workable.com/j/A1/",
          city: "London",
          state: "England",
          country: "United Kingdom",
          locations: [{ city: "London", region: "England", country: "United Kingdom" }],
          description: "岗位职责：负责系统开发与维护，要求熟悉 TypeScript。",
        },
        {
          id: "2",
          title: "工程师",
          shortcode: "A2",
          url: "https://apply.workable.com/j/A2/",
          locations: [
            { city: "London", region: "England", country: "United Kingdom" },
            { city: "Paris", region: "Ile-de-France", country: "France" },
          ],
          description: "岗位职责：负责系统开发与维护，要求熟悉 TypeScript。",
        },
        {
          id: "3",
          title: "工程师",
          shortcode: "A3",
          url: "https://apply.workable.com/j/A3/",
          locations: [{ city: "", region: "Bavaria", country: "Germany" }],
          description: "岗位职责：负责系统开发与维护，要求熟悉 TypeScript。",
        },
      ],
    }));
    const result = await new AtsAdapter("ats_workable", {
      tenants: [{ platform: "ats_workable", slug: "demo", name: "Demo" }],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    }).fetch(input({ max_results: 3 }), ctx);

    expect(result.items.map((item) => item.location)).toEqual(["London", "London+1城", "Bavaria"]);
  });

  it("aborts oversize Ashby response streams with a 20MB limit warning", async () => {
    expect(ATS_MAX_RESPONSE_BYTES).toBe(20 * 1024 * 1024);
    const encoder = new TextEncoder();
    const chunk = new Uint8Array(512).fill(120);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) {
          controller.enqueue(encoder.encode('{"jobs":[],"pad":"'));
          sent += 1;
          return;
        }
        if (sent >= 5) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        sent += 1;
      },
    });
    const fetchImpl = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const result = await new AtsAdapter("ats_ashby", {
      tenants: [{ platform: "ats_ashby", slug: "big", name: "BigCo" }],
      fetch: fetchImpl as typeof fetch,
      maxResponseBytes: 1024,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    }).fetch(input({ keywords: [], max_results: 5 }), ctx);

    expect(result.status).toBe("failed");
    expect(result.items).toHaveLength(0);
    expect(result.warnings?.join("\n")).toContain("BigCo");
    expect(result.warnings?.join("\n")).toMatch(/过大|超过/);
  });

  it("returns partial ATS results with preserved items and a resumable cursor at deadline", async () => {
    const liveCtx: AcquisitionRunContext = { ...ctx };
    let mutated = false;
    const makeFetch = (onFirst?: () => void) => vi.fn(async () => {
      const result = response({
        jobs: [1, 2, 3].map((n) => ({
          id: n,
          title: `工程师${n}`,
          content: "岗位职责：负责后端系统开发与维护，要求熟悉 TypeScript 和 Node.js。",
          absolute_url: `https://boards.greenhouse.io/x/jobs/${n}`,
          location: { name: "Remote" },
        })),
      });
      onFirst?.();
      return result;
    });
    const first = new AtsAdapter("ats_greenhouse", {
      tenants: [{ platform: "ats_greenhouse", slug: "x", name: "X" }],
      fetch: makeFetch(() => {
        if (mutated) return;
        mutated = true;
        liveCtx.deadline_at = Date.now() - 1;
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    });

    const partial = await first.fetch(input({ max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["x:1"]);
    expect(partial.cursor).toBeTruthy();
    expect(JSON.parse(partial.cursor ?? "{}")).toBeTruthy();
    expect(partial.warnings?.join("")).toMatch(/超时|时间上限/);

    const resumed = await new AtsAdapter("ats_greenhouse", {
      tenants: [{ platform: "ats_greenhouse", slug: "x", name: "X" }],
      fetch: makeFetch() as unknown as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    }).fetch(input({ max_results: 5, cursor: partial.cursor }), ctx);
    expect(resumed.items.map((item) => item.source_job_id)).toEqual(["x:2", "x:3"]);
  });

  it("simple-platform cursor resume stays aligned when emitted items enter known_keys", async () => {
    const liveCtx: AcquisitionRunContext = { ...ctx };
    let mutated = false;
    const makeFetch = (onFirst?: () => void) => vi.fn(async () => {
      const result = response({
        jobs: [1, 2, 3].map((n) => ({
          id: n,
          title: `工程师${n}`,
          content: "岗位职责：负责后端系统开发与维护，要求熟悉 TypeScript 和 Node.js。",
          absolute_url: `https://boards.greenhouse.io/x/jobs/${n}`,
          location: { name: "Remote" },
        })),
      });
      onFirst?.();
      return result;
    });
    const first = new AtsAdapter("ats_greenhouse", {
      tenants: [{ platform: "ats_greenhouse", slug: "x", name: "X" }],
      fetch: makeFetch(() => {
        if (mutated) return;
        mutated = true;
        liveCtx.deadline_at = Date.now() - 1;
      }) as unknown as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    });

    const partial = await first.fetch(input({ max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["x:1"]);
    expect(JSON.parse(partial.cursor ?? "{}")).toMatchObject({
      tenants: [{ slug: "x", row: 1 }],
    });

    const resumed = await new AtsAdapter("ats_greenhouse", {
      tenants: [{ platform: "ats_greenhouse", slug: "x", name: "X" }],
      fetch: makeFetch() as unknown as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    }).fetch(input({ max_results: 5, cursor: partial.cursor }), {
      ...ctx,
      known_keys: new Set([
        jobUrlKey("https://boards.greenhouse.io/x/jobs/1"),
        "x:1",
        "ats_greenhouse:x:1",
      ]),
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.items.map((item) => item.source_job_id)).toEqual(["x:2", "x:3"]);
  });

  it("resumes an all-done simple ATS cursor as completed and clears it", async () => {
    const liveCtx: AcquisitionRunContext = { ...ctx };
    let mutated = false;
    const fetchImpl = vi.fn(async () => {
      const result = response({
        jobs: [{
          id: 1,
          title: "工程师",
          content: "岗位职责：负责后端系统开发与维护，要求熟悉 TypeScript 和 Node.js。",
          absolute_url: "https://boards.greenhouse.io/x/jobs/1",
          location: { name: "Remote" },
        }],
      });
      if (!mutated) {
        mutated = true;
        liveCtx.deadline_at = Date.now() - 1;
      }
      return result;
    });
    const adapter = new AtsAdapter("ats_greenhouse", {
      tenants: [{ platform: "ats_greenhouse", slug: "x", name: "X" }],
      fetch: fetchImpl as unknown as typeof fetch,
      sleep: async () => undefined,
      requestIntervalMs: 0,
    });

    const partial = await adapter.fetch(input({ max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["x:1"]);
    expect(partial.cursor).toBeTruthy();

    const resumed = await adapter.fetch(input({ max_results: 5, cursor: partial.cursor }), ctx);
    expect(resumed.status).toBe("completed");
    expect(resumed.items).toEqual([]);
    expect(resumed.cursor).toBeNull();
  });

  it("resumes an all-done Workday cursor as completed and clears it", async () => {
    const tenant = { platform: "ats_workday" as const, slug: "x", name: "X", host: "x.wd1.myworkdayjobs.com", site: "External" };
    const liveCtx: AcquisitionRunContext = { ...ctx };
    let mutated = false;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/jobs")) {
        return response({
          total: 1,
          jobPostings: [{ title: "工程师", externalPath: "/job/1", locationsText: "Santa Clara", postedOn: "Posted Today" }],
        });
      }
      const result = response({
        jobPostingInfo: {
          jobDescription: "岗位职责：负责系统开发与维护，要求熟悉 TypeScript 和 Node.js。",
          location: "Santa Clara",
          startDate: "2026-06-01",
        },
      });
      if (!mutated) {
        mutated = true;
        liveCtx.deadline_at = Date.now() - 1;
      }
      return result;
    });
    const adapter = new AtsAdapter("ats_workday", {
      tenants: [tenant],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const partial = await adapter.fetch(input({ keywords: ["工程师"], max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["x:/job/1"]);
    const parsed = JSON.parse(partial.cursor ?? "{}") as { tenants?: Array<{ done?: boolean }> };
    expect(parsed.tenants?.[0]?.done).toBe(true);

    const resumed = await adapter.fetch(input({ keywords: ["工程师"], max_results: 5, cursor: partial.cursor }), ctx);
    expect(resumed.status).toBe("completed");
    expect(resumed.items).toEqual([]);
    expect(resumed.cursor).toBeNull();
  });

  it("resumes an all-done SmartRecruiters cursor as completed and clears it", async () => {
    const tenant = { platform: "ats_smartrecruiters" as const, slug: "x", name: "X" };
    const liveCtx: AcquisitionRunContext = { ...ctx };
    let mutated = false;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/postings/")) {
        const result = response({
          jobAd: {
            sections: {
              jobDescription: { text: "岗位职责：负责系统设计，要求熟悉 TypeScript 和分布式系统。" },
            },
          },
        });
        if (!mutated) {
          mutated = true;
          liveCtx.deadline_at = Date.now() - 1;
        }
        return result;
      }
      return response({
        totalFound: 1,
        content: [{
          id: "1",
          name: "工程师",
          location: { fullLocation: "Remote" },
          ref: "https://api.smartrecruiters.com/v1/companies/x/postings/1",
        }],
      });
    });
    const adapter = new AtsAdapter("ats_smartrecruiters", {
      tenants: [tenant],
      fetch: fetchImpl as typeof fetch,
      sleep: async () => undefined,
      pageSize: 50,
      maxPagesPerTenant: 1,
      requestIntervalMs: 0,
    });

    const partial = await adapter.fetch(input({ max_results: 5 }), liveCtx);
    expect(partial.status).toBe("partial");
    expect(partial.items.map((item) => item.source_job_id)).toEqual(["x:1"]);
    const parsed = JSON.parse(partial.cursor ?? "{}") as { tenants?: Array<{ done?: boolean }> };
    expect(parsed.tenants?.[0]?.done).toBe(true);

    const resumed = await adapter.fetch(input({ max_results: 5, cursor: partial.cursor }), ctx);
    expect(resumed.status).toBe("completed");
    expect(resumed.items).toEqual([]);
    expect(resumed.cursor).toBeNull();
  });
});
