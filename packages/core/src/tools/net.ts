// Network-backed tools: fetch_page and web_search. Everything goes through an
// injected `fetch` (global fetch in Node / Workers / browser, a fake in tests).

import { CoreError } from "../types";
import { cleanText, guard, guardCounts, guardWarning, stripPageChromeHtml, unescapeHtml, type GuardCounts } from "./posting-guard";

export type HttpFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Companion-only SPA renderer fallback: returns rendered HTML for JS-heavy pages, or null. */
export type SpaRenderer = (url: string, options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<string | null>;

export type FetchPageOptions = {
  spaRender?: SpaRenderer | null;
  stripChrome?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type FetchPageResult = {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  guard: GuardCounts;
  warning: string | null;
};

const MAX_PAGE_BYTES = 3_000_000;
const PAGE_TIMEOUT_MS = 15_000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function charsetOf(contentType: string | null): string {
  const match = /charset=["']?([\w.:-]+)/i.exec(contentType ?? "");
  return match ? match[1].toLowerCase() : "utf-8";
}

async function readCapped(response: Response, cap: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer()).slice(0, cap);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < cap) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(Math.min(size, cap));
  let at = 0;
  for (const chunk of chunks) {
    const take = chunk.subarray(0, Math.min(chunk.length, out.length - at));
    out.set(take, at);
    at += take.length;
    if (at >= out.length) break;
  }
  return out;
}

function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

/** Lowercase, strip IPv6 brackets and a trailing FQDN dot; empty/invalid labels become "". */
export function normalizeHttpHost(raw: string): string {
  let host = String(raw ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return "";
  return host;
}

function hostBlockedByPolicy(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return hostIn(host, RESTRICTED_DOMAINS) || hostIn(host, PASTE_ONLY_DOMAINS);
  } catch {
    return true;
  }
}

function looksLikeSpaShell(raw: string, textLength: number): boolean {
  if (textLength >= 180) return false;
  if (/<(?:div|main|section)[^>]+id\s*=\s*["'](?:app|root|__next|__nuxt)["']/i.test(raw)) return true;
  const scripts = (raw.match(/<script\b/gi) ?? []).length;
  return scripts >= 2 || (scripts >= 1 && raw.length > 300);
}

function pageTimeoutMessage(timeoutMs: number): string {
  return `超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒没响应`;
}

/**
 * GET a public page as text (Python tools.fetch_page).
 * Hardened: http(s)-only check BEFORE isPublicHttpUrl, manual redirect loop (max 3 hops,
 * relative Location resolved and re-validated per hop), restricted/paste-only domains blocked,
 * audit-first posting guard on the full raw HTML, post-audit chrome strip for display, and
 * companion SPA fallback only for thin 200 shells / 403 / 429 / 5xx / timeouts — never 404 or
 * healthy SSR pages.
 */
export async function fetchPage(fetcher: HttpFetch | undefined, url: string, options: FetchPageOptions = {}): Promise<FetchPageResult> {
  if (!/^https?:\/\//.test(url)) throw new CoreError("只支持 http/https 链接");
  if (!isPublicHttpUrl(url)) throw new CoreError("只能抓取公开的 http/https 网页链接");
  if (hostBlockedByPolicy(url)) throw new CoreError("这个站点需要登录或不允许自动抓取，请把 JD 文字贴进来");
  if (!fetcher) throw new CoreError("这个运行环境不能联网抓网页", "unsupported");

  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : PAGE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  // When a SPA fallback exists, reserve the last 40% of the timeout budget for rendering
  // so fetch + SPA rendering share ONE overall deadline (no 6s + 6s double timeout).
  const fetchBudget = options.spaRender ? Math.max(500, Math.min(timeoutMs, Math.round(timeoutMs * 0.6))) : timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), fetchBudget);
  const outer = options.signal;
  const onOuterAbort = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", onOuterAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  };
  const discardResponse = async (response: Response | null) => {
    try { await response?.body?.cancel?.(); } catch { /* ignore */ }
  };

  const trySpaRender = async (targetUrl: string): Promise<string | null> => {
    if (!options.spaRender || outer?.aborted) return null;
    const remaining = deadline - Date.now();
    if (remaining < 150) return null;
    const spaController = new AbortController();
    const onSpaOuter = () => spaController.abort();
    if (outer) {
      if (outer.aborted) spaController.abort();
      else outer.addEventListener("abort", onSpaOuter, { once: true });
    }
    const spaBudget = Math.min(remaining, 8000);
    const spaTimer = setTimeout(() => spaController.abort(), spaBudget);
    try {
      const rendered = await options.spaRender(targetUrl, { timeoutMs: spaBudget, signal: spaController.signal });
      if (typeof rendered === "string" && rendered.trim()) return rendered;
    } catch {
      // SPA fallback is best-effort; keep the HTTP/snippet error path honest.
    } finally {
      clearTimeout(spaTimer);
      outer?.removeEventListener("abort", onSpaOuter);
    }
    return null;
  };

  let raw: string | null = null;
  let currentUrl = url;
  try {
    let response: Response | null = null;
    for (let hop = 0; hop <= 3; hop += 1) {
      if (!/^https?:\/\//.test(currentUrl)) throw new CoreError("只支持 http/https 链接");
      if (!isPublicHttpUrl(currentUrl)) throw new CoreError("只能抓取公开的 http/https 网页链接");
      if (hostBlockedByPolicy(currentUrl)) throw new CoreError("这个站点需要登录或不允许自动抓取，请把 JD 文字贴进来");
      response = await fetcher(currentUrl, {
        headers: { "User-Agent": "Mozilla/5.0 OfferU" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (REDIRECT_STATUS.has(response.status)) {
        const location = response.headers?.get?.("location");
        await discardResponse(response);
        if (!location) throw new CoreError(`抓取失败：HTTP ${response.status}`);
        if (hop === 3) throw new CoreError("抓取失败：跳转次数过多");
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new CoreError("抓取失败：跳转地址无效", "invalid");
        }
        continue;
      }
      break;
    }
    if (!response) throw new CoreError("抓取失败：没有响应");

    if (response.ok) {
      const html = decode(await readCapped(response, MAX_PAGE_BYTES), charsetOf(response.headers.get("content-type")));
      const [fullText] = guard(html, true);
      if (looksLikeSpaShell(html, fullText.length)) {
        const rendered = await trySpaRender(currentUrl);
        raw = rendered ?? html;
      } else {
        raw = html;
      }
    } else {
      const spaEligible = response.status === 403 || response.status === 429 || response.status >= 500;
      await discardResponse(response);
      if (!spaEligible) throw new CoreError(`抓取失败：HTTP ${response.status}`);
      const rendered = await trySpaRender(currentUrl);
      if (rendered) raw = rendered;
      else throw new CoreError(`抓取失败：HTTP ${response.status}`);
    }
  } catch (cause) {
    if (cause instanceof CoreError) throw cause;
    // Network error / own timeout on a public non-restricted URL: one SPA fallback attempt
    // within the same overall deadline (when budget remains).
    if (!outer?.aborted) {
      const rendered = await trySpaRender(currentUrl);
      if (rendered) raw = rendered;
    }
    if (raw === null) {
      throw new CoreError(`抓取失败：${controller.signal.aborted && !outer?.aborted ? pageTimeoutMessage(timeoutMs) : cause instanceof Error ? cause.message : String(cause)}`);
    }
  } finally {
    cleanup();
  }
  if (raw === null) throw new CoreError("抓取失败：没有响应");
  const finalHtml = raw;
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(finalHtml);
  const title = cleanText(unescapeHtml(titleMatch?.[1] ?? "").trim())[0];
  // 岗位页是第三方文本：先对未删减原始 HTML 跑完整审计，再做展示层去导航/页脚精简。
  const [fullText, findings] = guard(finalHtml, true);
  let displayText = fullText;
  if (options.stripChrome !== false) {
    const strippedHtml = stripPageChromeHtml(finalHtml);
    if (strippedHtml !== finalHtml) {
      const [strippedText] = guard(strippedHtml, true);
      if (strippedText.length >= 200) displayText = strippedText;
    }
  }
  return {
    url,
    title,
    text: displayText.slice(0, 20_000),
    truncated: displayText.length > 20_000,
    guard: guardCounts(findings),
    warning: guardWarning(findings),
  };
}

// ---------- web search ----------

export type SearchResult = { title: string; url: string; snippet: string; engine: string };

/** A search backend. `search` returns [] for "nothing found" and throws CoreError when every provider failed; `available` false means nothing is configured. */
export interface SearchClient {
  readonly available: boolean;
  search(query: string, limit: number): Promise<SearchResult[]>;
}

export type SearchKeys = {
  provider?: "auto" | "bocha" | "tavily" | "serper" | "exa" | "brave";
  bochaApiKey?: string;
  tavilyApiKey?: string;
  serperApiKey?: string;
  exaApiKey?: string;
  braveApiKey?: string;
};

/** Login-walled / anti-scraping sites: only the user may copy text from them. */
export const RESTRICTED_DOMAINS = ["xiaohongshu.com", "xhslink.com", "maimai.cn", "nowcoder.com", "zhipin.com"];
/** Recruiting sites whose detail pages need login or JS (Python job_capture.CAPTURE_PASTE_ONLY_DOMAINS). */
export const PASTE_ONLY_DOMAINS = ["linkedin.com", "liepin.com", "lagou.com"];

export function hostIn(host: string, domains: readonly string[]): boolean {
  const normalized = normalizeHttpHost(host);
  if (!normalized) return false;
  return domains.some((domain) => {
    const clean = normalizeHttpHost(domain);
    return Boolean(clean) && (normalized === clean || normalized.endsWith(`.${clean}`));
  });
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

/** True only for public http(s) URLs: blocks loopback, unspecified, RFC1918/ULA, link-local, CGNAT and IPv4-mapped IPv6. */
export function isPublicHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return false;
    const host = normalizeHttpHost(parsed.hostname);
    if (!host) return false;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return !isPrivateIpv4(host);
    if (host.includes(":")) {
      if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:0" || host === "0:0:0:0:0:0:0:1") return false;
      // IPv4-mapped IPv6 (::ffff:127.0.0.1 and hex ::ffff:7f00:1 variants).
      if (/^(?:0{1,4}:){0,4}ffff:/i.test(host) || host.startsWith("::ffff:")) return false;
      if (host.startsWith("::")) return false; // IPv4-compatible / loopback compressed forms
      const first = host.split(":")[0];
      if (first === "" || first === "0") return false;
      const hextet = parseInt(first, 16);
      if (!Number.isFinite(hextet)) return false;
      if (hextet >= 0xfc00 && hextet <= 0xfdff) return false; // ULA fc00::/7
      if (hextet >= 0xfe80 && hextet <= 0xfebf) return false; // link-local fe80::/10
      if (hextet >= 0xff00) return false; // multicast
      return true;
    }
    return true;
  } catch {
    return false;
  }
}

function cleanResult(title: unknown, url: unknown, snippet: unknown, engine: string): SearchResult | null {
  const clean = String(url ?? "").trim();
  if (!clean || !isPublicHttpUrl(clean)) return null;
  return {
    title: String(title ?? "").trim().slice(0, 300),
    url: clean.slice(0, 2000),
    snippet: String(snippet ?? "").trim().slice(0, 1000),
    engine,
  };
}

/** A provider answered with an HTTP error (bad key, quota, outage). */
class ProviderHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

function providerFailure(engine: string, cause: unknown): string {
  if (cause instanceof ProviderHttpError) {
    const why = cause.status === 401 || cause.status === 403 ? "key 无效或已过期" : cause.status === 429 ? "额度用完或请求太频繁" : "服务出错";
    return `${engine} HTTP ${cause.status}（${why}）`;
  }
  const aborted = cause instanceof Error && cause.name === "AbortError";
  return `${engine} ${aborted ? "超过 20 秒没响应" : `请求失败：${cause instanceof Error ? cause.message : String(cause)}`}`;
}

/**
 * Bocha / Tavily / Serper fallback chain (Python services/web_search.web_search):
 * first non-empty result wins and a failing provider falls through to the next.
 * When every provider fails, the failures are thrown (CoreError "not_configured"
 * when all of them rejected the key, else "upstream"), so a dead key or used-up
 * quota never looks like "no results".
 */
export function createSearchClient(keys: SearchKeys, fetcher: HttpFetch): SearchClient {
  const provider = keys.provider ?? "auto";
  type Runner = { engine: string; run: (query: string, limit: number) => Promise<SearchResult[]> };
  const post = async (url: string, body: unknown, headers: Record<string, string> = {}): Promise<any> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetcher(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: controller.signal,
      });
      if (!response.ok) throw new ProviderHttpError(response.status);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  };
  const chain: Runner[] = [];
  if ((provider === "auto" || provider === "bocha") && keys.bochaApiKey) {
    chain.push({ engine: "bocha", run: async (query, limit) => {
      const payload = await post("https://api.bochaai.com/v1/web-search", { query, count: limit, summary: true }, { Authorization: `Bearer ${keys.bochaApiKey}` });
      const items: any[] = payload?.data?.webPages?.value ?? [];
      return items.slice(0, limit).map((item) => cleanResult(item.name, item.url, item.summary || item.snippet, "bocha")).filter((r): r is SearchResult => r !== null);
    } });
  }
  if ((provider === "auto" || provider === "tavily") && keys.tavilyApiKey) {
    chain.push({ engine: "tavily", run: async (query, limit) => {
      const payload = await post("https://api.tavily.com/search", { api_key: keys.tavilyApiKey, query, max_results: limit });
      const items: any[] = payload?.results ?? [];
      return items.slice(0, limit).map((item) => cleanResult(item.title, item.url, item.content, "tavily")).filter((r): r is SearchResult => r !== null);
    } });
  }
  if ((provider === "auto" || provider === "serper") && keys.serperApiKey) {
    chain.push({ engine: "serper", run: async (query, limit) => {
      const payload = await post("https://google.serper.dev/search", { q: query, num: limit }, { "X-API-KEY": keys.serperApiKey! });
      const items: any[] = payload?.organic ?? [];
      return items.slice(0, limit).map((item) => cleanResult(item.title, item.link, item.snippet, "serper")).filter((r): r is SearchResult => r !== null);
    } });
  }
  if ((provider === "auto" || provider === "exa") && keys.exaApiKey) {
    chain.push({ engine: "exa", run: async (query, limit) => {
      const payload = await post("https://api.exa.ai/search", { query, numResults: limit, type: "auto", contents: { text: { maxCharacters: 400 } } }, { "x-api-key": keys.exaApiKey! });
      const items: any[] = payload?.results ?? [];
      return items.slice(0, limit).map((item) => cleanResult(item.title, item.url, item.text || item.snippet, "exa")).filter((r): r is SearchResult => r !== null);
    } });
  }
  if ((provider === "auto" || provider === "brave") && keys.braveApiKey) {
    chain.push({ engine: "brave", run: async (query, limit) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const qs = new URLSearchParams({ q: query, count: String(limit) });
        const response = await fetcher(`https://api.search.brave.com/res/v1/web/search?${qs.toString()}`, {
          method: "GET",
          headers: { Accept: "application/json", "X-Subscription-Token": keys.braveApiKey! },
          redirect: "manual",
          signal: controller.signal,
        });
        if (!response.ok) throw new ProviderHttpError(response.status);
        const payload = (await response.json()) as any;
        const items: any[] = payload?.web?.results ?? [];
        return items.slice(0, limit).map((item) => cleanResult(item.title, item.url, item.description, "brave")).filter((r): r is SearchResult => r !== null);
      } finally {
        clearTimeout(timer);
      }
    } });
  }
  return {
    available: chain.length > 0,
    async search(query, limit) {
      const clean = query.trim();
      if (!clean) throw new CoreError("query 不能为空");
      const safe = Math.max(1, Math.min(Math.trunc(limit), 20));
      const failures: unknown[] = [];
      const reasons: string[] = [];
      for (const { engine, run } of chain) {
        try {
          const results = await run(clean, safe);
          if (results.length) return results;
        } catch (cause) {
          failures.push(cause);
          reasons.push(providerFailure(engine, cause));
        }
      }
      if (failures.length < chain.length) return [];
      const badKeys = failures.every((cause) => cause instanceof ProviderHttpError && (cause.status === 401 || cause.status === 403));
      throw new CoreError(`搜索服务都没成功：${reasons.join("；")}。${badKeys ? "检查搜索服务的 key 是否正确。" : "稍后再试一次。"}`, badKeys ? "not_configured" : "upstream");
    },
  };
}

/** No search key: the companion and CLI read BOCHA_API_KEY / TAVILY_API_KEY / SERPER_API_KEY / EXA_API_KEY / BRAVE_API_KEY; the web version has no search. */
export const NO_SEARCH = "没配搜索服务，搜不了网页。本机 OfferU 和 CLI：设置环境变量 BOCHA_API_KEY、TAVILY_API_KEY、SERPER_API_KEY、EXA_API_KEY 或 BRAVE_API_KEY（本机服务要重启）；网页版暂时不能联网搜索。";

export async function webSearch(search: SearchClient | null | undefined, query: string, limit = 8): Promise<{ query: string; items: SearchResult[] }> {
  if (!search?.available) throw new CoreError(NO_SEARCH, "not_configured");
  return { query, items: await search.search(query, limit) };
}
