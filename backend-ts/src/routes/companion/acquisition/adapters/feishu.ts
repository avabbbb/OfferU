// Feishu Recruiting (ATSX) public job board. Direct anonymous POST first; if a
// tenant answers 405/403 (ByteDance WAF signature wall), re-issue the same
// request from inside a real headless Chromium page via the shared pool.

import {
  sourceDefinition,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type HireCategory,
  type JobSourceAdapter,
  type RawJob,
} from "@offeru/core";

import type { BrowserPool } from "../browser/pool";
import { loadFeishuTenants, type FeishuTenant } from "../catalogs/feishu";

const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const PAGE_SIZE = 50;
const MAX_PAGES_PER_TENANT = 3;
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_INTERVAL_MS = 300;
const RETRY_DELAYS_MS = [600, 1_800];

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
  tenants?: FeishuTenant[];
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

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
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
  private readonly tenants: FeishuTenant[];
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

  ready(): boolean {
    return this.tenants.length > 0;
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.toLowerCase().replace(/\s+/g, "")).filter(Boolean))];
    const warnings: string[] = [];
    const items: RawJob[] = [];
    const seen = new Set<string>();
    const skippedCities = new Set<string>();
    let attempted = 0;
    let failed = 0;

    for (const tenant of this.tenants) {
      if (ctx.signal?.aborted) throw new Error("采集已取消");
      attempted += 1;
      try {
        let collected = 0;
        for (let page = 0; page < this.maxPagesPerTenant; page += 1) {
          await this.pace();
          const payload = await this.search(tenant, page, ctx.signal);
          const rows = Array.isArray(payload.data?.job_post_list) ? payload.data!.job_post_list! : [];
          for (const row of rows) {
            const id = text(row.id);
            if (!id) continue;
            const scopedId = `${tenant.slug}:${id}`;
            if (seen.has(scopedId)) continue;
            const mapped = this.toRaw(tenant, row, id);
            if (!mapped) continue;
            if (keywords.length && !this.matchesKeyword(mapped, keywords)) continue;
            if (input.location) {
              if (!mapped.location) {
                skippedCities.add(scopedId);
                continue;
              }
              if (!this.cityMatches(mapped.location, input.location)) continue;
            }
            seen.add(scopedId);
            items.push(mapped);
            collected += 1;
            if (items.length >= input.max_results) break;
          }
          const total = Number(payload.data?.count ?? 0);
          const exhausted = rows.length < this.pageSize
            || (Number.isFinite(total) && total > 0 && (page + 1) * this.pageSize >= total);
          if (items.length >= input.max_results || !rows.length || exhausted) break;
        }
      } catch (cause) {
        failed += 1;
        const message = cause instanceof Error ? cause.message : String(cause);
        warnings.push(`${tenant.name}（${tenant.slug}）采集失败：${message}`.slice(0, 200));
      }
      if (items.length >= input.max_results) break;
    }

    if (skippedCities.size > 0) {
      warnings.push(`飞书列表未返回城市信息，已跳过 ${skippedCities.size} 条无法确认城市的岗位`);
    }
    const sliced = items.slice(0, input.max_results);
    if (!attempted) {
      return { status: "failed", items: [], warnings, error: "没有可用的飞书租户" };
    }
    if (!sliced.length && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "飞书采集失败" };
    }
    return {
      status: failed > 0 ? "partial" : "completed",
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
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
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
        lastError = cause instanceof Error ? cause.message : String(cause);
        continue;
      }
      if (response.status === 403 || response.status === 405) throw new SignatureWallError(`HTTP ${response.status} 签名校验`);
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        if (response.status === 429 || response.status >= 500) continue;
        throw new Error(lastError);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("json")) throw new Error("飞书返回了非 JSON 页面");
      const payload = await response.json() as FeishuResponse;
      if (Number(payload.code) !== 0) throw new Error(payload.message || `飞书业务码 ${payload.code}`);
      return payload;
    }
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
