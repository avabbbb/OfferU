// Companion-only Shixiseng fetcher. Anonymous SSR HTML + detail enrichment;
// no login, no Cookie, no anti-bot bypass. Tests use fixtures, never the site.

import { parse } from "node-html-parser";
import type { JobAcquisitionFetcher, JobAcquisitionItem } from "@offeru/core";

const BASE_URL = "https://www.shixiseng.com";
const SEARCH_URL = `${BASE_URL}/interns`;
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Referer: `${BASE_URL}/`,
};
const MAX_PAGES_PER_KEYWORD = 3;
const DETAIL_CONCURRENCY = 5;
const REQUEST_TIMEOUT_MS = 15_000;
const TOTAL_TIMEOUT_MS = 120_000;

/** Only allow HTTPS URLs on the explicitly supported provider. */
function providerUrl(raw: string): URL | null {
  try {
    const url = new URL(raw, BASE_URL);
    if (url.origin !== BASE_URL || url.username || url.password) return null;
    return url;
  } catch { return null; }
}

/** Decode &#xNNNN; text entities and drop private-use glyphs. */
export function stripShixisengFontEncrypt(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]{3,5});?/g, (_whole, hex: string) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/[\ue000-\uf8ff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function textOf(element: { textContent?: string } | null | undefined): string {
  return stripShixisengFontEncrypt(element?.textContent || "");
}

function attrOf(element: { getAttribute?: (name: string) => string | null | undefined } | null | undefined, name: string): string {
  return stripShixisengFontEncrypt(element?.getAttribute?.(name) || "");
}

/** Pure search-page parser (exported for offline fixture tests). */
export function parseShixisengSearch(html: string): JobAcquisitionItem[] {
  const root = parse(html);
  const items: JobAcquisitionItem[] = [];
  for (const card of root.querySelectorAll(".intern-wrap")) {
    const link = card.querySelector(".intern-detail__job a.title");
    if (!link) continue;
    const href = link.getAttribute("href") || "";
    const detailUrl = providerUrl(href);
    if (!detailUrl || !/^\/intern\/inn_[A-Za-z0-9_-]+\/?$/.test(detailUrl.pathname)) continue;
    detailUrl.search = "";
    detailUrl.hash = "";
    const url = detailUrl.toString();
    const title = attrOf(link, "title") || textOf(link);
    if (!title) continue;
    const companyElement = card.querySelector(".intern-detail__company a.title");
    const company = attrOf(companyElement, "title") || textOf(companyElement) || "未知公司";
    const city = textOf(card.querySelector(".intern-detail__job .city"));
    const salary = textOf(card.querySelector(".intern-detail__job .day"));
    const labels = card.querySelectorAll(".intern-label span")
      .map((span) => textOf(span))
      .filter(Boolean);
    items.push({
      title,
      company,
      location: city,
      url,
      jd: "",
      ...(salary ? { salary } : {}),
      employment_type: "实习",
      ...(labels.length ? { tags: labels } : {}),
    });
  }
  return items;
}

export interface ShixisengDetail {
  title: string;
  jd: string;
  salary: string;
  /** 源站显示的时间是「刷新」时间，按 posted_at 口径记日期（无则为空）。 */
  posted_at?: string;
}

function validDateText(value: string): string | undefined {
  const match = /(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** Pure detail-page parser (exported for offline fixture tests). */
export function parseShixisengDetail(html: string): ShixisengDetail {
  const root = parse(html);
  const dateText = textOf(root.querySelector(".job_date .cutom_font")) || textOf(root.querySelector(".job_date"));
  const posted_at = validDateText(dateText);
  return {
    title: textOf(root.querySelector(".new_job_name, .intern_position_name, h1")),
    jd: textOf(root.querySelector(".job_detail, .intern_position_detail, .intern-detail-desc")),
    salary: textOf(root.querySelector(".job_money")),
    ...(posted_at ? { posted_at } : {}),
  };
}

function enabled(): boolean {
  const value = String(process.env.OFFERU_ENABLE_SHIXISENG || "").trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

export class ShixisengFetcher implements JobAcquisitionFetcher {
  private async fetchText(url: string, deadline: number): Promise<string> {
    if (!providerUrl(url)) throw new Error("不允许访问非实习僧地址");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("采集超时");
    const response = await fetch(url, {
      headers: HEADERS,
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining)),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  }

  async fetch(input: { keywords: string[]; location: string; max_results: number }): Promise<JobAcquisitionItem[]> {
    if (!enabled()) throw new Error("实习僧采集未启用（OFFERU_ENABLE_SHIXISENG=false）");
    const deadline = Date.now() + TOTAL_TIMEOUT_MS;
    const results: JobAcquisitionItem[] = [];
    const seen = new Set<string>();
    let successfulSearches = 0;

    for (const keyword of input.keywords) {
      for (let page = 1; page <= MAX_PAGES_PER_KEYWORD && results.length < input.max_results; page += 1) {
        if (Date.now() > deadline) break;
        const url = new URL(SEARCH_URL);
        url.searchParams.set("k", keyword);
        if (input.location) url.searchParams.set("city", input.location);
        url.searchParams.set("page", String(page));
        const html = await this.fetchText(url.toString(), deadline);
        successfulSearches += 1;
        const parsed = parseShixisengSearch(html);
        if (!parsed.length) break;
        for (const item of parsed) {
          if (seen.has(item.url)) continue;
          seen.add(item.url);
          results.push(item);
          if (results.length >= input.max_results) break;
        }
      }
      if (results.length >= input.max_results) break;
    }

    if (successfulSearches === 0) throw new Error("未能完成任何搜索请求");
    if (Date.now() >= deadline && results.length < input.max_results) throw new Error("采集超时");

    let next = 0;
    const enrich = async () => {
      while (true) {
        const index = next;
        next += 1;
        if (index >= results.length || Date.now() > deadline) return;
        const item = results[index];
        try {
          const detail = parseShixisengDetail(await this.fetchText(item.url, deadline));
          if (detail.title) item.title = detail.title;
          if (detail.jd) item.jd = detail.jd;
          if (detail.salary) item.salary = detail.salary;
          if (detail.posted_at) item.posted_at = detail.posted_at;
        } catch {
          // Detail enrichment is best-effort; the search card is still useful.
        }
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(DETAIL_CONCURRENCY, results.length) },
      () => enrich(),
    ));
    return results.slice(0, input.max_results);
  }
}
