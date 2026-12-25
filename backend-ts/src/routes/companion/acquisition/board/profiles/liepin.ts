import type { RawJob } from "@offeru/core";

import type { BoardSiteProfile } from "../types";
import { asArray, firstString, normalizeCityName, obj, primaryLocation } from "./common";

function liepinDate(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length >= 8) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  return value.slice(0, 10);
}

function parseList(raw: unknown): { items: RawJob[]; has_more: boolean } {
  const root = obj(raw);
  const outer = obj(root.data ?? root);
  // Live envelope: { flag, data: { data: { jobCardList }, pagination } }.
  const data = obj(outer.data ?? outer);
  const pagination = obj(outer.pagination ?? data.pagination);
  const rows = asArray(data.jobCardList ?? data.list ?? data.jobs);
  const items: RawJob[] = rows.map((row) => {
    const card = obj(row);
    const job = obj(card.job ?? card);
    const comp = obj(card.comp ?? job.comp);
    const id = firstString(job.jobId, job.id, card.jobId);
    const title = firstString(job.title, job.jobTitle, card.title);
    const jobKind = firstString(job.jobKind, card.jobKind);
    const detailPath = jobKind === "1" ? "a" : "job";
    const url = firstString(job.link, job.url, card.jobUrl) || (id ? `https://www.liepin.com/${detailPath}/${id}.shtml` : "");
    return {
      source: "liepin" as const,
      source_job_id: id,
      title,
      company: firstString(comp.compName, job.compName, card.compName),
      location: primaryLocation(firstString(job.dq, job.dqName, job.city, card.city)),
      url,
      jd: firstString(job.jobDescription, job.description, card.jobDescription),
      ...(firstString(job.salary, card.salary) ? { salary: firstString(job.salary, card.salary) } : {}),
      ...(firstString(job.refreshTime, job.publishTime, card.publishTime) ? { posted_at: liepinDate(firstString(job.refreshTime, job.publishTime, card.publishTime)) } : {}),
      tags: ["猎聘", firstString(comp.compIndustry, job.compIndustry)].filter(Boolean),
    } satisfies RawJob;
  }).filter((job) => job.source_job_id && job.title && job.url);
  const current = Number(pagination.currentPage ?? 0);
  const totalPage = Number(pagination.totalPage ?? 0);
  const total = Number(pagination.totalCounts ?? data.total ?? data.count ?? 0);
  const has_more = (Number.isFinite(current) && Number.isFinite(totalPage) && current + 1 < totalPage)
    || (Number.isFinite(total) && total > items.length);
  return { items, has_more };
}

const CITY: Record<string, string> = {
  北京: "010", 上海: "020", 广州: "050020", 深圳: "050090", 杭州: "070020", 成都: "280020",
};
const NATIONAL = "";

export const LIEPIN_SITE_PROFILE: BoardSiteProfile = {
  source_id: "liepin",
  label: "猎聘",
  enable_env_key: "OFFERU_ENABLE_LIEPIN",
  profile_dir: "liepin",
  search_url: ({ keyword, location, page }) =>
    `https://www.liepin.com/zhaopin/?key=${encodeURIComponent(keyword)}&dq=${encodeURIComponent(CITY[normalizeCityName(location)] ?? NATIONAL)}&currentPage=${Math.max(0, page - 1)}`,
  list_mode: "xhr_json",
  list_url_pattern: /com\.liepin\.searchfront4c\.pc-search-job(?!-cond-init)/i,
  detail_url_pattern: /liepin\.com\/(?:job|a)\/\d+\.shtml/i,
  detail_mode: "page_dom",
  login_url: "https://passport.liepin.com/",
  cookie_names: ["UniqueKey", "lt_auth", "inited_user"],
  login_check: {
    cookie_names: ["UniqueKey", "lt_auth", "inited_user"],
    cookie_match: "any",
    logged_out_url_patterns: [/passport\.liepin\.com/i, /login/i],
    logged_out_selectors: [".login-dialog", ".risk-modal"],
  },
  risk_codes: {
    api_codes: ["403", "429", "31"],
    http_statuses: [403, 429],
    url_patterns: [/verify/i, /captcha/i, /punish/i],
    dom_selectors: [".geetest_panel", ".verify-slider"],
    detect_in_payload: (payload) => {
      const flag = obj(payload).flag;
      return typeof flag === "number" && flag !== 1
        ? { hit: true, kind: "login_required" }
        : { hit: false };
    },
  },
  pacing: { min_delay_ms: 15_000, max_delay_ms: 30_000, serial_per_account: true, risk_cooldown_minutes: 180, calibrated: false },
  max_pages: 6,
  selectors: { list_ready: ".job-list-box", card_item: ".job-card", detail_body: ".job-description", next_page: ".pagination" },
  known_cities: Object.keys(CITY),
  traffic: { daily_limit: 120, per_run_limit: 16, active_hours: [8, 22] },
  field_map: { parse_list: parseList },
  verification_status: "pending_verification",
};
