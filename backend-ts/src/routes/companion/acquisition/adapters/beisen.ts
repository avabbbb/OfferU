// Beisen iTalent public job-ad API. Anonymous JSON; one request per tenant /
// category / page, with keywords filtered client-side because live tenants
// ignore KeyWord. A single broken tenant degrades to a warning, never to an
// empty whole-source result.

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

import { loadBeisenTenants, type BeisenTenant } from "../catalogs/beisen";

const CATEGORY_LABEL: Record<number, string> = { 1: "社招", 2: "校招", 3: "实习" };
const CATEGORY_HIRE: Record<number, HireCategory> = { 1: "experienced", 2: "campus", 3: "intern" };
const DETAIL_PATH: Record<number, string> = { 1: "social", 2: "campus", 3: "intern" };
const PAGE_SIZE = 50;
const MAX_PAGES_PER_TENANT = 3;
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_INTERVAL_MS = 300;
const TENANT_DISABLE_AFTER_404 = 3;
const TENANT_DISABLE_MS = 7 * 24 * 60 * 60_000;
const TENANT_HEALTH_PREFIX = "beisen:";

/** Every GetJobAdPageList body requests full text + list metadata up front. */
export const BEISEN_DISPLAY_FIELDS = [
  "JobAdName",
  "Duty",
  "Require",
  "Category",
  "Kind",
  "LocId",
  "PostDate",
  "Salary",
  "Degree",
  "YearsOfWorking",
] as const;

/** Backoff delays for retryable HTTP 429 / 5xx responses (2 retries). */
export const RETRY_DELAYS_MS = [500, 1500] as const;

type BeisenJob = {
  Id?: string;
  JobAdId?: number;
  JobAdName?: string;
  CategoryId?: string | number;
  Duty?: string;
  Require?: string;
  LocNames?: string[] | null;
  LocId?: string | null;
  Salary?: unknown;
  PostDate?: string;
  DetailAddress?: string | null;
  Degree?: string | null;
  YearsOfWorking?: string | null;
  WorkTime?: string | null;
  Kind?: string | null;
};

type BeisenResponse = {
  Code?: number;
  Message?: string;
  Count?: number;
  Total?: number;
  Data?: BeisenJob[] | null;
};

export interface BeisenAdapterOptions {
  tenants?: BeisenTenant[] | (() => BeisenTenant[]);
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  pageSize?: number;
  maxPagesPerTenant?: number;
  requestTimeoutMs?: number;
  requestIntervalMs?: number;
}

type BeisenCursorState = {
  tenant: string;
  category: number;
  page: number;
};

type LocationIndex = {
  names: Set<string>;
};

const LOCATION_SPLIT = /[·/、,，|;；\s]+/u;
const PROVINCE_SUFFIX = /(?:特别行政区|自治区|省)$/u;
const CITY_SUFFIX = /(?:自治州|地区|盟|市)$/u;
const DISTRICT_SUFFIX = /(?:区|县|旗)$/u;
const ADMIN_NORMALIZE = /(?:特别行政区|自治区|自治州|省|市|地区|盟)$/u;

function normalizeAdminName(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, "")
    .replace(/(?:壮族|回族|维吾尔)?自治区$/u, "")
    .replace(ADMIN_NORMALIZE, "");
}

/**
 * Extract province/city segments from a `省·市·区` style location string.
 * Districts (and district-only strings) are intentionally ignored so a
 * district name can never be mistaken for a city.
 */
function indexLocation(value: string): LocationIndex {
  const names = new Set<string>();
  if (typeof value !== "string" || !value.trim()) return { names };
  for (const rawPart of value.split(LOCATION_SPLIT)) {
    const part = rawPart.trim().replace(/\s+/g, "");
    if (!part) continue;
    if (PROVINCE_SUFFIX.test(part)) {
      const name = normalizeAdminName(part);
      if (name) names.add(name);
      continue;
    }
    if (CITY_SUFFIX.test(part)) {
      const name = normalizeAdminName(part);
      if (name) names.add(name);
      continue;
    }
    if (DISTRICT_SUFFIX.test(part)) continue;
    const name = normalizeAdminName(part);
    if (name) names.add(name);
  }
  return { names };
}

export function cityMatches(location: string, wanted: string): boolean {
  const targetRaw = typeof wanted === "string" ? wanted.trim() : "";
  if (!targetRaw) return true;
  const wantedIndex = indexLocation(targetRaw);
  if (!wantedIndex.names.size) return false;
  const locationIndex = indexLocation(location);
  if (!locationIndex.names.size) return false;
  for (const name of wantedIndex.names) {
    if (locationIndex.names.has(name)) return true;
  }
  return false;
}

function categoriesFor(hireType: HireCategory): number[] {
  if (hireType === "intern") return [3];
  if (hireType === "campus") return [2];
  if (hireType === "experienced") return [1];
  return [1, 2, 3];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function jdOf(job: BeisenJob): string {
  const duty = text(job.Duty);
  const require = text(job.Require);
  if (duty && require) return `${duty}\n\n任职要求：\n${require}`;
  return duty || require;
}

function salaryOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  return "";
}

function postedAt(value: unknown): string {
  const raw = text(value);
  // Live list payloads often use 0001-01-01 for PostDate; ChangeDate is an
  // update timestamp, not a posting date, so we intentionally omit it.
  if (!raw || raw.startsWith("0001-")) return "";
  return raw.slice(0, 10);
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function healthKey(tenant: BeisenTenant): string {
  return `${TENANT_HEALTH_PREFIX}${tenant.slug}`;
}

function makeCursor(tenant: string, category: number, page: number, tenantIndex: number): string {
  return JSON.stringify({ v: 1, tenant, slug: tenant, tenant_index: tenantIndex, category, page });
}

function parseCursor(raw?: string | null): BeisenCursorState | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== "object") return null;
    if (typeof data.tenant !== "string" || !data.tenant) return null;
    const category = Number(data.category);
    const page = Number(data.page ?? 0);
    if (!Number.isFinite(category) || !Number.isFinite(page) || page < 0) return null;
    return { tenant: data.tenant, category, page: Math.floor(page) };
  } catch {
    return null;
  }
}

/**
 * Interleave items across tenants in order so leftover slots from a short
 * tenant automatically flow to the remaining tenants.
 */
function roundRobinTake(groups: RawJob[][], limit: number): RawJob[] {
  const max = Math.max(0, Math.floor(limit));
  const result: RawJob[] = [];
  if (!groups.length || max === 0) return result;
  const indexes = groups.map(() => 0);
  let progressed = true;
  while (result.length < max && progressed) {
    progressed = false;
    for (let index = 0; index < groups.length && result.length < max; index += 1) {
      const group = groups[index];
      const cursor = indexes[index];
      if (cursor < group.length) {
        result.push(group[cursor]);
        indexes[index] = cursor + 1;
        progressed = true;
      }
    }
  }
  return result;
}

export class BeisenAdapter implements JobSourceAdapter {
  readonly id = "beisen" as const;
  readonly label = "北森";
  readonly capabilities = sourceDefinition("beisen")!.capabilities;

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly explicitNow: boolean;
  private readonly pageSize: number;
  private readonly maxPagesPerTenant: number;
  private readonly requestTimeoutMs: number;
  private readonly requestIntervalMs: number;
  private readonly tenantsSource: BeisenTenant[] | (() => BeisenTenant[]);
  private readonly memoryHealth = new Map<string, TenantHealth>();
  private lastRequestAt = 0;

  constructor(options: BeisenAdapterOptions = {}) {
    this.tenantsSource = options.tenants ?? loadBeisenTenants();
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.now = options.now ?? (() => new Date());
    this.explicitNow = typeof options.now === "function";
    this.pageSize = Math.max(1, Math.min(100, options.pageSize ?? PAGE_SIZE));
    this.maxPagesPerTenant = Math.max(1, Math.min(10, options.maxPagesPerTenant ?? MAX_PAGES_PER_TENANT));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    this.requestIntervalMs = Math.max(0, options.requestIntervalMs ?? REQUEST_INTERVAL_MS);
  }

  ready(): boolean {
    try {
      return this.resolveTenants().length > 0;
    } catch {
      return false;
    }
  }

  private resolveTenants(): BeisenTenant[] {
    const source = this.tenantsSource;
    const resolved = typeof source === "function" ? source() : source;
    return Array.isArray(resolved) ? resolved : [];
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const tenants = this.resolveTenants();
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.toLowerCase()).filter(Boolean))];
    const categories = categoriesFor(input.hire_type);
    const warnings: string[] = [];
    const seen = new Set<string>();
    const locationSkippedIds = new Set<string>();
    const candidateGroups: RawJob[][] = tenants.map(() => []);
    const tenantAttempted = new Set<string>();
    const tenantFailed = new Set<string>();
    const tenantMatched = new Map<string, number>();
    let attempted = 0;
    let failed = 0;
    let skipped = 0;
    let deadlineHit = false;
    let deadlineCursor: string | null = null;
    let deadlineProgress = "";

    const parsedCursor = parseCursor(input.cursor);
    const resumeIndex = parsedCursor
      ? tenants.findIndex((tenant) => tenant.slug === parsedCursor.tenant)
      : -1;
    const resume = parsedCursor && resumeIndex >= 0 ? parsedCursor : null;

    for (let tenantIndex = 0; tenantIndex < tenants.length; tenantIndex += 1) {
      const tenant = tenants[tenantIndex];
      if (ctx.signal?.aborted) throw new Error("采集已取消");
      if (resume && tenantIndex < resumeIndex) continue;

      const health = await this.readHealth(tenant, ctx);
      if (this.inCooldown(health, ctx)) {
        skipped += 1;
        warnings.push(`${tenant.name}（${tenant.slug}）连续 404，已临时停用`);
        continue;
      }
      if (this.deadlineReached(ctx)) {
        deadlineHit = true;
        deadlineCursor = makeCursor(tenant.slug, categories[0], 0, tenantIndex);
        deadlineProgress = `${tenant.name}（${tenant.slug}）`;
        break;
      }

      attempted += 1;
      tenantAttempted.add(tenant.slug);
      let startCategoryIndex = 0;
      let startPage = 0;
      if (resume && resume.tenant === tenant.slug) {
        const categoryIndex = categories.indexOf(resume.category);
        if (categoryIndex >= 0) {
          startCategoryIndex = categoryIndex;
          startPage = Math.max(0, resume.page);
        }
      }

      const tenantItems = candidateGroups[tenantIndex];
      let collectedForTenant = 0;
      let locationUnavailable = false;
      let hadSuccess = false;
      let tenantDeadline = false;
      try {
        tenantLoop: for (let categoryIndex = startCategoryIndex; categoryIndex < categories.length; categoryIndex += 1) {
          if (collectedForTenant >= input.max_results || locationUnavailable) break;
          const category = categories[categoryIndex];
          const firstPage = categoryIndex === startCategoryIndex ? startPage : 0;
          for (let page = firstPage; page < this.maxPagesPerTenant; page += 1) {
            if (ctx.signal?.aborted) throw new Error("采集已取消");
            if (this.deadlineReached(ctx)) {
              deadlineHit = true;
              tenantDeadline = true;
              deadlineCursor = makeCursor(tenant.slug, category, page, tenantIndex);
              deadlineProgress = `${tenant.name}（${tenant.slug}）${CATEGORY_LABEL[category] ?? category}第 ${page + 1} 页`;
              break tenantLoop;
            }
            await this.pace();
            if (this.requestIntervalMs > 0 && this.deadlineReached(ctx)) {
              deadlineHit = true;
              tenantDeadline = true;
              deadlineCursor = makeCursor(tenant.slug, category, page, tenantIndex);
              deadlineProgress = `${tenant.name}（${tenant.slug}）${CATEGORY_LABEL[category] ?? category}第 ${page + 1} 页`;
              break tenantLoop;
            }
            const payload = await this.request(tenant, category, page, ctx.signal);
            hadSuccess = true;
            const rows = Array.isArray(payload.Data) ? payload.Data : [];
            let pageHadRows = false;
            let pageHadLocation = false;
            for (const row of rows) {
              const rawId = row.JobAdId ? String(row.JobAdId) : text(row.Id);
              if (!rawId) continue;
              const scopedId = `${tenant.slug}:${rawId}`;
              if (seen.has(scopedId) || locationSkippedIds.has(scopedId)) continue;
              const mapped = this.toRaw(tenant, category, row, rawId);
              if (!mapped) continue;
              if (keywords.length && !this.matchesKeyword(mapped, keywords)) continue;
              pageHadRows = true;
              if (mapped.location) pageHadLocation = true;
              if (input.location) {
                if (!mapped.location) {
                  locationSkippedIds.add(scopedId);
                  continue;
                }
                if (!cityMatches(mapped.location, input.location)) continue;
              }
              if (this.isKnown(mapped, scopedId, ctx)) {
                seen.add(scopedId);
                continue;
              }
              seen.add(scopedId);
              tenantItems.push(mapped);
              collectedForTenant += 1;
              if (collectedForTenant >= input.max_results) break;
            }
            if (input.location && pageHadRows && !pageHadLocation) {
              locationUnavailable = true;
              break;
            }
            const total = Number(payload.Count ?? payload.Total ?? 0);
            const exhausted = rows.length < this.pageSize
              || (Number.isFinite(total) && total > 0 && (page + 1) * this.pageSize >= total);
            if (collectedForTenant >= input.max_results || !rows.length || exhausted) break;
          }
        }
        if (hadSuccess) await this.resetHealth(tenant, ctx);
      } catch (cause) {
        if (ctx.signal?.aborted || (cause instanceof Error && cause.message === "采集已取消")) {
          throw new Error("采集已取消");
        }
        failed += 1;
        tenantFailed.add(tenant.slug);
        const message = cause instanceof Error ? cause.message : String(cause);
        await this.recordFailure(tenant, message, health, ctx);
        warnings.push(`${tenant.name}（${tenant.slug}）采集失败：${message}`.slice(0, 200));
        continue;
      }
      tenantMatched.set(tenant.slug, tenantItems.length);
      if (tenantDeadline) break;
    }

    for (const tenant of tenants) {
      if (!tenantAttempted.has(tenant.slug) || tenantFailed.has(tenant.slug)) continue;
      if ((tenantMatched.get(tenant.slug) ?? 0) === 0) {
        warnings.push(`${tenant.name}（${tenant.slug}）返回 0 条匹配岗位`);
      }
    }
    if (locationSkippedIds.size > 0) {
      warnings.push(`北森列表未返回城市信息，已跳过 ${locationSkippedIds.size} 条无法确认城市的岗位`);
    }
    const sliced = roundRobinTake(candidateGroups, input.max_results);
    if (deadlineHit) {
      warnings.push(
        `北森采集接近时限，已提前停止（超时保护）：已返回 ${sliced.length} 条，可继续采集${deadlineProgress ? `（进度：${deadlineProgress}）` : ""}`,
      );
      return {
        status: "partial",
        items: sliced,
        warnings,
        cursor: deadlineCursor,
        has_more: true,
      };
    }
    if (!attempted && !skipped) {
      return { status: "failed", items: [], warnings, error: "没有可用的北森租户", cursor: null };
    }
    if (!attempted && skipped > 0) {
      return { status: "partial", items: [], warnings, cursor: null };
    }
    if (!sliced.length && failed > 0 && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "北森采集失败", cursor: null };
    }
    return {
      status: failed > 0 || skipped > 0 ? "partial" : "completed",
      items: sliced,
      warnings,
      cursor: null,
    };
  }

  private nowMs(ctx: AcquisitionRunContext): number {
    if (!this.explicitNow) {
      const parsed = Date.parse(ctx.now);
      if (Number.isFinite(parsed)) return parsed;
    }
    const value = this.now();
    return value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : Date.now();
  }

  private deadlineReached(ctx: AcquisitionRunContext): boolean {
    const deadline = ctx.deadline_at;
    return typeof deadline === "number" && Number.isFinite(deadline) && Date.now() >= deadline;
  }

  private async readHealth(tenant: BeisenTenant, ctx: AcquisitionRunContext): Promise<TenantHealth | null> {
    const key = healthKey(tenant);
    if (ctx.tenant_health) return ctx.tenant_health.get(key);
    return this.memoryHealth.get(key) ?? null;
  }

  private async writeHealth(health: TenantHealth, ctx: AcquisitionRunContext): Promise<void> {
    if (ctx.tenant_health) {
      await ctx.tenant_health.put(health);
      return;
    }
    this.memoryHealth.set(health.key, health);
  }

  private async resetHealth(tenant: BeisenTenant, ctx: AcquisitionRunContext): Promise<void> {
    const key = healthKey(tenant);
    if (ctx.tenant_health) {
      await ctx.tenant_health.put({
        key,
        failures: 0,
        cooldown_until: null,
        last_error: "",
        updated_at: new Date(this.nowMs(ctx)).toISOString(),
      });
      return;
    }
    this.memoryHealth.delete(key);
  }

  private inCooldown(health: TenantHealth | null, ctx: AcquisitionRunContext): boolean {
    if (!health || typeof health.cooldown_until !== "string" || !health.cooldown_until) return false;
    const until = Date.parse(health.cooldown_until);
    return Number.isFinite(until) && until > this.nowMs(ctx);
  }

  private async recordFailure(
    tenant: BeisenTenant,
    message: string,
    health: TenantHealth | null,
    ctx: AcquisitionRunContext,
  ): Promise<void> {
    const now = this.nowMs(ctx);
    const updatedAt = new Date(now).toISOString();
    if (message.includes("HTTP 404")) {
      const failures = (health?.failures ?? 0) + 1;
      await this.writeHealth({
        key: healthKey(tenant),
        failures,
        cooldown_until: failures >= TENANT_DISABLE_AFTER_404
          ? new Date(now + TENANT_DISABLE_MS).toISOString()
          : null,
        last_error: message.slice(0, 300),
        updated_at: updatedAt,
      }, ctx);
      return;
    }
    // Only consecutive 404s count toward the dead-tenant cooldown.
    await this.writeHealth({
      key: healthKey(tenant),
      failures: 0,
      cooldown_until: null,
      last_error: message.slice(0, 300),
      updated_at: updatedAt,
    }, ctx);
  }

  private async pace(): Promise<void> {
    if (this.requestIntervalMs <= 0) return;
    const now = Date.now();
    const wait = this.lastRequestAt > 0 ? this.requestIntervalMs - (now - this.lastRequestAt) : 0;
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private async delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("采集已取消");
    if (!signal) {
      await this.sleep(ms);
      return;
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("采集已取消"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.sleep(ms), aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    if (signal.aborted) throw new Error("采集已取消");
  }

  private async request(
    tenant: BeisenTenant,
    category: number,
    page: number,
    outerSignal?: AbortSignal,
  ): Promise<BeisenResponse> {
    const url = `https://${tenant.slug}.zhiye.com/api/Jobad/GetJobAdPageList`;
    const body = {
      Category: [String(category)],
      PageIndex: page,
      PageSize: this.pageSize,
      DisplayFields: [...BEISEN_DISPLAY_FIELDS],
    };
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (outerSignal?.aborted) throw new Error("采集已取消");
      const timeout = AbortSignal.timeout(this.requestTimeoutMs);
      const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        },
        body: JSON.stringify(body),
        signal,
      });
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < RETRY_DELAYS_MS.length) {
        await this.delay(RETRY_DELAYS_MS[attempt], outerSignal);
        continue;
      }
      if (response.status === 404) throw new Error(`HTTP 404：${tenant.slug}.zhiye.com`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const contentType = response.headers.get("content-type") ?? "";
      // Dead tenants redirect to /404 and fetch follows it to a 200 HTML page.
      if (!contentType.toLowerCase().includes("json") || response.url.includes("/404")) {
        throw new Error(`HTTP 404：${tenant.slug}.zhiye.com（页面不存在）`);
      }
      const payload = await response.json() as BeisenResponse;
      if (Number(payload.Code) !== 200) {
        throw new Error(payload.Message ? `北森 ${payload.Code}：${payload.Message}` : `北森业务码 ${payload.Code}`);
      }
      return payload;
    }
    throw new Error("北森请求失败");
  }

  private matchesKeyword(job: RawJob, keywords: string[]): boolean {
    const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, "");
    const haystack = normalize(`${job.title}\n${job.jd ?? ""}`);
    return keywords.some((keyword) => haystack.includes(normalize(keyword)));
  }

  private isKnown(job: RawJob, scopedId: string, ctx: AcquisitionRunContext): boolean {
    const known = ctx.known_keys;
    if (!known || known.size === 0) return false;
    if (known.has(`${this.id}:${scopedId}`)) return true;
    const urlKey = jobUrlKey(job.url);
    return Boolean(urlKey && known.has(urlKey));
  }

  private toRaw(tenant: BeisenTenant, requestedCategory: number, job: BeisenJob, id: string): RawJob | null {
    const title = text(job.JobAdName);
    if (!title) return null;
    const rowCategory = Number(job.CategoryId);
    const category = [1, 2, 3].includes(rowCategory) ? rowCategory : requestedCategory;
    const locNames = Array.isArray(job.LocNames)
      ? job.LocNames.map((item) => text(item)).filter(Boolean)
      : [];
    const location = locNames.join("、") || text(job.DetailAddress);
    const salary = salaryOf(job.Salary);
    const posted = postedAt(job.PostDate);
    const tags = ["北森", CATEGORY_LABEL[category], text(job.Degree), text(job.YearsOfWorking)]
      .filter(Boolean)
      .slice(0, 6);
    const path = DETAIL_PATH[category] ?? "campus";
    const url = `https://${tenant.slug}.zhiye.com/${path}/detail?jobAdId=${encodeURIComponent(id)}`;
    return {
      source: "beisen",
      // JobAdId is tenant-local: scope it so two tenants sharing an id never merge.
      source_job_id: `${tenant.slug}:${id}`,
      title,
      company: tenant.name,
      location,
      url,
      jd: jdOf(job),
      ...(salary ? { salary } : {}),
      apply_url: url,
      ...(posted ? { posted_at: posted } : {}),
      employment_type: CATEGORY_LABEL[category],
      hire_type: CATEGORY_HIRE[category] ?? "any",
      tags,
    };
  }
}
