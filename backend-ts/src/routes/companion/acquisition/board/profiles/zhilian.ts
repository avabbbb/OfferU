import type { BoardSiteProfile } from "../types";
import { genericBoardList } from "./common";

export const ZHILIAN_SITE_PROFILE: BoardSiteProfile = {
  source_id: "zhilian",
  label: "智联招聘",
  enable_env_key: "OFFERU_ENABLE_ZHILIAN",
  profile_dir: "zhilian",
  search_url: ({ keyword, location, page }) =>
    `https://sou.zhaopin.com/?kw=${encodeURIComponent(keyword)}&jl=${encodeURIComponent(location || "全国")}&p=${page}`,
  list_mode: "xhr_json",
  list_url_pattern: /zhaopin\.com\/.*(?:search|position|job).*(?:json|list)/i,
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
  },
  pacing: { min_delay_ms: 12_000, max_delay_ms: 25_000, serial_per_account: true, risk_cooldown_minutes: 180, calibrated: false },
  max_pages: 8,
  selectors: { list_ready: ".joblist-box", card_item: ".joblist-item", detail_body: ".describtion", next_page: ".pagination" },
  field_map: {
    parse_list: (raw, ctx) => genericBoardList("zhilian", "智联招聘", raw, `https://jobs.zhaopin.com/${encodeURIComponent(ctx.keyword)}/`),
  },
  verification_status: "pending_verification",
};
