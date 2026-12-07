// Six international ATS adapters behind one JobSourceAdapter contract.
// List APIs are anonymous; SmartRecruiters/Workday enrich the first few rows
// with detail text so evaluation has something to read without N detail calls.

import {
  sourceDefinition,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type HireCategory,
  type JobSourceAdapter,
  type RawJob,
  type SourceCapabilities,
} from "@offeru/core";

import type { BrowserPool } from "../browser/pool";
import { loadAtsTenants, type AtsPlatform, type AtsTenant } from "../catalogs/ats";

const PAGE_SIZE = 100;
const WORKDAY_PAGE_SIZE = 20;
const MAX_PAGES_PER_TENANT = 3;
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_INTERVAL_MS = 250;
const MAX_DETAILS = 5;
const RETRY_DELAYS_MS = [600, 1_800];

const LABELS: Record<AtsPlatform, string> = {
  ats_greenhouse: "Greenhouse",
  ats_lever: "Lever",
  ats_ashby: "Ashby",
  ats_workable: "Workable",
  ats_smartrecruiters: "SmartRecruiters",
  ats_workday: "Workday",
};

type JsonObject = Record<string, unknown>;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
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

export interface AtsAdapterOptions {
  tenants?: AtsTenant[];
  fetch?: typeof fetch;
  browserPool?: BrowserPool | null;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
  maxPagesPerTenant?: number;
  requestTimeoutMs?: number;
  requestIntervalMs?: number;
  maxDetails?: number;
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
  private readonly maxDetails: number;
  private readonly tenants: AtsTenant[];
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
    this.maxDetails = Math.max(0, Math.min(20, options.maxDetails ?? MAX_DETAILS));
  }

  ready(): boolean {
    return this.tenants.length > 0;
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const warnings: string[] = [];
    const items: RawJob[] = [];
    const seen = new Set<string>();
    const skippedCities = new Set<string>();
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.toLowerCase().replace(/\s+/g, "")).filter(Boolean))];
    let attempted = 0;
    let failed = 0;

    for (const tenant of this.tenants) {
      if (ctx.signal?.aborted) throw new Error("采集已取消");
      attempted += 1;
      try {
        const rows = await this.fetchTenant(tenant, input, ctx);
        for (const job of rows) {
          if (seen.has(job.source_job_id ?? "")) continue;
          if (keywords.length && !this.matchesKeyword(job, keywords)) continue;
          if (input.hire_type !== "any" && job.hire_type && job.hire_type !== "any" && job.hire_type !== input.hire_type) continue;
          if (input.location) {
            if (!job.location) {
              skippedCities.add(job.source_job_id ?? `${tenant.slug}:${job.url}`);
              continue;
            }
            if (!this.cityMatches(job.location, input.location)) continue;
          }
          seen.add(job.source_job_id ?? `${tenant.slug}:${job.url}`);
          items.push(job);
          if (items.length >= input.max_results) break;
        }
      } catch (cause) {
        failed += 1;
        const message = cause instanceof Error ? cause.message : String(cause);
        warnings.push(`${tenant.name}（${tenant.slug}）采集失败：${message}`.slice(0, 200));
      }
      if (items.length >= input.max_results) break;
    }

    if (skippedCities.size > 0) {
      warnings.push(`ATS 列表未返回城市信息，已跳过 ${skippedCities.size} 条无法确认城市的岗位`);
    }
    const sliced = items.slice(0, input.max_results);
    if (!attempted) return { status: "failed", items: [], warnings, error: "没有可用的 ATS 租户" };
    if (!sliced.length && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "ATS 采集失败" };
    }
    return { status: failed > 0 ? "partial" : "completed", items: sliced, warnings, cursor: null };
  }

  private matchesInput(job: RawJob, input: AdapterFetchInput): boolean {
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.toLowerCase().replace(/\s+/g, "")).filter(Boolean))];
    if (keywords.length && !this.matchesKeyword(job, keywords)) return false;
    if (input.hire_type !== "any" && job.hire_type && job.hire_type !== "any" && job.hire_type !== input.hire_type) return false;
    if (input.location) {
      if (!job.location) return false;
      if (!this.cityMatches(job.location, input.location)) return false;
    }
    return true;
  }

  private matchesKeyword(job: RawJob, keywords: string[]): boolean {
    const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, "");
    const haystack = normalize(`${job.title}\n${job.jd ?? ""}`);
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

  private async pace(): Promise<void> {
    if (this.requestIntervalMs <= 0) return;
    const now = Date.now();
    const wait = this.lastRequestAt > 0 ? this.requestIntervalMs - (now - this.lastRequestAt) : 0;
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private async json(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<JsonObject> {
    let lastError = "";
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
        lastError = cause instanceof Error ? cause.message : String(cause);
        if (signal?.aborted || (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError"))) {
          throw cause;
        }
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const type = response.headers.get("content-type") ?? "";
      if (!type.toLowerCase().includes("json")) throw new Error("ATS 返回了非 JSON 页面");
      return await response.json() as JsonObject;
    }
    throw new Error(lastError || "ATS 请求失败");
  }

  private async fetchTenant(tenant: AtsTenant, input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<RawJob[]> {
    switch (this.id) {
      case "ats_greenhouse": return this.greenhouse(tenant, ctx);
      case "ats_lever": return this.lever(tenant, ctx);
      case "ats_ashby": return this.ashby(tenant, ctx);
      case "ats_workable": return this.workable(tenant, ctx);
      case "ats_smartrecruiters": return this.smartrecruiters(tenant, input, ctx);
      case "ats_workday": return this.workday(tenant, input, ctx);
      default: return [];
    }
  }

  private async greenhouse(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<RawJob[]> {
    const payload = await this.json(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(tenant.slug)}/jobs?content=true`, {}, ctx.signal);
    const jobs = Array.isArray(payload.jobs) ? payload.jobs as JsonObject[] : [];
    return jobs.map((job) => {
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
  }

  private async lever(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<RawJob[]> {
    const apiHost = tenant.region === "eu" ? "api.eu.lever.co" : "api.lever.co";
    const payload = await this.json(`https://${apiHost}/v0/postings/${encodeURIComponent(tenant.slug)}?mode=json`, {}, ctx.signal);
    const rows = Array.isArray(payload) ? payload as JsonObject[] : [];
    return rows.map((job) => {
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
  }

  private async ashby(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<RawJob[]> {
    const payload = await this.json(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(tenant.slug)}`, {}, ctx.signal);
    const jobs = Array.isArray(payload.jobs) ? payload.jobs as JsonObject[] : [];
    return jobs.map((job) => {
      const id = text(job.id);
      return {
        source: this.id,
        source_job_id: `${tenant.slug}:${id}`,
        title: text(job.title),
        company: tenant.name,
        location: text(job.location),
        url: text(job.jobUrl) || `https://jobs.ashbyhq.com/${tenant.slug}/${id}`,
        jd: text(job.descriptionPlain) || stripHtml(job.descriptionHtml),
        posted_at: dateOf(job.publishedAt),
        employment_type: text(job.employmentType),
        hire_type: hireTypeOf(text(job.employmentType)),
        tags: [this.label, text(job.department), text(job.team)].filter(Boolean),
      } satisfies RawJob;
    }).filter((job) => job.title && job.url);
  }

  private async workable(tenant: AtsTenant, ctx: AcquisitionRunContext): Promise<RawJob[]> {
    const payload = await this.json(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(tenant.slug)}?details=true`, {}, ctx.signal);
    const jobs = Array.isArray(payload.jobs) ? payload.jobs as JsonObject[] : [];
    return jobs.map((job) => {
      const locations = Array.isArray(job.locations) ? job.locations as JsonObject[] : [];
      const cities = [...new Set([
        [text(job.city), text(job.state), text(job.country)].filter(Boolean).join("、"),
        ...locations.map((item) => [text(item.city), text(item.region), text(item.country)].filter(Boolean).join("、")),
      ].filter(Boolean))];
      const id = text(job.shortcode) || text(job.id);
      const employmentType = text(job.employment_type);
      return {
        source: this.id,
        source_job_id: `${tenant.slug}:${id}`,
        title: text(job.title),
        company: tenant.name,
        location: cities.join("、"),
        url: text(job.url) || text(job.application_url),
        jd: [stripHtml(job.description), stripHtml(job.requirements)].filter(Boolean).join("\n\n"),
        posted_at: dateOf(job.published_on ?? job.created_at),
        employment_type: employmentType,
        hire_type: hireTypeOf(employmentType),
        tags: [this.label, text(job.department)].filter(Boolean),
      } satisfies RawJob;
    }).filter((job) => job.title && job.url);
  }

  private async smartrecruiters(tenant: AtsTenant, input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<RawJob[]> {
    const rows: JsonObject[] = [];
    let total = 0;
    for (let page = 0; page < this.maxPagesPerTenant; page += 1) {
      const payload = await this.json(
        `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(tenant.slug)}/postings?limit=${this.pageSize}&offset=${page * this.pageSize}`,
        {},
        ctx.signal,
      );
      const content = Array.isArray(payload.content) ? payload.content as JsonObject[] : [];
      total = Number(payload.totalFound ?? total);
      rows.push(...content);
      if (rows.length >= input.max_results || content.length < this.pageSize || (total > 0 && rows.length >= total)) break;
    }
    const pairs = rows.map((row) => {
      const location = (row.location ?? {}) as JsonObject;
      const id = text(row.id);
      const type = text((row.typeOfEmployment as JsonObject | undefined)?.label);
      const job: RawJob = {
        source: this.id,
        source_job_id: `${tenant.slug}:${id}`,
        title: text(row.name),
        company: tenant.name,
        location: text(location.fullLocation) || [text(location.city), text(location.region), text(location.country)].filter(Boolean).join("、"),
        url: `https://jobs.smartrecruiters.com/${tenant.slug}/${id}`,
        jd: "",
        posted_at: dateOf(row.releasedDate),
        employment_type: type,
        hire_type: hireTypeOf(type),
        tags: [this.label, text((row.department as JsonObject | undefined)?.label)].filter(Boolean),
      };
      return job.title && job.url ? { row, job } : null;
    }).filter((pair): pair is { row: JsonObject; job: RawJob } => Boolean(pair));

    const ordered = [...pairs].sort((a, b) => Number(this.matchesInput(b.job, input)) - Number(this.matchesInput(a.job, input)));
    await this.enrichDetails(ordered, ctx, async (row, job) => {
      const ref = text(row.ref);
      if (!ref) return;
      const detail = await this.json(ref, {}, ctx.signal);
      const sections = (detail.jobAd as JsonObject | undefined)?.sections as JsonObject | undefined;
      const jd = sections
        ? Object.values(sections).map((section) => stripHtml((section as JsonObject)?.text)).filter(Boolean).join("\n\n")
        : "";
      if (jd) job.jd = jd;
      const postingUrl = text(detail.postingUrl) || text(detail.applyUrl);
      if (postingUrl) job.url = postingUrl;
    });
    return pairs.map((pair) => pair.job);
  }

  private async workday(tenant: AtsTenant, input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<RawJob[]> {
    const host = tenant.host ?? `${tenant.slug}.wd1.myworkdayjobs.com`;
    const site = tenant.site ?? "External";
    const endpoint = `https://${host}/wday/cxs/${encodeURIComponent(tenant.slug)}/${encodeURIComponent(site)}/jobs`;
    const rows: JsonObject[] = [];
    for (let page = 0; page < this.maxPagesPerTenant; page += 1) {
      const payload = await this.workdayJson(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ appliedFacets: {}, limit: WORKDAY_PAGE_SIZE, offset: page * WORKDAY_PAGE_SIZE, searchText: "" }),
      }, ctx);
      const content = Array.isArray(payload.jobPostings) ? payload.jobPostings as JsonObject[] : [];
      rows.push(...content);
      if (rows.length >= input.max_results || content.length < WORKDAY_PAGE_SIZE) break;
    }
    const pairs = rows.map((row) => {
      const path = text(row.externalPath);
      if (!path) return null;
      const loc = text(row.locationsText);
      const job: RawJob = {
        source: this.id,
        source_job_id: `${tenant.slug}:${path}`,
        title: text(row.title),
        company: tenant.name,
        location: /^\d+\s+Locations?$/i.test(loc) ? "" : loc,
        url: `https://${host}/${encodeURIComponent(site)}${path}`,
        jd: "",
        posted_at: dateOf(row.postedOn),
        tags: [this.label],
      };
      return job.title && job.url ? { row, job } : null;
    }).filter((pair): pair is { row: JsonObject; job: RawJob } => Boolean(pair));

    const ordered = [...pairs].sort((a, b) => Number(this.matchesInput(b.job, input)) - Number(this.matchesInput(a.job, input)));
    await this.enrichDetails(ordered, ctx, async (row, job) => {
      const path = text(row.externalPath);
      if (!path) return;
      const detail = await this.workdayJson(`https://${host}/wday/cxs/${encodeURIComponent(tenant.slug)}/${encodeURIComponent(site)}${path}`, {}, ctx);
      const info = (detail.jobPostingInfo ?? {}) as JsonObject;
      const jd = stripHtml(info.jobDescription);
      if (jd) job.jd = jd;
      const location = text(info.location);
      if (location) job.location = location;
      const posted = dateOf(info.startDate);
      if (posted) job.posted_at = posted;
    });
    return pairs.map((pair) => pair.job);
  }

  private async enrichDetails(
    pairs: Array<{ row: JsonObject; job: RawJob }>,
    ctx: AcquisitionRunContext,
    enrich: (row: JsonObject, job: RawJob) => Promise<void>,
  ): Promise<void> {
    const count = Math.min(this.maxDetails, pairs.length);
    for (let index = 0; index < count; index += 1) {
      if (ctx.signal?.aborted) break;
      try {
        await enrich(pairs[index].row, pairs[index].job);
      } catch {
        // Detail enrichment is best-effort; the list row is still useful.
      }
    }
  }

  /** Workday's WAF rejects Node TLS on some hosts; use a real browser page when available. */
  private async workdayJson(url: string, init: RequestInit, ctx: AcquisitionRunContext): Promise<JsonObject> {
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
      } catch {
        // Fall through to the direct transport only if the browser failed.
      }
    }
    return this.json(url, init, ctx.signal);
  }
}
