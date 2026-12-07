// BOSS 直聘. Search/detail endpoints are the public web XHRs used by the
// geek search page; the CLI may replace this path when it exposes search.

import type { RawJob } from "@offeru/core";

import type { BoardSiteProfile } from "../types";
import { asArray, firstString, obj } from "./common";

const CITY: Record<string, string> = {
  全国: "100010000", 北京: "101010100", 上海: "101020100", 广州: "101280100", 深圳: "101280600",
  杭州: "101210100", 成都: "101270100", 南京: "101190100", 武汉: "101200100", 西安: "101110100",
  苏州: "101190400", 天津: "101030100", 重庆: "101040100", 长沙: "101250100", 郑州: "101180100",
};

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

export const BOSS_SITE_PROFILE: BoardSiteProfile = {
  source_id: "boss",
  label: "BOSS 直聘",
  enable_env_key: "OFFERU_ENABLE_BOSS",
  profile_dir: "boss",
  search_url: ({ keyword, location, page }) => {
    const city = CITY[location.trim()] ?? CITY["全国"];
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
  field_map: { parse_list: parseList },
  verification_status: "verified",
};
