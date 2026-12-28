// Moka public job boards (app.mokahr.com). The jobs API is anonymous JSON
// wrapped in AES-128-CBC: key comes from the per-response `necromancer`
// field, IV is the public SPA constant `de7c21ed8d6f50fe`.

import { createDecipheriv } from "node:crypto";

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

import { loadMokaTenants, type MokaTenant } from "../catalogs/moka";

const API_ROOT = "https://app.mokahr.com";
const LIST_PATH = "/api/outer/ats-apply/website/jobs/v2";
const DETAIL_PATH = "/api/outer/ats-apply/website/job";
const AES_IV = "de7c21ed8d6f50fe";
const PAGE_SIZE = 50;
const MAX_PAGES_PER_TENANT = 3;
const MAX_KEYWORDS = 5;
const REQUEST_TIMEOUT_MS = 20_000;
const REQUEST_INTERVAL_MS = 300;
const RETRY_DELAYS_MS = [600, 1_800];
const TENANT_COOLDOWN_MS = 15 * 60_000;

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
  tenants?: MokaTenant[] | (() => MokaTenant[]);
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
  maxPagesPerTenant?: number;
  requestTimeoutMs?: number;
  requestIntervalMs?: number;
  maxDetails?: number;
}

class RateLimitError extends Error {}

type MokaCursorEntry = {
  index?: number;
  org?: string;
  siteId?: string;
  keyword?: number;
  page?: number;
  row?: number;
  done?: boolean;
};

type MokaCursor = {
  v?: number;
  source?: string;
  tenants?: MokaCursorEntry[];
};

type MokaTenantState = {
  index: number;
  tenant: MokaTenant;
  key: string;
  keywordIndex: number;
  page: number;
  pageLoaded: boolean;
  resumeRow: number;
  rows: MokaJob[];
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

function hireTypeOf(value: string): HireCategory {
  if (value.includes("实习") || value.toLowerCase().includes("intern")) return "intern";
  if (value.includes("校招") || value.includes("校园") || value.toLowerCase().includes("graduate")) return "campus";
  if (value.includes("全职") || value.includes("社招") || value.toLowerCase().includes("full")) return "experienced";
  return "any";
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function parseCursor(raw: string | null | undefined): MokaCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as MokaCursor : null;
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
  private readonly maxDetails: number | null;
  private readonly tenants: MokaTenant[] | (() => MokaTenant[]);
  private lastRequestAt = 0;

  constructor(options: MokaAdapterOptions = {}) {
    this.tenants = options.tenants ?? loadMokaTenants();
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? sleepDefault;
    this.pageSize = Math.max(1, Math.min(50, options.pageSize ?? PAGE_SIZE));
    this.maxPagesPerTenant = Math.max(1, Math.min(10, options.maxPagesPerTenant ?? MAX_PAGES_PER_TENANT));
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    this.requestIntervalMs = Math.max(0, options.requestIntervalMs ?? REQUEST_INTERVAL_MS);
    this.maxDetails = options.maxDetails === undefined ? null : Math.max(0, options.maxDetails);
  }

  private resolveTenants(): MokaTenant[] {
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
    const keywords = [...new Set(input.keywords.map((keyword) => keyword.trim()).filter(Boolean))].slice(0, MAX_KEYWORDS);
    const searchTerms = keywords.length ? keywords : [""];
    const warnings: string[] = [];
    const items: RawJob[] = [];
    const seen = new Set<string>();
    const skippedCities = new Set<string>();
    const tenants = this.resolveTenants();
    if (!tenants.length) {
      return { status: "failed", items: [], warnings, error: "没有可用的 Moka 租户" };
    }

    const cursor = parseCursor(input.cursor);
    const states: MokaTenantState[] = tenants.map((tenant, index) => ({
      index,
      tenant,
      key: `moka:${tenant.org}/${tenant.siteId}`,
      keywordIndex: 0,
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
        const entry = cursor.tenants.find((item) => item.org === state.tenant.org && String(item.siteId) === state.tenant.siteId)
          ?? cursor.tenants[state.index];
        if (!entry) continue;
        if (entry.done) {
          state.listDone = true;
          continue;
        }
        state.keywordIndex = Math.min(clampInt(entry.keyword, 0), Math.max(0, searchTerms.length - 1));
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
        warnings.push(`${state.tenant.name}（${state.tenant.org}/${state.tenant.siteId}）处于冷却中，本次跳过`.slice(0, 300));
      }
    }

    const isActive = (state: MokaTenantState): boolean =>
      !state.failed && !state.skipped && !state.listDone;
    const detailState = { used: 0 };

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
          searchTerms,
          seen,
          skippedCities,
          warnings,
          items,
          deadlineReached,
          detailState,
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
        warnings.push(`${state.tenant.name}（${state.tenant.org}/${state.tenant.siteId}）返回 0 条岗位`);
      }
    }
    for (const state of states) {
      if (state.detailFailures > 0) {
        warnings.push(`${state.tenant.name}（${state.tenant.org}/${state.tenant.siteId}）详情补全失败 ${state.detailFailures} 条，已跳过无 JD 岗位`.slice(0, 300));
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
      warnings.push(`Moka 列表未返回城市信息，已跳过 ${skippedCities.size} 条无法确认城市的岗位`);
    }
    const sliced = items.slice(0, input.max_results);

    if (timedOut) {
      warnings.push(`采集超时：已到达本次采集时间上限，提前返回 ${sliced.length} 条岗位`);
      return {
        status: "partial",
        items: sliced,
        warnings,
        cursor: this.serializeCursor(states, searchTerms.length),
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
          ? "所有 Moka 租户均处于冷却中"
          : "没有可用的 Moka 租户",
      };
    }
    if (!sliced.length && failed === attempted) {
      return { status: "failed", items: [], warnings, error: warnings.join("；").slice(0, 400) || "Moka 采集失败" };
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
    const haystack = normalize(`${job.title}\n${job.jd ?? ""}`);
    return keywords.some((keyword) => haystack.includes(normalize(keyword)));
  }

  private async advanceTenant(
    state: MokaTenantState,
    params: {
      input: AdapterFetchInput;
      ctx: AcquisitionRunContext;
      keywords: string[];
      searchTerms: string[];
      seen: Set<string>;
      skippedCities: Set<string>;
      warnings: string[];
      items: RawJob[];
      deadlineReached: () => boolean;
      detailState: { used: number };
    },
  ): Promise<Outcome> {
    while (!state.listDone) {
      if (!state.pageLoaded) {
        if (state.keywordIndex >= params.searchTerms.length) {
          state.listDone = true;
          return "done";
        }
        if (params.deadlineReached()) return "timeout";
        if (params.ctx.signal?.aborted) throw new Error("采集已取消");
        await this.pace();
        let data: MokaListData;
        try {
          data = await this.list(state.tenant, params.searchTerms[state.keywordIndex] ?? "", state.page, params.ctx.signal);
        } catch (cause) {
          if (params.ctx.signal?.aborted) throw new Error("采集已取消");
          await this.markFailure(state, cause, params.ctx, params.warnings);
          return "failed";
        }
        state.hadSuccess = true;
        const rows = Array.isArray(data.jobs) ? data.jobs : [];
        state.rows = rows;
        state.pageLoaded = true;
        state.rowIndex = Math.min(state.resumeRow, rows.length);
        state.resumeRow = 0;
        state.rawRows += rows.length;
        const total = Number(data.jobStats?.total ?? 0);
        state.pageIsLast = rows.length < this.pageSize
          || (Number.isFinite(total) && total > 0 && (state.page + 1) * this.pageSize >= total)
          || state.page + 1 >= this.maxPagesPerTenant;
      }

      if (state.rowIndex >= state.rows.length) {
        state.pageLoaded = false;
        state.rows = [];
        state.rowIndex = 0;
        if (state.pageIsLast) {
          state.keywordIndex += 1;
          state.page = 0;
          if (state.keywordIndex >= params.searchTerms.length) {
            state.listDone = true;
            return "done";
          }
        } else {
          state.page += 1;
        }
        continue;
      }

      const raw = state.rows[state.rowIndex];
      const id = text(raw.id);
      if (!id) {
        state.rowIndex += 1;
        continue;
      }
      const scopedId = `${state.tenant.org}:${state.tenant.siteId}:${id}`;
      if (params.seen.has(scopedId)) {
        state.rowIndex += 1;
        continue;
      }
      const job = this.toRaw(state.tenant, raw, id);
      if (!job) {
        state.rowIndex += 1;
        continue;
      }
      if (params.keywords.length && !this.matchesKeyword(job, params.keywords)) {
        state.rowIndex += 1;
        continue;
      }
      if (isKnownCandidate(params.ctx, job)) {
        params.seen.add(scopedId);
        state.rowIndex += 1;
        continue;
      }
      if (params.input.hire_type !== "any" && job.hire_type && job.hire_type !== "any" && job.hire_type !== params.input.hire_type) {
        state.rowIndex += 1;
        continue;
      }
      if (params.input.location) {
        if (!job.location) {
          params.skippedCities.add(scopedId);
          state.rowIndex += 1;
          continue;
        }
        if (!this.cityMatches(job.location, params.input.location)) {
          state.rowIndex += 1;
          continue;
        }
      }

      params.seen.add(scopedId);
      const needsDetail = !(job.jd ?? "").trim();
      if (needsDetail) {
        const budgetReached = this.maxDetails !== null && params.detailState.used >= this.maxDetails;
        if (!budgetReached) {
          if (params.deadlineReached()) return "timeout";
          if (params.ctx.signal?.aborted) throw new Error("采集已取消");
          params.detailState.used += 1;
          await this.pace();
          try {
            const detail = await this.detail(state.tenant, id, params.ctx.signal);
            const jd = stripHtml(detail.jobDescription);
            if (jd) job.jd = jd;
            const commitment = text(detail.commitment);
            if (commitment && !job.employment_type) {
              job.employment_type = commitment;
              job.hire_type = hireTypeOf(`${commitment} ${job.title}`);
            }
            const locations = Array.isArray(detail.locations) ? detail.locations : [];
            if (!job.location && locations.length) {
              job.location = [...new Set(locations
                .map((loc) => canonicalCity(loc.cityName, loc.provinceName))
                .filter(Boolean))].join("、");
            }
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

      state.rowIndex += 1;
      state.emitted += 1;
      params.items.push(job);
      return "item";
    }
    return "done";
  }

  private async markFailure(
    state: MokaTenantState,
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
    warnings.push(`${state.tenant.name}（${state.tenant.org}/${state.tenant.siteId}）采集失败：${message}${suffix}`.slice(0, 400));
  }

  private serializeCursor(states: MokaTenantState[], searchTermCount: number): string {
    return JSON.stringify({
      v: 1,
      source: "moka",
      tenants: states.map((state) => {
        if (state.failed || state.skipped) {
          return {
            index: state.index,
            org: state.tenant.org,
            siteId: state.tenant.siteId,
            keyword: state.keywordIndex,
            page: state.page,
            row: state.pageLoaded ? state.rowIndex : state.resumeRow,
          };
        }
        if (state.listDone) {
          return { index: state.index, org: state.tenant.org, siteId: state.tenant.siteId, done: true };
        }
        if (state.pageLoaded && state.rowIndex >= state.rows.length) {
          if (state.pageIsLast) {
            if (state.keywordIndex + 1 >= searchTermCount) {
              return { index: state.index, org: state.tenant.org, siteId: state.tenant.siteId, done: true };
            }
            return {
              index: state.index,
              org: state.tenant.org,
              siteId: state.tenant.siteId,
              keyword: state.keywordIndex + 1,
              page: 0,
              row: 0,
            };
          }
          return {
            index: state.index,
            org: state.tenant.org,
            siteId: state.tenant.siteId,
            keyword: state.keywordIndex,
            page: state.page + 1,
            row: 0,
          };
        }
        return {
          index: state.index,
          org: state.tenant.org,
          siteId: state.tenant.siteId,
          keyword: state.keywordIndex,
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
    let lastRateLimited = false;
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
        if (outerSignal?.aborted) throw new Error("采集已取消");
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
        continue;
      }
      if (response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        lastRateLimited = false;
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
    if (lastRateLimited) throw new RateLimitError(lastError || "HTTP 429 限流");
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
