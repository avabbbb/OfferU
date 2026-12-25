import { describe, expect, it } from "vitest";

import {
  CONSENT_DUTIES,
  CONSENT_RISKS,
  CONSENT_TITLE,
  jobUrlKey,
  type AcquisitionRunContext,
  type AdapterFetchInput,
} from "@offeru/core";

import { LoginStateBoardAdapter } from "../src/routes/companion/acquisition/board/login-state-adapter";
import { BOSS_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/boss";
import { JOB51_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/job51";
import { LIEPIN_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/liepin";
import { ZHILIAN_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/zhilian";
import type { BoardBrowserSidecar, BoardPage, BoardResponse } from "../src/routes/companion/acquisition/board/sidecar";
import type { BoardSourceId, BoardSiteProfile } from "../src/routes/companion/acquisition/board/types";

const ctx: AcquisitionRunContext = { actor: "agent", now: "2026-12-06T10:00:00.000Z", today: "2026-12-06" };
const input: AdapterFetchInput = { keywords: ["算法"], location: "", max_results: 5, hire_type: "any" };

function response(url: string, body: unknown): BoardResponse {
  return { url: () => url, status: () => 200, json: async () => body, text: async () => JSON.stringify(body) };
}

function page(cookies: string[], body: unknown, url: string): BoardPage {
  return {
    goto: async () => undefined,
    waitForResponse: async () => response(url, body),
    waitForTimeout: async () => undefined,
    cookies: async () => cookies.map((name) => ({ name, value: "x" })),
    url: () => url,
    content: async () => "<html></html>",
  };
}

function sidecar(p: BoardPage): BoardBrowserSidecar {
  return {
    withPage: async (_source: string, fn: (page: BoardPage) => Promise<unknown>) => fn(p),
  } as unknown as BoardBrowserSidecar;
}

describe("pending login-state board profiles", () => {
  it("maps Zhilian rows and stays pending verification", async () => {
    const body = {
      code: 200,
      data: {
        list: [{
          number: "Z1",
          name: "算法工程师",
          positionURL: "https://jobs.zhaopin.com/Z1.htm",
          cardCustomJson: JSON.stringify({ companyName: "甲公司", address: "北京", salary60: "20-30K" }),
        }],
        total: 1,
      },
    };
    const adapter = new LoginStateBoardAdapter(ZHILIAN_SITE_PROFILE, {
      sidecar: sidecar(page(["at"], body, "https://fe-api.zhaopin.com/c/i/search/positions")),
      sleep: async () => undefined,
    });
    const result = await adapter.fetch(input, ctx);
    expect(result.items[0]).toMatchObject({ source: "zhilian", source_job_id: "Z1", title: "算法工程师", company: "甲公司", location: "北京", list_summary_only: true });
    expect(ZHILIAN_SITE_PROFILE.verification_status).toBe("pending_verification");
  });

  it("parses Zhilian's SSR __INITIAL_STATE__ when no list XHR fires", async () => {
    const state = {
      pageSize: 20,
      positionList: [{
        number: "Z9",
        name: "AI 算法工程师",
        companyName: "丁公司",
        workCity: "上海",
        salary60: "2-3万",
        positionURL: "https://www.zhaopin.com/jobdetail/Z9.htm",
        publishTime: "2026-12-01 10:00:00",
        jobSummary: "Tencent EdgeOne CDN 相关业务",
        cardCustomJson: JSON.stringify({ address: "上海 浦东", companyName: "丁公司" }),
      }],
    };
    const html = `<html><script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script></html>`;
    const ssrPage: BoardPage = {
      goto: async () => undefined,
      waitForResponse: async () => await new Promise<BoardResponse>(() => undefined),
      waitForTimeout: async () => undefined,
      cookies: async () => [{ name: "at", value: "x" }],
      url: () => "https://www.zhaopin.com/jobs/?jl=538&kw=AI",
      content: async () => html,
    };
    const adapter = new LoginStateBoardAdapter(ZHILIAN_SITE_PROFILE, { sidecar: sidecar(ssrPage), sleep: async () => undefined });
    const result = await adapter.fetch(input, ctx);
    expect(result.status).toBe("completed");
    expect(result.items[0]).toMatchObject({
      source: "zhilian",
      source_job_id: "Z9",
      title: "AI 算法工程师",
      company: "丁公司",
      location: "上海",
      salary: "2-3万",
      posted_at: "2026-12-01",
      list_summary_only: true,
    });
  });

  it("maps Liepin rows and stays pending verification", async () => {
    const body = {
      flag: 1,
      data: {
        data: {
          jobCardList: [{
            job: {
              jobId: "L1",
              title: "算法专家",
              dq: "上海-浦东新区",
              refreshTime: "20261201103929",
              jobKind: "1",
            },
            comp: { compName: "乙公司" },
          }],
        },
        pagination: { currentPage: 0, totalPage: 10, totalCounts: 80 },
      },
    };
    const adapter = new LoginStateBoardAdapter(LIEPIN_SITE_PROFILE, {
      sidecar: sidecar(page(["UniqueKey"], body, "https://api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job")),
      sleep: async () => undefined,
    });
    const result = await adapter.fetch(input, ctx);
    expect(result.items[0]).toMatchObject({ source: "liepin", source_job_id: "L1", title: "算法专家", company: "乙公司", location: "上海", url: "https://www.liepin.com/a/L1.shtml", posted_at: "2026-12-01", list_summary_only: true });
    expect(result.cursor).toBeTruthy();
    expect(LIEPIN_SITE_PROFILE.verification_status).toBe("pending_verification");
  });

  it("maps 51job rows and stays pending verification", async () => {
    const body = {
      resultbody: {
        job: {
          items: [{
            jobId: "J1",
            jobName: "算法研究员",
            companyName: "丙公司",
            jobAreaString: "深圳",
            jobHref: "https://jobs.51job.com/sz/J1.html",
            provideSalaryString: "30-40K",
          }],
          totalCount: 1000,
        },
      },
    };
    const adapter = new LoginStateBoardAdapter(JOB51_SITE_PROFILE, {
      sidecar: sidecar(page(["51job"], body, "https://we.51job.com/api/job/search-pc")),
      sleep: async () => undefined,
    });
    const result = await adapter.fetch(input, ctx);
    expect(result.items[0]).toMatchObject({ source: "job51", source_job_id: "J1", title: "算法研究员", company: "丙公司", location: "深圳", list_summary_only: true });
    expect(result.cursor).toBeTruthy();
    expect(JOB51_SITE_PROFILE.verification_status).toBe("pending_verification");
  });

  it("detects Liepin flag=0 and 51job status=0 as login/verification actions", async () => {
    const liepin = new LoginStateBoardAdapter(LIEPIN_SITE_PROFILE, {
      sidecar: sidecar(page(["UniqueKey"], { flag: 0, data: {} }, "https://api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job")),
      sleep: async () => undefined,
    });
    const liepinResult = await liepin.fetch(input, ctx);
    expect(liepinResult.status).toBe("waiting_user_action");
    expect(Array.isArray(liepinResult.action_required) ? liepinResult.action_required[0] : liepinResult.action_required).toMatchObject({ kind: "login_required" });

    const job51 = new LoginStateBoardAdapter(JOB51_SITE_PROFILE, {
      sidecar: sidecar(page(["51job"], { status: "0", resultbody: { job: { items: [] } } }, "https://we.51job.com/api/job/search-pc")),
      sleep: async () => undefined,
    });
    const job51Result = await job51.fetch(input, ctx);
    expect(job51Result.status).toBe("waiting_user_action");
    expect(Array.isArray(job51Result.action_required) ? job51Result.action_required[0] : job51Result.action_required).toMatchObject({ kind: "verification_required" });
  });

  it("does not match the Liepin cond-init request and uses zero-based pages", () => {
    expect(LIEPIN_SITE_PROFILE.list_url_pattern.test("https://api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job")).toBe(true);
    expect(LIEPIN_SITE_PROFILE.list_url_pattern.test("https://api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job-cond-init")).toBe(false);
    expect(LIEPIN_SITE_PROFILE.search_url({ keyword: "算法", location: "上海", page: 1, hire_type: "any" })).toContain("currentPage=0");
  });

  it("uses verified city codes", () => {
    expect(ZHILIAN_SITE_PROFILE.search_url({ keyword: "x", location: "广州", page: 1, hire_type: "any" })).toContain("jl=763");
    expect(ZHILIAN_SITE_PROFILE.search_url({ keyword: "x", location: "深圳", page: 1, hire_type: "any" })).toContain("jl=765");
    expect(ZHILIAN_SITE_PROFILE.search_url({ keyword: "x", location: "杭州", page: 1, hire_type: "any" })).toContain("jl=653");
    expect(ZHILIAN_SITE_PROFILE.search_url({ keyword: "x", location: "南京", page: 1, hire_type: "any" })).toContain("jl=635");
    expect(JOB51_SITE_PROFILE.search_url({ keyword: "x", location: "杭州", page: 1, hire_type: "any" })).toContain("jobArea=080200");
  });

  it("normalizes 市/省 city suffixes consistently across all four profiles", () => {
    const params = { keyword: "x", location: "北京市", page: 1, hire_type: "any" as const };
    expect(BOSS_SITE_PROFILE.search_url(params)).toContain("city=101010100");
    expect(ZHILIAN_SITE_PROFILE.search_url(params)).toContain("jl=530");
    expect(LIEPIN_SITE_PROFILE.search_url(params)).toContain("dq=010");
    expect(JOB51_SITE_PROFILE.search_url(params)).toContain("jobArea=010000");
    expect(BOSS_SITE_PROFILE.search_url({ ...params, location: "上海市" })).toContain("city=101020100");
    expect(ZHILIAN_SITE_PROFILE.search_url({ ...params, location: "上海市" })).toContain("jl=538");
    expect(LIEPIN_SITE_PROFILE.search_url({ ...params, location: "上海市" })).toContain("dq=020");
    expect(JOB51_SITE_PROFILE.search_url({ ...params, location: "上海市" })).toContain("jobArea=020000");
  });

  it("does not contact a pending board without its login cookie", async () => {
    const adapter = new LoginStateBoardAdapter(ZHILIAN_SITE_PROFILE, {
      sidecar: sidecar(page([], {}, "about:blank")),
      sleep: async () => undefined,
    });
    const result = await adapter.fetch(input, ctx);
    expect(result.status).toBe("waiting_user_action");
    expect(Array.isArray(result.action_required) ? result.action_required[0] : result.action_required).toMatchObject({ kind: "login_required" });
  });
});

function recordingPage(cookies: string[], body: unknown, responseUrl: string): { page: BoardPage; gotoUrls: string[] } {
  const gotoUrls: string[] = [];
  const page: BoardPage = {
    goto: async (url: string) => { gotoUrls.push(url); },
    waitForResponse: async () => response(responseUrl, body),
    waitForTimeout: async () => undefined,
    cookies: async () => cookies.map((name) => ({ name, value: "x" })),
    url: () => responseUrl,
    content: async () => "<html></html>",
  };
  return { page, gotoUrls };
}

describe("pending login-state board modes", () => {
  const pendingFixtures: Record<"zhilian" | "liepin" | "job51", {
    profile: BoardSiteProfile;
    cookies: string[];
    body: unknown;
    responseUrl: string;
    fallback: RegExp;
  }> = {
    zhilian: {
      profile: ZHILIAN_SITE_PROFILE,
      cookies: ["at"],
      responseUrl: "https://fe-api.zhaopin.com/c/i/search/positions",
      body: {
        code: 200,
        data: {
          list: [{
            number: "Z1",
            name: "算法工程师",
            positionURL: "https://jobs.zhaopin.com/Z1.htm",
            cardCustomJson: JSON.stringify({ companyName: "甲公司", address: "乌鲁木齐", salary60: "20-30K" }),
          }],
          total: 1,
        },
      },
      fallback: /jl=489/,
    },
    liepin: {
      profile: LIEPIN_SITE_PROFILE,
      cookies: ["UniqueKey"],
      responseUrl: "https://api-c.liepin.com/api/com.liepin.searchfront4c.pc-search-job",
      body: {
        flag: 1,
        data: {
          data: {
            jobCardList: [{
              job: { jobId: "L1", title: "算法专家", dq: "乌鲁木齐-天山区", refreshTime: "20261201103929", jobKind: "1" },
              comp: { compName: "乙公司" },
            }],
          },
          pagination: { currentPage: 0, totalPage: 1, totalCounts: 1 },
        },
      },
      fallback: /dq=&/,
    },
    job51: {
      profile: JOB51_SITE_PROFILE,
      cookies: ["51job"],
      responseUrl: "https://we.51job.com/api/job/search-pc",
      body: {
        resultbody: {
          job: {
            items: [{ jobId: "J1", jobName: "算法研究员", companyName: "丙公司", jobAreaString: "乌鲁木齐", jobHref: "https://jobs.51job.com/sz/J1.html", provideSalaryString: "30-40K" }],
            totalCount: 1,
          },
        },
      },
      fallback: /jobArea=000000/,
    },
  };

  it("does not warn for 北京市 but still warns once and falls back for unknown cities", async () => {
    const expectedCodes: Record<string, string> = { zhilian: "jl=530", liepin: "dq=010", job51: "jobArea=010000" };
    for (const [key, fixture] of Object.entries(pendingFixtures)) {
      const { page, gotoUrls } = recordingPage(fixture.cookies, fixture.body, fixture.responseUrl);
      const adapter = new LoginStateBoardAdapter(fixture.profile, { sidecar: sidecar(page), sleep: async () => undefined });
      const result = await adapter.fetch({
        keywords: ["算法"],
        location: "北京市",
        max_results: 5,
        hire_type: "any",
      }, ctx);
      expect(gotoUrls[0], key).toContain(expectedCodes[key]);
      expect(result.warnings?.join("\n") ?? "", key).not.toContain("未识别城市");
    }

    for (const [key, fixture] of Object.entries(pendingFixtures)) {
      const { page, gotoUrls } = recordingPage(fixture.cookies, fixture.body, fixture.responseUrl);
      const adapter = new LoginStateBoardAdapter(fixture.profile, { sidecar: sidecar(page), sleep: async () => undefined });
      const result = await adapter.fetch({
        keywords: ["算法"],
        location: "乌鲁木齐",
        max_results: 5,
        hire_type: "any",
      }, ctx);
      const unknownWarnings = (result.warnings ?? []).filter((warning) => warning.includes("未识别城市"));
      expect(unknownWarnings, key).toHaveLength(1);
      expect(unknownWarnings[0], key).toContain("乌鲁木齐");
      expect(gotoUrls.some((url) => fixture.fallback.test(url)), key).toBe(true);
    }
  });

  it("marks every pending-board item list_summary_only and warns on unknown-city fallback", async () => {
    for (const [key, fixture] of Object.entries(pendingFixtures)) {
      const { page, gotoUrls } = recordingPage(fixture.cookies, fixture.body, fixture.responseUrl);
      const adapter = new LoginStateBoardAdapter(fixture.profile, { sidecar: sidecar(page), sleep: async () => undefined });
      const result = await adapter.fetch({
        keywords: ["算法"],
        location: "乌鲁木齐",
        max_results: 5,
        hire_type: "any",
      }, ctx);
      expect(result.status, key).toBe("completed");
      expect(result.items.length, key).toBeGreaterThan(0);
      expect(result.items.every((item) => item.list_summary_only === true), key).toBe(true);
      const warnings = (result.warnings ?? []).join("\n");
      expect(warnings, key).toContain("未识别城市「乌鲁木齐」");
      expect(warnings, key).toContain("全国");
      expect(gotoUrls.some((url) => fixture.fallback.test(url)), key).toBe(true);
    }
  });

  it("skips known_keys before adding pending list items", async () => {
    const fixture = pendingFixtures.zhilian;
    const { page } = recordingPage(fixture.cookies, fixture.body, fixture.responseUrl);
    const adapter = new LoginStateBoardAdapter(fixture.profile, { sidecar: sidecar(page), sleep: async () => undefined });
    const result = await adapter.fetch(input, {
      ...ctx,
      known_keys: new Set(["zhilian:Z1"]),
    });
    expect(result.items).toHaveLength(0);
  });

  it("turns missing playwright-core into actionable Liepin guidance", async () => {
    const missing = {
      withPage: async () => {
        throw new Error("本机没有可用的 Chromium：装 Chrome / Edge，并在 backend-ts 里 npm install playwright-core");
      },
    } as unknown as BoardBrowserSidecar;
    const adapter = new LoginStateBoardAdapter(LIEPIN_SITE_PROFILE, { sidecar: missing, sleep: async () => undefined });
    const result = await adapter.fetch(input, ctx);
    expect(result.status).toBe("failed");
    const messages = `${result.error ?? ""}\n${(result.warnings ?? []).join("\n")}`;
    expect(messages).toContain("猎聘采集需要 playwright-core");
    expect(messages).toContain("npm install playwright-core");
    expect(messages).toContain("backend-ts");
  });

  it("clarifies Xiaohongshu consent copy as manual browser-extension capture", () => {
    const consentText = [
      CONSENT_TITLE,
      ...CONSENT_RISKS,
      ...Object.values(CONSENT_DUTIES).flat(),
    ].join("\n");
    expect(consentText).toMatch(/小红书/);
    expect(consentText).toMatch(/手动/);
    expect(consentText).toMatch(/插件/);
    expect(consentText).toMatch(/不读取登录态页面/);
    expect(consentText).not.toMatch(/自动采集.*小红书|小红书.*自动采集/);
  });

  it("normalizes real 51job jobHref variants in jobUrlKey", () => {
    expect(jobUrlKey("https://jobs.51job.com/shanghai/12345678.html?s=01&t=0")).toBe("job51:12345678");
    expect(jobUrlKey("https://jobs.51job.com/shanghai-pudongqu/12345678.html")).toBe("job51:12345678");
    expect(jobUrlKey("https://jobs.51job.com/all/12345678.html")).toBe("job51:12345678");
    expect(jobUrlKey("https://we.51job.com/pc/jobdetail?jobId=12345678&keyword=x")).toBe("job51:12345678");
    expect(jobUrlKey("https://we.51job.com/pc/search?keyword=x")).not.toContain("job51:");
    expect(jobUrlKey("https://we.51job.com/pc/search?keyword=x"))
      .not.toBe(jobUrlKey("https://we.51job.com/pc/jobdetail?jobId=12345678&keyword=x"));
    expect(jobUrlKey("https://www.51job.com/company/12345678.html")).not.toContain("job51:");
    expect(jobUrlKey("https://jobs.51job.com/company/12345678.html")).not.toContain("job51:");
  });
});
