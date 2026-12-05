import type { RawJob } from "@offeru/core";

import type { BoardSiteProfile } from "../types";
import { asArray, firstString, obj, primaryLocation } from "./common";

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
    `https://sou.zhaopin.com/?kw=${encodeURIComponent(keyword)}&jl=${encodeURIComponent(CITY[location.trim()] ?? "489")}&p=${page}`,
  list_mode: "xhr_json",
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
    dom_selectors: [".nc-container", ".slider", ".captcha"],
    detect_in_payload: (payload) => {
      const code = String(obj(payload).code ?? "");
      return ["403", "412", "429"].includes(code)
        ? { hit: true, code, kind: "risk_locked" }
        : { hit: false };
    },
  },
  pacing: { min_delay_ms: 12_000, max_delay_ms: 25_000, serial_per_account: true, risk_cooldown_minutes: 180, calibrated: false },
  max_pages: 8,
  selectors: { list_ready: ".joblist-box", card_item: ".joblist-item", detail_body: ".describtion", next_page: ".pagination" },
  field_map: { parse_list: parseList },
  verification_status: "pending_verification",
};
