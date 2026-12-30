// Normalization + cross-source canonical keys. A canonical key is a weak
// identity for "the same real-world role": same company + title + city after
// removing legal suffixes and punctuation. Anonymous headhunter postings get
// no key so they can never be linked to an unrelated company by mistake.

import type { Json } from "../../types";
import { jobUrlKey } from "../../operations";
import { sourceLabel } from "./registry";
import type { NormalizedJob, RawJob } from "./types";

const ANON_HEADHUNTER_SUFFIX = /^某(?:.{0,12})(?:公司|大厂|企业|集团|平台|机构|银行|单位|工作室|团队)$/u;
const ANON_HEADHUNTER_PREFIX = /^某(?:知名|大型|头部|互联网|科技|AI|人工智能|金融|上市|国企|央企|世界500强|五百强|独角兽|外企|欧美|日企|韩企|新能源|游戏|电商|快消|医药|地产|车企|银行|券商|基金|跨国|全球|国内|民营|港资|台资|合资|外资|股份制|创业|pre-?ipo|准上市|细分|行业|研究院|设计院)/iu;
const COMPANY_SUFFIX = /(?:股份有限公司|有限责任公司|集团有限公司|有限公司|集团|公司)$/u;
const COMPANY_SUFFIX_EN = /(?:incorporated|corporation|limited|company|holdings|group|inc|llc|ltd|corp|co|gmbh|plc)$/iu;

function squash(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/gu, "")
    .replace(/[\s\u3000]+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}

export function isAnonymousCompany(company: unknown): boolean {
  const text = String(company ?? "").trim();
  if (!text) return false;
  return ANON_HEADHUNTER_SUFFIX.test(text) || ANON_HEADHUNTER_PREFIX.test(text);
}

export function normalizeCompanyName(company: unknown): string {
  return squash(company).replace(COMPANY_SUFFIX, "").replace(COMPANY_SUFFIX_EN, "");
}

function normalizeCity(value: unknown): string {
  return squash(value).replace(/(?:市|省)$/u, "");
}

const PLACEHOLDER_COMPANIES = new Set(["未知公司", "未知企业", "unknowncompany"]);
const PLACEHOLDER_TITLES = new Set(["未命名岗位", "未知岗位", "unknownrole"]);

export function isPlaceholderCompany(value: unknown): boolean {
  return PLACEHOLDER_COMPANIES.has(squash(value));
}

export function isPlaceholderTitle(value: unknown): boolean {
  return PLACEHOLDER_TITLES.has(squash(value));
}

export function canonicalJobKey(input: { title?: unknown; company?: unknown; location?: unknown }): string {
  const rawCompany = String(input.company ?? "").trim();
  const rawTitle = String(input.title ?? "").trim();
  const company = normalizeCompanyName(rawCompany);
  const title = squash(rawTitle);
  const city = normalizeCity(input.location);
  if (!company || !title || company.length < 2 || title.length < 2) return "";
  if (isPlaceholderCompany(rawCompany) || isPlaceholderTitle(rawTitle)) return "";
  if (isAnonymousCompany(rawCompany)) return "";
  return `c:${company}|t:${title}|l:${city}`;
}

export function batchTag(taskId: string, today: string): string {
  const date = today.replace(/[^0-9]/g, "").slice(0, 8)
    || new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = taskId.replace(/[^A-Za-z0-9]/g, "").slice(-6) || "000000";
  return `采集批次:${date}-${suffix}`;
}

/** Stable source-local id when the adapter did not provide one. */
export function sourceJobIdFromUrl(source: string, url: unknown): string {
  const value = typeof url === "string" ? url.trim() : "";
  if (!value) return "";
  const key = jobUrlKey(value);
  const prefix = `${source}:`;
  if (key.startsWith(prefix)) return key.slice(prefix.length);
  // Query/hash routes carry identity (`?jobAdId=1` vs `2`); the last path
  // segment is often just `detail` for both. Keep the full normalized URL.
  if (key.includes("?") || key.includes("#")) return key;
  try {
    const path = new URL(value).pathname.replace(/\/+$/, "");
    const last = path.slice(path.lastIndexOf("/") + 1);
    return last.replace(/\.(?:html?|shtml|php|aspx?)$/i, "");
  } catch {
    return "";
  }
}

function cleanTags(values: Array<unknown>): string[] {
  return [...new Set(values
    .map((value) => String(value ?? "").trim())
    .filter((value) => value.length >= 1 && value.length <= 20))]
    .slice(0, 12);
}

export interface NormalizeJobOptions {
  fallbackLocation: string;
  batchTag: string;
  now: string;
  sourceLabel?: string;
}

/** Build the records(type='job') JSON payload for one fetched item. */
export function normalizeJob(raw: RawJob, options: NormalizeJobOptions): NormalizedJob {
  const company = String(raw.company ?? "").trim() || "未知公司";
  const title = String(raw.title ?? "").trim() || "未命名岗位";
  const city = String(raw.location ?? "").trim() || options.fallbackLocation.trim();
  const anonymous = Boolean(raw.company_is_anonymous) || isAnonymousCompany(company);
  const tags = cleanTags([
    ...(anonymous ? ["猎头"] : []),
    options.sourceLabel ?? sourceLabel(raw.source),
    ...(raw.list_summary_only === true ? ["仅列表摘要"] : []),
    options.batchTag,
    ...(raw.tags ?? []),
  ]);
  const data: NormalizedJob = {
    title,
    company,
    city,
    url: String(raw.url ?? "").trim(),
    jd: raw.jd ?? "",
    source: raw.source,
    source_job_id: String(raw.source_job_id ?? "").trim() || sourceJobIdFromUrl(raw.source, raw.url),
    canonical_key: anonymous ? "" : canonicalJobKey({ title, company, location: city }),
    first_seen_at: options.now,
    last_seen_at: options.now,
    status: "saved",
    tags,
  };
  if (raw.salary) data.salary = raw.salary;
  if (raw.salary_raw !== undefined) data.salary_raw = raw.salary_raw;
  if (raw.salary_obfuscated !== undefined) data.salary_obfuscated = raw.salary_obfuscated;
  if (raw.address !== undefined) data.address = raw.address;
  if (raw.list_summary_only !== undefined) data.list_summary_only = raw.list_summary_only;
  if (raw.apply_url) data.apply_url = raw.apply_url;
  if (raw.posted_at) {
    data.posted_at = raw.posted_at;
    if (raw.posted_at_kind) data.posted_at_kind = raw.posted_at_kind;
  }
  if (raw.employment_type) data.employment_type = raw.employment_type;
  return data;
}

/** The v1 record shape, kept for code that still passes JobAcquisitionItem. */
export function legacyJobData(item: RawJob, options: NormalizeJobOptions): Json {
  return normalizeJob({ ...item, source: "shixiseng" }, options);
}
