import { describe, expect, it, vi } from "vitest";

import type { AcquisitionRunContext, AdapterFetchInput } from "@offeru/core";

import { AtsAdapter } from "../src/routes/companion/acquisition/adapters/ats";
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
      location: "London、England、United Kingdom",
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
});
