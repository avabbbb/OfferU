import { describe, expect, it } from "vitest";

import type { AcquisitionRunContext, AdapterFetchInput } from "@offeru/core";

import { LoginStateBoardAdapter } from "../src/routes/companion/acquisition/board/login-state-adapter";
import { JOB51_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/job51";
import { LIEPIN_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/liepin";
import { ZHILIAN_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/zhilian";
import type { BoardBrowserSidecar, BoardPage, BoardResponse } from "../src/routes/companion/acquisition/board/sidecar";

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
    expect(result.items[0]).toMatchObject({ source: "zhilian", source_job_id: "Z1", title: "算法工程师", company: "甲公司", location: "北京" });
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
    expect(result.items[0]).toMatchObject({ source: "liepin", source_job_id: "L1", title: "算法专家", company: "乙公司", location: "上海", url: "https://www.liepin.com/a/L1.shtml", posted_at: "2026-12-01" });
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
    expect(result.items[0]).toMatchObject({ source: "job51", source_job_id: "J1", title: "算法研究员", company: "丙公司", location: "深圳" });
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
