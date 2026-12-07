// Beisen iTalent public job-ad API. Anonymous JSON; one request per tenant /
// category / page, with keywords filtered client-side because live tenants
// ignore KeyWord. A single broken tenant degrades to a warning, never to an
// empty whole-source result.

import {
  sourceDefinition,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type HireCategory,
  type JobSourceAdapter,
  type RawJob,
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
  tenants?: BeisenTenant[];
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  pageSize?: number;
  maxPagesPerTenant?: number;
  requestTimeoutMs?: number;
  requestIntervalMs?: number;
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

export class BeisenAdapter implements JobSourceAdapter {
  readonly id = "beisen" as const;
  readonly label = "北森";
  readonly capabilities = sourceDefinition("beisen")!.capabilities;

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly pageSize: number;
  private readonly maxPagesPerTenant: number;
  private readonly requestTimeoutMs: number;
  private readonly requestIntervalMs: number;
  private readonly tenants: BeisenTenant[];
  private readonly tenantHealth = new Map<string, { failures: number; disabledUntil: number }>();
  private lastRequestAt = 0;

  constructor(options: BeisenAdapterOptions = {}) {
    this.tenants = options.tenants ?? loadBeisenTenants();
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.now = options.now ?? (() => new Date());
    this.pageSize = Math.max(1, Math.min(100, options.pageSize ?? PAGE_SIZE));
    this.maxPagesPerTenant = Math.max(1, Math.min(10, options.maxPagesPerTenant ?? MAX_PAGES_PER_TENANT));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    this.requestIntervalMs = Math.max(0, options.requestIntervalMs ?? REQUEST_INTERVAL_MS);
  }

  ready(): boolean {
    return this.tenants.length > 0;
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.toLowerCase()).filter(Boolean))];
    const categories = categoriesFor(input.hire_type);
    const warnings: string[] = [];
    const items: RawJob[] = [];
    const seen = new Set<string>();
    const locationSkippedIds = new Set<string>();
    let attempted = 0;
    let failed = 0;
    let skipped = 0;

    for (const tenant of this.tenants) {
      if (ctx.signal?.aborted) throw new Error("采集已取消");
      const health = this.tenantHealth.get(tenant.slug);
      if (health && health.disabledUntil > this.now().getTime()) {
        skipped += 1;
        warnings.push(`${tenant.name}（${tenant.slug}）连续 404，已临时停用`);
        continue;
      }
      attempted += 1;
      try {
        let collectedForTenant = 0;
        let locationUnavailable = false;
        for (const category of categories) {
          if (collectedForTenant >= input.max_results || locationUnavailable) break;
          for (let page = 0; page < this.maxPagesPerTenant; page += 1) {
            await this.pace();
            const payload = await this.request(tenant, category, page, ctx.signal);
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
                if (!this.cityMatches(mapped.location, input.location)) continue;
              }
              seen.add(scopedId);
              items.push(mapped);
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
        this.tenantHealth.delete(tenant.slug);
      } catch (cause) {
        failed += 1;
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes("HTTP 404")) {
          const failures = (this.tenantHealth.get(tenant.slug)?.failures ?? 0) + 1;
          this.tenantHealth.set(tenant.slug, {
            failures,
            disabledUntil: failures >= TENANT_DISABLE_AFTER_404 ? this.now().getTime() + TENANT_DISABLE_MS : 0,
          });
        } else {
          // The 404 streak must be consecutive; any other failure resets it.
          this.tenantHealth.delete(tenant.slug);
        }
        warnings.push(`${tenant.name}（${tenant.slug}）采集失败：${message}`.slice(0, 200));
      }
      if (items.length >= input.max_results) break;
    }

    if (locationSkippedIds.size > 0) {
      warnings.push(`北森列表未返回城市信息，已跳过 ${locationSkippedIds.size} 条无法确认城市的岗位`);
    }
    const sliced = items.slice(0, input.max_results);
    if (!attempted && !skipped) {
      return { status: "failed", items: [], warnings, error: "没有可用的北森租户" };
    }
    if (!attempted && skipped > 0) {
      return { status: "partial", items: [], warnings, cursor: null };
    }
    if (!sliced.length && failed > 0 && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "北森采集失败" };
    }
    return {
      status: failed > 0 || skipped > 0 ? "partial" : "completed",
      items: sliced,
      warnings,
      cursor: null,
    };
  }

  private async pace(): Promise<void> {
    if (this.requestIntervalMs <= 0) return;
    const now = Date.now();
    const wait = this.lastRequestAt > 0 ? this.requestIntervalMs - (now - this.lastRequestAt) : 0;
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private async request(
    tenant: BeisenTenant,
    category: number,
    page: number,
    outerSignal?: AbortSignal,
  ): Promise<BeisenResponse> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
    const body: Record<string, unknown> = {
      Category: [String(category)],
      PageIndex: page,
      PageSize: this.pageSize,
    };
    const response = await this.fetchImpl(`https://${tenant.slug}.zhiye.com/api/Jobad/GetJobAdPageList`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      },
      body: JSON.stringify(body),
      signal,
    });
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

  private matchesKeyword(job: RawJob, keywords: string[]): boolean {
    const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, "");
    const haystack = normalize(`${job.title}\n${job.jd ?? ""}`);
    return keywords.some((keyword) => haystack.includes(normalize(keyword)));
  }

  private cityMatches(location: string, wanted: string): boolean {
    const normalize = (value: string): string => value
      .replace(/\s+/g, "")
      .replace(/(?:特别行政区|自治区|省|市)$/u, "");
    const target = normalize(wanted);
    if (!target) return true;
    return location
      .split(/[、,，/|;；]+/u)
      .map((part) => normalize(part))
      .filter(Boolean)
      .some((part) => part.includes(target) || target.includes(part));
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
