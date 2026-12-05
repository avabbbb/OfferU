// Moka public job boards (app.mokahr.com). The jobs API is anonymous JSON
// wrapped in AES-128-CBC: key comes from the per-response `necromancer`
// field, IV is the public SPA constant `de7c21ed8d6f50fe`.

import { createDecipheriv } from "node:crypto";

import {
  sourceDefinition,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type HireCategory,
  type JobSourceAdapter,
  type RawJob,
} from "@offeru/core";

import { loadMokaTenants, type MokaTenant } from "../catalogs/moka";

const API_ROOT = "https://app.mokahr.com";
const LIST_PATH = "/api/outer/ats-apply/website/jobs/v2";
const DETAIL_PATH = "/api/outer/ats-apply/website/job";
const AES_IV = "de7c21ed8d6f50fe";
const PAGE_SIZE = 50;
const MAX_PAGES_PER_TENANT = 3;
const MAX_KEYWORDS = 5;
const MAX_DETAILS = 5;
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_INTERVAL_MS = 300;
const RETRY_DELAYS_MS = [600, 1_800];

// Moka list rows often expose a district + province, not a prefecture city.
// Keep a small deliberate map for the seed tenants' common locations.
const DISTRICT_CITY: Record<string, string> = {
  拱墅区: "杭州", 西湖区: "杭州", 滨江区: "杭州", 余杭区: "杭州", 萧山区: "杭州", 上城区: "杭州", 钱塘区: "杭州",
  南山区: "深圳", 福田区: "深圳", 宝安区: "深圳", 龙岗区: "深圳", 龙华区: "深圳", 罗湖区: "深圳",
  海淀区: "北京", 朝阳区: "北京", 东城区: "北京", 西城区: "北京", 丰台区: "北京", 昌平区: "北京", 通州区: "北京", 顺义区: "北京", 大兴区: "北京",
  浦东新区: "上海", 黄浦区: "上海", 徐汇区: "上海", 长宁区: "上海", 静安区: "上海", 闵行区: "上海", 杨浦区: "上海",
  天河区: "广州", 番禺区: "广州", 黄埔区: "广州", 海珠区: "广州", 白云区: "广州",
  武侯区: "成都", 锦江区: "成都", 青羊区: "成都", 成华区: "成都",
  洪山区: "武汉", 武昌区: "武汉", 汉阳区: "武汉", 江夏区: "武汉",
  雨花台区: "南京", 建邺区: "南京", 鼓楼区: "南京", 玄武区: "南京", 秦淮区: "南京",
  姑苏区: "苏州", 吴中区: "苏州", 相城区: "苏州", 虎丘区: "苏州",
  和平区: "天津", 南开区: "天津", 河西区: "天津", 滨海新区: "天津",
  渝北区: "重庆", 江北区: "重庆", 渝中区: "重庆", 南岸区: "重庆",
};
const MUNICIPALITIES = new Set(["北京", "上海", "天津", "重庆"]);

function stripCitySuffix(value: string): string {
  return value.replace(/\s+/g, "").replace(/(?:特别行政区|自治区|省|市)$/u, "");
}

function canonicalCity(cityName: unknown, provinceName: unknown): string {
  const rawCity = text(cityName);
  const rawProvince = text(provinceName);
  const district = DISTRICT_CITY[rawCity];
  if (district) return district;
  const province = stripCitySuffix(rawProvince);
  if (province && MUNICIPALITIES.has(province)) return province;
  const city = stripCitySuffix(rawCity);
  if (!city) return province;
  if (MUNICIPALITIES.has(city)) return city;
  if (/[区县]$/u.test(rawCity)) return province || city;
  return city;
}
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

type JsonObject = Record<string, unknown>;

type MokaEnvelope = {
  code?: number;
  msg?: string;
  success?: boolean;
  data?: string | JsonObject | null;
  necromancer?: string;
};

type MokaJob = {
  id?: string;
  title?: string;
  commitment?: string;
  department?: { name?: string } | null;
  locations?: Array<{ cityName?: string; provinceName?: string }> | null;
  jobDescription?: string | null;
  createdAt?: string | null;
};

type MokaListData = {
  jobs?: MokaJob[];
  jobStats?: { total?: number };
};

export interface MokaAdapterOptions {
  tenants?: MokaTenant[];
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
  maxPagesPerTenant?: number;
  requestTimeoutMs?: number;
  requestIntervalMs?: number;
  maxDetails?: number;
}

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

function hireTypeOf(value: string): HireCategory {
  if (value.includes("实习") || value.toLowerCase().includes("intern")) return "intern";
  if (value.includes("校招") || value.includes("校园") || value.toLowerCase().includes("graduate")) return "campus";
  if (value.includes("全职") || value.includes("社招") || value.toLowerCase().includes("full")) return "experienced";
  return "any";
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MokaAdapter implements JobSourceAdapter {
  readonly id = "moka" as const;
  readonly label = "Moka";
  readonly capabilities = sourceDefinition("moka")!.capabilities;

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pageSize: number;
  private readonly maxPagesPerTenant: number;
  private readonly requestTimeoutMs: number;
  private readonly requestIntervalMs: number;
  private readonly maxDetails: number;
  private readonly tenants: MokaTenant[];
  private lastRequestAt = 0;

  constructor(options: MokaAdapterOptions = {}) {
    this.tenants = options.tenants ?? loadMokaTenants();
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.pageSize = Math.max(1, Math.min(50, options.pageSize ?? PAGE_SIZE));
    this.maxPagesPerTenant = Math.max(1, Math.min(10, options.maxPagesPerTenant ?? MAX_PAGES_PER_TENANT));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    this.requestIntervalMs = Math.max(0, options.requestIntervalMs ?? REQUEST_INTERVAL_MS);
    this.maxDetails = Math.max(0, Math.min(20, options.maxDetails ?? MAX_DETAILS));
  }

  ready(): boolean {
    return this.tenants.length > 0;
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.trim()).filter(Boolean))].slice(0, MAX_KEYWORDS);
    const warnings: string[] = [];
    const items: RawJob[] = [];
    const seen = new Set<string>();
    const skippedCities = new Set<string>();
    let attempted = 0;
    let failed = 0;
    let detailBudget = this.maxDetails;
    const perTenantTarget = Math.min(input.max_results, Math.max(1, Math.ceil(input.max_results / Math.max(1, this.tenants.length))));

    for (const tenant of this.tenants) {
      if (ctx.signal?.aborted) throw new Error("采集已取消");
      attempted += 1;
      let tenantCount = 0;
      try {
        const pairs: Array<{ job: RawJob; raw: MokaJob }> = [];
        const searchTerms = keywords.length ? keywords : [""];
        for (const keyword of searchTerms) {
          for (let page = 0; page < this.maxPagesPerTenant; page += 1) {
            await this.pace();
            const data = await this.list(tenant, keyword, page, ctx.signal);
            const rows = Array.isArray(data.jobs) ? data.jobs : [];
            for (const row of rows) {
              const id = text(row.id);
              const scopedId = `${tenant.org}:${tenant.siteId}:${id}`;
              if (!id || seen.has(scopedId)) continue;
              const job = this.toRaw(tenant, row, id);
              if (!job) continue;
              if (input.hire_type !== "any" && job.hire_type && job.hire_type !== "any" && job.hire_type !== input.hire_type) continue;
              if (input.location) {
                if (!job.location) {
                  skippedCities.add(job.source_job_id ?? id);
                  continue;
                }
                if (!this.cityMatches(job.location, input.location)) continue;
              }
              seen.add(scopedId);
              pairs.push({ job, raw: row });
              items.push(job);
              tenantCount += 1;
              if (items.length >= input.max_results || tenantCount >= perTenantTarget) break;
            }
            const total = Number(data.jobStats?.total ?? 0);
            if (items.length >= input.max_results || tenantCount >= perTenantTarget || !rows.length || rows.length < this.pageSize) break;
            if (Number.isFinite(total) && total > 0 && (page + 1) * this.pageSize >= total) break;
          }
          if (items.length >= input.max_results || tenantCount >= perTenantTarget) break;
        }

        if (detailBudget > 0 && pairs.length) {
          const needDetail = pairs.filter((pair) => !pair.job.jd).slice(0, detailBudget);
          detailBudget -= needDetail.length;
          for (const pair of needDetail) {
            if (ctx.signal?.aborted) break;
            try {
              await this.pace();
              const detail = await this.detail(tenant, text(pair.raw.id), ctx.signal);
              const jd = stripHtml(detail.jobDescription);
              if (jd) pair.job.jd = jd;
              const commitment = text(detail.commitment);
              if (commitment && !pair.job.employment_type) {
                pair.job.employment_type = commitment;
                pair.job.hire_type = hireTypeOf(`${commitment} ${pair.job.title}`);
              }
              const locations = Array.isArray(detail.locations) ? detail.locations : [];
              if (!pair.job.location && locations.length) {
                pair.job.location = [...new Set(locations.map((loc) => canonicalCity(loc.cityName, loc.provinceName)).filter(Boolean))].join("、");
              }
            } catch {
              warnings.push(`${tenant.name} 详情补全失败，岗位仍保留列表信息`);
            }
          }
        }
      } catch (cause) {
        failed += 1;
        const message = cause instanceof Error ? cause.message : String(cause);
        warnings.push(`${tenant.name}（${tenant.org}/${tenant.siteId}）采集失败：${message}`.slice(0, 200));
      }
      if (items.length >= input.max_results) break;
    }

    if (skippedCities.size > 0) {
      warnings.push(`Moka 列表未返回城市信息，已跳过 ${skippedCities.size} 条无法确认城市的岗位`);
    }
    const sliced = items.slice(0, input.max_results);
    if (!attempted) return { status: "failed", items: [], warnings, error: "没有可用的 Moka 租户" };
    if (!sliced.length && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "Moka 采集失败" };
    }
    return { status: failed > 0 ? "partial" : "completed", items: sliced, warnings, cursor: null };
  }

  private async pace(): Promise<void> {
    if (this.requestIntervalMs <= 0) return;
    const now = Date.now();
    const wait = this.lastRequestAt > 0 ? this.requestIntervalMs - (now - this.lastRequestAt) : 0;
    if (wait > 0) await this.sleep(wait);
    this.lastRequestAt = Date.now();
  }

  private async list(tenant: MokaTenant, keyword: string, page: number, signal?: AbortSignal): Promise<MokaListData> {
    const body: Record<string, unknown> = {
      orgId: tenant.org,
      siteId: tenant.siteId,
      limit: this.pageSize,
      offset: page * this.pageSize,
      needStat: true,
      site: tenant.site,
      locale: "zh-CN",
    };
    if (keyword) body.keyword = keyword.slice(0, 60);
    const data = await this.request(LIST_PATH, body, tenant, signal);
    return data as MokaListData;
  }

  private async detail(tenant: MokaTenant, jobId: string, signal?: AbortSignal): Promise<MokaJob> {
    const data = await this.request(DETAIL_PATH, {
      orgId: tenant.org,
      siteId: tenant.siteId,
      jobId,
      locale: "zh-CN",
    }, tenant, signal);
    const job = (data as JsonObject).job;
    return (job && typeof job === "object" ? job : data) as MokaJob;
  }

  private async request(path: string, body: Record<string, unknown>, tenant: MokaTenant, outerSignal?: AbortSignal): Promise<JsonObject> {
    const board = tenant.site === "campus" ? "campus-recruitment" : "social-recruitment";
    const referer = `${API_ROOT}/${board}/${tenant.org}/${tenant.siteId}`;
    let lastError = "";
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (outerSignal?.aborted) throw new Error("采集已取消");
      if (attempt > 0) await this.sleep(RETRY_DELAYS_MS[attempt - 1]);
      const timeout = AbortSignal.timeout(this.requestTimeoutMs);
      const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.fetchImpl(`${API_ROOT}${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/plain, */*",
            "User-Agent": USER_AGENT,
            Referer: referer,
            Origin: API_ROOT,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (cause) {
        lastError = cause instanceof Error ? cause.message : String(cause);
        if (outerSignal?.aborted || (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError"))) {
          throw cause;
        }
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const envelope = await response.json() as MokaEnvelope;
      if (Number(envelope.code) === 0 && envelope.data && typeof envelope.data === "object") {
        return envelope.data as JsonObject;
      }
      if (!envelope.data || typeof envelope.data !== "string" || !envelope.necromancer) {
        throw new Error(envelope.msg || `Moka 返回缺少密文/密钥（code=${envelope.code}）`);
      }
      const plain = this.decrypt(envelope.data, envelope.necromancer);
      if (Number(plain.code) !== 0 || plain.success === false) {
        throw new Error(text(plain.msg) || `Moka 业务码 ${plain.code}`);
      }
      return (plain.data && typeof plain.data === "object" ? plain.data : {}) as JsonObject;
    }
    throw new Error(lastError || "Moka 请求失败");
  }

  private decrypt(cipherText: string, keyText: string): JsonObject {
    const key = Buffer.from(keyText, "utf8");
    const iv = Buffer.from(AES_IV, "utf8");
    if (key.length !== 16 || iv.length !== 16) throw new Error("Moka AES key/iv 长度错误");
    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    const plain = Buffer.concat([decipher.update(Buffer.from(cipherText, "base64")), decipher.final()]).toString("utf8");
    return JSON.parse(plain) as JsonObject;
  }

  private cityMatches(location: string, wanted: string): boolean {
    const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, "").replace(/(?:特别行政区|自治区|省|市)$/u, "");
    const target = normalize(wanted);
    if (!target) return true;
    return location.split(/[、,，/|;；]+/u)
      .map((part) => normalize(part))
      .filter(Boolean)
      .some((part) => part.length <= 2 ? part === target : part.includes(target) || target.includes(part));
  }

  private toRaw(tenant: MokaTenant, job: MokaJob, id: string): RawJob | null {
    const title = text(job.title);
    if (!title) return null;
    const locations = Array.isArray(job.locations) ? job.locations : [];
    const location = [...new Set(locations
      .map((loc) => canonicalCity(loc.cityName, loc.provinceName))
      .filter(Boolean))].join("、");
    const commitment = text(job.commitment);
    const jd = stripHtml(job.jobDescription);
    return {
      source: "moka",
      source_job_id: `${tenant.org}:${tenant.siteId}:${id}`,
      title,
      company: tenant.name,
      location,
      url: `${API_ROOT}/${tenant.site === "campus" ? "campus-recruitment" : "social-recruitment"}/${tenant.org}/${tenant.siteId}#/job/${encodeURIComponent(id)}`,
      jd,
      posted_at: text(job.createdAt).slice(0, 10),
      employment_type: commitment,
      hire_type: hireTypeOf(`${commitment} ${title}`),
      tags: ["Moka", commitment, text(job.department?.name)].filter(Boolean),
    };
  }
}
