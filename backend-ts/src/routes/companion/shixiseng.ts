// Companion-only Shixiseng fetcher. Anonymous SSR HTML + detail enrichment;
// no login, no Cookie, no anti-bot bypass. Tests use fixtures, never the site.

import { jobUrlKey } from "@offeru/core";
import type { JobAcquisitionFetcher, JobAcquisitionItem } from "@offeru/core";
import { parse } from "node-html-parser";

import {
  decodeShixisengText,
  decodeWoffToPuaMapCached,
  extractFontUrl,
  hasPuaChar,
} from "./acquisition/woff-decoder";

const BASE_URL = "https://www.shixiseng.com";
const SEARCH_URL = `${BASE_URL}/interns`;
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Referer: `${BASE_URL}/`,
};
const MAX_PAGES_PER_KEYWORD = 3;
export const DETAIL_CONCURRENCY = 2;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 15_000;
const TOTAL_TIMEOUT_MS = 120_000;
const DEFAULT_RETRY_DELAYS_MS = [400, 1200] as const;
const DEFAULT_RETRY_JITTER_MS = 100;
const DEFAULT_DETAIL_DELAY_MIN_MS = 60;
const DEFAULT_DETAIL_DELAY_JITTER_MS = 120;

type FontMap = ReadonlyMap<number, string> | null | undefined;

export interface ShixisengFetchContext {
  /** URL/source-local keys already persisted; skip detail fetch for them. */
  known_keys?: ReadonlySet<string>;
  /** Epoch ms after which searches/details stop and the run returns partial. */
  deadline_at?: number;
  signal?: AbortSignal;
}

export interface ShixisengFetcherOptions {
  /** Injectable for fast deterministic tests (default: setTimeout). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
  maxRetries?: number;
  retryDelaysMs?: readonly number[];
  retryJitterMs?: number;
  detailDelayMinMs?: number;
  detailDelayJitterMs?: number;
  totalTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Clamped to <= 2 to keep detail traffic paced. */
  detailConcurrency?: number;
}

/** Only allow HTTPS URLs on the explicitly supported provider origin. */
function providerUrl(raw: string, base: string = BASE_URL): URL | null {
  try {
    const url = new URL(raw.trim(), base);
    if (url.protocol !== "https:" || url.origin !== BASE_URL) return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/** Stable source-local id derived from a Shixiseng detail URL. */
export function shixisengSourceJobId(url: string): string {
  const intern = /\/intern\/(inn_[0-9A-Za-z_-]+)/.exec(url);
  if (intern) return intern[1];
  try {
    const path = new URL(url).pathname.replace(/\/+$/, "");
    return path.slice(path.lastIndexOf("/") + 1).replace(/\.(?:html?|shtml)$/i, "");
  } catch {
    return "";
  }
}

/** All key shapes `AcquisitionService` puts in `known_keys` for a job URL. */
export function shixisengKnownKeys(url: string): string[] {
  const trimmed = url.trim();
  if (!trimmed) return [];
  const keys: string[] = [];
  const urlKey = jobUrlKey(trimmed);
  if (urlKey) keys.push(urlKey);
  const sourceJobId = shixisengSourceJobId(trimmed);
  if (sourceJobId) keys.push(`shixiseng:${sourceJobId}`, sourceJobId);
  return keys;
}

export function isKnownShixisengItem(
  url: string,
  knownKeys?: ReadonlySet<string> | null,
): boolean {
  if (!knownKeys || knownKeys.size === 0) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (knownKeys.has(trimmed)) return true;
  return shixisengKnownKeys(trimmed).some((key) => knownKeys.has(key));
}

function nodeText(
  element: { textContent?: string } | null | undefined,
  fontMap?: FontMap,
): string {
  return decodeShixisengText(element?.textContent || "", fontMap);
}

function nodeAttr(
  element: { getAttribute?: (name: string) => string | null | undefined } | null | undefined,
  name: string,
  fontMap?: FontMap,
): string {
  return decodeShixisengText(element?.getAttribute?.(name) || "", fontMap);
}

export interface ShixisengSearchParseResult {
  items: JobAcquisitionItem[];
  /** Cards dropped because PUA glyphs remained after decoding. */
  dropped: number;
}

/** Pure search-page parser with optional decoded font map. */
export function parseShixisengSearchDetailed(
  html: string,
  fontMap?: FontMap,
): ShixisengSearchParseResult {
  const root = parse(html);
  const items: JobAcquisitionItem[] = [];
  let dropped = 0;

  for (const card of root.querySelectorAll(".intern-wrap")) {
    const link = card.querySelector(".intern-detail__job a.title");
    if (!link) continue;
    const href = link.getAttribute("href") || "";
    const detailUrl = providerUrl(href);
    if (!detailUrl || !/^\/intern\/inn_[A-Za-z0-9_-]+\/?$/.test(detailUrl.pathname)) continue;
    detailUrl.search = "";
    detailUrl.hash = "";
    const url = detailUrl.toString();

    const title = nodeAttr(link, "title", fontMap) || nodeText(link, fontMap);
    if (!title) continue;
    const companyElement = card.querySelector(".intern-detail__company a.title");
    const company = nodeAttr(companyElement, "title", fontMap) || nodeText(companyElement, fontMap) || "未知公司";
    const city = nodeText(card.querySelector(".intern-detail__job .city"), fontMap);
    const salary = nodeText(card.querySelector(".intern-detail__job .day"), fontMap);
    // Live DOM uses `<span class="intern-label">…</span>` directly (not nested span).
    const labels = card.querySelectorAll(".intern-label")
      .map((element) => nodeText(element, fontMap) || nodeAttr(element, "title", fontMap))
      .filter(Boolean);

    if ([title, company, city, salary, ...labels].some((value) => hasPuaChar(value))) {
      dropped += 1;
      continue;
    }

    items.push({
      title,
      company,
      location: city,
      url,
      jd: "",
      ...(salary ? { salary } : {}),
      employment_type: "实习",
      ...(labels.length ? { tags: [...new Set(labels)] } : {}),
    });
  }
  return { items, dropped };
}

/** Pure search-page parser (exported for offline fixture tests). */
export function parseShixisengSearch(html: string, fontMap?: FontMap): JobAcquisitionItem[] {
  return parseShixisengSearchDetailed(html, fontMap).items;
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

export interface ShixisengDetailParseResult {
  detail: ShixisengDetail;
  residualPua: boolean;
}

/** Pure detail-page parser with optional decoded font map. */
export function parseShixisengDetailDetailed(
  html: string,
  fontMap?: FontMap,
): ShixisengDetailParseResult {
  const root = parse(html);
  const title = nodeText(root.querySelector(".new_job_name, .intern_position_name, h1"), fontMap);
  const jd = nodeText(root.querySelector(".job_detail, .intern_position_detail, .intern-detail-desc"), fontMap);
  const salary = nodeText(root.querySelector(".job_money"), fontMap);
  const dateText = nodeText(root.querySelector(".job_date .cutom_font"), fontMap) || nodeText(root.querySelector(".job_date"), fontMap);
  const posted_at = validDateText(dateText);
  return {
    detail: { title, jd, salary, ...(posted_at ? { posted_at } : {}) },
    residualPua: hasPuaChar(title) || hasPuaChar(jd) || hasPuaChar(salary),
  };
}

/** Pure detail-page parser (exported for offline fixture tests). */
export function parseShixisengDetail(html: string, fontMap?: FontMap): ShixisengDetail {
  return parseShixisengDetailDetailed(html, fontMap).detail;
}

function enabled(): boolean {
  const value = String(process.env.OFFERU_ENABLE_SHIXISENG || "").trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

class DeadlineReachedError extends Error {
  constructor() {
    super("采集超时");
    this.name = "DeadlineReachedError";
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("采集已取消"));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new Error("采集已取消"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface KeywordState {
  keyword: string;
  candidates: JobAcquisitionItem[];
  seenUrls: Set<string>;
  nextPage: number;
  exhausted: boolean;
  failed: boolean;
}

interface FetchRun {
  deadline: number;
  signal?: AbortSignal;
  knownKeys?: ReadonlySet<string>;
  knownSeen: Set<string>;
  droppedPua: number;
  fontLoadFailures: number;
  lastFontError: string;
  detailFailures: number;
  lastDetailError: string;
  skippedKnown: number;
  successfulSearches: number;
  searchFailures: number;
  lastSearchError: string;
  deadlineHit: boolean;
  lastSearchFontMap: Map<number, string> | null;
}

function createRun(deadline: number, options?: ShixisengFetchContext): FetchRun {
  return {
    deadline,
    signal: options?.signal,
    knownKeys: options?.known_keys,
    knownSeen: new Set<string>(),
    droppedPua: 0,
    fontLoadFailures: 0,
    lastFontError: "",
    detailFailures: 0,
    lastDetailError: "",
    skippedKnown: 0,
    successfulSearches: 0,
    searchFailures: 0,
    lastSearchError: "",
    deadlineHit: false,
    lastSearchFontMap: null,
  };
}

function selectRoundRobin(states: KeywordState[], limit: number): JobAcquisitionItem[] {
  const selected: JobAcquisitionItem[] = [];
  const selectedUrls = new Set<string>();
  const pointers = states.map(() => 0);
  let progressed = true;
  while (selected.length < limit && progressed) {
    progressed = false;
    for (let index = 0; index < states.length && selected.length < limit; index += 1) {
      const state = states[index];
      while (pointers[index] < state.candidates.length) {
        const item = state.candidates[pointers[index]];
        pointers[index] += 1;
        if (selectedUrls.has(item.url)) continue;
        selectedUrls.add(item.url);
        selected.push(item);
        progressed = true;
        break;
      }
    }
  }
  return selected;
}

function uniqueCandidateCount(states: KeywordState[]): number {
  const urls = new Set<string>();
  for (const state of states) {
    for (const item of state.candidates) urls.add(item.url);
  }
  return urls.size;
}

export class ShixisengFetcher implements JobAcquisitionFetcher {
  lastWarnings: string[] = [];
  lastStatus: "completed" | "partial" = "completed";

  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly retryJitterMs: number;
  private readonly detailDelayMinMs: number;
  private readonly detailDelayJitterMs: number;
  private readonly totalTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly detailConcurrency: number;

  constructor(options: ShixisengFetcherOptions = {}) {
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.retryJitterMs = Math.max(0, options.retryJitterMs ?? DEFAULT_RETRY_JITTER_MS);
    this.detailDelayMinMs = Math.max(0, options.detailDelayMinMs ?? DEFAULT_DETAIL_DELAY_MIN_MS);
    this.detailDelayJitterMs = Math.max(0, options.detailDelayJitterMs ?? DEFAULT_DETAIL_DELAY_JITTER_MS);
    this.totalTimeoutMs = Math.max(1, options.totalTimeoutMs ?? TOTAL_TIMEOUT_MS);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    this.detailConcurrency = Math.min(
      DETAIL_CONCURRENCY,
      Math.max(1, Math.floor(options.detailConcurrency ?? DETAIL_CONCURRENCY)),
    );
  }

  private retryDelay(attempt: number): number {
    const base = this.retryDelaysMs[Math.min(attempt, this.retryDelaysMs.length - 1)] ?? 0;
    const jitter = this.retryJitterMs > 0
      ? Math.floor(this.random() * (this.retryJitterMs + 1))
      : 0;
    return base + jitter;
  }

  private async waitWithDeadline(ms: number, deadline: number, signal?: AbortSignal): Promise<void> {
    if (this.now() >= deadline) throw new DeadlineReachedError();
    if (signal?.aborted) throw new Error("采集已取消");
    if (ms > 0) {
      if (this.now() + ms > deadline) throw new DeadlineReachedError();
      await this.sleep(ms, signal);
    }
    if (this.now() >= deadline) throw new DeadlineReachedError();
    if (signal?.aborted) throw new Error("采集已取消");
  }

  private async fetchHop(
    url: URL,
    deadline: number,
    kind: "text" | "bytes",
    signal?: AbortSignal,
  ): Promise<
    | { type: "body"; body: string | Uint8Array }
    | { type: "redirect"; location: string }
  > {
    let lastStatusError = "";
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this.now() >= deadline) throw new DeadlineReachedError();
      if (signal?.aborted) throw new Error("采集已取消");
      const remaining = Math.max(1, Math.min(this.requestTimeoutMs, deadline - this.now()));
      let response: Response;
      try {
        const timeoutSignal = AbortSignal.timeout(remaining);
        const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        response = await fetch(url.toString(), {
          method: "GET",
          headers: HEADERS,
          redirect: "manual",
          signal: combined,
        });
      } catch (cause) {
        if (signal?.aborted) throw new Error("采集已取消");
        if (this.now() >= deadline) throw new DeadlineReachedError();
        const name = cause instanceof Error ? cause.name : "";
        if (name === "TimeoutError" || name === "AbortError") throw new Error("请求超时");
        throw cause instanceof Error ? cause : new Error(String(cause));
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location") || "";
        try { await response.body?.cancel(); } catch { /* ignore */ }
        if (!location) throw new Error(`HTTP ${response.status}（缺少重定向地址）`);
        return { type: "redirect", location };
      }

      if (response.status === 429 || response.status >= 500) {
        lastStatusError = `HTTP ${response.status}`;
        try { await response.body?.cancel(); } catch { /* ignore */ }
        if (attempt >= this.maxRetries) throw new Error(lastStatusError);
        await this.waitWithDeadline(this.retryDelay(attempt), deadline, signal);
        continue;
      }

      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        throw new Error(`HTTP ${response.status}`);
      }

      if (kind === "text") return { type: "body", body: await response.text() };
      return { type: "body", body: new Uint8Array(await response.arrayBuffer()) };
    }
    throw new Error(lastStatusError || "请求失败");
  }

  private async fetchResource(
    rawUrl: string,
    deadline: number,
    kind: "text" | "bytes",
    signal?: AbortSignal,
  ): Promise<string | Uint8Array> {
    let current = providerUrl(rawUrl);
    if (!current) throw new Error("不允许访问非实习僧地址");
    let redirects = 0;
    while (true) {
      if (this.now() >= deadline) throw new DeadlineReachedError();
      const result = await this.fetchHop(current, deadline, kind, signal);
      if (result.type === "body") return result.body;
      redirects += 1;
      if (redirects > MAX_REDIRECTS) throw new Error("重定向次数过多");
      const next = providerUrl(result.location, current.toString());
      if (!next) throw new Error("不允许访问非实习僧地址（仅允许同源 HTTPS 重定向）");
      current = next;
    }
  }

  private async fontMapForHtml(
    run: FetchRun,
    html: string,
    fallback: Map<number, string> | null,
  ): Promise<Map<number, string> | null> {
    const fontUrl = extractFontUrl(html);
    if (!fontUrl) return fallback;
    try {
      const bytes = await this.fetchResource(fontUrl, run.deadline, "bytes", run.signal);
      if (!(bytes instanceof Uint8Array)) throw new Error("字体响应格式错误");
      return decodeWoffToPuaMapCached(bytes);
    } catch (cause) {
      if (cause instanceof DeadlineReachedError) throw cause;
      run.fontLoadFailures += 1;
      run.lastFontError = errorMessage(cause);
      return null;
    }
  }

  private async loadSearchPage(
    run: FetchRun,
    state: KeywordState,
    page: number,
    location: string,
  ): Promise<void> {
    if (this.now() >= run.deadline) throw new DeadlineReachedError();
    const searchUrl = new URL(SEARCH_URL);
    searchUrl.searchParams.set("k", state.keyword);
    if (location) searchUrl.searchParams.set("city", location);
    searchUrl.searchParams.set("page", String(page));
    const html = await this.fetchResource(searchUrl.toString(), run.deadline, "text", run.signal);
    if (typeof html !== "string") throw new Error("搜索响应格式错误");
    const fontMap = await this.fontMapForHtml(run, html, null);
    if (fontMap) run.lastSearchFontMap = fontMap;
    const parsed = parseShixisengSearchDetailed(html, fontMap);
    run.droppedPua += parsed.dropped;
    state.nextPage = page + 1;
    if (parsed.items.length === 0) state.exhausted = true;
    for (const item of parsed.items) {
      if (state.seenUrls.has(item.url)) continue;
      state.seenUrls.add(item.url);
      if (isKnownShixisengItem(item.url, run.knownKeys)) {
        if (!run.knownSeen.has(item.url)) {
          run.knownSeen.add(item.url);
          run.skippedKnown += 1;
        }
        continue;
      }
      state.candidates.push(item);
    }
    run.successfulSearches += 1;
  }

  private async tryLoadSearchPage(
    run: FetchRun,
    state: KeywordState,
    page: number,
    location: string,
  ): Promise<void> {
    try {
      await this.loadSearchPage(run, state, page, location);
    } catch (cause) {
      if (cause instanceof DeadlineReachedError) {
        run.deadlineHit = true;
        return;
      }
      state.failed = true;
      state.exhausted = true;
      run.searchFailures += 1;
      run.lastSearchError = errorMessage(cause);
    }
  }

  private finalize(run: FetchRun, items: JobAcquisitionItem[]): JobAcquisitionItem[] {
    const warnings: string[] = [];
    if (run.droppedPua > 0) {
      warnings.push(`实习僧字体解码失败（font_decode_failed）：已丢弃 ${run.droppedPua} 条岗位`);
    }
    if (run.fontLoadFailures > 0 && run.droppedPua === 0) {
      warnings.push(`实习僧字体加载失败（font_decode_failed）：${run.lastFontError || "字体不可用"}`);
    }
    if (run.searchFailures > 0 && run.successfulSearches > 0) {
      warnings.push(`实习僧部分关键词搜索失败：${run.lastSearchError || "未知错误"}`);
    }
    if (run.detailFailures > 0) {
      warnings.push(`实习僧详情采集失败：${run.detailFailures} 条岗位（${run.lastDetailError || "未知错误"}）`);
    }
    if (run.skippedKnown > 0) {
      warnings.push(`实习僧已跳过 ${run.skippedKnown} 条已采集岗位（known_keys）`);
    }
    if (run.deadlineHit) {
      warnings.push("实习僧采集到达时限（partial），已返回已采集的部分结果。");
    }
    this.lastWarnings = warnings;
    const partial = run.deadlineHit
      || run.detailFailures > 0
      || run.searchFailures > 0
      || run.droppedPua > 0;
    this.lastStatus = partial ? "partial" : "completed";
    return items;
  }

  async fetch(
    input: { keywords: string[]; location: string; max_results: number },
    options?: ShixisengFetchContext,
  ): Promise<JobAcquisitionItem[]> {
    if (!enabled()) throw new Error("实习僧采集未启用（OFFERU_ENABLE_SHIXISENG=false）");
    this.lastWarnings = [];
    this.lastStatus = "completed";

    const now = this.now();
    const deadline = Math.min(now + this.totalTimeoutMs, options?.deadline_at ?? Number.POSITIVE_INFINITY);
    const run = createRun(deadline, options);
    const maxResults = Math.max(0, Math.floor(Number(input.max_results) || 0));
    const keywords = [...new Set(
      (input.keywords ?? []).map((keyword) => String(keyword).trim()).filter(Boolean),
    )];
    if (maxResults === 0 || keywords.length === 0) {
      return this.finalize(run, []);
    }
    if (this.now() >= deadline) {
      run.deadlineHit = true;
      return this.finalize(run, []);
    }

    const states: KeywordState[] = keywords.map((keyword) => ({
      keyword,
      candidates: [],
      seenUrls: new Set<string>(),
      nextPage: 1,
      exhausted: false,
      failed: false,
    }));

    // Every keyword gets its first page (no sequential starvation).
    for (const state of states) {
      if (run.deadlineHit || this.now() >= deadline) {
        run.deadlineHit = true;
        break;
      }
      await this.tryLoadSearchPage(run, state, 1, input.location);
    }

    if (run.successfulSearches === 0 && run.searchFailures > 0 && !run.deadlineHit) {
      throw new Error(run.lastSearchError || "未能完成任何搜索请求");
    }

    const baseQuota = Math.max(1, Math.ceil(maxResults / keywords.length));
    const canFetchMore = (state: KeywordState): boolean =>
      !state.exhausted && !state.failed && state.nextPage <= MAX_PAGES_PER_KEYWORD;

    // Top up fairness quota, then fetch extra round-robin pages only while
    // unused slots still need candidates.
    while (!run.deadlineHit && this.now() < deadline) {
      const belowQuota = states
        .filter((state) => canFetchMore(state) && state.candidates.length < baseQuota)
        .sort((left, right) => (
          left.candidates.length - right.candidates.length
          || states.indexOf(left) - states.indexOf(right)
        ));
      if (belowQuota.length > 0) {
        const target = belowQuota[0];
        await this.tryLoadSearchPage(run, target, target.nextPage, input.location);
        continue;
      }
      if (uniqueCandidateCount(states) >= maxResults) break;
      const available = states.filter(canFetchMore);
      if (available.length === 0) break;
      for (const state of available) {
        if (run.deadlineHit || this.now() >= deadline) {
          run.deadlineHit = true;
          break;
        }
        if (!canFetchMore(state)) continue;
        await this.tryLoadSearchPage(run, state, state.nextPage, input.location);
        if (uniqueCandidateCount(states) >= maxResults) break;
      }
    }

    const selected = selectRoundRobin(states, maxResults);
    if (selected.length === 0) {
      return this.finalize(run, []);
    }
    if (run.deadlineHit || this.now() >= deadline) {
      run.deadlineHit = true;
      return this.finalize(run, []);
    }

    const results: Array<JobAcquisitionItem | null> = new Array(selected.length).fill(null);
    let nextDetailIndex = 0;
    let detailStarts = 0;

    const runDetailWorker = async (): Promise<void> => {
      while (true) {
        if (run.deadlineHit || this.now() >= deadline) {
          run.deadlineHit = true;
          return;
        }
        if (nextDetailIndex >= selected.length) return;
        const index = nextDetailIndex;
        nextDetailIndex += 1;
        const startIndex = detailStarts;
        detailStarts += 1;
        if (startIndex > 0) {
          const delay = this.detailDelayMinMs
            + (this.detailDelayJitterMs > 0
              ? Math.floor(this.random() * (this.detailDelayJitterMs + 1))
              : 0);
          try {
            await this.waitWithDeadline(delay, run.deadline, run.signal);
          } catch (cause) {
            if (cause instanceof DeadlineReachedError) {
              run.deadlineHit = true;
              return;
            }
            run.detailFailures += 1;
            run.lastDetailError = errorMessage(cause);
            results[index] = selected[index];
            return;
          }
        }
        if (run.deadlineHit || this.now() >= deadline) {
          run.deadlineHit = true;
          return;
        }
        const item = selected[index];
        try {
          const detailHtml = await this.fetchResource(item.url, run.deadline, "text", run.signal);
          if (typeof detailHtml !== "string") throw new Error("详情响应格式错误");
          const fontMap = await this.fontMapForHtml(run, detailHtml, run.lastSearchFontMap);
          const parsed = parseShixisengDetailDetailed(detailHtml, fontMap);
          if (parsed.residualPua) {
            run.droppedPua += 1;
            continue;
          }
          if (parsed.detail.title) item.title = parsed.detail.title;
          if (parsed.detail.jd) item.jd = parsed.detail.jd;
          if (parsed.detail.posted_at) item.posted_at = parsed.detail.posted_at;
          if (parsed.detail.salary) item.salary = parsed.detail.salary;
          results[index] = item;
        } catch (cause) {
          if (cause instanceof DeadlineReachedError) {
            run.deadlineHit = true;
            return;
          }
          run.detailFailures += 1;
          run.lastDetailError = errorMessage(cause);
          // Keep the search card so service.ts's JD gate can report it; never swallow silently.
          results[index] = item;
        }
      }
    };

    const workerCount = Math.min(this.detailConcurrency, selected.length);
    await Promise.all(Array.from({ length: workerCount }, () => runDetailWorker()));
    const items = results.filter((item): item is JobAcquisitionItem => item !== null);
    return this.finalize(run, items);
  }
}
