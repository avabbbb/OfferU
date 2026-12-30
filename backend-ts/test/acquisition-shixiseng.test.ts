import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  MemoryAcquisitionStateStore,
  jobUrlKey,
  validateAcquisitionInput,
  type AcquisitionRunContext,
  type CoreContext,
  type JobAcquisitionFetcher,
} from "@offeru/core";
import { MemoryCoreStore } from "../../packages/sync/src/memory-store";

import { ShixisengAdapter } from "../src/routes/companion/acquisition/adapters/shixiseng";
import { decodeWoffToPuaMap, hasPuaChar, resetFontCacheForTests } from "../src/routes/companion/acquisition/woff-decoder";
import {
  parseShixisengSearch,
  ShixisengFetcher,
  type ShixisengFetcherOptions,
  type ShixisengFetchContext,
} from "../src/routes/companion/shixiseng";

const ctx: CoreContext = { actor: "agent", now: "2026-12-05T10:00:00.000Z", today: "2026-12-05" };
const RUN_CTX: AcquisitionRunContext = { actor: "agent", now: ctx.now, today: ctx.today };

const FIXTURE_DIR = new URL("./fixtures/acquisition/shixiseng/", import.meta.url);
const fixtureText = (name: string): string => readFileSync(new URL(name, FIXTURE_DIR), "utf8");
const fixtureBytes = (name: string): Buffer => readFileSync(new URL(name, FIXTURE_DIR));
const FONT_BYTES = fixtureBytes("font.woff");

const DETAIL_JD = "岗位职责：负责协助产品调研、需求整理与项目推进，配合团队完成上线复盘与持续优化。";
const DETAIL_PLAIN = `<!doctype html><html><body><div class="job_detail">${DETAIL_JD}</div></body></html>`;

function fakeFetcher(items: Awaited<ReturnType<JobAcquisitionFetcher["fetch"]>>): JobAcquisitionFetcher {
  return { fetch: async () => items };
}

function cardHtml(
  href: string,
  title: string,
  extras: { company?: string; salary?: string; city?: string; label?: string } = {},
): string {
  const company = extras.company ?? "测试公司";
  const salary = extras.salary ?? "200-300/天";
  const city = extras.city ?? "上海";
  const label = extras.label ?? "可转正";
  return `<div class="intern-wrap"><div class="intern-detail__job"><p>`
    + `<a class="title ellipsis" href="${href}" title="${title}">${title}</a> `
    + `<span class="day font">${salary}</span></p>`
    + `<p class="tip"><span class="city">${city}</span></p></div>`
    + `<div class="intern-detail__company"><p><a class="title" href="javascript:;" title="${company}">${company}</a></p></div>`
    + `<div class="advantage-wrap tip"><div class="f-l"><span class="intern-label" title="${label}">${label}</span></div></div></div>`;
}

function searchHtmlFromCards(cards: string[]): string {
  return `<!doctype html><html><body>${cards.join("")}</body></html>`;
}

function fastFetcher(options: ShixisengFetcherOptions = {}): ShixisengFetcher {
  return new ShixisengFetcher({
    sleep: async () => {},
    random: () => 0,
    detailDelayMinMs: 0,
    detailDelayJitterMs: 0,
    ...options,
  });
}

function mockFixtureFetch(options: {
  aiSearch?: string;
  onDetail?: (url: string, detailIndex: number) => Response | Promise<Response>;
} = {}) {
  const calls: string[] = [];
  let detailCount = 0;
  const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/interns") {
      const keyword = parsed.searchParams.get("k") || "";
      const page = parsed.searchParams.get("page") || "1";
      if (page !== "1") return new Response("<html><body></body></html>", { status: 200 });
      if (keyword === "产品经理") return new Response(fixtureText("search-product.html"), { status: 200 });
      if (keyword === "AI") return new Response(options.aiSearch ?? fixtureText("search-ai.html"), { status: 200 });
      if (keyword === "后端") return new Response(fixtureText("search-backend.html"), { status: 200 });
      return new Response("<html><body></body></html>", { status: 200 });
    }
    if (parsed.pathname === "/interns/iconfonts/file") {
      return new Response(FONT_BYTES, { status: 200 });
    }
    if (parsed.pathname.startsWith("/intern/inn_")) {
      detailCount += 1;
      if (options.onDetail) return options.onDetail(url, detailCount);
      return new Response(DETAIL_PLAIN, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

function fixtureUrlSets() {
  const map = decodeWoffToPuaMap(FONT_BYTES);
  const toSet = (name: string) => new Set(
    parseShixisengSearch(fixtureText(name), map).map((item) => item.url),
  );
  return {
    product: toSet("search-product.html"),
    ai: toSet("search-ai.html"),
    backend: toSet("search-backend.html"),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetFontCacheForTests();
});

describe("ShixisengAdapter", () => {
  it("maps v1 items to source-local raw jobs", async () => {
    const adapter = new ShixisengAdapter(fakeFetcher([
      {
        title: "AI 产品实习生",
        company: "字节跳动",
        location: "上海",
        url: "https://www.shixiseng.com/intern/inn_abc123?from=search",
        jd: "负责 AI 产品",
        salary: "200/天",
        posted_at: "2026-10-30",
        tags: ["可转正"],
      },
    ]));

    const result = await adapter.fetch({
      keywords: ["AI 产品"],
      location: "上海",
      max_results: 10,
      hire_type: "intern",
    }, ctx);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      source: "shixiseng",
      source_job_id: "inn_abc123",
      title: "AI 产品实习生",
      company: "字节跳动",
      location: "上海",
      hire_type: "intern",
      url: "https://www.shixiseng.com/intern/inn_abc123?from=search",
      posted_at: "2026-10-30",
      posted_at_kind: "refreshed",
    });
    expect(result.items[0].tags).toContain("可转正");
  });

  it("keeps working through AcquisitionService and the job record path", async () => {
    const store = new MemoryCoreStore();
    const registry = new AcquisitionSourceRegistry().register(new ShixisengAdapter(fakeFetcher([
      {
        title: "前端实习生",
        company: "小红书",
        location: "上海",
        url: "https://www.shixiseng.com/intern/inn_front1",
        jd: "负责前端页面开发与性能优化，要求熟悉 React 与 TypeScript。",
        posted_at: "2026-11-02",
      },
    ])));
    const service = new AcquisitionService({
      store,
      registry,
      state: new MemoryAcquisitionStateStore(),
      consent: () => true,
      sourceEnabled: () => true,
      now: () => ctx.now,
    });

    const result = await service.executeInput(validateAcquisitionInput({
      source_ids: ["shixiseng"],
      query: "前端",
      location: "上海",
    }), ctx);

    expect(result.outcome_status).toBe("completed");
    const jobs = await store.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      source: "shixiseng",
      source_job_id: "inn_front1",
      title: "前端实习生",
      company: "小红书",
      city: "上海",
      posted_at: "2026-11-02",
      posted_at_kind: "refreshed",
    });
    expect(jobs[0].tags).toContain("实习僧");
  });

  it("passes ctx hooks, filters all known key shapes, and propagates warnings/partial status", async () => {
    const items = [
      { title: "A", company: "甲", location: "上海", url: "https://www.shixiseng.com/intern/inn_known_url", jd: DETAIL_JD },
      { title: "B", company: "乙", location: "上海", url: "https://www.shixiseng.com/intern/inn_known_source", jd: DETAIL_JD },
      { title: "C", company: "丙", location: "上海", url: "https://www.shixiseng.com/intern/inn_known_raw", jd: DETAIL_JD },
      { title: "D", company: "丁", location: "上海", url: "https://www.shixiseng.com/intern/inn_fresh", jd: DETAIL_JD },
    ];
    const abort = new AbortController();
    let capturedOptions: ShixisengFetchContext | undefined;
    const fake = {
      lastWarnings: ["实习僧字体解码失败（font_decode_failed）：已丢弃 2 条岗位"],
      lastStatus: "partial" as const,
      fetch: async (_input: unknown, options?: ShixisengFetchContext) => {
        capturedOptions = options;
        return items;
      },
    };
    const adapter = new ShixisengAdapter(fake as unknown as JobAcquisitionFetcher);
    const runCtx: AcquisitionRunContext = {
      actor: "agent",
      now: ctx.now,
      today: ctx.today,
      known_keys: new Set([
        jobUrlKey(items[0].url),
        "shixiseng:inn_known_source",
        "inn_known_raw",
      ]),
      deadline_at: 1_800_000_000_000,
      signal: abort.signal,
    };

    const result = await adapter.fetch({
      keywords: ["后端"],
      location: "上海",
      max_results: 5,
      hire_type: "intern",
    }, runCtx);

    expect(capturedOptions?.known_keys).toBe(runCtx.known_keys);
    expect(capturedOptions?.deadline_at).toBe(1_800_000_000_000);
    expect(capturedOptions?.signal).toBe(abort.signal);
    expect(result.status).toBe("partial");
    expect(result.warnings).toEqual(fake.lastWarnings);
    expect(result.items.map((item) => item.source_job_id)).toEqual(["inn_fresh"]);
  });
});

describe("ShixisengFetcher v2", () => {
  it("fairly distributes max_results across all three keywords and decodes real fixtures", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const { calls } = mockFixtureFetch();
    const { product, ai, backend } = fixtureUrlSets();
    const adapter = new ShixisengAdapter(fastFetcher());

    const result = await adapter.fetch({
      keywords: ["产品经理", "AI", "后端"],
      location: "",
      max_results: 15,
      hire_type: "intern",
    }, RUN_CTX);

    expect(result.status).toBe("completed");
    expect(result.items).toHaveLength(15);
    const searchCalls = calls.filter((url) => new URL(url).pathname === "/interns");
    expect(searchCalls).toHaveLength(3);
    expect(new Set(searchCalls.map((url) => new URL(url).searchParams.get("k")))).toEqual(
      new Set(["产品经理", "AI", "后端"]),
    );
    const detailCalls = calls.filter((url) => new URL(url).pathname.startsWith("/intern/inn_"));
    expect(detailCalls).toHaveLength(15);

    let productCount = 0;
    let aiCount = 0;
    let backendCount = 0;
    for (const item of result.items) {
      if (product.has(item.url)) productCount += 1;
      else if (ai.has(item.url)) aiCount += 1;
      else if (backend.has(item.url)) backendCount += 1;
    }
    expect(productCount).toBe(5);
    expect(aiCount).toBe(5);
    expect(backendCount).toBe(5);
    expect(productCount).toBeLessThan(15);

    const titles = result.items.map((item) => item.title);
    expect(titles).toContain("AI实习生");
    expect(titles).toContain("后端开发");
    expect(titles).toContain("产品经理实习生");
    expect(result.items.every((item) => (item.jd ?? "").length >= 15)).toBe(true);
    expect(result.items.find((item) => item.url === "https://www.shixiseng.com/intern/inn_zysbierbcqnj")?.tags)
      .toEqual(["产品经理"]);
    expect(result.items.every((item) => (item.tags?.length ?? 0) > 0)).toBe(true);
  });

  it("redistributes unused slots when one keyword returns 0 matches", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const { calls } = mockFixtureFetch({ aiSearch: "<html><body></body></html>" });
    const { product, ai, backend } = fixtureUrlSets();
    const fetcher = fastFetcher();

    const items = await fetcher.fetch({
      keywords: ["产品经理", "AI", "后端"],
      location: "",
      max_results: 15,
    });

    expect(items).toHaveLength(15);
    expect(fetcher.lastStatus).toBe("completed");
    const productCount = items.filter((item) => product.has(item.url)).length;
    const aiCount = items.filter((item) => ai.has(item.url)).length;
    const backendCount = items.filter((item) => backend.has(item.url)).length;
    expect(aiCount).toBe(0);
    expect(productCount).toBe(8);
    expect(backendCount).toBe(7);
    const searchCalls = calls.filter((url) => new URL(url).pathname === "/interns");
    expect(searchCalls.map((url) => new URL(url).searchParams.get("k"))).toEqual(["产品经理", "AI", "后端"]);
  });

  it("skips detail fetches for ctx.known_keys across jobUrlKey, source:id and raw id keys", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const searchHtml = searchHtmlFromCards([
      cardHtml("https://www.shixiseng.com/intern/inn_known_url", "已知岗位一"),
      cardHtml("https://www.shixiseng.com/intern/inn_known_source", "已知岗位二"),
      cardHtml("https://www.shixiseng.com/intern/inn_known_raw", "已知岗位三"),
      cardHtml("https://www.shixiseng.com/intern/inn_fresh", "新鲜岗位"),
    ]);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === "/interns") return new Response(searchHtml, { status: 200 });
      if (parsed.pathname === "/intern/inn_fresh") return new Response(DETAIL_PLAIN, { status: 200 });
      return new Response("unexpected", { status: 500 });
    }));
    const known = new Set([
      jobUrlKey("https://www.shixiseng.com/intern/inn_known_url"),
      "shixiseng:inn_known_source",
      "inn_known_raw",
    ]);
    const fetcher = fastFetcher();

    const items = await fetcher.fetch(
      { keywords: ["AI"], location: "", max_results: 1 },
      { known_keys: known },
    );

    expect(items).toHaveLength(1);
    expect(items[0].url).toBe("https://www.shixiseng.com/intern/inn_fresh");
    expect((items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
    expect(calls.filter((url) => url.includes("/intern/inn_"))).toEqual([
      "https://www.shixiseng.com/intern/inn_fresh",
    ]);
    expect(calls.filter((url) => new URL(url).pathname === "/interns")).toHaveLength(1);
    expect(fetcher.lastStatus).toBe("completed");
    expect(fetcher.lastWarnings.join("")).toContain("known_keys");
  });

  it("fetches a real AI search card and decodes its real detail page", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/interns") return new Response(fixtureText("search-ai.html"), { status: 200 });
      if (parsed.pathname === "/interns/iconfonts/file") return new Response(FONT_BYTES, { status: 200 });
      if (parsed.pathname === "/intern/inn_ko73ld1v8f6p") {
        return new Response(fixtureText("detail-sample.html"), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }));
    const fetcher = fastFetcher();

    const items = await fetcher.fetch({ keywords: ["AI"], location: "", max_results: 1 });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: "AI实习生",
      company: "Henlius 复宏汉霖",
      location: "上海",
      salary: "200-400/天",
      url: "https://www.shixiseng.com/intern/inn_ko73ld1v8f6p",
      employment_type: "实习",
    });
    expect((items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
    expect((items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
    expect(items[0].jd).toContain("方向一");
    expect(items[0].tags).toEqual(["一对一导师", "地铁周边", "实习津贴"]);
    expect(fetcher.lastWarnings).toEqual([]);
    expect(fetcher.lastStatus).toBe("completed");
  });

  it("decodes a detail page that declares its own myFont WOFF", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const searchHtml = searchHtmlFromCards([cardHtml("/intern/inn_detail_font", "详情字体岗位")]);
    const detailHtml = `<!doctype html><html><head><style>
      @font-face { font-family: myFont; src: url(/interns/iconfonts/file?rand=detail); }
    </style></head><body>
      <div class="new_job_name">&#xef08;&#xe338;&#xe5b2;&#xebc2;&#xe716;</div>
      <div class="job_money">&#xe4ed&#xe738&#xe738-&#xe4ed&#xea7a&#xe738/天</div>
      <div class="job_detail">岗位职责：负责&#xef08;&#xe338;&#xe5b2;&#xebc2;&#xe716;相关工作，配合团队完成项目交付与持续优化。</div>
    </body></html>`;
    const fontUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const parsed = new URL(url);
      if (parsed.pathname === "/interns") return new Response(searchHtml, { status: 200 });
      if (parsed.pathname === "/interns/iconfonts/file") {
        fontUrls.push(url);
        return new Response(FONT_BYTES, { status: 200 });
      }
      if (parsed.pathname === "/intern/inn_detail_font") return new Response(detailHtml, { status: 200 });
      return new Response("not found", { status: 404 });
    }));
    const fetcher = fastFetcher();

    const items = await fetcher.fetch({ keywords: ["AI"], location: "", max_results: 1 });

    expect(fontUrls).toEqual(["https://www.shixiseng.com/interns/iconfonts/file?rand=detail"]);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("前端工程师");
    expect(items[0].salary).toBe("200-250/天");
    expect(items[0].jd).toContain("负责前端工程师相关工作");
    expect(hasPuaChar(items[0].jd ?? "")).toBe(false);
    expect(fetcher.lastWarnings).toEqual([]);
    expect(fetcher.lastStatus).toBe("completed");
  });

  it("retries detail HTTP 500 with backoff and then succeeds", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const searchHtml = searchHtmlFromCards([cardHtml("/intern/inn_retry", "重试岗位")]);
    let detailCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/interns") return new Response(searchHtml, { status: 200 });
      if (parsed.pathname === "/intern/inn_retry") {
        detailCalls += 1;
        return detailCalls === 1
          ? new Response("", { status: 500 })
          : new Response(DETAIL_PLAIN, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }));
    const slept: number[] = [];
    const fetcher = new ShixisengFetcher({
      sleep: async (ms) => { slept.push(ms); },
      random: () => 0,
      detailDelayMinMs: 0,
      detailDelayJitterMs: 0,
    });

    const items = await fetcher.fetch({ keywords: ["AI"], location: "", max_results: 1 });

    expect(items).toHaveLength(1);
    expect((items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
    expect(detailCalls).toBe(2);
    expect(slept).toEqual([400]);
    expect(fetcher.lastStatus).toBe("completed");
    expect(fetcher.lastWarnings).toEqual([]);
  });

  it("keeps the search item, warns and returns partial when detail keeps failing", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const searchHtml = searchHtmlFromCards([cardHtml("/intern/inn_fail", "详情失败岗位")]);
    let detailCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/interns") return new Response(searchHtml, { status: 200 });
      if (parsed.pathname === "/intern/inn_fail") {
        detailCalls += 1;
        return new Response("", { status: 502 });
      }
      return new Response("not found", { status: 404 });
    }));
    const adapter = new ShixisengAdapter(fastFetcher());

    const result = await adapter.fetch({
      keywords: ["AI"],
      location: "",
      max_results: 1,
      hire_type: "intern",
    }, RUN_CTX);

    expect(detailCalls).toBe(3);
    expect(result.status).toBe("partial");
    expect(result.items).toHaveLength(1);
    expect(result.items[0].jd).toBe("");
    expect(result.items[0].title).toBe("详情失败岗位");
    expect(result.warnings?.join("")).toContain("详情采集失败");
  });

  it("honors ctx.deadline_at: stops mid-detail and returns enriched partial items", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    let clock = 1_000_000;
    const searchHtml = searchHtmlFromCards([
      cardHtml("/intern/inn_d1", "截止岗位1"),
      cardHtml("/intern/inn_d2", "截止岗位2"),
      cardHtml("/intern/inn_d3", "截止岗位3"),
      cardHtml("/intern/inn_d4", "截止岗位4"),
      cardHtml("/intern/inn_d5", "截止岗位5"),
    ]);
    let detailCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/interns") return new Response(searchHtml, { status: 200 });
      if (parsed.pathname.startsWith("/intern/inn_")) {
        detailCalls += 1;
        if (detailCalls === 1) clock += 10_000;
        return new Response(DETAIL_PLAIN, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }));
    const fetcher = new ShixisengFetcher({
      now: () => clock,
      sleep: async () => {},
      random: () => 0,
      detailDelayMinMs: 0,
      detailDelayJitterMs: 0,
    });

    const items = await fetcher.fetch(
      { keywords: ["AI"], location: "", max_results: 5 },
      { deadline_at: clock + 5_000 },
    );

    expect(detailCalls).toBe(1);
    expect(items).toHaveLength(1);
    expect((items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
    expect(fetcher.lastStatus).toBe("partial");
    expect(fetcher.lastWarnings.join("")).toContain("时限");
  });

  it("paces detail fetches with jittered delays and concurrency <= 2", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const searchHtml = searchHtmlFromCards(
      Array.from({ length: 5 }, (_, index) => cardHtml(`/intern/inn_pace${index}`, `限速岗位${index}`)),
    );
    const active = { current: 0, max: 0 };
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/interns") return new Response(searchHtml, { status: 200 });
      if (parsed.pathname.startsWith("/intern/inn_pace")) {
        active.current += 1;
        active.max = Math.max(active.max, active.current);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active.current -= 1;
        return new Response(DETAIL_PLAIN, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }));
    const slept: number[] = [];
    const fetcher = new ShixisengFetcher({
      sleep: async (ms) => { slept.push(ms); },
      random: () => 0.5,
      detailDelayMinMs: 60,
      detailDelayJitterMs: 120,
    });

    const items = await fetcher.fetch({ keywords: ["AI"], location: "", max_results: 5 });

    expect(items).toHaveLength(5);
    expect(active.max).toBeLessThanOrEqual(2);
    expect(slept).toHaveLength(4);
    expect(slept.every((ms) => ms >= 60 && ms <= 180)).toBe(true);
  });
});
