import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  decodeShixisengText,
  decodeWoffToPuaMap,
  decodeWoffToPuaMapCached,
  extractFontUrl,
  fontCacheStatsForTests,
  fontContentHash,
  hasPuaChar,
  resetFontCacheForTests,
} from "../src/routes/companion/acquisition/woff-decoder";
import {
  parseShixisengDetail,
  parseShixisengDetailDetailed,
  parseShixisengSearch,
  parseShixisengSearchDetailed,
  ShixisengFetcher,
} from "../src/routes/companion/shixiseng";

const FIXTURE_DIR = new URL("./fixtures/acquisition/shixiseng/", import.meta.url);
const fixtureText = (name: string): string => readFileSync(new URL(name, FIXTURE_DIR), "utf8");
const fixtureBytes = (name: string): Buffer => readFileSync(new URL(name, FIXTURE_DIR));
const FONT_BYTES = fixtureBytes("font.woff");

function noPuaInItem(item: { title: string; company: string; location?: string; salary?: string; tags?: string[] }): boolean {
  return ![item.title, item.company, item.location ?? "", item.salary ?? "", ...(item.tags ?? [])]
    .some((value) => hasPuaChar(value));
}

/** Re-pack the WOFF tables into a raw sfnt TTF to exercise the non-WOFF path. */
function woffToSfnt(woff: Buffer): Buffer {
  const numTables = woff.readUInt16BE(12);
  const tables: Array<{ tag: Buffer; data: Buffer }> = [];
  for (let index = 0; index < numTables; index += 1) {
    const entry = 44 + index * 20;
    const tag = Buffer.from(woff.subarray(entry, entry + 4));
    const offset = woff.readUInt32BE(entry + 4);
    const compLength = woff.readUInt32BE(entry + 8);
    const origLength = woff.readUInt32BE(entry + 12);
    const raw = woff.subarray(offset, offset + compLength);
    const data = compLength < origLength ? inflateSync(raw) : raw;
    tables.push({ tag, data });
  }
  const headerSize = 12 + numTables * 16;
  let cursor = headerSize;
  const placed = tables.map((table) => {
    const offset = cursor;
    cursor += Math.ceil(table.data.length / 4) * 4;
    return { ...table, offset };
  });
  const output = Buffer.alloc(cursor);
  output.writeUInt32BE(0x00010000, 0);
  output.writeUInt16BE(numTables, 4);
  for (const [index, table] of placed.entries()) {
    const entry = 12 + index * 16;
    table.tag.copy(output, entry);
    output.writeUInt32BE(0, entry + 4);
    output.writeUInt32BE(table.offset, entry + 8);
    output.writeUInt32BE(table.data.length, entry + 12);
    table.data.copy(output, table.offset);
  }
  return output;
}

afterEach(() => {
  resetFontCacheForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Shixiseng WOFF/TTF decoder", () => {
  it("parses real WOFF cmap (Format 4/12) + post v2 named glyphs incl. variable-length uni30/uni4c", () => {
    const map = decodeWoffToPuaMap(FONT_BYTES);
    expect(map.size).toBeGreaterThanOrEqual(90);
    expect(map.get(0xef7c)).toBe("生");
    expect(map.get(0xe714)).toBe("市");
    expect(map.get(0xf0f5)).toBe("天");
    // `uni30` -> '0', `uni32` -> '2', `uni4c` -> 'L' (variable-length hex).
    expect(map.get(0xe738)).toBe("0");
    expect(map.get(0xe4ed)).toBe("2");
    expect([...map.values()]).toContain("L");

    const sfntMap = decodeWoffToPuaMap(woffToSfnt(FONT_BYTES));
    expect([...sfntMap.entries()].sort()).toEqual([...map.entries()].sort());
  });

  it("decodes single, double-encoded, semicolon-less and literal PUA text entities", () => {
    const map = decodeWoffToPuaMap(FONT_BYTES);
    expect(decodeShixisengText("产品经理实习&#xef7c", map)).toBe("产品经理实习生");
    expect(decodeShixisengText("产品经理实习&#xef7c;", map)).toBe("产品经理实习生");
    expect(decodeShixisengText("产品经理实习&amp;#xef7c", map)).toBe("产品经理实习生");
    expect(decodeShixisengText("产品经理实习\uef7c", map)).toBe("产品经理实习生");
    expect(decodeShixisengText("&#xe4ed&#xe738&#xe738-&#xe4ed&#xea7a&#xe738/天", map)).toBe("200-250/天");
    expect(decodeShixisengText("200-300/天", map)).toBe("200-300/天");

    // Missing glyphs are preserved so callers can drop the item instead of eating text.
    const residual = decodeShixisengText("实习&#xe000", map);
    expect(hasPuaChar(residual)).toBe(true);
    expect(decodeShixisengText("实习\ue000", map)).toBe("实习\ue000");
  });

  it("extracts only the myFont @font-face URL and rejects foreign/insecure URLs", () => {
    expect(extractFontUrl(fixtureText("search-product.html"))).toBe(
      "https://www.shixiseng.com/interns/iconfonts/file?rand=0.35027290574971714",
    );
    expect(extractFontUrl(fixtureText("search-ai.html"))).toBe(
      "https://www.shixiseng.com/interns/iconfonts/file?rand=0.6834255538925023",
    );
    expect(extractFontUrl(fixtureText("detail-sample.html"))).toBeNull();
    expect(extractFontUrl(
      `<style>@font-face{font-family:'element-icons';src:url(/other.woff)}@font-face{font-family:myFont;src:url("https://www.shixiseng.com/interns/iconfonts/file?rand=1")}</style>`,
    )).toBe("https://www.shixiseng.com/interns/iconfonts/file?rand=1");
    expect(extractFontUrl(
      `<style>@font-face{font-family:myFont;src:url(https://evil.example/font.woff)}</style>`,
    )).toBeNull();
    expect(extractFontUrl(
      `<style>@font-face{font-family:myFont;src:url(http://www.shixiseng.com/font.woff)}</style>`,
    )).toBeNull();
  });

  it("decodes the three real search fixtures: exact titles, salaries, tags, 0 PUA residual", () => {
    const map = decodeWoffToPuaMap(FONT_BYTES);
    const product = parseShixisengSearch(fixtureText("search-product.html"), map);
    const ai = parseShixisengSearch(fixtureText("search-ai.html"), map);
    const backend = parseShixisengSearch(fixtureText("search-backend.html"), map);

    expect(product).toHaveLength(20);
    expect(ai).toHaveLength(20);
    expect(backend).toHaveLength(20);

    // Positive decoded assertions on real captured pages.
    expect(product[0]).toMatchObject({
      title: "产品经理实习生",
      company: "北京陌陌信息技术有限公司",
      location: "北京",
      salary: "200-250/天",
      tags: ["产品经理"],
      url: "https://www.shixiseng.com/intern/inn_zysbierbcqnj",
      jd: "",
    });
    expect(ai.some((item) => item.title === "AI实习生")).toBe(true);
    expect(backend.some((item) => item.title === "后端开发")).toBe(true);
    expect(ai.some((item) => item.salary === "200-300/天")).toBe(true);
    expect(backend.some((item) => item.salary === "200-300/天")).toBe(true);
    expect(product.some((item) => item.title === "产品经理实习生" && item.salary === "200-250/天")).toBe(true);

    for (const items of [product, ai, backend]) {
      for (const item of items) {
        expect(noPuaInItem(item)).toBe(true);
        expect(item.tags?.length ?? 0).toBeGreaterThan(0);
        expect(item.title).not.toBe("");
      }
    }
  });

  it("parses the real plain detail fixture and flags residual PUA details", () => {
    const html = fixtureText("detail-sample.html");
    const detail = parseShixisengDetail(html);
    expect(detail.title).toBe("AI实习生");
    expect(detail.salary).toBe("200-400/天");
    expect(detail.jd.length).toBeGreaterThanOrEqual(15);
    expect(detail.jd).toContain("方向一");
    expect(hasPuaChar(detail.jd)).toBe(false);
    expect(parseShixisengDetailDetailed(html).residualPua).toBe(false);

    // Detail decoding accepts a font map as well.
    const withMap = parseShixisengDetail(html, decodeWoffToPuaMap(FONT_BYTES));
    expect(withMap).toEqual(detail);

    const puaDetail = parseShixisengDetailDetailed(
      `<div class="new_job_name">实习&#xef7c</div><div class="job_detail">岗位&#xe000;</div><div class="job_money">200/天</div>`,
    );
    expect(puaDetail.residualPua).toBe(true);
  });

  it("drops only the unmapped PUA card (with dropped count and fetch warning)", async () => {
    const map = decodeWoffToPuaMap(FONT_BYTES);
    const parsed = parseShixisengSearchDetailed(fixtureText("search-unmapped-pua.html"), map);
    expect(parsed.dropped).toBe(1);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toMatchObject({
      title: "普通实习岗位",
      salary: "200/天",
      tags: ["周末双休"],
    });

    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === "/interns") {
        if (parsed.searchParams.get("page") !== "1") {
          return new Response("<html><body></body></html>", { status: 200 });
        }
        return new Response(fixtureText("search-unmapped-pua.html"), { status: 200 });
      }
      if (parsed.pathname === "/interns/iconfonts/file") {
        return new Response(FONT_BYTES, { status: 200 });
      }
      if (parsed.pathname === "/intern/inn_plain_ok") {
        return new Response(
          `<div class="job_detail">岗位职责：负责日常运营与内容整理，配合团队完成项目交付和复盘总结。</div>`,
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }));

    const fetcher = new ShixisengFetcher({
      sleep: async () => {},
      random: () => 0,
      detailDelayMinMs: 0,
      detailDelayJitterMs: 0,
    });
    const items = await fetcher.fetch({ keywords: ["产品经理"], location: "", max_results: 5 });
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("普通实习岗位");
    expect((items[0].jd ?? "").length).toBeGreaterThanOrEqual(15);
    expect(fetcher.lastWarnings.join("")).toContain("font_decode_failed");
    expect(fetcher.lastWarnings.join("")).toContain("1");
    expect(fetcher.lastStatus).toBe("partial");
    expect(calls.some((url) => url.includes("inn_pua_bad"))).toBe(false);
  });

  it("caches compiled maps by SHA-256 content hash, not by rotating ?rand= URLs", async () => {
    expect(fontContentHash(FONT_BYTES)).toBe(fontContentHash(Buffer.from(FONT_BYTES)));
    const first = decodeWoffToPuaMapCached(FONT_BYTES);
    const second = decodeWoffToPuaMapCached(Buffer.from(FONT_BYTES));
    expect(first).toBe(second);
    expect(fontCacheStatsForTests()).toEqual({ entries: 1, compiles: 1, hits: 1 });

    resetFontCacheForTests();
    vi.stubEnv("OFFERU_ENABLE_SHIXISENG", "true");
    const fontUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const parsed = new URL(url);
      if (parsed.pathname === "/interns") {
        const keyword = parsed.searchParams.get("k");
        if (keyword === "产品经理") return new Response(fixtureText("search-product.html"), { status: 200 });
        if (keyword === "AI") return new Response(fixtureText("search-ai.html"), { status: 200 });
        return new Response("<html><body></body></html>", { status: 200 });
      }
      if (parsed.pathname === "/interns/iconfonts/file") {
        fontUrls.push(url);
        return new Response(FONT_BYTES, { status: 200 });
      }
      return new Response(
        `<div class="job_detail">岗位职责：负责协助产品调研、需求整理与项目推进，配合团队完成上线复盘与持续优化。</div>`,
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const fetcher = new ShixisengFetcher({
      sleep: async () => {},
      random: () => 0,
      detailDelayMinMs: 0,
      detailDelayJitterMs: 0,
    });
    const items = await fetcher.fetch({
      keywords: ["产品经理", "AI"],
      location: "",
      max_results: 2,
    });
    expect(items).toHaveLength(2);
    expect(fontUrls).toContain("https://www.shixiseng.com/interns/iconfonts/file?rand=0.35027290574971714");
    expect(fontUrls).toContain("https://www.shixiseng.com/interns/iconfonts/file?rand=0.6834255538925023");
    expect(fontUrls).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://www.shixiseng.com/interns/iconfonts/file?rand=0.35027290574971714",
      expect.objectContaining({
        redirect: "manual",
        headers: expect.objectContaining({ Referer: "https://www.shixiseng.com/" }),
      }),
    );
    const stats = fontCacheStatsForTests();
    expect(stats.entries).toBe(1);
    expect(stats.compiles).toBe(1);
    expect(stats.hits).toBe(1);
  });
});
