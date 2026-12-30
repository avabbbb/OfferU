import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseShixisengDetail,
  parseShixisengSearch,
  ShixisengFetcher,
  type ShixisengFetcherOptions,
} from "../src/routes/companion/shixiseng";

function card(href: string, title = "Agent 实习"): string {
  return `<div class="intern-wrap"><div class="intern-detail__job"><a class="title" href="${href}">${title}</a><span class="city">上海</span></div><div class="intern-detail__company"><a class="title">测试公司</a></div></div>`;
}

function searchPage(cards: string[]): string {
  return `<!doctype html><html><body>${cards.join("")}</body></html>`;
}

const DETAIL_HTML = `<!doctype html><html><body><div class="new_job_name">详情岗位</div><div class="job_money">200/天</div><div class="job_detail">岗位职责：负责 AI Agent 相关功能开发、测试与上线后的效果跟踪优化。</div></body></html>`;

function fastFetcher(options: ShixisengFetcherOptions = {}): ShixisengFetcher {
  return new ShixisengFetcher({
    sleep: async () => {},
    random: () => 0,
    detailDelayMinMs: 0,
    detailDelayJitterMs: 0,
    ...options,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Shixiseng acquisition boundary", () => {
  it("accepts and normalizes provider detail URLs only", () => {
    const html = [
      card("/intern/inn_fixture?tracking=1#section"),
      card("https://example.invalid/intern/inn_external"),
      card("//example.invalid/intern/inn_external"),
      card("http://www.shixiseng.com/intern/inn_insecure"),
      card("https://www.shixiseng.com.example.invalid/intern/inn_fake"),
      card("https://user:pass@www.shixiseng.com/intern/inn_auth"),
    ].join("");
    expect(parseShixisengSearch(html).map(item => item.url)).toEqual([
      "https://www.shixiseng.com/intern/inn_fixture",
    ]);
  });

  it("parses the source refreshed date from a detail page and ignores placeholders", () => {
    const html = `<div class="job_date"><span class="cutom_font">2026-10-30 09:03:05</span> <span>刷新</span></div>`;
    expect(parseShixisengDetail(html).posted_at).toBe("2026-10-30");
    expect(parseShixisengDetail(`<div class="job_date"><span class="cutom_font">0001-01-01 00:00:00</span></div>`).posted_at).toBeUndefined();
    expect(parseShixisengDetail(`<div class="job_date"><span class="cutom_font">2026-13-40 25:00:00</span></div>`).posted_at).toBeUndefined();
    expect(parseShixisengDetail(`<div class="job_detail">没有日期</div>`).posted_at).toBeUndefined();
  });

  it("enriches a fetched search card with the detail page's refreshed date", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const detailHtml = `<h1>Agent 实习</h1><div class="job_detail">负责 Agent 产品实习和前端项目协作、业务需求调研与功能交付。</div><div class="job_date"><span class="cutom_font">2026-10-30 09:03:05</span> <span>刷新</span></div>`;
    const fetchMock = vi.fn(async (url: string) => new Response(url.includes("/interns?") ? card("/intern/inn_fixture") : detailHtml));
    vi.stubGlobal("fetch", fetchMock);
    const jobs = await fastFetcher().fetch({ keywords: ["Agent"], location: "上海", max_results: 1 });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ url: "https://www.shixiseng.com/intern/inn_fixture", posted_at: "2026-10-30" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("honors OFFERU_ENABLE_SHIXISENG=false without making requests", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "false");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(new ShixisengFetcher().fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    })).rejects.toThrow("OFFERU_ENABLE_SHIXISENG=false");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries HTTP 429 with backoff and fails honestly after retries are exhausted", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const slept: number[] = [];
    const fetchMock = vi.fn(async () => new Response("", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    const fetcher = fastFetcher({
      sleep: async (ms) => { slept.push(ms); },
      random: () => 0,
    });

    await expect(fetcher.fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    })).rejects.toThrow("HTTP 429");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([400, 1200]);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("https://www.shixiseng.com/interns"),
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it.each([429, 503])("retries search HTTP %i once and then succeeds", async (status) => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const html = searchPage([card("/intern/inn_retry_search", "重试成功岗位")]);
    let searchCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/interns") {
        searchCalls += 1;
        return searchCalls === 1
          ? new Response("", { status })
          : new Response(html, { status: 200 });
      }
      if (parsed.pathname === "/intern/inn_retry_search") {
        return new Response(DETAIL_HTML, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const slept: number[] = [];
    const fetcher = fastFetcher({
      sleep: async (ms) => { slept.push(ms); },
      random: () => 0,
    });

    const items = await fetcher.fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    });

    expect(items).toHaveLength(1);
    expect((items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
    expect(searchCalls).toBe(2);
    expect(slept).toEqual([400]);
    expect(fetcher.lastStatus).toBe("completed");
  });

  it("does not request a detail URL from an unrelated origin", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const fetchMock = vi.fn(async () => new Response(card("https://example.invalid/intern/inn_external")));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fastFetcher().fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    })).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("https://www.shixiseng.com/interns"),
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("follows same-origin detail redirects manually up to the hop limit", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const html = searchPage([card("/intern/inn_redir_start", "跳转岗位")]);
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      expect(init?.redirect).toBe("manual");
      const parsed = new URL(url);
      if (parsed.pathname === "/interns") return new Response(html, { status: 200 });
      if (parsed.pathname === "/intern/inn_redir_start") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://www.shixiseng.com/intern/inn_redir_mid" },
        });
      }
      if (parsed.pathname === "/intern/inn_redir_mid") {
        return new Response(null, {
          status: 301,
          headers: { location: "/intern/inn_redir_final" },
        });
      }
      if (parsed.pathname === "/intern/inn_redir_final") {
        return new Response(DETAIL_HTML, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const fetcher = fastFetcher();

    const items = await fetcher.fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    });

    expect(items).toHaveLength(1);
    expect(items[0].jd).toContain("AI Agent");
    expect(calls).toContain("https://www.shixiseng.com/intern/inn_redir_start");
    expect(calls).toContain("https://www.shixiseng.com/intern/inn_redir_mid");
    expect(calls).toContain("https://www.shixiseng.com/intern/inn_redir_final");
    expect(fetcher.lastStatus).toBe("completed");
  });

  it.each([
    "https://evil.example/intern/inn_evil",
    "http://www.shixiseng.com/intern/inn_http",
    "https://user:pass@www.shixiseng.com/intern/inn_creds",
    "https://www.shixiseng.com.evil.example/intern/inn_suffix",
    "//evil.example/intern/inn_proto",
  ])("blocks disallowed detail redirect %s", async (location) => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const html = searchPage([card("/intern/inn_redir_block", "拦截岗位")]);
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      expect(init?.redirect).toBe("manual");
      const parsed = new URL(url);
      if (parsed.pathname === "/interns") return new Response(html, { status: 200 });
      if (parsed.pathname === "/intern/inn_redir_block") {
        return new Response(null, { status: 302, headers: { location } });
      }
      return new Response("should not be requested", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const fetcher = fastFetcher();

    const items = await fetcher.fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("https://www.shixiseng.com/interns");
    expect(calls[1]).toBe("https://www.shixiseng.com/intern/inn_redir_block");
    expect(items).toHaveLength(1);
    expect(items[0].jd).toBe("");
    expect(fetcher.lastStatus).toBe("partial");
    expect(fetcher.lastWarnings.join("")).toContain("详情采集失败");
  });

  it("rejects redirect chains longer than 3 hops", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const html = searchPage([card("/intern/inn_hop0", "多跳岗位")]);
    const hops: Record<string, string> = {
      "/intern/inn_hop0": "https://www.shixiseng.com/intern/inn_hop1",
      "/intern/inn_hop1": "https://www.shixiseng.com/intern/inn_hop2",
      "/intern/inn_hop2": "https://www.shixiseng.com/intern/inn_hop3",
      "/intern/inn_hop3": "https://www.shixiseng.com/intern/inn_hop4",
    };
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === "/interns") return new Response(html, { status: 200 });
      const next = hops[parsed.pathname];
      if (next) return new Response(null, { status: 302, headers: { location: next } });
      return new Response(DETAIL_HTML, { status: 200 });
    }));
    const fetcher = fastFetcher();

    const items = await fetcher.fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    });

    expect(items).toHaveLength(1);
    expect(items[0].jd).toBe("");
    expect(calls.some((url) => url.includes("inn_hop4"))).toBe(false);
    expect(fetcher.lastStatus).toBe("partial");
    expect(fetcher.lastWarnings.join("")).toContain("重定向次数过多");
  });
});
