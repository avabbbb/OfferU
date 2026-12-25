// Feishu Recruiting (ATSX) public job board. Direct anonymous POST first; if a
// tenant answers 405/403 (ByteDance WAF signature wall), re-issue the same
// request from inside a real headless Chromium page via the shared pool.

import {
  jobUrlKey,
  sourceDefinition,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type HireCategory,
  type JobSourceAdapter,
  type RawJob,
  type TenantHealth,
} from "@offeru/core";

import type { BrowserPool } from "../browser/pool";
import { loadFeishuTenants, type FeishuTenant } from "../catalogs/feishu";

const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const PAGE_SIZE = 50;
const MAX_PAGES_PER_TENANT = 3;
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_INTERVAL_MS = 300;
const RETRY_DELAYS_MS = [600, 1_800];
const TENANT_COOLDOWN_MS = 15 * 60_000;

type FeishuRef = { id?: string; name?: string; parent?: FeishuRef | null };
type FeishuJob = {
  id?: string;
  title?: string;
  description?: string | null;
  requirement?: string | null;
  city_list?: Array<{ name?: string }> | null;
  recruit_type?: FeishuRef | null;
  job_category?: FeishuRef | null;
  publish_time?: number | null;
};
type FeishuResponse = {
  code?: number;
  message?: string;
  data?: { job_post_list?: FeishuJob[] | null; count?: number } | null;
};

export interface FeishuAdapterOptions {
  tenants?: FeishuTenant[] | (() => FeishuTenant[]);
  fetch?: typeof fetch;
  browserPool?: BrowserPool | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  pageSize?: number;
  maxPagesPerTenant?: number;
  requestTimeoutMs?: number;
  requestIntervalMs?: number;
}

class SignatureWallError extends Error {}
class RateLimitError extends Error {}

type FeishuCursorEntry = {
  index?: number;
  slug?: string;
  page?: number;
  row?: number;
  done?: boolean;
};

type FeishuCursor = {
  v?: number;
  source?: string;
  tenants?: FeishuCursorEntry[];
};

type FeishuTenantState = {
  index: number;
  tenant: FeishuTenant;
  key: string;
  page: number;
  pageLoaded: boolean;
  resumeRow: number;
  rows: FeishuJob[];
  rowIndex: number;
  reachedEnd: boolean;
  listDone: boolean;
  rawRows: number;
  hadSuccess: boolean;
  started: boolean;
  failed: boolean;
  skipped: boolean;
  health: TenantHealth | null;
  zeroRowsWarned: boolean;
};

type Outcome = "item" | "done" | "failed" | "timeout";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isRateLimitError(cause: unknown): boolean {
  if (cause instanceof RateLimitError) return true;
  const message = errorMessage(cause);
  return /\b429\b/.test(message) || /限流|rate.?limit/i.test(message);
}

function hireTypeOf(name: string): HireCategory {
  if (name.includes("实习")) return "intern";
  if (name.includes("校招") || name.includes("校园")) return "campus";
  if (name.includes("社招")) return "experienced";
  return "any";
}

function postedAt(value: unknown): string {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 2000 || year > 2100) return "";
  return date.toISOString().slice(0, 10);
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function parseCursor(raw: string | null | undefined): FeishuCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as FeishuCursor : null;
  } catch {
    return null;
  }
}

async function readHealth(ctx: AcquisitionRunContext, key: string): Promise<TenantHealth | null> {
  if (!ctx.tenant_health) return null;
  try {
    return await ctx.tenant_health.get(key);
  } catch {
    return null;
  }
}

async function writeHealth(ctx: AcquisitionRunContext, health: TenantHealth): Promise<void> {
  if (!ctx.tenant_health) return;
  try {
    await ctx.tenant_health.put(health);
  } catch {
    // Persistence failure must not break collection.
  }
}

function cooldownActive(health: TenantHealth | null): boolean {
  const until = health?.cooldown_until;
  if (!until) return false;
  const ms = Date.parse(until);
  return Number.isFinite(ms) && ms > Date.now();
}

function isKnownCandidate(ctx: AcquisitionRunContext, job: RawJob): boolean {
  const keys = ctx.known_keys;
  if (!keys || keys.size === 0) return false;
  const urlKey = jobUrlKey(job.url);
  if (urlKey && keys.has(urlKey)) return true;
  const sourceJobId = job.source_job_id ?? "";
  if (sourceJobId && keys.has(`${job.source}:${sourceJobId}`)) return true;
  if (sourceJobId && keys.has(sourceJobId)) return true;
  return false;
}

export class FeishuAdapter implements JobSourceAdapter {
  readonly id = "feishu" as const;
  readonly label = "飞书招聘";
  readonly capabilities = sourceDefinition("feishu")!.capabilities;

  private readonly fetchImpl: typeof fetch;
  private readonly browserPool: BrowserPool | null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pageSize: number;
  private readonly maxPagesPerTenant: number;
  private readonly requestTimeoutMs: number;
  private readonly requestIntervalMs: number;
  private readonly tenants: FeishuTenant[] | (() => FeishuTenant[]);
  private lastRequestAt = 0;

  constructor(options: FeishuAdapterOptions = {}) {
    this.tenants = options.tenants ?? loadFeishuTenants();
    this.fetchImpl = options.fetch ?? fetch;
    this.browserPool = options.browserPool ?? null;
    this.sleep = options.sleep ?? sleepDefault;
    this.pageSize = Math.max(1, Math.min(100, options.pageSize ?? PAGE_SIZE));
    this.maxPagesPerTenant = Math.max(1, Math.min(10, options.maxPagesPerTenant ?? MAX_PAGES_PER_TENANT));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    this.requestIntervalMs = Math.max(0, options.requestIntervalMs ?? REQUEST_INTERVAL_MS);
  }

  private resolveTenants(): FeishuTenant[] {
    try {
      const value = typeof this.tenants === "function" ? this.tenants() : this.tenants;
      return Array.isArray(value) ? [...value] : [];
    } catch {
      return [];
    }
  }

  ready(): boolean {
    return this.resolveTenants().length > 0;
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.toLowerCase().replace(/\s+/g, "")).filter(Boolean))];
    const warnings: string[] = [];
    const items: RawJob[] = [];
    const seen = new Set<string>();
    const skippedCities = new Set<string>();
    const tenants = this.resolveTenants();
    if (!tenants.length) {
      return { status: "failed", items: [], warnings, error: "没有可用的飞书租户" };
    }

    const cursor = parseCursor(input.cursor);
    const states: FeishuTenantState[] = tenants.map((tenant, index) => ({
      index,
      tenant,
      key: `feishu:${tenant.slug}`,
      page: 0,
      pageLoaded: false,
      resumeRow: 0,
      rows: [],
      rowIndex: 0,
      reachedEnd: false,
      listDone: false,
      rawRows: 0,
      hadSuccess: false,
      started: false,
      failed: false,
      skipped: false,
      health: null,
      zeroRowsWarned: false,
    }));

    if (cursor?.tenants?.length) {
      for (const state of states) {
        const entry = cursor.tenants.find((item) => item.slug === state.tenant.slug) ?? cursor.tenants[state.index];
        if (!entry) continue;
        if (entry.done) {
          state.listDone = true;
          continue;
        }
        state.page = clampInt(entry.page, 0);
        state.resumeRow = clampInt(entry.row, 0);
        state.pageLoaded = false;
        state.rowIndex = 0;
      }
    }

    let attempted = 0;
    let failed = 0;
    let skippedCooldown = 0;
    let timedOut = false;
    const deadlineReached = (): boolean => {
      const deadlineAt = ctx.deadline_at;
      return typeof deadlineAt === "number" && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt;
    };

    for (const state of states) {
      state.health = await readHealth(ctx, state.key);
      if (cooldownActive(state.health)) {
        state.skipped = true;
        skippedCooldown += 1;
        warnings.push(`${state.tenant.name}（${state.tenant.slug}）处于冷却中，本次跳过`.slice(0, 300));
      }
    }

    const isActive = (state: FeishuTenantState): boolean =>
      !state.failed && !state.skipped && !state.listDone;

    while (items.length < input.max_results) {
      if (!states.some(isActive)) break;
      for (const state of states) {
        if (items.length >= input.max_results) break;
        if (!isActive(state)) continue;
        if (deadlineReached()) {
          timedOut = true;
          break;
        }
        if (ctx.signal?.aborted) throw new Error("采集已取消");
        if (!state.started) {
          state.started = true;
          attempted += 1;
        }
        const outcome = await this.advanceTenant(state, {
          input,
          ctx,
          keywords,
          seen,
          skippedCities,
          warnings,
          items,
          deadlineReached,
        });
        if (outcome === "timeout") {
          timedOut = true;
          break;
        }
        if (outcome === "failed") failed += 1;
      }
      if (timedOut || items.length >= input.max_results) break;
      if (!states.some(isActive)) break;
    }

    for (const state of states) {
      if (state.hadSuccess && !state.failed && !state.skipped && state.rawRows === 0 && !state.zeroRowsWarned) {
        state.zeroRowsWarned = true;
        warnings.push(`${state.tenant.name}（${state.tenant.slug}）返回 0 条岗位`);
      }
    }
    for (const state of states) {
      if (state.health && state.hadSuccess && !state.failed && !state.skipped) {
        const reset: TenantHealth = {
          key: state.key,
          failures: 0,
          cooldown_until: null,
          last_error: "",
          updated_at: new Date().toISOString(),
        };
        state.health = reset;
        await writeHealth(ctx, reset);
      }
    }

    if (skippedCities.size > 0) {
      warnings.push(`飞书列表未返回城市信息，已跳过 ${skippedCities.size} 条无法确认城市的岗位`);
    }
    const sliced = items.slice(0, input.max_results);

    if (timedOut) {
      warnings.push(`采集超时：已到达本次采集时间上限，提前返回 ${sliced.length} 条岗位`);
      return {
        status: "partial",
        items: sliced,
        warnings,
        cursor: this.serializeCursor(states),
        has_more: true,
      };
    }
    if (cursor && attempted === 0 && states.length > 0
      && states.every((state) => state.listDone && !state.failed && !state.skipped)) {
      return { status: "completed", items: [], warnings, cursor: null };
    }
    if (!attempted) {
      return {
        status: "failed",
        items: [],
        warnings,
        error: skippedCooldown > 0 && skippedCooldown === states.length
          ? "所有飞书租户均处于冷却中"
          : "没有可用的飞书租户",
      };
    }
    if (!sliced.length && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "飞书采集失败" };
    }
    return {
      status: failed > 0 || skippedCooldown > 0 ? "partial" : "completed",
      items: sliced,
      warnings,
      cursor: null,
    };
  }

  private async advanceTenant(
    state: FeishuTenantState,
    params: {
      input: AdapterFetchInput;
      ctx: AcquisitionRunContext;
      keywords: string[];
      seen: Set<string>;
      skippedCities: Set<string>;
      warnings: string[];
      items: RawJob[];
      deadlineReached: () => boolean;
    },
  ): Promise<Outcome> {
    while (!state.listDone) {
      if (!state.pageLoaded) {
        if (state.page >= this.maxPagesPerTenant) {
          state.listDone = true;
          return "done";
        }
        if (params.deadlineReached()) return "timeout";
        if (params.ctx.signal?.aborted) throw new Error("采集已取消");
        await this.pace();
        let payload: FeishuResponse;
        try {
          payload = await this.search(state.tenant, state.page, params.ctx.signal);
        } catch (cause) {
          if (params.ctx.signal?.aborted) throw new Error("采集已取消");
          await this.markFailure(state, cause, params.ctx, params.warnings);
          return "failed";
        }
        state.hadSuccess = true;
        const rows = Array.isArray(payload.data?.job_post_list) ? payload.data!.job_post_list! : [];
        state.rows = rows;
        state.pageLoaded = true;
        state.rowIndex = Math.min(state.resumeRow, rows.length);
        state.resumeRow = 0;
        state.rawRows += rows.length;
        const total = Number(payload.data?.count ?? 0);
        state.reachedEnd = rows.length < this.pageSize
          || (Number.isFinite(total) && total > 0 && (state.page + 1) * this.pageSize >= total);
      }

      if (state.rowIndex >= state.rows.length) {
        if (state.reachedEnd) {
          state.listDone = true;
          return "done";
        }
        state.page += 1;
        state.pageLoaded = false;
        state.rows = [];
        state.rowIndex = 0;
        continue;
      }

      const row = state.rows[state.rowIndex];
      state.rowIndex += 1;
      const id = text(row.id);
      if (!id) continue;
      const scopedId = `${state.tenant.slug}:${id}`;
      if (params.seen.has(scopedId)) continue;
      const mapped = this.toRaw(state.tenant, row, id);
      if (!mapped) continue;
      if (params.keywords.length && !this.matchesKeyword(mapped, params.keywords)) continue;
      if (isKnownCandidate(params.ctx, mapped)) {
        params.seen.add(scopedId);
        continue;
      }
      if (params.input.location) {
        if (!mapped.location) {
          params.skippedCities.add(scopedId);
          continue;
        }
        if (!this.cityMatches(mapped.location, params.input.location)) continue;
      }
      params.seen.add(scopedId);
      params.items.push(mapped);
      return "item";
    }
    return "done";
  }

  private async markFailure(
    state: FeishuTenantState,
    cause: unknown,
    ctx: AcquisitionRunContext,
    warnings: string[],
  ): Promise<void> {
    const message = errorMessage(cause);
    const rateLimited = isRateLimitError(cause);
    const failures = (state.health?.failures ?? 0) + 1;
    const cooldown = rateLimited ? new Date(Date.now() + TENANT_COOLDOWN_MS).toISOString() : null;
    const record: TenantHealth = {
      key: state.key,
      failures,
      cooldown_until: cooldown,
      last_error: message,
      updated_at: new Date().toISOString(),
    };
    state.health = record;
    state.failed = true;
    await writeHealth(ctx, record);
    const suffix = cooldown ? `（已暂停该租户至 ${cooldown}）` : "";
    warnings.push(`${state.tenant.name}（${state.tenant.slug}）采集失败：${message}${suffix}`.slice(0, 400));
  }

  private serializeCursor(states: FeishuTenantState[]): string {
    return JSON.stringify({
      v: 1,
      source: "feishu",
      tenants: states.map((state) => {
        if (state.failed || state.skipped) {
          return {
            index: state.index,
            slug: state.tenant.slug,
            page: state.page,
            row: state.pageLoaded ? state.rowIndex : state.resumeRow,
          };
        }
        if (state.listDone) {
          return { index: state.index, slug: state.tenant.slug, done: true };
        }
        if (state.pageLoaded && state.rowIndex >= state.rows.length) {
          if (state.reachedEnd || state.page + 1 >= this.maxPagesPerTenant) {
            return { index: state.index, slug: state.tenant.slug, done: true };
          }
          return { index: state.index, slug: state.tenant.slug, page: state.page + 1, row: 0 };
        }
        return {
          index: state.index,
          slug: state.tenant.slug,
          page: state.page,
          row: state.pageLoaded ? state.rowIndex : state.resumeRow,
        };
      }),
    });
  }

  private async pace(): Promise<void> {
    if (this.requestIntervalMs <= 0) return;
    const now = Date.now();
    const wait = this.lastRequestAt > 0 ? this.requestIntervalMs - (now - this.lastRequestAt) : 0;
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private body(page: number): Record<string, unknown> {
    return {
      keyword: "",
      limit: this.pageSize,
      offset: page * this.pageSize,
      portal_type: 6,
      portal_entrance: 1,
      language: "zh-CN",
    };
  }

  private async search(tenant: FeishuTenant, page: number, signal?: AbortSignal): Promise<FeishuResponse> {
    const url = `https://${tenant.slug}.jobs.feishu.cn/api/v1/search/job/posts`;
    const body = this.body(page);
    try {
      return await this.directSearch(tenant, url, body, signal);
    } catch (cause) {
      if (!(cause instanceof SignatureWallError)) throw cause;
      if (!this.browserPool) throw new Error(`${tenant.slug} 触发飞书签名校验，且没有可用的浏览器池`);
      return this.browserSearch(tenant, url, body);
    }
  }

  private async directSearch(tenant: FeishuTenant, url: string, body: Record<string, unknown>, outerSignal?: AbortSignal): Promise<FeishuResponse> {
    let lastError = "";
    let lastRateLimited = false;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (outerSignal?.aborted) throw new Error("采集已取消");
      if (attempt > 0) await this.sleep(RETRY_DELAYS_MS[attempt - 1]);
      const timeout = AbortSignal.timeout(this.requestTimeoutMs);
      const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/plain, */*",
            "User-Agent": USER_AGENT,
            Referer: `https://${tenant.slug}.jobs.feishu.cn/index/`,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (cause) {
        if (outerSignal?.aborted) throw new Error("采集已取消");
        lastError = errorMessage(cause);
        lastRateLimited = false;
        continue;
      }
      if (response.status === 403 || response.status === 405) throw new SignatureWallError(`HTTP ${response.status} 签名校验`);
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        if (response.status === 429) {
          lastError = "HTTP 429 限流";
          lastRateLimited = true;
          continue;
        }
        lastRateLimited = false;
        if (response.status >= 500) continue;
        throw new Error(lastError);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("json")) throw new Error("飞书返回了非 JSON 页面");
      const payload = await response.json() as FeishuResponse;
      if (Number(payload.code) !== 0) throw new Error(payload.message || `飞书业务码 ${payload.code}`);
      return payload;
    }
    if (lastRateLimited) throw new RateLimitError(lastError || "HTTP 429 限流");
    throw new Error(lastError || "飞书请求失败");
  }

  private async browserSearch(tenant: FeishuTenant, url: string, body: Record<string, unknown>): Promise<FeishuResponse> {
    const result = await this.browserPool!.withPage(async (page) => {
      await page.goto(`https://${tenant.slug}.jobs.feishu.cn/index/`, {
        waitUntil: "domcontentloaded",
        timeout: this.requestTimeoutMs,
      });
      return page.evaluate(async (payload: { url: string; body: string }) => {
        const response = await fetch(payload.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/plain, */*" },
          body: payload.body,
        });
        return { status: response.status, text: await response.text() };
      }, { url, body: JSON.stringify(body) });
    });
    if (result.status === 403 || result.status === 405) throw new Error(`HTTP ${result.status} 签名校验`);
    if (result.status < 200 || result.status >= 300) throw new Error(`HTTP ${result.status}`);
    let payload: FeishuResponse;
    try {
      payload = JSON.parse(result.text) as FeishuResponse;
    } catch {
      throw new Error("飞书浏览器返回了非 JSON");
    }
    if (Number(payload.code) !== 0) throw new Error(payload.message || `飞书业务码 ${payload.code}`);
    return payload;
  }

  private matchesKeyword(job: RawJob, keywords: string[]): boolean {
    const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, "");
    const haystack = normalize(`${job.title}\n${job.jd ?? ""}`);
    return keywords.some((keyword) => haystack.includes(keyword));
  }

  private cityMatches(location: string, wanted: string): boolean {
    const normalize = (value: string): string => value.replace(/\s+/g, "").replace(/(?:特别行政区|自治区|省|市)$/u, "");
    const target = normalize(wanted);
    if (!target) return true;
    return location.split(/[、,，/|;；]+/u)
      .map((part) => normalize(part))
      .filter(Boolean)
      .some((part) => part.includes(target) || target.includes(part));
  }

  private toRaw(tenant: FeishuTenant, job: FeishuJob, id: string): RawJob | null {
    const title = text(job.title);
    if (!title) return null;
    const recruitName = text(job.recruit_type?.parent?.name) || text(job.recruit_type?.name);
    const cities = Array.isArray(job.city_list)
      ? job.city_list.map((city) => text(city?.name)).filter(Boolean)
      : [];
    const jd = [text(job.description), text(job.requirement) ? `任职要求：\n${text(job.requirement)}` : ""]
      .filter(Boolean)
      .join("\n\n");
    const posted = postedAt(job.publish_time);
    const tags = ["飞书招聘", recruitName, text(job.job_category?.name)].filter(Boolean).slice(0, 6);
    const url = `https://${tenant.slug}.jobs.feishu.cn/index/position/${encodeURIComponent(id)}`;
    return {
      source: "feishu",
      source_job_id: `${tenant.slug}:${id}`,
      title,
      company: tenant.name,
      location: cities.join("、"),
      url,
      jd,
      apply_url: url,
      ...(posted ? { posted_at: posted } : {}),
      employment_type: recruitName || "飞书招聘",
      hire_type: hireTypeOf(recruitName),
      tags,
    };
  }
}
