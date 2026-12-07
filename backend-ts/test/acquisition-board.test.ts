import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { AcquisitionRunContext, AdapterFetchInput } from "@offeru/core";

import { BossAdapter } from "../src/routes/companion/acquisition/adapters/boss";
import { LoginStateBoardAdapter } from "../src/routes/companion/acquisition/board/login-state-adapter";
import { ensureBoardProfileDir, profileMode } from "../src/routes/companion/acquisition/board/profile-dir";
import { BOSS_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/boss";
import { JOB51_SITE_PROFILE } from "../src/routes/companion/acquisition/board/profiles/job51";
import { createAcquisitionRuntime } from "../src/routes/companion/acquisition";
import { BoardBrowserSidecar, type BoardDriver, type BoardPage, type BoardResponse } from "../src/routes/companion/acquisition/board/sidecar";
import { SqliteCoreStore } from "../src/store";

const ctx: AcquisitionRunContext = { actor: "agent", now: "2026-12-06T10:00:00.000Z", today: "2026-12-06" };

function input(overrides: Partial<AdapterFetchInput> = {}): AdapterFetchInput {
  return { keywords: ["算法"], location: "北京", max_results: 5, hire_type: "any", ...overrides };
}

function actionsOf(result: { action_required?: unknown }): Array<Record<string, unknown>> {
  return Array.isArray(result.action_required) ? result.action_required as Array<Record<string, unknown>> : result.action_required ? [result.action_required as Record<string, unknown>] : [];
}

function response(url: string, body: unknown, status = 200): BoardResponse {
  return {
    url: () => url,
    status: () => status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function page(options: {
  cookies?: Array<{ name: string; value: string }>;
  responses?: BoardResponse[];
  content?: string;
} = {}): BoardPage {
  const queue = options.responses ?? [];
  return {
    goto: vi.fn(async () => undefined),
    waitForResponse: vi.fn(async () => queue.shift() ?? response("about:blank", {})),
    waitForTimeout: vi.fn(async () => undefined),
    cookies: vi.fn(async () => options.cookies ?? []),
    url: () => "https://www.zhipin.com/web/geek/job",
    content: vi.fn(async () => options.content ?? "<html></html>"),
  };
}

function sidecar(p: BoardPage): BoardBrowserSidecar {
  return {
    withPage: async (_source: string, fn: (page: BoardPage) => Promise<unknown>) => fn(p),
  } as unknown as BoardBrowserSidecar;
}

function bossPayload(): unknown {
  return {
    code: 0,
    zpData: {
      jobList: [{
        encryptJobId: "abc123",
        jobName: "算法工程师",
        brandName: "某公司",
        cityName: "北京",
        salaryDesc: "30-50K",
        jobLabels: ["AI"],
        securityId: "sec",
        lid: "lid",
      }],
      hasMore: false,
    },
  };
}

describe("login-state board base", () => {
  it("maps BOSS list payload and keeps tenant/source-local id", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], responses: [response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", bossPayload())] });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined, random: () => 0 });
    const result = await adapter.fetch(input(), ctx);

    expect(result.status).toBe("completed");
    expect(result.items[0]).toMatchObject({
      source: "boss",
      source_job_id: "abc123",
      title: "算法工程师",
      company: "某公司",
      location: "北京",
      salary: "30-50K",
      url: expect.stringContaining("job_detail/abc123.html"),
    });
  });

  it("returns login_required before navigating when wt2 is missing", async () => {
    const p = page({ cookies: [] });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined });
    const result = await adapter.fetch(input(), ctx);

    expect(result.status).toBe("waiting_user_action");
    expect(actionsOf(result)[0]).toMatchObject({ source: "boss", kind: "login_required" });
    expect(result.items).toHaveLength(0);
  });

  it("does not treat a job titled 安全验证 as a challenge", async () => {
    const body = { code: 0, zpData: { jobList: [{ encryptJobId: "safe1", jobName: "安全验证算法工程师", brandName: "安全公司", cityName: "北京" }], hasMore: false } };
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], responses: [response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", body)] });
    const result = await new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined }).fetch(input(), ctx);
    expect(result.status).toBe("completed");
    expect(result.items[0]?.title).toBe("安全验证算法工程师");
  });

  it("classifies a stale-cookie BOSS login page as login_required, not verification", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], content: '<div class="boss-login">请登录</div>' });
    p.url = () => "https://www.zhipin.com/web/user/?ka=header-login";
    p.waitForResponse = vi.fn(async () => { throw new Error("timeout"); }) as never;
    p.waitForTimeout = vi.fn(async () => undefined) as never;
    const result = await new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined }).fetch(input(), ctx);
    expect(actionsOf(result)[0]).toMatchObject({ source: "boss", kind: "login_required" });
    expect(actionsOf(result)[0].cooldown_minutes).toBeUndefined();
  });

  it("stops on BOSS risk code 37 with a cooldown action", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], responses: [response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", { code: 37 })] });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined });
    const result = await adapter.fetch(input(), ctx);

    expect(result.status).toBe("waiting_user_action");
    expect(actionsOf(result)[0]).toMatchObject({
      source: "boss",
      kind: "risk_locked",
      cooldown_minutes: 360,
    });
  });

  it("treats BOSS code 36 as a solvable challenge, not a hard lock", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], responses: [response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", { code: 36 })] });
    const result = await new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined }).fetch(input(), ctx);
    expect(actionsOf(result)[0]).toMatchObject({ kind: "verification_required" });
    expect(actionsOf(result)[0].cooldown_minutes).toBeUndefined();
  });

  it("treats BOSS code 9 as the same persistent risk lock", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], responses: [response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", { code: 9 })] });
    const result = await new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined }).fetch(input(), ctx);
    expect(actionsOf(result)[0]).toMatchObject({ kind: "risk_locked", cooldown_minutes: 360 });
  });

  it("classifies a verification page when no list XHR arrives", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], content: '<div class="geetest_panel"></div>' });
    p.waitForResponse = vi.fn(async () => { throw new Error("timeout"); }) as never;
    p.goto = vi.fn(async () => undefined) as never;
    const result = await new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined }).fetch(input(), ctx);
    expect(result.status).toBe("waiting_user_action");
    expect(actionsOf(result)[0]).toMatchObject({ kind: "verification_required" });
    expect(actionsOf(result)[0].cooldown_minutes).toBeUndefined();
  });

  it("uses BOSS 30–60s pacing between pages", async () => {
    const sleep = vi.fn(async () => undefined);
    const p = page({
      cookies: [{ name: "wt2", value: "ok" }],
      responses: [
        response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", { code: 0, zpData: { jobList: [{ encryptJobId: "1", jobName: "算法工程师" }], hasMore: true } }),
        response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", { code: 0, zpData: { jobList: [{ encryptJobId: "2", jobName: "算法专家" }], hasMore: false } }),
      ],
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep, random: () => 0.5 });
    const result = await adapter.fetch(input({ max_results: 10 }), ctx);

    expect(result.items).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(45_000);
  });

  it("does not treat 51job's anonymous guid cookie as a login", async () => {
    const anonymous = page({ cookies: [{ name: "guid", value: "visitor" }] });
    const result = await new LoginStateBoardAdapter(JOB51_SITE_PROFILE, { sidecar: sidecar(anonymous), sleep: async () => undefined }).fetch(input(), ctx);
    expect(result.status).toBe("waiting_user_action");
    expect(actionsOf(result)[0]).toMatchObject({ source: "job51", kind: "login_required" });
  });

  it("classifies BOSS verify.html as a verification challenge, not a dead login", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }] });
    p.url = () => "https://www.zhipin.com/web/passport/zp/verify.html?code=36";
    p.waitForResponse = vi.fn(async () => { throw new Error("timeout"); }) as never;
    p.waitForTimeout = vi.fn(async () => undefined) as never;
    const result = await new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sidecar(p), sleep: async () => undefined }).fetch(input(), ctx);
    expect(result.status).toBe("waiting_user_action");
    expect(actionsOf(result)[0]).toMatchObject({
      source: "boss",
      kind: "verification_required",
    });
    expect(actionsOf(result)[0].cooldown_minutes).toBeUndefined();
  });

  it("wraps the sidecar as a BOSS JobSourceAdapter", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], responses: [response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", bossPayload())] });
    const result = await new BossAdapter(sidecar(p)).fetch(input(), ctx);
    expect(result.items[0].source).toBe("boss");
  });

  it("probes boss schema and warns when CLI search is advertised but not used", async () => {
    const p = page({ cookies: [{ name: "wt2", value: "ok" }], responses: [response("https://www.zhipin.com/wapi/zpgeek/search/joblist.json", bossPayload())] });
    const probe = vi.fn(async () => ({ commands: { search: true } }));
    const result = await new BossAdapter(sidecar(p), { schemaProbe: probe }).fetch(input(), ctx);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(result.warnings?.join("")).toContain("CLI");
  });

  it("restores only login cookies and never the dynamic anti-bot tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-board-cookies-"));
    try {
      const addCookies = vi.fn(async () => undefined);
      const fakePage = page({ cookies: [{ name: "wt2", value: "ok" }] });
      let liveCookies: Array<{ name: string; value: string; domain?: string }> = [{ name: "wt2", value: "fresh", domain: ".zhipin.com" }];
      const driver: BoardDriver = {
        openPersistent: async () => ({
          newPage: async () => fakePage,
          cookies: async () => liveCookies,
          addCookies,
          close: async () => undefined,
        }),
      };
      const sidecar = new BoardBrowserSidecar(dir, { driver });
      sidecar.rememberCookies("boss", [
        { name: "wt2", value: "ok", domain: ".zhipin.com" },
        { name: "__zp_stoken__", value: "stale", domain: ".zhipin.com" },
        { name: "acw_tc", value: "stale", domain: ".zhipin.com" },
      ]);
      // A live login cookie is fresher than the remembered one; never overwrite it.
      await sidecar.withPage("boss", async () => undefined, { cookieNames: ["wt2", "__zp_stoken__", "acw_tc"] });
      expect(addCookies).not.toHaveBeenCalled();

      // The session cookie is gone after a window close; restore only that login cookie.
      liveCookies = [];
      await sidecar.withPage("boss", async () => undefined, { cookieNames: ["wt2", "__zp_stoken__", "acw_tc"] });
      expect(addCookies).toHaveBeenCalledWith([{ name: "wt2", value: "ok", domain: ".zhipin.com" }]);
      // Nothing about the login was written next to the profile.
      expect(existsSync(join(ensureBoardProfileDir(dir, "boss"), "offeru-cookies.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates an isolated 0700-ish profile directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-board-"));
    try {
      const profile = ensureBoardProfileDir(dir, "boss");
      expect(profile).toContain("profiles");
      if (process.platform === "win32") expect(profileMode(profile)).toBeGreaterThan(0);
      else expect(profileMode(profile)).toBe(0o700);
      expect(statSync(profile).isDirectory()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers all four login boards as default-off in the runtime", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = createAcquisitionRuntime({
      store,
      db: store.db,
      fetcher: null,
      sourceEnabled: (id) => id !== "boss" && id !== "zhilian" && id !== "job51" && id !== "liepin",
      consent: () => false,
      dataDir: mkdtempSync(join(tmpdir(), "offeru-board-runtime-")),
    });
    for (const id of ["boss", "zhilian", "job51", "liepin"]) {
      expect(runtime.sources().find((source) => source.id === id)).toMatchObject({ enabled: false, ready: true });
    }
    store.close();
  });
});
