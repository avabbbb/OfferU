import { afterEach, describe, expect, it, vi } from "vitest";
import { parseShixisengDetail, parseShixisengSearch, ShixisengFetcher } from "../src/routes/companion/shixiseng";

function card(href: string): string {
  return `<div class="intern-wrap"><div class="intern-detail__job"><a class="title" href="${href}">Agent 实习</a><span class="city">上海</span></div><div class="intern-detail__company"><a class="title">测试公司</a></div></div>`;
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
    const detailHtml = `<h1>Agent 实习</h1><div class="job_detail">负责 Agent 产品实习</div><div class="job_date"><span class="cutom_font">2026-10-30 09:03:05</span> <span>刷新</span></div>`;
    const fetchMock = vi.fn(async (url: string) => new Response(url.includes("/interns?") ? card("/intern/inn_fixture") : detailHtml));
    vi.stubGlobal("fetch", fetchMock);
    const jobs = await new ShixisengFetcher().fetch({ keywords: ["Agent"], location: "上海", max_results: 1 });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ url: "https://www.shixiseng.com/intern/inn_fixture", posted_at: "2026-10-30" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails honestly when search returns HTTP 429", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const fetchMock = vi.fn(async () => new Response("", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(new ShixisengFetcher().fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    })).rejects.toThrow("HTTP 429");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toBeDefined();
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: "error" }));
  });

  it("does not request a detail URL from an unrelated origin", async () => {
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const fetchMock = vi.fn(async () => new Response(card("https://example.invalid/intern/inn_external")));
    vi.stubGlobal("fetch", fetchMock);
    expect(await new ShixisengFetcher().fetch({
      keywords: ["Agent"], location: "", max_results: 1,
    })).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("https://www.shixiseng.com/interns"), expect.objectContaining({ redirect: "error" }));
  });
});
