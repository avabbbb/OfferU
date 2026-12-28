// Parse a pasted public career-portal URL into a normalized tenant descriptor
// for all nine supported ATS platforms (Beisen, Feishu, Moka + six overseas
// ATSs). Pure and offline: no network access, strict HTTPS-only validation,
// credential rejection, private/loopback/link-local IP rejection and no ports.

import type { AcquisitionSourceId } from "@offeru/core";

import { INDUSTRY_IDS } from "./industry-directory";

export interface ParsedCareerPortalTenant {
  slug?: string;
  org?: string;
  siteId?: string;
  /** Moka: "social" | "campus"; Workday: career-site id (e.g. "NVIDIAExternalCareerSite"). */
  site?: string;
  host?: string;
  region?: "us" | "eu";
}

export interface ParsedCareerPortalUrl extends ParsedCareerPortalTenant {
  source_id: AcquisitionSourceId;
  key: string;
  name: string;
  /** Nested tenant fields (adapter-shaped); also flattened onto the top level. */
  tenant: ParsedCareerPortalTenant;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MOKA_ORG = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const WORKDAY_SITE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const WORKDAY_LOCALE = /^[a-z]{2}(?:[-_][a-z]{2})?$/i;
const NUMERIC_SITE_ID = /^\d{1,20}$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const BEISEN_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const WORKDAY_HOST = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.wd\d+\.myworkdayjobs\.com$/;

// Infrastructure subdomains that match the subdomain pattern but are never
// tenant boards (e.g. www.zhiye.com / api.zhiye.com).
const RESERVED_SUBDOMAINS = new Set([
  "www", "api", "app", "static", "cdn", "assets", "img", "images",
  "mail", "smtp", "admin", "login", "auth", "sso", "m", "wap",
]);

function isSlug(value: string | undefined): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= 100
    && SLUG.test(value)
    && !value.includes("..")
    && !value.endsWith(".");
}

/**
 * Normalize and validate a hostname. Rejects IP literals (IPv4, IPv6, numeric
 * shorthand) and loopback/local/internal names before any platform pattern is
 * tried, so a crafted URL can never turn into an SSRF target.
 */
function normalizeHost(rawHostname: string): string | null {
  const host = rawHostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host.length > 253) return null;
  if (host.includes(":") || host.includes("[") || host.includes("]")) return null;
  if (host === "localhost" || host.endsWith(".localhost")) return null;
  if (host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (host === "metadata" || host === "metadata.google.internal") return null;
  const labels = host.split(".");
  if (labels.length < 2) return null;
  if (labels.some((label) => !HOST_LABEL.test(label))) return null;
  if (labels.every((label) => /^\d+$/.test(label))) return null;
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/i.test(host)) return null;
  return host;
}

function parseHttpsUrl(raw: string): { url: URL; host: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  // An explicit non-default port is never part of a public board URL.
  if (url.port) return null;
  const host = normalizeHost(url.hostname);
  if (!host) return null;
  return { url, host };
}

/** Decoded, non-empty path segments; rejects traversal/control/encoded slashes. */
function pathSegments(url: URL): string[] | null {
  const segments: string[] = [];
  for (const raw of url.pathname.split("/")) {
    if (!raw) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!decoded || decoded === "." || decoded === "..") return null;
    if (decoded.includes("/") || decoded.includes("\\") || /[\u0000-\u001f]/.test(decoded)) return null;
    segments.push(decoded);
  }
  return segments;
}

function buildResult(
  source_id: AcquisitionSourceId,
  key: string,
  name: string,
  tenant: ParsedCareerPortalTenant,
): ParsedCareerPortalUrl {
  return {
    source_id,
    key,
    name,
    tenant: { ...tenant },
    ...tenant,
  };
}

function parseWorkday(host: string, url: URL): ParsedCareerPortalUrl | null {
  const match = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.(wd\d+)\.myworkdayjobs\.com$/.exec(host);
  if (!match) return null;
  const slug = match[1];
  const segments = pathSegments(url);
  if (!segments || segments.length === 0) return null;
  const siteIndex = segments.length >= 2 && WORKDAY_LOCALE.test(segments[0]) ? 1 : 0;
  const site = segments[siteIndex];
  if (!site || site.length > 100 || !WORKDAY_SITE.test(site)) return null;
  return buildResult("ats_workday", `${slug}:${site}`, slug, { slug, host, site });
}

function parseMoka(host: string, url: URL): ParsedCareerPortalUrl | null {
  if (host !== "app.mokahr.com") return null;
  const segments = pathSegments(url);
  if (!segments || segments.length < 3) return null;
  const board = segments[0].toLowerCase();
  const site = board === "social-recruitment"
    ? "social"
    : board === "campus-recruitment"
      ? "campus"
      : null;
  if (!site) return null;
  const org = segments[1];
  const siteId = segments[2];
  if (!org || org.length > 100 || !MOKA_ORG.test(org) || RESERVED_SUBDOMAINS.has(org.toLowerCase())) return null;
  if (!NUMERIC_SITE_ID.test(siteId)) return null;
  return buildResult("moka", `${org}/${siteId}`, org, { org, siteId, site });
}


const SUBSCRIPTION_SOURCES = new Set<AcquisitionSourceId>([
  "beisen", "feishu", "moka",
  "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday",
]);
const KNOWN_INDUSTRIES = new Set<string>(INDUSTRY_IDS);

export interface ValidatedTenantSubmission {
  fields: ParsedCareerPortalTenant;
  name?: string;
  industry?: string;
}

export type TenantValidationResult =
  | { ok: true; value: ValidatedTenantSubmission }
  | { ok: false; error: string };

function hasMeaningfulValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function rejectUnsupportedFields(input: Record<string, unknown>, fields: readonly string[], sourceId: AcquisitionSourceId): string | null {
  for (const field of fields) {
    if (hasMeaningfulValue(input[field])) return `${sourceId} 不接受字段 ${field}`;
  }
  return null;
}

function readRequiredString(input: Record<string, unknown>, field: string): { value: string } | { error: string } {
  const raw = input[field];
  if (typeof raw !== "string" || !raw.trim()) return { error: `缺少 ${field}` };
  return { value: raw.trim() };
}

function validateCommonMeta(input: Record<string, unknown>): { name?: string; industry?: string } | { error: string } {
  let name: string | undefined;
  if (input.name !== undefined && input.name !== null) {
    if (typeof input.name !== "string") return { error: "企业名称要是字符串" };
    const trimmed = input.name.trim();
    if (!trimmed) return { error: "企业名称不能为空" };
    if (trimmed.length > 120) return { error: "企业名称不能超过 120 个字符" };
    name = trimmed;
  }
  let industry: string | undefined;
  if (input.industry !== undefined && input.industry !== null) {
    if (typeof input.industry !== "string") return { error: "industry 要是字符串" };
    const trimmed = input.industry.trim();
    if (trimmed) {
      if (!KNOWN_INDUSTRIES.has(trimmed)) return { error: `未知行业：${trimmed}` };
      industry = trimmed;
    }
  }
  return { ...(name ? { name } : {}), ...(industry ? { industry } : {}) };
}

function validateBeisenFeishu(sourceId: "beisen" | "feishu", input: Record<string, unknown>): ParsedCareerPortalTenant | string {
  const unsupported = rejectUnsupportedFields(input, ["host", "org", "siteId", "site", "region"], sourceId);
  if (unsupported) return unsupported;
  const slugRaw = readRequiredString(input, "slug");
  if ("error" in slugRaw) return slugRaw.error;
  const slug = slugRaw.value;
  if (slug.length > 63 || !BEISEN_SLUG.test(slug) || RESERVED_SUBDOMAINS.has(slug)) {
    return `${sourceId} 的 slug 不合法`;
  }
  return { slug };
}

function validateMoka(input: Record<string, unknown>): ParsedCareerPortalTenant | string {
  const unsupported = rejectUnsupportedFields(input, ["slug", "host", "region"], "moka");
  if (unsupported) return unsupported;
  const orgRaw = readRequiredString(input, "org");
  if ("error" in orgRaw) return orgRaw.error;
  const org = orgRaw.value;
  if (org.length > 100 || !MOKA_ORG.test(org) || RESERVED_SUBDOMAINS.has(org.toLowerCase())) {
    return "moka 的 org 不合法";
  }
  const siteIdRaw = readRequiredString(input, "siteId");
  if ("error" in siteIdRaw) return siteIdRaw.error;
  const siteId = siteIdRaw.value;
  if (!NUMERIC_SITE_ID.test(siteId)) return "moka 的 siteId 不合法";
  let site: "social" | "campus" = "social";
  if (input.site !== undefined && input.site !== null) {
    if (input.site !== "social" && input.site !== "campus") return "moka 的 site 只能是 social 或 campus";
    site = input.site;
  }
  return { org, siteId, site };
}

function validateWorkday(input: Record<string, unknown>): ParsedCareerPortalTenant | string {
  const unsupported = rejectUnsupportedFields(input, ["org", "siteId", "region"], "ats_workday");
  if (unsupported) return unsupported;
  const slugRaw = readRequiredString(input, "slug");
  if ("error" in slugRaw) return slugRaw.error;
  const slug = slugRaw.value;
  if (slug.length > 63 || !BEISEN_SLUG.test(slug)) return "ats_workday 的 slug 不合法";
  const hostRaw = readRequiredString(input, "host");
  if ("error" in hostRaw) return hostRaw.error;
  const host = hostRaw.value;
  const hostMatch = WORKDAY_HOST.exec(host);
  if (!hostMatch || hostMatch[1] !== slug) return "ats_workday 的 host 不合法";
  const siteRaw = readRequiredString(input, "site");
  if ("error" in siteRaw) return siteRaw.error;
  const site = siteRaw.value;
  if (site.length > 100 || !WORKDAY_SITE.test(site)) return "ats_workday 的 site 不合法";
  return { slug, host, site };
}

function validateStandardAts(sourceId: "ats_greenhouse" | "ats_lever" | "ats_ashby" | "ats_workable" | "ats_smartrecruiters", input: Record<string, unknown>): ParsedCareerPortalTenant | string {
  const unsupported = rejectUnsupportedFields(input, ["host", "org", "siteId", "site"], sourceId);
  if (unsupported) return unsupported;
  if (sourceId !== "ats_lever") {
    const regionError = rejectUnsupportedFields(input, ["region"], sourceId);
    if (regionError) return regionError;
  }
  const slugRaw = readRequiredString(input, "slug");
  if ("error" in slugRaw) return slugRaw.error;
  const slug = slugRaw.value;
  if (!isSlug(slug)) return `${sourceId} 的 slug 不合法`;
  if (sourceId === "ats_lever" && input.region !== undefined && input.region !== null && input.region !== "") {
    if (input.region !== "us" && input.region !== "eu") return "ats_lever 的 region 只能是 us 或 eu";
    return { slug, region: input.region };
  }
  return { slug };
}

/**
 * Strict per-platform validation for user-submitted custom tenants (POST /tenants
 * and runtime startup hygiene). Rejects private/internal hosts, credentials,
 * ports, unsupported fields, reserved infrastructure names, bad industries and
 * overlong names so a subscribed company can never become an SSRF target.
 */
export function validateTenantFields(sourceId: AcquisitionSourceId, input: Record<string, unknown>): TenantValidationResult {
  if (!SUBSCRIPTION_SOURCES.has(sourceId)) return { ok: false, error: "该来源不支持订阅自定义公司" };
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "请求体要是 JSON 对象" };
  const meta = validateCommonMeta(input);
  if ("error" in meta) return { ok: false, error: meta.error };
  let fields: ParsedCareerPortalTenant | string;
  switch (sourceId) {
    case "beisen":
    case "feishu":
      fields = validateBeisenFeishu(sourceId, input);
      break;
    case "moka":
      fields = validateMoka(input);
      break;
    case "ats_workday":
      fields = validateWorkday(input);
      break;
    case "ats_greenhouse":
    case "ats_lever":
    case "ats_ashby":
    case "ats_workable":
    case "ats_smartrecruiters":
      fields = validateStandardAts(sourceId, input);
      break;
    default:
      return { ok: false, error: "该来源不支持订阅自定义公司" };
  }
  if (typeof fields === "string") return { ok: false, error: fields };
  return { ok: true, value: { fields, ...meta } };
}

/**
 * Parse a public career-portal URL. Returns null for anything that is not a
 * recognized HTTPS board URL on one of the nine supported platforms.
 */
export function parseCareerPortalUrl(raw: string): ParsedCareerPortalUrl | null {
  const parsed = parseHttpsUrl(raw);
  if (!parsed) return null;
  const { url, host } = parsed;

  // Workday: https://<slug>.<wdN>.myworkdayjobs.com/[<locale>/]<site>
  const workday = parseWorkday(host, url);
  if (workday) return workday;

  // Moka: https://app.mokahr.com/(social|campus)-recruitment/<org>/<siteId>
  const moka = parseMoka(host, url);
  if (moka) return moka;

  if (host === "boards.greenhouse.io" || host === "job-boards.greenhouse.io") {
    const slug = pathSegments(url)?.[0];
    if (!isSlug(slug) || slug.toLowerCase() === "embed") return null;
    return buildResult("ats_greenhouse", slug, slug, { slug });
  }

  if (host === "jobs.lever.co" || host === "jobs.eu.lever.co") {
    const slug = pathSegments(url)?.[0];
    if (!isSlug(slug) || slug.toLowerCase() === "api") return null;
    const region: "us" | "eu" = host === "jobs.eu.lever.co" ? "eu" : "us";
    return buildResult("ats_lever", slug, slug, { slug, region });
  }

  if (host === "jobs.ashbyhq.com") {
    const slug = pathSegments(url)?.[0];
    if (!isSlug(slug)) return null;
    return buildResult("ats_ashby", slug, slug, { slug });
  }

  if (host === "apply.workable.com") {
    const slug = pathSegments(url)?.[0];
    if (!isSlug(slug) || slug.toLowerCase() === "j" || slug.toLowerCase() === "api") return null;
    return buildResult("ats_workable", slug, slug, { slug });
  }

  if (host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com") {
    const slug = pathSegments(url)?.[0];
    if (!isSlug(slug)) return null;
    // SmartRecruiters job URLs put a numeric posting id after the company; a
    // bare numeric first segment is a job id, not a company tenant.
    if (/^\d+$/.test(slug) || /^\d{6,}(?:-|$)/.test(slug)) return null;
    if (slug.toLowerCase() === "oneclick-ui") return null;
    return buildResult("ats_smartrecruiters", slug, slug, { slug });
  }

  const beisen = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.zhiye\.com$/.exec(host);
  if (beisen) {
    const slug = beisen[1];
    if (RESERVED_SUBDOMAINS.has(slug) || slug.length > 63) return null;
    return buildResult("beisen", slug, slug, { slug });
  }

  const feishu = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.jobs\.feishu\.cn$/.exec(host);
  if (feishu) {
    const slug = feishu[1];
    if (RESERVED_SUBDOMAINS.has(slug) || slug.length > 63) return null;
    return buildResult("feishu", slug, slug, { slug });
  }

  return null;
}
