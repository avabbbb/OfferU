// Six international ATS adapters behind one JobSourceAdapter contract.
// List APIs are anonymous; SmartRecruiters/Workday enrich pre-filtered rows
// with detail text (paced, with per-tenant 429 cooldown isolation).

import {
  jobUrlKey,
  sourceDefinition,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type HireCategory,
  type JobSourceAdapter,
  type RawJob,
  type SourceCapabilities,
  type TenantHealth,
} from "@offeru/core";

import type { BrowserPool } from "../browser/pool";
import { loadAtsTenants, type AtsPlatform, type AtsTenant } from "../catalogs/ats";

const PAGE_SIZE = 100;
const WORKDAY_PAGE_SIZE = 20;
const MAX_PAGES_PER_TENANT = 3;
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_INTERVAL_MS = 250;
const RETRY_DELAYS_MS = [600, 1_800];
const TENANT_COOLDOWN_MS = 15 * 60_000;

export const ATS_MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

const LABELS: Record<AtsPlatform, string> = {
  ats_greenhouse: "Greenhouse",
  ats_lever: "Lever",
  ats_ashby: "Ashby",
  ats_workable: "Workable",
  ats_smartrecruiters: "SmartRecruiters",
  ats_workday: "Workday",
};

type JsonObject = Record<string, unknown>;

class RateLimitError extends Error {}

function isAllowedSmartRecruitersRef(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:"
      && url.hostname === "api.smartrecruiters.com"
      && !url.username
      && !url.password
      && !url.port;
  } catch {
    return false;
  }
}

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

function stripHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/<(?:br|\/p|\/li|\/div)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function dateOf(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : "";
  }
  const raw = text(value);
  if (!raw || raw.startsWith("0001-")) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(raw)) {
    const [year, month, day] = raw.split("/");
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  // "Posted Yesterday" / "30 Days Ago" is not a date.
  return "";
}

function hireTypeOf(value: string): HireCategory {
  const lower = value.toLowerCase();
  if (lower.includes("intern") || value.includes("实习")) return "intern";
  if (lower.includes("campus") || value.includes("校招") || value.includes("校园")) return "campus";
  if (lower.includes("full") || lower.includes("permanent") || value.includes("社招")) return "experienced";
  return "any";
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function isMultiLocationMarker(value: string): boolean {
  const trimmed = value.trim();
  return /^(?:\d+|N)\s+Locations?$/i.test(trimmed) || /^Multiple Locations?$/i.test(trimmed);
}

function isRemoteOnlyLocation(value: string): boolean {
  return /remote|anywhere|远程/i.test(value);
}

function pushWarning(warnings: string[], message: string): void {
  const clipped = message.slice(0, 400);
  if (!warnings.includes(clipped)) warnings.push(clipped);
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

export interface AtsAdapterOptions {
  tenants?: AtsTenant[] | (() => AtsTenant[]);
  fetch?: typeof fetch;
  browserPool?: BrowserPool | null;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
  maxPagesPerTenant?: number;
  requestTimeoutMs?: number;
  requestIntervalMs?: number;
  maxDetails?: number;
  maxResponseBytes?: number;
}

type AtsCursorEntry = {
  index?: number;
  slug?: string;
  page?: number;
  row?: number;
  done?: boolean;
};

type AtsCursor = {
  v?: number;
  source?: string;
  tenants?: AtsCursorEntry[];
};

type AtsTenantState = {
  index: number;
  tenant: AtsTenant;
  key: string;
  // Simple single-list platforms (Greenhouse/Lever/Ashby/Workable).
  simpleLoaded: boolean;
  simpleJobs: RawJob[];
  simpleIndex: number;
  simpleResumeRow: number;
  // Paginated + detail platforms (SmartRecruiters/Workday).
  page: number;
  pageLoaded: boolean;
  resumeRow: number;
  rows: JsonObject[];
  rowIndex: number;
  pageIsLast: boolean;
  listDone: boolean;
  rawRows: number;
  hadSuccess: boolean;
  started: boolean;
  failed: boolean;
  skipped: boolean;
  health: TenantHealth | null;
  zeroRowsWarned: boolean;
  detailFailures: number;
  emitted: number;
};

type Outcome = "item" | "done" | "failed" | "timeout";

type AdvanceParams = {
  input: AdapterFetchInput;
  ctx: AcquisitionRunContext;
  keywords: string[];
  seen: Set<string>;
  skippedCities: Set<string>;
  warnings: string[];
  items: RawJob[];
  deadlineReached: () => boolean;
  detailState: { used: number };
};

function parseCursor(raw: string | null | undefined): AtsCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as AtsCursor : null;
  } catch {
    return null;
  }
}

export class AtsAdapter implements JobSourceAdapter {
  readonly capabilities: SourceCapabilities;
  readonly label: string;

  private readonly fetchImpl: typeof fetch;
  private readonly browserPool: BrowserPool | null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pageSize: number;
  private readonly maxPagesPerTenant: number;
  private readonly requestTimeoutMs: number;
  private readonly requestIntervalMs: number;
  private readonly maxDetails: number | null;
  private readonly maxResponseBytes: number;
  private readonly tenants: AtsTenant[] | (() => AtsTenant[]);
  private lastRequestAt = 0;

  constructor(readonly id: AtsPlatform, options: AtsAdapterOptions = {}) {
    this.label = LABELS[id];
    this.capabilities = sourceDefinition(id)!.capabilities;
    this.tenants = options.tenants ?? loadAtsTenants(id);
    this.fetchImpl = options.fetch ?? fetch;
    this.browserPool = options.browserPool ?? null;
    this.sleep = options.sleep ?? sleepDefault;
    this.pageSize = Math.max(1, Math.min(100, options.pageSize ?? PAGE_SIZE));
    this.maxPagesPerTenant = Math.max(1, Math.min(10, options.maxPagesPerTenant ?? MAX_PAGES_PER_TENANT));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    this.requestIntervalMs = Math.max(0, options.requestIntervalMs ?? REQUEST_INTERVAL_MS);
    this.maxDetails = options.maxDetails === undefined ? null : Math.max(0, options.maxDetails);
    this.maxResponseBytes = Math.max(1, Math.floor(options.maxResponseBytes ?? ATS_MAX_RESPONSE_BYTES));
  }

  private isSimplePlatform(): boolean {
    return this.id !== "ats_smartrecruiters" && this.id !== "ats_workday";
  }

  private resolveTenants(): AtsTenant[] {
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
    const warnings: string[] = [];
    const items: RawJob[] = [];
    const seen = new Set<string>();
    const skippedCities = new Set<string>();
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.toLowerCase().replace(/\s+/g, "")).filter(Boolean))];
    const tenants = this.resolveTenants();
    if (!tenants.length) {
      return { status: "failed", items: [], warnings, error: "没有可用的 ATS 租户" };
    }

    const simple = this.isSimplePlatform();
    const cursor = parseCursor(input.cursor);
    const states: AtsTenantState[] = tenants.map((tenant, index) => ({
      index,
      tenant,
      key: `${this.id}:${tenant.slug}`,
      simpleLoaded: false,
      simpleJobs: [],
      simpleIndex: 0,
      simpleResumeRow: 0,
      page: 0,
      pageLoaded: false,
      resumeRow: 0,
      rows: [],
      rowIndex: 0,
      pageIsLast: false,
      listDone: false,
      rawRows: 0,
      hadSuccess: false,
      started: false,
      failed: false,
      skipped: false,
      health: null,
      zeroRowsWarned: false,
      detailFailures: 0,
      emitted: 0,
    }));

    if (cursor?.tenants?.length) {
      for (const state of states) {
        const entry = cursor.tenants.find((item) => item.slug === state.tenant.slug) ?? cursor.tenants[state.index];
        if (!entry) continue;
        if (entry.done) {
          state.listDone = true;
          continue;
        }
        if (simple) {
          state.simpleResumeRow = clampInt(entry.row, 0);
        } else {
          state.page = clampInt(entry.page, 0);
          state.resumeRow = clampInt(entry.row, 0);
          state.pageLoaded = false;
          state.rowIndex = 0;
        }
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

    const isActive = (state: AtsTenantState): boolean =>
      !state.failed && !state.skipped && !state.listDone;
    const detailState = { used: 0 };
    const params: AdvanceParams = {
      input,
      ctx,
      keywords,
      seen,
      skippedCities,
      warnings,
      items,
      deadlineReached,
      detailState,
    };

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
        const outcome = simple
          ? await this.advanceSimpleTenant(state, params)
          : this.id === "ats_smartrecruiters"
            ? await this.advanceSmartRecruitersTenant(state, params)
            : await this.advanceWorkdayTenant(state, params);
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
        pushWarning(warnings, `${state.tenant.name}（${state.tenant.slug}）返回 0 条岗位`);
      }
      if (state.detailFailures > 0) {
        pushWarning(warnings, `${state.tenant.name}（${state.tenant.slug}）详情补全失败 ${state.detailFailures} 条`);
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
      warnings.push(`ATS 列表未返回城市信息，已跳过 ${skippedCities.size} 条无法确认城市的岗位`);
    }
    const sliced = items.slice(0, input.max_results);

    if (timedOut) {
      warnings.push(`采集超时：已到达本次采集时间上限，提前返回 ${sliced.length} 条岗位`);
      return {
        status: "partial",
        items: sliced,
        warnings,
        cursor: this.serializeCursor(states, simple),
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
          ? "所有 ATS 租户均处于冷却中"
          : "没有可用的 ATS 租户",
      };
    }
    if (!sliced.length && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "ATS 采集失败" };
    }
    return {
      status: failed > 0 || skippedCooldown > 0 ? "partial" : "completed",
      items: sliced,
      warnings,
      cursor: null,
    };
  }

  private matchesKeyword(job: RawJob, keywords: string[]): boolean {
    const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, "");
    const haystack = normalize(`${job.title}\n${job.jd ?? ""}\n${(job.tags ?? []).join("\n")}`);
    return keywords.some((keyword) => haystack.includes(keyword));
  }

  private cityMatches(location: string, wanted: string): boolean {
    const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, "").replace(/(?:特别行政区|自治区|省|市)$/u, "");
    const target = normalize(wanted);
    if (!target) return true;
    return location.split(/[、,，/|;；]+/u)
      .map((part) => normalize(part))
      .filter(Boolean)
      .some((part) => part.includes(target) || target.includes(part));
  }

  private prefilterJob(
    job: RawJob,
    input: AdapterFetchInput,
    keywords: string[],
    ctx: AcquisitionRunContext,
    skippedCities: Set<string>,
  ): boolean {
    if (keywords.length && !this.matchesKeyword(job, keywords)) return false;
    if (input.hire_type !== "any" && job.hire_type && job.hire_type !== "any" && job.hire_type !== input.hire_type) return false;
    if (isKnownCandidate(ctx, job)) return false;
    if (input.location) {
      if (!job.location) {
        skippedCities.add(job.source_job_id ?? `${job.url}`);
        return false;
      }
      if (!this.cityMatches(job.location, input.location)) return false;
    }
    return true;
  }

  private async advanceSimpleTenant(state: AtsTenantState, params: AdvanceParams): Promise<Outcome> {
    if (state.listDone) return "done";
    if (!state.simpleLoaded) {
      if (params.deadlineReached()) return "timeout";
      if (params.ctx.signal?.aborted) throw new Error("采集已取消");
      let loaded: { rawRows: number; jobs: RawJob[] };
      try {
        loaded = await this.fetchSimpleList(state.tenant, params.ctx);
      } catch (cause) {
        if (params.ctx.signal?.aborted) throw new Error("采集已取消");
        await this.markFailure(state, cause, params.ctx, params.warnings);
        return "failed";
      }
      state.hadSuccess = true;
      state.rawRows = loaded.rawRows;
      // Keep the mapped list unfiltered so the cursor row stays stable across
      // runs even when previously emitted jobs enter ctx.known_keys.
      state.simpleJobs = loaded.jobs;
      state.simpleIndex = Math.min(state.simpleResumeRow, state.simpleJobs.length);
      state.simpleResumeRow = 0;
      state.simpleLoaded = true;
    }
    while (state.simpleIndex < state.simpleJobs.length) {
      const job = state.simpleJobs[state.simpleIndex];
      state.simpleIndex += 1;
      if (!this.prefilterJob(job, params.input, params.keywords, params.ctx, params.skippedCities)) continue;
      const key = job.source_job_id ?? `${state.tenant.slug}:${job.url}`;
      if (params.seen.has(key)) continue;
      params.seen.add(key);
      state.emitted += 1;
      params.items.push(job);
      return "item";
    }
    state.listDone = true;
    return "done";
  }

  private async fetchSimpleList(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<{ rawRows: number; jobs: RawJob[] }> {
    switch (this.id) {
      case "ats_greenhouse": return this.greenhouse(tenant, ctx);
      case "ats_lever": return this.lever(tenant, ctx);
      case "ats_ashby": return this.ashby(tenant, ctx);
      case "ats_workable": return this.workable(tenant, ctx);
      default: return { rawRows: 0, jobs: [] };
    }
  }

  private async advanceSmartRecruitersTenant(state: AtsTenantState, params: AdvanceParams): Promise<Outcome> {
    while (!state.listDone) {
      if (!state.pageLoaded) {
        if (state.page >= this.maxPagesPerTenant) {
          state.listDone = true;
          return "done";
        }
        if (params.deadlineReached()) return "timeout";
        if (params.ctx.signal?.aborted) throw new Error("采集已取消");
        let payload: JsonObject;
        try {
          payload = await this.json(
            `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(state.tenant.slug)}/postings?limit=${this.pageSize}&offset=${state.page * this.pageSize}`,
            {},
            params.ctx.signal,
          );
        } catch (cause) {
          if (params.ctx.signal?.aborted) throw new Error("采集已取消");
          await this.markFailure(state, cause, params.ctx, params.warnings);
          return "failed";
        }
        state.hadSuccess = true;
        const content = Array.isArray(payload.content) ? payload.content as JsonObject[] : [];
        state.rows = content;
        state.pageLoaded = true;
        state.rowIndex = Math.min(state.resumeRow, content.length);
        state.resumeRow = 0;
        state.rawRows += content.length;
        const total = Number(payload.totalFound ?? 0);
        state.pageIsLast = content.length < this.pageSize
          || (Number.isFinite(total) && total > 0 && (state.page + 1) * this.pageSize >= total)
          || state.page + 1 >= this.maxPagesPerTenant;
      }

      if (state.rowIndex >= state.rows.length) {
        if (state.pageIsLast) {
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
      const job = this.toSmartRecruitersJob(state.tenant, row);
      if (!job) {
        state.rowIndex += 1;
        continue;
      }
      if (!this.prefilterJob(job, params.input, params.keywords, params.ctx, params.skippedCities)) {
        state.rowIndex += 1;
        continue;
      }
      const scopedKey = job.source_job_id ?? `${state.tenant.slug}:${job.url}`;
      if (params.seen.has(scopedKey)) {
        state.rowIndex += 1;
        continue;
      }
      params.seen.add(scopedKey);
      const needsDetail = !(job.jd ?? "").trim();
      if (needsDetail) {
        const budgetReached = this.maxDetails !== null && params.detailState.used >= this.maxDetails;
        if (!budgetReached) {
          const ref = text(row.ref);
          if (ref && !isAllowedSmartRecruitersRef(ref)) {
            state.detailFailures += 1;
            state.rowIndex += 1;
            continue;
          }
          if (ref) {
            if (params.deadlineReached()) return "timeout";
            if (params.ctx.signal?.aborted) throw new Error("采集已取消");
            params.detailState.used += 1;
            try {
              const detail = await this.json(ref, {}, params.ctx.signal);
              const sections = (detail.jobAd as JsonObject | undefined)?.sections as JsonObject | undefined;
              const jd = sections
                ? Object.values(sections)
                  .map((section) => stripHtml((section as JsonObject)?.text))
                  .filter(Boolean)
                  .join("\n\n")
                : "";
              if (jd) job.jd = jd;
              const postingUrl = text(detail.postingUrl) || text(detail.applyUrl);
              if (postingUrl) job.url = postingUrl;
            } catch (cause) {
              if (params.ctx.signal?.aborted) throw new Error("采集已取消");
              if (isRateLimitError(cause)) {
                state.rowIndex += 1;
                await this.markFailure(state, cause, params.ctx, params.warnings);
                return "failed";
              }
              state.detailFailures += 1;
              state.rowIndex += 1;
              continue;
            }
            if (!(job.jd ?? "").trim()) {
              state.detailFailures += 1;
              state.rowIndex += 1;
              continue;
            }
          }
        }
      }
      state.rowIndex += 1;
      state.emitted += 1;
      params.items.push(job);
      return "item";
    }
    return "done";
  }

  private async advanceWorkdayTenant(state: AtsTenantState, params: AdvanceParams): Promise<Outcome> {
    const host = state.tenant.host ?? `${state.tenant.slug}.wd1.myworkdayjobs.com`;
    const site = state.tenant.site ?? "External";
    const listEndpoint = `https://${host}/wday/cxs/${encodeURIComponent(state.tenant.slug)}/${encodeURIComponent(site)}/jobs`;

    while (!state.listDone) {
      if (!state.pageLoaded) {
        if (state.page >= this.maxPagesPerTenant) {
          state.listDone = true;
          return "done";
        }
        if (params.deadlineReached()) return "timeout";
        if (params.ctx.signal?.aborted) throw new Error("采集已取消");
        let payload: JsonObject;
        try {
          payload = await this.workdayJson(listEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ appliedFacets: {}, limit: WORKDAY_PAGE_SIZE, offset: state.page * WORKDAY_PAGE_SIZE, searchText: "" }),
          }, params.ctx, params.warnings);
        } catch (cause) {
          if (params.ctx.signal?.aborted) throw new Error("采集已取消");
          await this.markFailure(state, cause, params.ctx, params.warnings);
          return "failed";
        }
        state.hadSuccess = true;
        const content = Array.isArray(payload.jobPostings) ? payload.jobPostings as JsonObject[] : [];
        state.rows = content;
        state.pageLoaded = true;
        state.rowIndex = Math.min(state.resumeRow, content.length);
        state.resumeRow = 0;
        state.rawRows += content.length;
        const total = Number(payload.total ?? 0);
        state.pageIsLast = content.length < WORKDAY_PAGE_SIZE
          || (Number.isFinite(total) && total > 0 && (state.page + 1) * WORKDAY_PAGE_SIZE >= total)
          || state.page + 1 >= this.maxPagesPerTenant;
      }

      if (state.rowIndex >= state.rows.length) {
        if (state.pageIsLast) {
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
      const path = text(row.externalPath);
      if (!path) {
        state.rowIndex += 1;
        continue;
      }
      const loc = text(row.locationsText);
      const title = text(row.title);
      const url = `https://${host}/${encodeURIComponent(site)}${path}`;
      const job: RawJob = {
        source: this.id,
        source_job_id: `${state.tenant.slug}:${path}`,
        title,
        company: state.tenant.name,
        location: loc,
        url,
        jd: "",
        posted_at: dateOf(row.postedOn),
        tags: [this.label],
      };
      if (!job.title || !job.url) {
        state.rowIndex += 1;
        continue;
      }
      if (params.keywords.length && !this.matchesKeyword(job, params.keywords)) {
        state.rowIndex += 1;
        continue;
      }
      if (params.input.hire_type !== "any" && job.hire_type && job.hire_type !== "any" && job.hire_type !== params.input.hire_type) {
        state.rowIndex += 1;
        continue;
      }
      if (isKnownCandidate(params.ctx, job)) {
        state.rowIndex += 1;
        continue;
      }
      const marker = isMultiLocationMarker(loc);
      if (params.input.location) {
        if (!job.location) {
          params.skippedCities.add(`${state.tenant.slug}:${path}`);
          state.rowIndex += 1;
          continue;
        }
        if (!marker && !this.cityMatches(job.location, params.input.location)) {
          state.rowIndex += 1;
          continue;
        }
      }
      const scopedKey = job.source_job_id ?? `${state.tenant.slug}:${url}`;
      if (params.seen.has(scopedKey)) {
        state.rowIndex += 1;
        continue;
      }
      params.seen.add(scopedKey);

      let detailLocation = "";
      const needsDetail = !(job.jd ?? "").trim();
      if (needsDetail) {
        const budgetReached = this.maxDetails !== null && params.detailState.used >= this.maxDetails;
        if (!budgetReached) {
          if (params.deadlineReached()) return "timeout";
          if (params.ctx.signal?.aborted) throw new Error("采集已取消");
          params.detailState.used += 1;
          try {
            const detail = await this.workdayJson(
              `https://${host}/wday/cxs/${encodeURIComponent(state.tenant.slug)}/${encodeURIComponent(site)}${path}`,
              {},
              params.ctx,
              params.warnings,
            );
            const info = (detail.jobPostingInfo ?? {}) as JsonObject;
            const jd = stripHtml(info.jobDescription);
            if (jd) job.jd = jd;
            detailLocation = text(info.location);
            const posted = dateOf(info.startDate);
            if (posted) job.posted_at = posted;
          } catch (cause) {
            if (params.ctx.signal?.aborted) throw new Error("采集已取消");
            if (isRateLimitError(cause)) {
              state.rowIndex += 1;
              await this.markFailure(state, cause, params.ctx, params.warnings);
              return "failed";
            }
            state.detailFailures += 1;
            pushWarning(params.warnings, `${state.tenant.name}（${state.tenant.slug}）详情采集失败：${errorMessage(cause)}`);
            if (!marker) {
              state.rowIndex += 1;
              continue;
            }
            // Multi-city marker rows stay with a pending-verification warning.
          }
        }
      }

      let markerUnresolved = marker;
      if (detailLocation) {
        const resolvedMarker = isMultiLocationMarker(detailLocation);
        if (marker) {
          if (params.input.location) {
            if (!resolvedMarker && this.cityMatches(detailLocation, params.input.location)) {
              job.location = detailLocation;
              markerUnresolved = false;
            } else if (!resolvedMarker) {
              // Detail resolved this multi-city row to a non-matching city.
              state.rowIndex += 1;
              continue;
            }
          } else if (!resolvedMarker && !isRemoteOnlyLocation(detailLocation)) {
            job.location = detailLocation;
            markerUnresolved = false;
          }
        } else {
          job.location = detailLocation;
        }
      }
      if (markerUnresolved) {
        pushWarning(params.warnings, `${state.tenant.name}（${state.tenant.slug}）多城市岗位「${job.title}」地点待核实（${job.location}）`);
      }

      state.rowIndex += 1;
      state.emitted += 1;
      params.items.push(job);
      return "item";
    }
    return "done";
  }

  private serializeCursor(states: AtsTenantState[], simple: boolean): string {
    return JSON.stringify({
      v: 1,
      source: this.id,
      tenants: states.map((state) => {
        if (state.failed || state.skipped) {
          if (simple) {
            return {
              index: state.index,
              slug: state.tenant.slug,
              row: state.simpleLoaded ? state.simpleIndex : state.simpleResumeRow,
            };
          }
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
        if (simple) {
          return {
            index: state.index,
            slug: state.tenant.slug,
            row: state.simpleLoaded ? state.simpleIndex : state.simpleResumeRow,
          };
        }
        if (state.pageLoaded && state.rowIndex >= state.rows.length) {
          if (state.pageIsLast || state.page + 1 >= this.maxPagesPerTenant) {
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

  private async limitedJson(response: Response): Promise<JsonObject> {
    const type = response.headers.get("content-type") ?? "";
    if (!type.toLowerCase().includes("json")) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("ATS 返回了非 JSON 页面");
    }
    const max = this.maxResponseBytes;
    const limitLabel = max % (1024 * 1024) === 0 ? `${max / (1024 * 1024)}MB` : `${max} 字节`;
    const tooLarge = (): Error => new Error(`响应过大：超过 ${limitLabel} 上限，已中止读取`);
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > max) {
      await response.body?.cancel().catch(() => undefined);
      throw tooLarge();
    }
    let bytes: Uint8Array;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const value = chunk.value;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > max) {
            await reader.cancel().catch(() => undefined);
            throw tooLarge();
          }
          chunks.push(value);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Stream may already be cancelled.
        }
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > max) throw tooLarge();
      bytes = new Uint8Array(buffer);
    }
    let textValue: string;
    try {
      textValue = new TextDecoder().decode(bytes);
    } catch {
      throw new Error("ATS 返回了无效 JSON");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(textValue);
    } catch {
      throw new Error("ATS 返回了无效 JSON");
    }
    if (parsed === null || typeof parsed !== "object") throw new Error("ATS 返回了无效 JSON");
    return parsed as JsonObject;
  }

  private async json(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<JsonObject> {
    let lastError = "";
    let lastRateLimited = false;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (signal?.aborted) throw new Error("采集已取消");
      if (attempt > 0) await this.sleep(RETRY_DELAYS_MS[attempt - 1]);
      await this.pace();
      const timeout = AbortSignal.timeout(this.requestTimeoutMs);
      const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.fetchImpl(url, { ...init, signal: merged });
      } catch (cause) {
        if (signal?.aborted) throw new Error("采集已取消");
        lastError = errorMessage(cause);
        lastRateLimited = false;
        if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) {
          throw cause;
        }
        continue;
      }
      if (response.status === 429) {
        lastError = "HTTP 429 限流";
        lastRateLimited = true;
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      if (response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        lastRateLimited = false;
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${response.status}`);
      }
      return await this.limitedJson(response);
    }
    if (lastRateLimited) throw new RateLimitError(lastError || "HTTP 429 限流");
    throw new Error(lastError || "ATS 请求失败");
  }

  private async markFailure(
    state: AtsTenantState,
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

  private async greenhouse(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<{ rawRows: number; jobs: RawJob[] }> {
    const payload = await this.json(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(tenant.slug)}/jobs?content=true`, {}, ctx.signal);
    const jobs = Array.isArray(payload.jobs) ? payload.jobs as JsonObject[] : [];
    const mapped = jobs.map((job) => {
      const department = Array.isArray(job.departments)
        ? (job.departments as JsonObject[]).map((item) => text(item.name)).filter(Boolean)
        : [];
      return {
        source: this.id,
        source_job_id: `${tenant.slug}:${String(job.id ?? "")}`,
        title: text(job.title),
        company: tenant.name,
        location: text((job.location as JsonObject | undefined)?.name),
        url: text(job.absolute_url),
        jd: stripHtml(job.content),
        posted_at: dateOf(job.first_published ?? job.updated_at),
        tags: [this.label, ...department],
      } satisfies RawJob;
    }).filter((job) => job.title && job.url);
    return { rawRows: jobs.length, jobs: mapped };
  }

  private async lever(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<{ rawRows: number; jobs: RawJob[] }> {
    const apiHost = tenant.region === "eu" ? "api.eu.lever.co" : "api.lever.co";
    const payload = await this.json(`https://${apiHost}/v0/postings/${encodeURIComponent(tenant.slug)}?mode=json`, {}, ctx.signal);
    const rows = Array.isArray(payload) ? payload as JsonObject[] : [];
    const mapped = rows.map((job) => {
      const categories = (job.categories ?? {}) as JsonObject;
      const lists = Array.isArray(job.lists) ? job.lists as JsonObject[] : [];
      const listText = lists.map((list) => `${text(list.text)}\n${stripHtml(list.content)}`).filter(Boolean).join("\n\n");
      return {
        source: this.id,
        source_job_id: `${tenant.slug}:${String(job.id ?? "")}`,
        title: text(job.text),
        company: tenant.name,
        location: text(categories.location),
        url: text(job.hostedUrl) || text(job.applyUrl),
        jd: [text(job.descriptionPlain), listText].filter(Boolean).join("\n\n"),
        posted_at: dateOf(job.createdAt),
        employment_type: text(categories.commitment),
        hire_type: hireTypeOf(text(categories.commitment)),
        tags: [this.label, text(categories.team), text(categories.commitment)].filter(Boolean),
      } satisfies RawJob;
    }).filter((job) => job.title && job.url);
    return { rawRows: rows.length, jobs: mapped };
  }

  private async ashby(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<{ rawRows: number; jobs: RawJob[] }> {
    const payload = await this.json(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(tenant.slug)}`, {}, ctx.signal);
    const jobs = Array.isArray(payload.jobs) ? payload.jobs as JsonObject[] : [];
    const mapped = jobs.map((job) => {
      const id = text(job.id);
      return {
        source: this.id,
        source_job_id: `${tenant.slug}:${id}`,
        title: text(job.title),
        company: tenant.name,
        location: text(job.location),
        url: text(job.jobUrl) || `https://jobs.ashbyhq.com/${encodeURIComponent(tenant.slug)}/${id}`,
        jd: text(job.descriptionPlain) || stripHtml(job.descriptionHtml),
        posted_at: dateOf(job.publishedAt),
        employment_type: text(job.employmentType),
        hire_type: hireTypeOf(text(job.employmentType)),
        tags: [this.label, text(job.department), text(job.team)].filter(Boolean),
      } satisfies RawJob;
    }).filter((job) => job.title && job.url);
    return { rawRows: jobs.length, jobs: mapped };
  }

  private workableLocation(job: JsonObject): string {
    const locations = Array.isArray(job.locations) ? job.locations as JsonObject[] : [];
    const labels = new Set<string>();
    for (const item of locations) {
      const label = text(item.city) || text(item.region) || text(item.country);
      if (label) labels.add(label);
    }
    if (labels.size === 0) {
      const label = text(job.city) || text(job.state) || text(job.country);
      if (label) labels.add(label);
    }
    const list = [...labels];
    if (list.length === 0) return "";
    if (list.length === 1) return list[0];
    return `${list[0]}+${list.length - 1}城`;
  }

  private async workable(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<{ rawRows: number; jobs: RawJob[] }> {
    const payload = await this.json(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(tenant.slug)}?details=true`, {}, ctx.signal);
    const jobs = Array.isArray(payload.jobs) ? payload.jobs as JsonObject[] : [];
    const mapped = jobs.map((job) => {
      const id = text(job.shortcode) || text(job.id);
      const employmentType = text(job.employment_type);
      return {
        source: this.id,
        source_job_id: `${tenant.slug}:${id}`,
        title: text(job.title),
        company: tenant.name,
        location: this.workableLocation(job),
        url: text(job.url) || text(job.application_url),
        jd: [stripHtml(job.description), stripHtml(job.requirements)].filter(Boolean).join("\n\n"),
        posted_at: dateOf(job.published_on ?? job.created_at),
        employment_type: employmentType,
        hire_type: hireTypeOf(employmentType),
        tags: [this.label, text(job.department)].filter(Boolean),
      } satisfies RawJob;
    }).filter((job) => job.title && job.url);
    return { rawRows: jobs.length, jobs: mapped };
  }

  private toSmartRecruitersJob(tenant: AtsTenant, row: JsonObject): RawJob | null {
    const location = (row.location ?? {}) as JsonObject;
    const id = text(row.id);
    const type = text((row.typeOfEmployment as JsonObject | undefined)?.label);
    const department = text((row.department as JsonObject | undefined)?.label);
    const jobFunction = text((row.function as JsonObject | undefined)?.label);
    const job: RawJob = {
      source: this.id,
      source_job_id: `${tenant.slug}:${id}`,
      title: text(row.name),
      company: tenant.name,
      location: text(location.fullLocation) || [text(location.city), text(location.region), text(location.country)].filter(Boolean).join("、"),
      url: `https://jobs.smartrecruiters.com/${encodeURIComponent(tenant.slug)}/${id}`,
      jd: "",
      posted_at: dateOf(row.releasedDate),
      employment_type: type,
      hire_type: hireTypeOf(type),
      tags: [this.label, department, jobFunction].filter(Boolean),
    };
    return job.title && job.url ? job : null;
  }

  /** Workday's WAF rejects Node TLS on some hosts; use a real browser page when available. */
  private async workdayJson(url: string, init: RequestInit, ctx: AcquisitionRunContext, warnings: string[]): Promise<JsonObject> {
    let browserError = "";
    const viaBrowser = async (): Promise<JsonObject> => {
      if (ctx.signal?.aborted) throw new Error("采集已取消");
      await this.pace();
      const parsed = new URL(url);
      const parts = parsed.pathname.split("/").filter(Boolean);
      const site = parts[1] === "cxs" ? parts[3] ?? "" : "";
      const pageUrl = site ? `https://${parsed.host}/${site}` : `https://${parsed.host}/`;
      const result = await this.browserPool!.withPage(async (page) => {
        await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: this.requestTimeoutMs });
        const evaluation = page.evaluate(async (payload: { url: string; method: string; body: string; headers: Record<string, string> }) => {
          const response = await fetch(payload.url, {
            method: payload.method,
            headers: payload.headers,
            body: payload.body || undefined,
          });
          return { status: response.status, text: await response.text() };
        }, {
          url,
          method: init.method ?? "GET",
          body: typeof init.body === "string" ? init.body : "",
          headers: init.headers as Record<string, string> ?? {},
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Workday 浏览器请求超时")), this.requestTimeoutMs);
        });
        try {
          return await Promise.race([evaluation, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      });
      if (result.status < 200 || result.status >= 300) throw new Error(`HTTP ${result.status}`);
      try {
        return JSON.parse(result.text) as JsonObject;
      } catch {
        throw new Error("Workday 浏览器返回了非 JSON");
      }
    };

    if (this.browserPool) {
      try {
        return await viaBrowser();
      } catch (cause) {
        if (ctx.signal?.aborted) throw new Error("采集已取消");
        browserError = errorMessage(cause);
      }
    }
    try {
      const result = await this.json(url, init, ctx.signal);
      if (browserError) {
        pushWarning(warnings, `Workday 浏览器请求失败，已回退直连：${browserError}`);
      }
      return result;
    } catch (cause) {
      if (browserError) {
        const directError = errorMessage(cause);
        throw new Error(`浏览器路径失败：${browserError}；直连失败：${directError}`);
      }
      throw cause;
    }
  }
}
