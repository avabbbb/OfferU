import type { BoardSiteProfile } from "../types";
import { genericBoardList } from "./common";

export const LIEPIN_SITE_PROFILE: BoardSiteProfile = {
  source_id: "liepin",
  label: "猎聘",
  enable_env_key: "OFFERU_ENABLE_LIEPIN",
  profile_dir: "liepin",
  search_url: ({ keyword, location, page }) =>
    `https://www.liepin.com/zhaopin/?key=${encodeURIComponent(keyword)}&dq=${encodeURIComponent(location || "全国")}&currentPage=${page}`,
  list_mode: "xhr_json",
  list_url_pattern: /liepin\.com\/.*(?:search|job).*(?:json|list|api)/i,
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
  },
  pacing: { min_delay_ms: 15_000, max_delay_ms: 30_000, serial_per_account: true, risk_cooldown_minutes: 180, calibrated: false },
  max_pages: 6,
  selectors: { list_ready: ".job-list-box", card_item: ".job-card", detail_body: ".job-description", next_page: ".pagination" },
  field_map: {
    parse_list: (raw, ctx) => genericBoardList("liepin", "猎聘", raw, `https://www.liepin.com/job/${encodeURIComponent(ctx.keyword)}`),
  },
  verification_status: "pending_verification",
};
