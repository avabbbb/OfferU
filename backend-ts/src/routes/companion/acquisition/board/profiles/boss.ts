// BOSS 直聘. Search/detail endpoints are the public web XHRs used by the
// geek search page; the CLI may replace this path when it exposes search.

import type { RawJob } from "@offeru/core";

import type { BoardSiteProfile } from "../types";
import { asArray, firstString, normalizeCityName, obj } from "./common";

const CITY: Record<string, string> = {
  全国: "100010000", 北京: "101010100", 上海: "101020100", 广州: "101280100", 深圳: "101280600",
  杭州: "101210100", 成都: "101270100", 南京: "101190100", 武汉: "101200100", 西安: "101110100",
  苏州: "101190400", 天津: "101030100", 重庆: "101040100", 长沙: "101250100", 郑州: "101180100",
};

const CLOSED_TEXT = /已关闭|停止招聘|已下线|招满|已结束/;

function parseList(raw: unknown): { items: RawJob[]; has_more: boolean } {
  const root = obj(raw);
  const data = obj(root.zpData ?? root.data ?? root);
  const rows = asArray(data.jobList ?? data.list ?? data.jobs);
  const items: RawJob[] = rows.map((row) => {
    const job = obj(row);
    const id = firstString(job.encryptJobId, job.jobId, job.id);
    const title = firstString(job.jobName, job.title);
    const url = id
      ? `https://www.zhipin.com/job_detail/${encodeURIComponent(id)}.html${job.lid ? `?lid=${encodeURIComponent(String(job.lid))}&securityId=${encodeURIComponent(String(job.securityId ?? ""))}` : ""}`
      : "https://www.zhipin.com/web/geek/job";
    return {
      source: "boss" as const,
      source_job_id: id,
      title,
      company: firstString(job.brandName, job.companyName, job.company),
      location: firstString(job.cityName, job.city),
      url,
      jd: firstString(job.jobDescription, job.description, job.postDescription),
      ...(firstString(job.salaryDesc, job.salary) ? { salary: firstString(job.salaryDesc, job.salary) } : {}),
      employment_type: firstString(job.jobType, job.employmentType),
      tags: ["BOSS 直聘", ...asArray(job.jobLabels).map(String), ...asArray(job.skills).map(String)].filter(Boolean).slice(0, 8),
    } satisfies RawJob;
  }).filter((job) => job.source_job_id && job.title);
  return { items, has_more: Boolean(data.hasMore ?? data.hasMoreJob) };
}

/** Pull the job object out of the common BOSS detail envelopes. */
function detailJob(raw: unknown): Record<string, unknown> {
  const root = obj(raw);
  const data = obj(root.zpData ?? root.data ?? root);
  const nested = data.jobInfo ?? data.job ?? data.position ?? data.jobDetail;
  const info = obj(nested);
  if (Object.keys(info).length) return info;
  return data;
}

function numericStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function parseDetail(raw: unknown): Partial<RawJob> {
  const root = obj(raw);
  const envelope = obj(root.zpData ?? root.data ?? root);
  const job = detailJob(raw);
  if (!Object.keys(job).length) return {};
  const title = firstString(job.jobName, job.title, job.positionName);
  const company = firstString(job.brandName, job.companyName, job.company, job.companyFullName);
  const location = firstString(job.cityName, job.locationName, job.city, job.location);
  const jd = firstString(job.jobDescription, job.postDescription, job.jobDesc, job.description, job.content);
  const salary = firstString(job.salaryDesc, job.salary, job.salaryText, job.provideSalaryString, job.wage);
  const address = firstString(job.address, job.jobAddress, job.workAddress, job.addressName, job.locationName);
  const statusText = firstString(job.jobStatusDesc, job.jobStatusName, job.statusText, job.statusDesc, job.statusName);
  const rawStatus = job.jobStatus
    ?? envelope.jobStatus
    ?? (typeof job.status === "number" || (typeof job.status === "string" && /^-?\d+$/.test(job.status.trim())) ? job.status : undefined);
  const numeric = numericStatus(rawStatus);
  const statusWords = [
    statusText,
    typeof job.jobStatus === "string" ? job.jobStatus : "",
    typeof envelope.jobStatus === "string" ? envelope.jobStatus : "",
    typeof job.status === "string" ? job.status : "",
    title,
  ].filter(Boolean).join(" ");
  const closed = root.closed === true
    || envelope.closed === true
    || job.closed === true
    || (numeric !== null && numeric === 0)
    || CLOSED_TEXT.test(statusWords);
  const patch: Partial<RawJob> = {};
  if (title) patch.title = title;
  if (company) patch.company = company;
  if (location) patch.location = location;
  if (jd) patch.jd = jd;
  if (address) patch.address = address;
  if (salary) patch.salary_raw = salary;
  if (closed) patch.closed = true;
  return patch;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeEntities(value: string): string {
  const codePoint = (text: string, radix: number): string => {
    const code = Number.parseInt(text, radix);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
    try { return String.fromCodePoint(code); } catch { return ""; }
  };
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => codePoint(hex, 16))
    .replace(/&#(\d+);/g, (_, dec: string) => codePoint(dec, 10))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function extractBySelector(html: string, selector: string): string {
  const name = selector.replace(/^[.#]/, "").trim();
  if (!name) return "";
  const escaped = escapeRegExp(name);
  const open = new RegExp(`<([a-z0-9]+)\\b[^>]*(?:class|id)\\s*=\\s*["'][^"']*(?<![\\w-])${escaped}(?=["'\\s])[^"']*["'][^>]*>`, "i");
  const match = open.exec(html);
  if (!match) return "";
  const tag = match[1];
  const start = match.index + match[0].length;
  const tags = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
  tags.lastIndex = start;
  let depth = 1;
  let end = html.length;
  let next: RegExpExecArray | null;
  while ((next = tags.exec(html))) {
    if (next[0].startsWith("</")) depth -= 1;
    else if (!next[0].endsWith("/>")) depth += 1;
    if (depth === 0) {
      end = next.index;
      break;
    }
  }
  return html.slice(start, end);
}

function htmlToText(fragment: string): string {
  const withBreaks = fragment
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|section|article|h\d)>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]+>/g, "");
  return decodeEntities(stripped)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function parseDetailHtml(html: string): Partial<RawJob> {
  if (!html) return {};
  const patch: Partial<RawJob> = {};
  const jd = htmlToText(extractBySelector(html, ".job-sec-text"));
  if (jd) patch.jd = jd;
  const salary = htmlToText(extractBySelector(html, ".salary"));
  if (salary) patch.salary_raw = salary;
  const address = htmlToText(extractBySelector(html, ".job-address"));
  if (address) patch.address = address;
  const status = htmlToText(extractBySelector(html, ".job-status"));
  if (CLOSED_TEXT.test(status)) patch.closed = true;
  return patch;
}

export const BOSS_SITE_PROFILE: BoardSiteProfile = {
  source_id: "boss",
  label: "BOSS 直聘",
  enable_env_key: "OFFERU_ENABLE_BOSS",
  profile_dir: "boss",
  search_url: ({ keyword, location, page }) => {
    const city = CITY[normalizeCityName(location)] ?? CITY["全国"];
    return `https://www.zhipin.com/web/geek/job?query=${encodeURIComponent(keyword)}&city=${city}&page=${page}`;
  },
  list_mode: "xhr_json",
  list_url_pattern: /\/wapi\/zpgeek\/search\/joblist\.json/,
  detail_url_pattern: /\/wapi\/zpgeek\/job\/detail\.json/,
  detail_mode: "xhr_json",
  login_url: "https://www.zhipin.com/web/user/?ka=header-login",
  cookie_names: ["wt2"],
  login_check: {
    cookie_names: ["wt2"],
    cookie_match: "all",
    // verify.html is a challenge page, not a missing login; classifyPage checks risks first.
    logged_out_url_patterns: [/login/i],
    logged_out_selectors: [".login-dialog", ".boss-login"],
  },
  risk_codes: {
    api_codes: ["36", "37", "31", "9"],
    http_statuses: [403, 418, 429],
    url_patterns: [/security-check/i, /verify/i, /captcha/i],
    dom_selectors: [".geetest_panel", ".verify-slider"],
    detect_in_payload: (payload) => {
      const code = String(obj(payload).code ?? "");
      if (!["36", "37", "31", "9"].includes(code)) return { hit: false };
      // A single code 36 is a challenge the user can solve; only hard codes write a 6h lock.
      return { hit: true, code, kind: code === "36" ? "verification_required" : "risk_locked" };
    },
  },
  pacing: { min_delay_ms: 30_000, max_delay_ms: 60_000, serial_per_account: true, risk_cooldown_minutes: 360, calibrated: true },
  max_pages: 10,
  selectors: { list_ready: ".job-list-box", card_item: ".job-card-wrapper", detail_body: ".job-sec-text", next_page: ".options-pages a" },
  known_cities: Object.keys(CITY).filter((city) => city !== "全国"),
  traffic: { daily_limit: 120, per_run_limit: 16, active_hours: [8, 22] },
  field_map: { parse_list: parseList, parse_detail: parseDetail, parse_detail_html: parseDetailHtml },
  verification_status: "verified",
};
