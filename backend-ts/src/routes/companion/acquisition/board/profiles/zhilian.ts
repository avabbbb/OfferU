import type { RawJob } from "@offeru/core";

import type { BoardSiteProfile } from "../types";
import { asArray, firstString, normalizeCityName, obj, primaryLocation } from "./common";

function parseList(raw: unknown): { items: RawJob[]; has_more: boolean } {
  const root = obj(raw);
  const data = obj(root.data ?? root);
  const rows = asArray(data.list ?? data.positionList ?? data.positions);
  const items: RawJob[] = rows.map((row) => {
    const job = obj(row);
    const rawCard = job.cardCustomJson;
    let card: Record<string, unknown> = {};
    if (typeof rawCard === "string") {
      try {
        card = obj(JSON.parse(rawCard));
      } catch {
        card = {};
      }
    } else {
      card = obj(rawCard);
    }
    const id = firstString(job.number, job.positionId, job.jobId, job.id);
    const title = firstString(job.name, job.jobName, job.title);
    const url = firstString(job.positionURL, job.jobUrl, job.url);
    return {
      source: "zhilian" as const,
      source_job_id: id,
      title,
      company: firstString(card.companyName, job.companyName, job.company),
      location: primaryLocation(firstString(card.address, job.city, job.workCity, job.location)),
      url,
      jd: firstString(job.jobDescription, card.jobDescription, job.description),
      ...(firstString(card.salary60, job.salary) ? { salary: firstString(card.salary60, job.salary) } : {}),
      ...(firstString(job.publishTime, job.postedAt) ? { posted_at: firstString(job.publishTime, job.postedAt).slice(0, 10) } : {}),
      tags: ["智联招聘", firstString(card.strengthLabel)].filter(Boolean),
    } satisfies RawJob;
  }).filter((job) => job.source_job_id && job.title && job.url);
  const total = Number(data.total ?? data.count ?? 0);
  return { items, has_more: Boolean(data.hasMore) || (Number.isFinite(total) && total > items.length) };
}

/**
 * Zhaopin's search page is SSR: the first 20 cards live in
 * `window.__INITIAL_STATE__.positionList`, not in a list XHR. Extract that JSON
 * without a browser-side eval; a string-aware brace scan keeps it deterministic.
 */
function initialState(html: string): Record<string, unknown> | null {
  const marker = "__INITIAL_STATE__=";
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = at + marker.length;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char.charCodeAt(0) === 92) escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, index + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function parseHtml(html: string): { items: RawJob[]; has_more: boolean } {
  const state = initialState(html);
  const rows = Array.isArray(state?.positionList) ? state!.positionList as unknown[] : [];
  const items = rows.map((row) => {
    const job = obj(row);
    const card = (() => {
      if (typeof job.cardCustomJson !== "string") return {};
      try { return obj(JSON.parse(job.cardCustomJson)); } catch { return {}; }
    })();
    const id = firstString(job.number, job.positionId, job.jobId, job.id);
    const title = firstString(job.name, job.jobName, job.title);
    const url = firstString(job.positionURL, job.positionUrl, job.url)
      || (id ? `https://www.zhaopin.com/jobdetail/${encodeURIComponent(id)}.htm` : "");
    return {
      source: "zhilian" as const,
      source_job_id: id,
      title,
      company: firstString(job.companyName, card.companyName),
      location: primaryLocation(firstString(job.workCity, job.city, job.location, card.address)),
      url,
      jd: firstString(job.jobSummary, job.jobDescription, card.jobDescription),
      ...(firstString(job.salary60, card.salary60, job.salary) ? { salary: firstString(job.salary60, card.salary60, job.salary) } : {}),
      ...(firstString(job.publishTime, job.postedAt) ? { posted_at: firstString(job.publishTime, job.postedAt).slice(0, 10) } : {}),
      tags: ["智联招聘", ...asArray(job.positionHighlight).map(String)].filter(Boolean).slice(0, 6),
    } satisfies RawJob;
  }).filter((job) => job.source_job_id && job.title && job.url);
  const pageSize = Number(state?.pageSize ?? 20);
  return { items, has_more: Number.isFinite(pageSize) && rows.length >= pageSize };
}

const CITY: Record<string, string> = {
  北京: "530", 上海: "538", 广州: "763", 深圳: "765", 杭州: "653", 成都: "801",
  南京: "635", 武汉: "736", 西安: "854", 重庆: "551", 苏州: "639",
};

export const ZHILIAN_SITE_PROFILE: BoardSiteProfile = {
  source_id: "zhilian",
  label: "智联招聘",
  enable_env_key: "OFFERU_ENABLE_ZHILIAN",
  profile_dir: "zhilian",
  search_url: ({ keyword, location, page }) =>
    `https://www.zhaopin.com/jobs/?kw=${encodeURIComponent(keyword)}&jl=${encodeURIComponent(CITY[normalizeCityName(location)] ?? "489")}&p=${page}`,
  list_mode: "ssr_state",
  list_url_pattern: /\/c\/i\/(?:search\/positions|sou)/i,
  detail_url_pattern: /zhaopin\.com\/.*(?:detail|job)\//i,
  detail_mode: "page_dom",
  login_url: "https://passport.zhaopin.com/login",
  cookie_names: ["at", "rt"],
  login_check: {
    cookie_names: ["at", "rt"],
    cookie_match: "any",
    logged_out_url_patterns: [/passport\.zhaopin\.com/i, /login/i],
    logged_out_selectors: [".login-dialog", ".risk-modal"],
  },
  risk_codes: {
    api_codes: ["403", "412", "429"],
    http_statuses: [403, 412, 429],
    url_patterns: [/verify/i, /waf/i, /captcha/i, /punish/i],
    dom_selectors: [".eo-challenge"],
    text_patterns: [/正在验证连接安全性/],
    detect_in_payload: (payload) => {
      const code = String(obj(payload).code ?? "");
      return ["403", "412", "429"].includes(code)
        ? { hit: true, code, kind: "risk_locked" }
        : { hit: false };
    },
  },
  pacing: { min_delay_ms: 12_000, max_delay_ms: 25_000, serial_per_account: true, risk_cooldown_minutes: 180, calibrated: false },
  max_pages: 8,
  selectors: { list_ready: ".joblist-box__item", card_item: ".joblist-box__item", detail_body: ".describtion", next_page: ".pagination" },
  known_cities: Object.keys(CITY),
  traffic: { daily_limit: 120, per_run_limit: 16, active_hours: [8, 22] },
  field_map: { parse_list: parseList, parse_html: parseHtml },
  verification_status: "pending_verification",
};
