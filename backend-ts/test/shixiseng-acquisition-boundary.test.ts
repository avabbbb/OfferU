import { afterEach, describe, expect, it, vi } from "vitest";
import { parseShixisengSearch, ShixisengFetcher } from "../src/routes/companion/shixiseng";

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
