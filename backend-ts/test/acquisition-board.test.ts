import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  MemoryAcquisitionStateStore,
  jobUrlKey,
  validateAcquisitionInput,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
} from "@offeru/core";
import { MemoryCoreStore } from "../../packages/sync/src/memory-store";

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
    const { page: p } = routePage({
      list: () => bossPayload(),
      detail: (id) => bossDetailPayload(id, { jobName: "算法工程师", brandName: "某公司", salaryDesc: "30-50K" }),
    });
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
    const { page: p } = routePage({
      list: () => body,
      detail: (id) => bossDetailPayload(id, { jobName: "安全验证算法工程师", brandName: "安全公司" }),
    });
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
    const { page: p } = routePage({
      list: (url) => {
        const pageNo = Number(url.searchParams.get("page") ?? "1");
        return pageNo === 1
          ? { code: 0, zpData: { jobList: [{ encryptJobId: "1", jobName: "算法工程师", brandName: "甲公司", cityName: "北京" }], hasMore: true } }
          : { code: 0, zpData: { jobList: [{ encryptJobId: "2", jobName: "算法专家", brandName: "乙公司", cityName: "北京" }], hasMore: false } };
      },
      detail: (id) => bossDetailPayload(id, { jobName: id === "1" ? "算法工程师" : "算法专家" }),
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
    const { page: p } = routePage({
      list: () => bossPayload(),
      detail: (id) => bossDetailPayload(id, { jobName: "算法工程师", brandName: "某公司", salaryDesc: "30-50K" }),
    });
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

// ── Part B-3 traffic guard, multi-keyword, verified BOSS Stage-2 ──

function trafficStore(initial: Record<string, unknown> | null = null) {
  let record: Record<string, unknown> | null = initial ? { ...initial } : null;
  return {
    get: async (source: string) => (record && record.source === source ? { ...record } : null),
    put: async (next: Record<string, unknown>) => { record = { ...next }; },
    snapshot: () => (record ? { ...record } : null),
  };
}

function routePage(options: {
  cookies?: Array<{ name: string; value: string }>;
  list: (url: URL, keyword: string) => unknown;
  listNonJson?: (url: URL) => boolean;
  detail?: (id: string, url: string) => unknown;
  html?: (url: string) => string;
  onGoto?: (url: string) => void;
  gotoError?: (url: string) => Error | null;
  resolveUrl?: (url: string) => string;
}): { page: BoardPage; gotoUrls: string[] } {
  let currentUrl = "about:blank";
  const gotoUrls: string[] = [];
  const waiters: Array<{ predicate: (response: BoardResponse) => boolean; resolve: (response: BoardResponse) => void; reject: (error: Error) => void }> = [];
  const makeResponse = (url: string, body: unknown, nonJson = false): BoardResponse => ({
    url: () => url,
    status: () => 200,
    json: async () => {
      if (nonJson) throw new SyntaxError("Unexpected token");
      return body;
    },
    text: async () => (nonJson ? "not json" : JSON.stringify(body)),
  });
  const candidatesForCurrent = (): BoardResponse[] => {
    if (/zhipin\.com\/web\/geek\/job/.test(currentUrl)) {
      const parsed = new URL(currentUrl, "https://www.zhipin.com");
      const keyword = parsed.searchParams.get("query") ?? "";
      const body = options.list(parsed, keyword);
      if (body === undefined || body === null) return [];
      return [makeResponse(
        `https://www.zhipin.com/wapi/zpgeek/search/joblist.json?page=${parsed.searchParams.get("page") ?? "1"}`,
        body,
        options.listNonJson?.(parsed) === true,
      )];
    }
    if (/job_detail\//.test(currentUrl)) {
      const match = /job_detail\/([^/.]+)\.html/.exec(currentUrl);
      const id = decodeURIComponent(match?.[1] ?? "");
      const body = options.detail?.(id, currentUrl);
      if (body === undefined || body === null) return [];
      return [makeResponse(`https://www.zhipin.com/wapi/zpgeek/job/detail.json?id=${encodeURIComponent(id)}`, body)];
    }
    return [];
  };
  const flushWaiters = (): void => {
    if (!waiters.length) return;
    const candidates = candidatesForCurrent();
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      const found = candidates.find((candidate) => waiter.predicate(candidate));
      waiters.splice(index, 1);
      if (found) waiter.resolve(found);
      else waiter.reject(new Error("no matching replay response"));
    }
  };
  const htmlFor = (): string => options.html?.(currentUrl) ?? "<html></html>";
  const page: BoardPage = {
    goto: vi.fn(async (url: string) => {
      const error = options.gotoError?.(url) ?? null;
      if (error) throw error;
      options.onGoto?.(url);
      currentUrl = options.resolveUrl?.(url) ?? url;
      gotoUrls.push(url);
      flushWaiters();
    }),
    waitForResponse: vi.fn((predicate: (response: BoardResponse) => boolean) => new Promise<BoardResponse>((resolve, reject) => {
      waiters.push({ predicate, resolve, reject });
    })),
    waitForTimeout: vi.fn(async () => undefined),
    cookies: vi.fn(async () => options.cookies ?? [{ name: "wt2", value: "ok" }]),
    url: () => currentUrl,
    content: vi.fn(async () => htmlFor()),
    hasSelector: vi.fn(async (selector: string) => htmlFor().includes(selector.replace(/^[.#]/, ""))),
    waitForSelector: vi.fn(async (selector: string) => htmlFor().includes(selector.replace(/^[.#]/, ""))),
  };
  return { page, gotoUrls };
}

function spySidecar(page: BoardPage) {
  return {
    sidecar: { withPage: vi.fn(async (_source: string, fn: (p: BoardPage) => Promise<unknown>) => fn(page)) } as unknown as BoardBrowserSidecar,
    withPage: vi.fn(async (_source: string, fn: (p: BoardPage) => Promise<unknown>) => fn(page)),
  };
}

const bossDetailPayload = (id: string, overrides: Record<string, unknown> = {}): unknown => ({
  code: 0,
  zpData: {
    jobInfo: {
      encryptJobId: id,
      jobName: "AI产品经理",
      brandName: "甲公司",
      cityName: "北京",
      salaryDesc: "25-35K",
      jobDescription: "岗位职责：负责AI产品经理相关工作，要求本科及以上学历，每周到岗四天，具备良好沟通能力。",
      address: "北京市海淀区中关村",
      jobStatus: 1,
      ...overrides,
    },
  },
});

const boardCtx: AcquisitionRunContext = {
  actor: "agent",
  now: "2026-12-25T10:00:00+08:00",
  today: "2026-12-25",
  deadline_at: Date.now() + 120_000,
};

describe("login-state-board traffic guard and Stage-2", () => {
  it("queries and fairly represents all keywords when each page has 20-30 cards and max_results=30", async () => {
    const keywords = ["AI产品经理", "大模型PM", "产品实习"];
    const { page, gotoUrls } = routePage({
      list: (url, keyword) => ({
        code: 0,
        zpData: {
          jobList: Array.from({ length: 25 }, (_, index) => ({
            encryptJobId: `${keyword}_${index}`,
            jobName: `${keyword}岗位${index}`,
            brandName: `公司${index}`,
            cityName: "北京",
            salaryDesc: "面议",
            lid: "lid",
            securityId: "sec",
          })),
          hasMore: false,
        },
      }),
      detail: (id) => bossDetailPayload(id, {
        jobName: `${id}详情`,
        jobDescription: `岗位职责：${id} 负责产品规划与落地，要求本科及以上学历，每周到岗四天，具备良好沟通能力。`,
      }),
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
      random: () => 0,
    });
    const result = await adapter.fetch({
      keywords,
      location: "北京",
      max_results: 30,
      hire_type: "any",
    }, boardCtx);

    const queried = new Set(
      gotoUrls
        .filter((url) => /web\/geek\/job\?/.test(url))
        .map((url) => new URL(url).searchParams.get("query")),
    );
    for (const keyword of keywords) expect(queried.has(keyword)).toBe(true);
    expect(gotoUrls.filter((url) => /web\/geek\/job\?/.test(url))).toHaveLength(3);

    // Per-run cap = 16 ops (3 list pages + 13 paid detail ops) => 13 full-JD items;
    // remaining queued candidates stay in the cursor instead of being emitted as no-JD previews.
    expect(result.items).toHaveLength(13);
    expect(result.items.every((item) => (item.jd ?? "").trim().length >= 15)).toBe(true);
    for (const keyword of keywords) {
      const keywordItems = result.items.filter((item) => (item.source_job_id ?? "").startsWith(`${keyword}_`));
      expect(keywordItems.length, keyword).toBeGreaterThanOrEqual(4);
    }
    expect(result.status).toBe("partial");
    const cursor = JSON.parse(result.cursor!) as { pending?: unknown[][] };
    expect(cursor.pending?.reduce((sum, queue) => sum + queue.length, 0)).toBeGreaterThan(0);
  });

  it("anchors the cursor at the list start and resumes unprocessed BOSS candidates on the next run", async () => {
    const keyword = "AI产品经理";
    const detailCalls: string[] = [];
    const { page, gotoUrls } = routePage({
      list: () => ({
        code: 0,
        zpData: {
          jobList: Array.from({ length: 30 }, (_, index) => ({
            encryptJobId: `job_${index}`,
            jobName: `${keyword}${index}`,
            brandName: `公司${index}`,
            cityName: "北京",
            salaryDesc: "面议",
            lid: "lid",
            securityId: "sec",
          })),
          hasMore: false,
        },
      }),
      detail: (id) => {
        detailCalls.push(id);
        return bossDetailPayload(id, {
          jobName: `${keyword}${id}`,
          jobDescription: `岗位职责：${id} 负责AI产品相关工作，要求本科及以上学历，每周到岗四天，具备良好沟通能力。`,
        });
      },
    });
    const store = trafficStore(null);
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
    });

    const first = await adapter.fetch({
      keywords: [keyword],
      location: "北京",
      max_results: 30,
      hire_type: "any",
    }, {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });

    expect(first.status).toBe("partial");
    expect(first.cursor).toBeTruthy();
    const firstFull = first.items.filter((item) => (item.jd ?? "").trim().length >= 15);
    expect(firstFull).toHaveLength(15);
    expect(detailCalls).toHaveLength(15);
    expect(first.items).toHaveLength(15);
    expect(JSON.parse(first.cursor!).pending?.[0]).toHaveLength(15);
    expect(store.snapshot()?.daily_ops).toBe(16);

    const knownKeys = new Set<string>();
    for (const item of firstFull) {
      knownKeys.add(`boss:${item.source_job_id}`);
      knownKeys.add(String(item.source_job_id));
      knownKeys.add(jobUrlKey(item.url));
    }

    const gotoCountBeforeSecond = gotoUrls.length;
    const second = await adapter.fetch({
      keywords: [keyword],
      location: "北京",
      max_results: 30,
      hire_type: "any",
      cursor: first.cursor,
    }, {
      ...boardCtx,
      known_keys: knownKeys,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });

    expect(second.status).toBe("completed");
    expect(second.cursor).toBeNull();
    expect(second.items).toHaveLength(15);
    expect(second.items.every((item) => (item.jd ?? "").trim().length >= 15)).toBe(true);
    expect(detailCalls).toHaveLength(30);
    expect(new Set(detailCalls).size).toBe(30);
    expect(detailCalls.slice(0, 15).every((id) => !detailCalls.slice(15).includes(id))).toBe(true);

    const secondDetailGotos = gotoUrls.slice(gotoCountBeforeSecond).filter((url) => /job_detail\//.test(url));
    expect(secondDetailGotos).toHaveLength(15);
    const recovered = new Set([
      ...firstFull.map((item) => item.source_job_id),
      ...second.items.map((item) => item.source_job_id),
    ]);
    expect(recovered.size).toBe(30);
    expect(store.snapshot()?.daily_ops).toBe(31);
  });

  it("recovers all candidates across chained runs without list-budget livelock", async () => {
    const keywords = ["AI产品经理", "大模型PM"];
    const pagesPerKeyword = 8;
    const cardsPerPage = 20;
    const keywordSlots = new Map(keywords.map((keyword, index) => [keyword, index]));
    const detailCalls: string[] = [];
    const closedIds = new Set<string>();
    const failingIds = new Set<string>();
    const validIds = new Set<string>();
    for (let slot = 0; slot < keywords.length; slot += 1) {
      for (let page = 1; page <= pagesPerKeyword; page += 1) {
        for (let index = 0; index < cardsPerPage; index += 1) {
          const id = `kw${slot}_p${page}_${index}`;
          if (index === 0) closedIds.add(id);
          else if (index === 1) failingIds.add(id);
          else validIds.add(id);
        }
      }
    }
    const { page, gotoUrls } = routePage({
      list: (url, keyword) => {
        const pageNo = Number(url.searchParams.get("page") ?? "1");
        const slot = keywordSlots.get(keyword) ?? 0;
        const jobList = pageNo > pagesPerKeyword
          ? []
          : Array.from({ length: cardsPerPage }, (_, index) => ({
            encryptJobId: `kw${slot}_p${pageNo}_${index}`,
            jobName: `${keyword}岗位${pageNo}_${index}`,
            brandName: `公司${slot}_${pageNo}_${index}`,
            cityName: "北京",
            salaryDesc: "面议",
            lid: "lid",
            securityId: "sec",
          }));
        return { code: 0, zpData: { jobList, hasMore: pageNo < pagesPerKeyword } };
      },
      detail: (id) => {
        detailCalls.push(id);
        const match = /^kw(\d+)_p(\d+)_(\d+)$/.exec(id);
        const index = Number(match?.[3] ?? "-1");
        if (index === 1) return undefined;
        if (index === 0) {
          return bossDetailPayload(id, { jobName: `关闭${id}`, jobStatus: 0, jobDescription: "" });
        }
        return bossDetailPayload(id, {
          jobName: `${id}岗位`,
          jobDescription: `岗位职责：${id} 负责产品规划与落地，要求本科及以上学历，每周到岗四天，具备良好沟通能力。`,
        });
      },
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
    });
    const knownKeys = new Set<string>();
    const recoveredIds = new Set<string>();
    let cursor: string | null = null;
    let previousCursor: string | null = null;
    let runs = 0;
    let last: AdapterFetchResult | null = null;

    while (runs < 60) {
      runs += 1;
      const gotoBefore = gotoUrls.length;
      const detailBefore = detailCalls.length;
      const result = await adapter.fetch({
        keywords,
        location: "北京",
        max_results: 30,
        hire_type: "any",
        cursor,
      }, {
        ...boardCtx,
        known_keys: knownKeys,
      });
      const runGotos = gotoUrls.length - gotoBefore;
      const runDetailCalls = detailCalls.length - detailBefore;
      expect(runGotos).toBeLessThanOrEqual(16);
      expect(result.items.length).toBeLessThanOrEqual(30);

      for (const item of result.items) {
        if (item.source_job_id) {
          knownKeys.add(`boss:${item.source_job_id}`);
          knownKeys.add(item.source_job_id);
          knownKeys.add(jobUrlKey(item.url));
        }
        if ((item.jd ?? "").trim().length >= 15) recoveredIds.add(String(item.source_job_id));
      }
      last = result;
      if (result.cursor === null || result.cursor === undefined) break;
      expect(Buffer.byteLength(result.cursor, "utf8")).toBeLessThan(64 * 1024);
      if (runs > 1) {
        const livelock = runDetailCalls === 0 && result.cursor === previousCursor && result.items.length === 0;
        expect(livelock, `run ${runs} made no progress`).toBe(false);
        expect(result.cursor !== previousCursor || result.items.length > 0 || runDetailCalls > 0, `run ${runs}`).toBe(true);
      }
      previousCursor = result.cursor;
      cursor = result.cursor;
    }

    expect(runs).toBeGreaterThanOrEqual(20);
    expect(last?.status).toBe("completed");
    expect(last?.cursor ?? null).toBeNull();
    expect(recoveredIds.size).toBe(validIds.size);
    expect([...recoveredIds].every((id) => validIds.has(id))).toBe(true);
    expect(detailCalls).toHaveLength(closedIds.size + failingIds.size + validIds.size);
    expect(new Set(detailCalls).size).toBe(detailCalls.length);
  });

  function stage2ReproFixture(options: {
    firstPageDetail?: (id: string) => "full" | "closed" | "fail";
    pendingDetail?: (id: string) => "full" | "closed" | "fail";
    page2Mode?: { kind: "none" | "data" | "throw" | "login" | "verify-dom" | "non-json" | "risk"; code?: number };
  } = {}) {
    const detailCalls: string[] = [];
    const page1Cards = Array.from({ length: 30 }, (_, index) => ({
      encryptJobId: `p1_${index}`,
      jobName: `AI产品经理一页岗位${index}`,
      brandName: `一页公司${index}`,
      cityName: "北京",
      salaryDesc: "面议",
      lid: "lid",
      securityId: "sec",
    }));
    const page2Cards = Array.from({ length: 10 }, (_, index) => ({
      encryptJobId: `p2_${index}`,
      jobName: `AI产品经理二页岗位${index}`,
      brandName: `二页公司${index}`,
      cityName: "北京",
      salaryDesc: "面议",
      lid: "lid",
      securityId: "sec",
    }));
    const isListPage2 = (url: URL | string): boolean => {
      const text = typeof url === "string" ? url : url.href;
      return /\/web\/geek\/job\?/.test(text) && /[?&]page=2(?:&|$)/.test(text);
    };
    const page2Mode = options.page2Mode ?? { kind: "none" as const };
    const statusOf = (id: string): "full" | "closed" | "fail" => {
      const match = /^p1_(\d+)$/.exec(id);
      if (!match) return "full";
      const index = Number(match[1]);
      return (index < 15 ? options.firstPageDetail?.(id) : options.pendingDetail?.(id)) ?? "full";
    };
    const route = routePage({
      list: (url) => {
        const pageNo = Number(url.searchParams.get("page") ?? "1");
        if (pageNo >= 2) {
          if (page2Mode.kind === "data" || page2Mode.kind === "non-json") {
            return { code: 0, zpData: { jobList: page2Cards, hasMore: false } };
          }
          if (page2Mode.kind === "risk") return { code: page2Mode.code ?? 37 };
          return undefined;
        }
        return { code: 0, zpData: { jobList: page1Cards, hasMore: true } };
      },
      listNonJson: (url) => page2Mode.kind === "non-json" && isListPage2(url),
      detail: (id) => {
        detailCalls.push(id);
        const status = statusOf(id);
        if (status === "fail") return undefined;
        if (status === "closed") return bossDetailPayload(id, { jobName: "已关闭岗位", jobStatus: 0, jobDescription: "" });
        return bossDetailPayload(id, {
          jobName: id,
          jobDescription: `岗位职责：${id} 负责产品规划与落地，要求本科及以上学历，每周到岗四天，具备良好沟通能力。`,
        });
      },
      html: (url) => {
        if (page2Mode.kind === "login" && /\/web\/user\/\?ka=header-login/.test(url)) {
          return '<div class="boss-login">请登录</div>';
        }
        if (page2Mode.kind === "verify-dom" && isListPage2(url)) {
          return '<div class="geetest_panel"></div>';
        }
        return "<html></html>";
      },
      gotoError: (url) => (page2Mode.kind === "throw" && isListPage2(url) ? new Error("page2 network error") : null),
      resolveUrl: (url) => (page2Mode.kind === "login" && isListPage2(url)
        ? "https://www.zhipin.com/web/user/?ka=header-login"
        : url),
    });
    return { ...route, detailCalls, page1Cards, page2Cards };
  }

  function addKnownItems(knownKeys: Set<string>, items: AdapterFetchResult["items"]): void {
    for (const item of items) {
      if (!item.source_job_id) continue;
      knownKeys.add(`boss:${item.source_job_id}`);
      knownKeys.add(item.source_job_id);
      knownKeys.add(jobUrlKey(item.url));
    }
  }

  it("keeps already-detailed items when a resumed run times out on the next list page", async () => {
    const fixture = stage2ReproFixture({
      firstPageDetail: (id) => {
        const index = Number(id.slice(3));
        if (index === 3) return "closed";
        if (index === 7) return "fail";
        return "full";
      },
      pendingDetail: () => "full",
      page2Mode: { kind: "none" },
    });
    const store = trafficStore(null);
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(fixture.page).sidecar,
      sleep: async () => undefined,
      random: () => 0,
    });

    const first = await adapter.fetch({
      keywords: ["AI产品经理"],
      location: "北京",
      max_results: 30,
      hire_type: "any",
    }, {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(first.status).toBe("partial");
    expect(fixture.detailCalls).toHaveLength(15);
    const firstCursor = JSON.parse(first.cursor!) as { p?: number; k?: number; pending?: unknown[][] };
    expect(firstCursor.p).toBe(2);
    expect(firstCursor.k).toBe(0);
    expect(firstCursor.pending?.[0]).toHaveLength(15);
    const firstWarnings = first.warnings?.join("\n") ?? "";
    expect(firstWarnings).toContain("已跳过 1 条已关闭岗位");
    expect(firstWarnings).toContain("detail_fetch_failed：1 条岗位详情未取到，已跳过无 JD 岗位");
    expect(first.items.some((item) => item.source_job_id === "p1_3")).toBe(false);
    expect(first.items).toHaveLength(13);
    expect(first.items.every((item) => (item.jd ?? "").trim().length >= 15)).toBe(true);

    const knownKeys = new Set<string>();
    addKnownItems(knownKeys, first.items);

    const second = await adapter.fetch({
      keywords: ["AI产品经理"],
      location: "北京",
      max_results: 30,
      hire_type: "any",
      cursor: first.cursor,
    }, {
      ...boardCtx,
      known_keys: knownKeys,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(second.status).toBe("partial");
    expect(second.warnings?.join("\n") ?? "").toContain("没有等到列表响应");
    expect(second.items).toHaveLength(15);
    expect(second.items.every((item) => (item.jd ?? "").trim().length >= 15)).toBe(true);
    expect(new Set(second.items.map((item) => item.source_job_id))).toEqual(
      new Set(Array.from({ length: 15 }, (_, index) => `p1_${15 + index}`)),
    );
    expect(fixture.detailCalls).toHaveLength(30);
    const secondCursor = JSON.parse(second.cursor!) as { p?: number; k?: number; a?: number[]; pending?: unknown };
    expect(secondCursor).toMatchObject({ p: 2, k: 0, a: [1] });
    expect(secondCursor.pending).toBeUndefined();
    addKnownItems(knownKeys, second.items);

    const page2Fixture = stage2ReproFixture({ page2Mode: { kind: "data" } });
    const page2Adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page2Fixture.page).sidecar,
      sleep: async () => undefined,
      random: () => 0,
    });
    const third = await page2Adapter.fetch({
      keywords: ["AI产品经理"],
      location: "北京",
      max_results: 30,
      hire_type: "any",
      cursor: second.cursor,
    }, {
      ...boardCtx,
      known_keys: knownKeys,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(third.status).toBe("completed");
    expect(third.cursor).toBeNull();
    expect(third.items).toHaveLength(10);
    expect(third.items.every((item) => (item.jd ?? "").trim().length >= 15)).toBe(true);
    expect(page2Fixture.detailCalls.every((id) => id.startsWith("p2_"))).toBe(true);
    expect(page2Fixture.detailCalls).toHaveLength(10);

    const recoveredIds = new Set(
      [...first.items, ...second.items, ...third.items].map((item) => item.source_job_id),
    );
    const expectedIds = new Set([
      ...Array.from({ length: 30 }, (_, index) => `p1_${index}`).filter((id) => id !== "p1_3" && id !== "p1_7"),
      ...Array.from({ length: 10 }, (_, index) => `p2_${index}`),
    ]);
    expect(recoveredIds).toEqual(expectedIds);
    expect(recoveredIds.has("p1_3")).toBe(false);
    expect(recoveredIds.has("p1_7")).toBe(false);
    const fullJdIds = new Set(
      [...first.items, ...second.items, ...third.items]
        .filter((item) => (item.jd ?? "").trim().length >= 15)
        .map((item) => item.source_job_id),
    );
    expect(fullJdIds.size).toBe(38);
  });

  it.each([
    {
      name: "goto throws",
      page2Mode: { kind: "throw" as const },
      expectedStatus: "waiting_user_action",
      expectedAction: "risk_locked",
      expectedWarning: "页面打开失败",
      expectManualHold: false,
    },
    {
      name: "goto lands on a classified login page",
      page2Mode: { kind: "login" as const },
      expectedStatus: "waiting_user_action",
      expectedAction: "login_required",
      expectedWarning: null,
      expectManualHold: false,
    },
    {
      name: "no response timeout classified as verification challenge",
      page2Mode: { kind: "verify-dom" as const },
      expectedStatus: "waiting_user_action",
      expectedAction: "verification_required",
      expectedWarning: null,
      expectManualHold: true,
    },
    {
      name: "non-JSON list response",
      page2Mode: { kind: "non-json" as const },
      expectedStatus: "partial",
      expectedAction: null,
      expectedWarning: "列表响应不是 JSON",
      expectManualHold: false,
    },
    {
      name: "risk payload code 37",
      page2Mode: { kind: "risk" as const, code: 37 },
      expectedStatus: "waiting_user_action",
      expectedAction: "risk_locked",
      expectedWarning: null,
      expectManualHold: true,
    },
    {
      name: "risk payload code 36",
      page2Mode: { kind: "risk" as const, code: 36 },
      expectedStatus: "waiting_user_action",
      expectedAction: "verification_required",
      expectedWarning: null,
      expectManualHold: true,
    },
  ])("keeps already-detailed items and detail warnings on list early return: $name", async ({
    page2Mode,
    expectedStatus,
    expectedAction,
    expectedWarning,
    expectManualHold,
  }) => {
    const fixture = stage2ReproFixture({
      pendingDetail: (id) => {
        const index = Number(id.slice(3));
        if (index === 18) return "closed";
        if (index === 22) return "fail";
        return "full";
      },
      page2Mode,
    });
    const store = trafficStore(null);
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(fixture.page).sidecar,
      sleep: async () => undefined,
      random: () => 0,
    });
    const first = await adapter.fetch({
      keywords: ["AI产品经理"],
      location: "北京",
      max_results: 30,
      hire_type: "any",
    }, {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(first.status).toBe("partial");
    expect(first.items).toHaveLength(15);
    expect(first.items.every((item) => (item.jd ?? "").trim().length >= 15)).toBe(true);
    expect(JSON.parse(first.cursor!).pending[0]).toHaveLength(15);

    const second = await adapter.fetch({
      keywords: ["AI产品经理"],
      location: "北京",
      max_results: 30,
      hire_type: "any",
      cursor: first.cursor,
    }, {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(second.status).toBe(expectedStatus);
    const emittedIds = second.items.map((item) => item.source_job_id);
    const expectedIds = Array.from({ length: 15 }, (_, index) => `p1_${15 + index}`)
      .filter((id) => id !== "p1_18" && id !== "p1_22");
    expect(new Set(emittedIds)).toEqual(new Set(expectedIds));
    expect(second.items.find((item) => item.source_job_id === "p1_18")).toBeUndefined();
    expect(second.items.find((item) => item.source_job_id === "p1_22")).toBeUndefined();
    const fullJd = second.items.filter((item) => (item.jd ?? "").trim().length >= 15);
    expect(fullJd).toHaveLength(13);

    const warnings = second.warnings?.join("\n") ?? "";
    expect(warnings).toContain("已跳过 1 条已关闭岗位");
    expect(warnings).toContain("detail_fetch_failed：1 条岗位详情未取到，已跳过无 JD 岗位");
    if (expectedWarning) expect(warnings).toContain(expectedWarning);
    if (expectedAction) {
      expect(actionsOf(second)[0]).toMatchObject({ source: "boss", kind: expectedAction });
    } else {
      expect(second.action_required).toBeUndefined();
    }
    expect(store.snapshot()?.manual_resume_required).toBe(expectManualHold);

    const cursor = JSON.parse(second.cursor!) as { p?: number; k?: number; a?: number[]; pending?: unknown };
    expect(cursor).toMatchObject({ p: 2, k: 0, a: [1] });
    expect(cursor.pending).toBeUndefined();
  });

  it("queries all keywords round-robin, enriches BOSS details, marks PUA salary and drops closed jobs", async () => {
    const detailCalls: string[] = [];
    const { page, gotoUrls } = routePage({
      list: (url, keyword) => ({
        code: 0,
        zpData: {
          jobList: [
            { encryptJobId: `open_${keyword}`, jobName: `${keyword}工程师`, brandName: "甲公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
            { encryptJobId: `closed_${keyword}`, jobName: `${keyword}已关闭`, brandName: "关闭公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
            { encryptJobId: "pua_1", jobName: `${keyword}字形岗`, brandName: "字形公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
          ],
          hasMore: false,
        },
      }),
      detail: (id) => {
        detailCalls.push(id);
        if (id.startsWith("closed_")) {
          return bossDetailPayload(id, { jobName: "已关闭岗位", jobStatus: 0, jobDescription: "" });
        }
        if (id === "pua_1") {
          return bossDetailPayload(id, {
            jobName: "字形岗位",
            brandName: "字形公司",
            salaryDesc: "\ue123\ue456K",
            address: "北京市朝阳区望京",
          });
        }
        return bossDetailPayload(id);
      },
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
      random: () => 0,
    });
    const result = await adapter.fetch({
      keywords: ["AI产品经理", "大模型PM", "产品实习"],
      location: "北京",
      max_results: 10,
      hire_type: "any",
    }, boardCtx);

    const queries = new Set(
      gotoUrls
        .filter((url) => /web\/geek\/job\?/.test(url))
        .map((url) => new URL(url).searchParams.get("query")),
    );
    for (const keyword of ["AI产品经理", "大模型PM", "产品实习"]) {
      expect(queries.has(keyword)).toBe(true);
    }
    const listGotos = gotoUrls.filter((url) => /web\/geek\/job\?/.test(url));
    expect(listGotos).toHaveLength(3);

    expect(result.status).toBe("completed");
    expect(detailCalls).toEqual(expect.arrayContaining(["open_AI产品经理", "open_大模型PM", "open_产品实习", "pua_1"]));
    for (const keyword of ["AI产品经理", "大模型PM", "产品实习"]) {
      expect(detailCalls).toContain(`closed_${keyword}`);
    }
    expect(result.items).toHaveLength(4);
    expect(result.items.some((item) => item.source_job_id?.startsWith("closed_"))).toBe(false);

    const fullJd = result.items.filter((item) => (item.jd ?? "").trim().length >= 15);
    expect(fullJd).toHaveLength(4);
    expect(result.items.every((item) => (item.address ?? "").trim().length > 0)).toBe(true);

    const pua = result.items.find((item) => item.source_job_id === "pua_1")!;
    expect(pua.salary_obfuscated).toBe(true);
    expect(pua.salary).toBeUndefined();
    expect(pua.salary_raw).toContain("\ue123");
    expect(pua.address).toBe("北京市朝阳区望京");

    const clean = result.items.find((item) => item.source_job_id === "open_AI产品经理")!;
    expect(clean.salary).toBe("25-35K");
    expect(clean.salary_obfuscated).toBeUndefined();
    expect(clean.jd).toContain("AI产品经理相关工作");
  });

  it("skips known_keys at Stage 1 so known jobs never trigger detail visits", async () => {
    const detailCalls: string[] = [];
    const { page, gotoUrls } = routePage({
      list: () => ({
        code: 0,
        zpData: {
          jobList: [
            { encryptJobId: "known_by_source", jobName: "AI产品经理", brandName: "已知一", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
            { encryptJobId: "known_by_raw", jobName: "AI产品经理", brandName: "已知二", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
            { encryptJobId: "fresh_1", jobName: "AI产品经理", brandName: "新公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
          ],
          hasMore: false,
        },
      }),
      detail: (id) => {
        detailCalls.push(id);
        return bossDetailPayload(id, { brandName: "新公司" });
      },
    });
    const known = new Set([
      "boss:known_by_source",
      jobUrlKey("https://www.zhipin.com/job_detail/known_by_source.html"),
      "known_by_raw",
    ]);
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
    });
    const result = await adapter.fetch(input({ keywords: ["AI产品经理"], max_results: 10 }), {
      ...boardCtx,
      known_keys: known,
    });
    expect(result.status).toBe("completed");
    expect(detailCalls).toEqual(["fresh_1"]);
    expect(gotoUrls.filter((url) => /job_detail\//.test(url))).toHaveLength(1);
    expect(result.items.map((item) => item.source_job_id)).toEqual(["fresh_1"]);
  });

  it("falls back to DOM detail HTML for BOSS and drops closed status pages", async () => {
    const { page } = routePage({
      list: () => ({
        code: 0,
        zpData: {
          jobList: [
            { encryptJobId: "dom_job", jobName: "产品经理", brandName: "甲公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
            { encryptJobId: "dom_closed", jobName: "产品运营", brandName: "乙公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
          ],
          hasMore: false,
        },
      }),
      detail: () => undefined,
      html: (url) => {
        if (url.includes("job_detail/dom_closed")) {
          return '<html><body><div class="job-sec-text"></div><span class="job-status">已关闭</span></body></html>';
        }
        if (url.includes("job_detail/dom_job")) {
          return '<html><body><div class="job-sec-text">岗位职责：负责B端产品设计与需求分析，要求本科及以上学历，每周到岗四天。</div><span class="salary">&#xe123;&#xe456;K</span><div class="job-address">上海市浦东新区张江</div></body></html>';
        }
        return "<html></html>";
      },
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
    });
    const result = await adapter.fetch(input({ keywords: ["产品"], location: "北京", max_results: 5 }), boardCtx);
    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(item.source_job_id).toBe("dom_job");
    expect(item.jd).toContain("B端产品设计");
    expect(item.address).toBe("上海市浦东新区张江");
    expect(item.salary_obfuscated).toBe(true);
    expect(item.salary).toBeUndefined();
    expect(item.salary_raw).toContain("\ue123");
  });

  it("stops BOSS Stage-2 on the first detail that lands on /verify-slider or .geetest_panel", async () => {
    const detailGotos: string[] = [];
    const { page } = routePage({
      list: () => ({
        code: 0,
        zpData: {
          jobList: Array.from({ length: 15 }, (_, index) => ({
            encryptJobId: `v_${index}`,
            jobName: `AI产品经理${index}`,
            brandName: `公司${index}`,
            cityName: "北京",
            salaryDesc: "面议",
            lid: "lid",
            securityId: "sec",
          })),
          hasMore: false,
        },
      }),
      detail: () => undefined,
      resolveUrl: (url) => {
        if (/job_detail\//.test(url)) {
          detailGotos.push(url);
          return "https://www.zhipin.com/verify-slider?from=detail";
        }
        return url;
      },
      html: (url) => /verify-slider/.test(url) ? '<div class="geetest_panel"></div>' : "<html></html>",
    });
    const store = trafficStore(null);
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
      random: () => 0,
    });
    const result = await adapter.fetch(input({ keywords: ["AI产品经理"], location: "北京", max_results: 30 }), {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(result.status).toBe("waiting_user_action");
    expect(actionsOf(result)[0]).toMatchObject({ source: "boss", kind: "verification_required" });
    expect(detailGotos).toHaveLength(1);
    expect(result.items).toHaveLength(0);
    expect(store.snapshot()?.manual_resume_required).toBe(true);
    expect(result.cursor).toBeTruthy();
    expect(JSON.parse(result.cursor!).pending[0]).toHaveLength(15);
  });

  it("stops with partial before ctx.deadline_at preserving collected items and cursor", async () => {
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const { page } = routePage({
        list: () => ({
          code: 0,
          zpData: {
            jobList: [
              { encryptJobId: "fast_1", jobName: "AI产品经理", brandName: "甲公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
              { encryptJobId: "slow_2", jobName: "AI产品经理", brandName: "乙公司", cityName: "北京", salaryDesc: "面议", lid: "lid", securityId: "sec" },
            ],
            hasMore: false,
          },
        }),
        detail: (id) => bossDetailPayload(id),
        onGoto: (url) => {
          if (/job_detail\//.test(url)) clock += 1_000;
        },
      });
      const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
        sidecar: spySidecar(page).sidecar,
        sleep: async () => undefined,
      });
      const result = await adapter.fetch(input({ keywords: ["AI产品经理"], location: "北京", max_results: 5 }), {
        ...boardCtx,
        deadline_at: clock + 500,
      });
      expect(result.status).toBe("partial");
      expect(result.cursor).toBeTruthy();
      expect(result.warnings?.join("\n")).toMatch(/时限/);
      expect(result.items).toHaveLength(1);
      expect(result.items[0].source_job_id).toBe("fast_1");
      expect((result.items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
      expect(JSON.parse(result.cursor!).pending).toEqual([
        expect.arrayContaining([expect.objectContaining({ i: "slow_2" })]),
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not sleep past ctx.deadline_at and returns partial with collected results + cursor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
    try {
      const sleep = vi.fn(async () => undefined);
      const { page, gotoUrls } = routePage({
        list: () => ({
          code: 0,
          zpData: {
            jobList: ["p1", "p2"].map((id) => ({
              encryptJobId: id,
              jobName: "AI产品经理",
              brandName: "甲公司",
              cityName: "北京",
              salaryDesc: "面议",
              lid: "lid",
              securityId: "sec",
            })),
            hasMore: false,
          },
        }),
        detail: (id) => bossDetailPayload(id),
      });
      const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
        sidecar: spySidecar(page).sidecar,
        sleep,
        random: () => 0.5,
      });
      const result = await adapter.fetch(input({ keywords: ["AI产品经理"], location: "北京", max_results: 2 }), {
        ...boardCtx,
        now: "2026-12-25T18:00:00+08:00",
        deadline_at: Date.now() + 44_000,
      });
      expect(result.status).toBe("partial");
      expect(sleep).not.toHaveBeenCalled();
      expect(result.items).toHaveLength(1);
      expect(result.items[0].source_job_id).toBe("p1");
      expect(result.warnings?.join("\n") ?? "").toMatch(/时限/);
      expect(result.cursor).toBeTruthy();
      expect(JSON.parse(result.cursor!).pending[0]).toHaveLength(1);
      expect(gotoUrls.filter((url) => /web\/geek\/job\?/.test(url))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns partial with zero navigations outside the 08:00–22:00 active window", async () => {
    const { page, gotoUrls } = routePage({
      list: () => bossPayload(),
      detail: (id) => bossDetailPayload(id),
    });
    const sc = spySidecar(page);
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: sc.sidecar,
      sleep: async () => undefined,
    });
    const result = await adapter.fetch(input({ keywords: ["算法"], location: "北京" }), {
      ...boardCtx,
      now: "2026-12-25T23:30:00+08:00",
    });
    expect(result.status).toBe("partial");
    expect(result.items).toHaveLength(0);
    expect(gotoUrls).toHaveLength(0);
    expect(page.goto).not.toHaveBeenCalled();
    expect(sc.withPage).not.toHaveBeenCalled();
    expect(result.warnings?.join("\n")).toMatch(/时段/);
    expect(result.warnings?.join("\n")).toContain("22:00");
  });

  it("supports per-profile active_hours overrides", async () => {
    const { page, gotoUrls } = routePage({ list: () => bossPayload() });
    const profile = { ...BOSS_SITE_PROFILE, traffic: { active_hours: [9, 18] as [number, number] } };
    const adapter = new LoginStateBoardAdapter(profile, { sidecar: spySidecar(page).sidecar, sleep: async () => undefined });
    const result = await adapter.fetch(input(), { ...boardCtx, now: "2026-12-25T08:30:00+08:00" });
    expect(result.status).toBe("partial");
    expect(gotoUrls).toHaveLength(0);
    expect(result.warnings?.join("\n")).toContain("09:00–18:00");
  });

  it("blocks all navigation when the manual-resume hold flag is persisted", async () => {
    const store = trafficStore({
      source: "boss", daily_day: "2026-12-25", daily_ops: 0, manual_resume_required: true, updated_at: "2026-12-25T09:00:00+08:00",
    });
    const { page, gotoUrls } = routePage({ list: () => bossPayload() });
    const sc = spySidecar(page);
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sc.sidecar, sleep: async () => undefined });
    const result = await adapter.fetch(input(), {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(result.status).toBe("waiting_user_action");
    expect(result.items).toHaveLength(0);
    expect(actionsOf(result)[0]).toMatchObject({ source: "boss", kind: "risk_locked" });
    expect(String(actionsOf(result)[0].message)).toContain("恢复采集");
    expect(result.warnings?.join("\n")).toContain("手动恢复采集");
    expect(gotoUrls).toHaveLength(0);
    expect(sc.withPage).not.toHaveBeenCalled();
    expect(store.snapshot()?.manual_resume_required).toBe(true);
  });

  it("enforces the 120/day daily quota at the top and mid-run", async () => {
    const blocked = trafficStore({
      source: "boss", daily_day: "2026-12-25", daily_ops: 120, manual_resume_required: false, updated_at: "2026-12-25T09:00:00+08:00",
    });
    const firstPage = routePage({ list: () => bossPayload() });
    const sc1 = spySidecar(firstPage.page);
    const adapter1 = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: sc1.sidecar, sleep: async () => undefined });
    const topResult = await adapter1.fetch(input(), {
      ...boardCtx,
      board_traffic: blocked as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(topResult.status).toBe("partial");
    expect(topResult.items).toHaveLength(0);
    expect(sc1.withPage).not.toHaveBeenCalled();
    expect(firstPage.gotoUrls).toHaveLength(0);
    expect(topResult.warnings?.join("\n")).toContain("今日采集配额已用完（120/天）");

    const nearlyFull = trafficStore({
      source: "boss", daily_day: "2026-12-25", daily_ops: 119, manual_resume_required: false, updated_at: "2026-12-25T09:00:00+08:00",
    });
    const infinite = routePage({
      list: (url, keyword) => ({
        code: 0,
        zpData: {
          jobList: [{ encryptJobId: `job_${keyword}_${url.searchParams.get("page")}`, jobName: `${keyword}工程师`, brandName: "甲公司", cityName: "北京", salaryDesc: "20-35K" }],
          hasMore: true,
        },
      }),
      detail: (id) => bossDetailPayload(id),
    });
    const adapter2 = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: spySidecar(infinite.page).sidecar, sleep: async () => undefined });
    const midResult = await adapter2.fetch(input({ keywords: ["AI产品经理"], max_results: 20 }), {
      ...boardCtx,
      board_traffic: nearlyFull as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(midResult.status).toBe("partial");
    expect(midResult.warnings?.join("\n")).toContain("今日采集配额已用完（120/天）");
    expect(midResult.items).toHaveLength(0);
    expect(JSON.parse(midResult.cursor!).pending[0]).toHaveLength(1);
    expect(infinite.gotoUrls).toHaveLength(1);
    expect(nearlyFull.snapshot()).toMatchObject({ daily_day: "2026-12-25", daily_ops: 120, manual_resume_required: false });
  });

  it("resets the persisted daily counter when the stored day is stale", async () => {
    const stale = trafficStore({
      source: "boss", daily_day: "2026-12-24", daily_ops: 120, manual_resume_required: false, updated_at: "2026-12-24T23:00:00+08:00",
    });
    const { page } = routePage({ list: () => bossPayload(), detail: (id) => bossDetailPayload(id) });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: spySidecar(page).sidecar, sleep: async () => undefined });
    const result = await adapter.fetch(input(), {
      ...boardCtx,
      board_traffic: stale as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(1);
    expect(stale.snapshot()).toMatchObject({ daily_day: "2026-12-25", daily_ops: 2, manual_resume_required: false });
  });

  it("caps page/detail operations at 16 per run even across 5 keywords and infinite pages", async () => {
    const store = trafficStore(null);
    const infinite = routePage({
      list: (url, keyword) => ({
        code: 0,
        zpData: {
          jobList: [{ encryptJobId: `job_${keyword}_${url.searchParams.get("page")}`, jobName: `${keyword}工程师`, brandName: "甲公司", cityName: "北京", salaryDesc: "20-35K" }],
          hasMore: true,
        },
      }),
      detail: (id) => bossDetailPayload(id),
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(infinite.page).sidecar,
      sleep: async () => undefined,
    });
    const result = await adapter.fetch({
      keywords: ["AI产品经理", "大模型PM", "产品实习", "算法工程师", "后端开发"],
      location: "北京",
      max_results: 100,
      hire_type: "any",
    }, {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(result.status).toBe("partial");
    expect(infinite.gotoUrls.length).toBeLessThanOrEqual(16);
    expect(infinite.gotoUrls).toHaveLength(16);
    expect(result.warnings?.join("\n")).toMatch(/上限|16/);
    expect(store.snapshot()).toMatchObject({ daily_day: "2026-12-25", daily_ops: 16, manual_resume_required: false });
  });

  it("uses the 15m → 30m → 120m temporary-failure backoff ladder", async () => {
    for (const [failures, expected] of [[0, 15], [1, 30], [2, 120]] as const) {
      const { page } = routePage({
        list: () => bossPayload(),
        gotoError: () => new Error("network down"),
      });
      const store = trafficStore(null);
      const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
        sidecar: spySidecar(page).sidecar,
        sleep: async () => undefined,
      });
      const result = await adapter.fetch(input(), {
        ...boardCtx,
        source_state: {
          source: "boss",
          consecutive_failures: failures,
          risk_locked_until: null,
          cursor: null,
          last_error: "",
          last_attempt_at: null,
          last_success_at: null,
          updated_at: "2026-12-25T09:00:00+08:00",
        },
        board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
      });
      expect(result.status).toBe("waiting_user_action");
      expect(actionsOf(result)[0]).toMatchObject({
        source: "boss",
        kind: "risk_locked",
        cooldown_minutes: expected,
      });
      expect(String(actionsOf(result)[0].message)).toContain("页面打开失败");
      expect(result.warnings?.join("\n")).toContain("临时退避");
    }
  });

  it("persists manual_resume_required on risk codes and blocks the next run until resumed", async () => {
    const store = trafficStore(null);
    const { page, gotoUrls } = routePage({
      list: () => ({ code: 37 }),
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: spySidecar(page).sidecar, sleep: async () => undefined });
    const first = await adapter.fetch(input(), {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(first.status).toBe("waiting_user_action");
    expect(actionsOf(first)[0]).toMatchObject({ kind: "risk_locked", cooldown_minutes: 360 });
    expect(store.snapshot()).toMatchObject({
      source: "boss",
      daily_day: "2026-12-25",
      daily_ops: 1,
      manual_resume_required: true,
    });
    const gotosAfterFirst = gotoUrls.length;

    const second = await adapter.fetch(input(), {
      ...boardCtx,
      board_traffic: store as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(second.status).toBe("waiting_user_action");
    expect(actionsOf(second)[0]).toMatchObject({ kind: "risk_locked" });
    expect(String(actionsOf(second)[0].message)).toContain("恢复采集");
    expect(second.warnings?.join("\n")).toContain("手动恢复采集");
    expect(gotoUrls).toHaveLength(gotosAfterFirst);
    expect(store.snapshot()?.manual_resume_required).toBe(true);
  });

  it("persists manual_resume_required on verification challenges and clears it after a normal run", async () => {
    const challengeStore = trafficStore(null);
    const challenge = routePage({ list: () => ({ code: 36 }) });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: spySidecar(challenge.page).sidecar, sleep: async () => undefined });
    const verified = await adapter.fetch(input(), {
      ...boardCtx,
      board_traffic: challengeStore as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(actionsOf(verified)[0]).toMatchObject({ kind: "verification_required" });
    expect(actionsOf(verified)[0].cooldown_minutes).toBeUndefined();
    expect(challengeStore.snapshot()?.manual_resume_required).toBe(true);

    const normalStore = trafficStore(null);
    const normal = routePage({
      list: () => bossPayload(),
      detail: (id) => bossDetailPayload(id),
    });
    const normalAdapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: spySidecar(normal.page).sidecar, sleep: async () => undefined });
    const completed = await normalAdapter.fetch(input(), {
      ...boardCtx,
      board_traffic: normalStore as unknown as AcquisitionRunContext["board_traffic"],
    });
    expect(completed.status).toBe("completed");
    expect(normalStore.snapshot()).toMatchObject({ daily_ops: 2, manual_resume_required: false });
  });

  it("warns and falls back nationally when BOSS does not know the requested city", async () => {
    const { page, gotoUrls } = routePage({
      list: () => ({
        code: 0,
        zpData: {
          jobList: [{ encryptJobId: "x1", jobName: "算法工程师", brandName: "甲公司", cityName: "乌鲁木齐", salaryDesc: "面议", lid: "lid", securityId: "sec" }],
          hasMore: false,
        },
      }),
      detail: (id) => bossDetailPayload(id, { cityName: "乌鲁木齐" }),
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: spySidecar(page).sidecar, sleep: async () => undefined });
    const result = await adapter.fetch(input({ location: "乌鲁木齐" }), boardCtx);
    expect(result.status).toBe("completed");
    expect(gotoUrls[0]).toContain("city=100010000");
    expect(result.warnings?.join("\n")).toMatch(/未识别城市「乌鲁木齐」/);
    expect(result.warnings?.join("\n")).toContain("全国");

    const knownCity = routePage({ list: () => bossPayload(), detail: (id) => bossDetailPayload(id) });
    const knownAdapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, { sidecar: spySidecar(knownCity.page).sidecar, sleep: async () => undefined });
    const knownResult = await knownAdapter.fetch(input({ location: "北京市" }), boardCtx);
    expect(knownCity.gotoUrls[0]).toContain("city=101010100");
    expect(knownResult.warnings?.join("\n") ?? "").not.toContain("未识别城市");
  });
});

describe("Wave 1 integration: login-board results survive service on list goto failure", () => {
  it("persists collected jobs, cursor and cooldown action when resumed list page 2 goto throws", async () => {
    const cards = Array.from({ length: 30 }, (_, index) => ({
      encryptJobId: `int_g${index}`,
      jobName: `AI产品经理${index}`,
      brandName: `甲公司${index}`,
      cityName: "北京",
      salaryDesc: "25-35K",
      lid: "lid",
      securityId: "sec",
    }));
    const { page } = routePage({
      list: (url) => {
        const pageNo = Number(url.searchParams.get("page") ?? "1");
        if (pageNo === 1) return { code: 0, zpData: { jobList: cards, hasMore: true } };
        return { code: 0, zpData: { jobList: [], hasMore: false } };
      },
      gotoError: (url) => (url.includes("page=2") ? new Error("network down") : null),
      detail: (id) => bossDetailPayload(id),
    });
    const adapter = new LoginStateBoardAdapter(BOSS_SITE_PROFILE, {
      sidecar: spySidecar(page).sidecar,
      sleep: async () => undefined,
    });
    const store = new MemoryCoreStore();
    const registry = new AcquisitionSourceRegistry().register(adapter);
    const state = new MemoryAcquisitionStateStore();
    const service = new AcquisitionService({
      store,
      registry,
      state,
      consent: () => true,
      sourceEnabled: () => true,
      now: () => "2026-12-25T10:00:00+08:00",
    });
    const coreCtx = { actor: "agent", now: "2026-12-25T10:00:00+08:00", today: "2026-12-25" };
    const inputArgs = {
      source_ids: ["boss"],
      query: "AI",
      location: "北京",
      max_results: 30,
      include_login_sources: true,
    };
    const first = await service.executeInput(validateAcquisitionInput(inputArgs), coreCtx);
    expect(first.created_count).toBe(15);
    expect((await state.get("boss"))?.cursor).toBeTruthy();

    const second = await service.executeInput(validateAcquisitionInput(inputArgs), coreCtx);
    expect(second.created_count).toBe(15);
    expect((await store.all("job")).length).toBe(30);
    const saved = await state.get("boss");
    expect(saved?.cursor).toBeTruthy();
    expect(saved?.risk_locked_until).toBeTruthy();
    expect(second.actions_required.some((action) => action.kind === "risk_locked")).toBe(true);
  });
});
