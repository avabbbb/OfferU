import type { BoardSiteProfile } from "../types";
import { genericBoardList } from "./common";

export const JOB51_SITE_PROFILE: BoardSiteProfile = {
  source_id: "job51",
  label: "前程无忧 51job",
  enable_env_key: "OFFERU_ENABLE_JOB51",
  profile_dir: "job51",
  search_url: ({ keyword, location, page }) =>
    `https://we.51job.com/pc/search?keyword=${encodeURIComponent(keyword)}&jobArea=${encodeURIComponent(location || "000000")}&pageNum=${page}`,
  list_mode: "xhr_json",
  list_url_pattern: /51job\.com\/api\/job\/search-pc/i,
  detail_url_pattern: /51job\.com\/.*\/\d+\.html/i,
  detail_mode: "page_dom",
  login_url: "https://login.51job.com/login.php",
  cookie_names: ["51job", "guid", "partner"],
  login_check: {
    cookie_names: ["51job", "guid", "partner"],
    cookie_match: "any",
    logged_out_url_patterns: [/login\.51job\.com/i, /login/i],
    logged_out_selectors: [".login-dialog", ".risk-modal"],
  },
  risk_codes: {
    api_codes: ["405", "412", "429"],
    http_statuses: [405, 412, 429],
    url_patterns: [/punish/i, /waf/i, /captcha/i, /verify/i],
    dom_selectors: [".nc-container", ".slider", ".captcha"],
  },
  pacing: { min_delay_ms: 20_000, max_delay_ms: 40_000, serial_per_account: true, risk_cooldown_minutes: 240, calibrated: false },
  max_pages: 6,
  selectors: { list_ready: ".joblist", card_item: ".joblist-item", detail_body: ".job-detail", next_page: ".pagination" },
  field_map: {
    parse_list: (raw, ctx) => genericBoardList("job51", "前程无忧 51job", raw, `https://jobs.51job.com/${encodeURIComponent(ctx.keyword)}/`),
  },
  verification_status: "pending_verification",
};
