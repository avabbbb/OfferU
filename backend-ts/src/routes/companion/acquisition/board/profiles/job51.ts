import type { RawJob } from "@offeru/core";

import type { BoardSiteProfile } from "../types";
import { asArray, firstString, normalizeCityName, obj, primaryLocation } from "./common";

function parseList(raw: unknown): { items: RawJob[]; has_more: boolean } {
  const root = obj(raw);
  const body = obj(root.resultbody ?? root.data ?? root);
  const jobRoot = obj(body.job);
  const rows = asArray(jobRoot.items ?? body.items ?? body.list);
  const items: RawJob[] = rows.map((row) => {
    const job = obj(row);
    const id = firstString(job.jobId, job.id, job.jobid);
    const title = firstString(job.jobName, job.jobTitle, job.title);
    const url = firstString(job.jobHref, job.jobUrl, job.url);
    return {
      source: "job51" as const,
      source_job_id: id,
      title,
      company: firstString(job.companyName, job.company),
      location: primaryLocation(firstString(job.jobAreaString, job.jobArea, job.city)),
      url,
      jd: firstString(job.jobDescribe, job.jobDescription, job.description),
      ...(firstString(job.provideSalaryString, job.salary) ? { salary: firstString(job.provideSalaryString, job.salary) } : {}),
      ...(firstString(job.issueDateString, job.updateDate) ? { posted_at: firstString(job.issueDateString, job.updateDate).slice(0, 10) } : {}),
      tags: ["前程无忧 51job", firstString(job.attributeText, job.jobTags)].filter(Boolean),
    } satisfies RawJob;
  }).filter((job) => job.source_job_id && job.title && job.url);
  const total = Number(jobRoot.totalCount ?? jobRoot.totalcount ?? body.total ?? 0);
  return { items, has_more: Boolean(body.hasMore) || (Number.isFinite(total) && total > items.length) };
}

const AREA: Record<string, string> = {
  北京: "010000", 上海: "020000", 广州: "030200", 深圳: "040000", 杭州: "080200", 成都: "090200",
};

export const JOB51_SITE_PROFILE: BoardSiteProfile = {
  source_id: "job51",
  label: "前程无忧 51job",
  enable_env_key: "OFFERU_ENABLE_JOB51",
  profile_dir: "job51",
  search_url: ({ keyword, location, page }) =>
    `https://we.51job.com/pc/search?keyword=${encodeURIComponent(keyword)}&jobArea=${encodeURIComponent(AREA[normalizeCityName(location)] ?? "000000")}&pageNum=${page}`,
  list_mode: "xhr_json",
  list_url_pattern: /51job\.com\/api\/job\/search-pc/i,
  detail_url_pattern: /51job\.com\/.*\/\d+\.html/i,
  detail_mode: "page_dom",
  login_url: "https://login.51job.com/login.php",
  // `guid`/`partner` are also set for anonymous visitors; only `51job` proves a real login.
  cookie_names: ["51job"],
  login_check: {
    cookie_names: ["51job"],
    cookie_match: "all",
    logged_out_url_patterns: [/login\.51job\.com/i, /login/i],
    logged_out_selectors: [".login-dialog", ".risk-modal"],
  },
  risk_codes: {
    api_codes: ["405", "412", "429"],
    http_statuses: [405, 412, 429],
    url_patterns: [/punish/i, /waf/i, /captcha/i, /verify/i],
    dom_selectors: [".nc-container", ".slider", ".captcha"],
    detect_in_payload: (payload) => {
      const status = obj(payload).status;
      return typeof status === "string" && status !== "1"
        ? { hit: true, kind: "verification_required" }
        : { hit: false };
    },
  },
  pacing: { min_delay_ms: 20_000, max_delay_ms: 40_000, serial_per_account: true, risk_cooldown_minutes: 240, calibrated: false },
  max_pages: 6,
  selectors: { list_ready: ".joblist", card_item: ".joblist-item", detail_body: ".job-detail", next_page: ".pagination" },
  known_cities: Object.keys(AREA),
  traffic: { daily_limit: 120, per_run_limit: 16, active_hours: [8, 22] },
  field_map: { parse_list: parseList },
  verification_status: "pending_verification",
};
