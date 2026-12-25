// Declarative profile for a login-state job board. The sidecar and adapter are
// site-agnostic; each board only supplies URLs, pacing, cookies, risk signals
// and a parser.

import type { HireCategory, RawJob } from "@offeru/core";

export type BoardSourceId = "boss" | "zhilian" | "job51" | "liepin";

export interface BoardPacingPolicy {
  min_delay_ms: number;
  max_delay_ms: number;
  detail_delay_range_ms?: [number, number];
  serial_per_account: boolean;
  risk_cooldown_minutes: number;
  calibrated: boolean;
}

export interface BoardRiskSignalSpec {
  api_codes: readonly string[];
  http_statuses: readonly number[];
  url_patterns: readonly RegExp[];
  dom_selectors: readonly string[];
  text_patterns?: readonly RegExp[];
  detect_in_payload?: (payload: unknown) => { hit: boolean; code?: string; kind?: "verification_required" | "risk_locked" | "login_required" };
}

export interface BoardLoginCheckSpec {
  cookie_names: readonly string[];
  cookie_match: "all" | "any";
  logged_out_url_patterns: readonly RegExp[];
  logged_out_selectors: readonly string[];
  detect_logged_out_payload?: (payload: unknown) => boolean;
}

export interface BoardSelectorsSpec {
  list_ready: string;
  card_item?: string;
  detail_body?: string;
  next_page?: string;
}

/** Daily/per-run operation budgets and active hours for a login-state board. */
export const BOARD_DAILY_OP_LIMIT = 120;
export const BOARD_PER_RUN_OP_LIMIT = 16;
export const BOARD_ACTIVE_HOURS: readonly [number, number] = [8, 22];
/** Temporary failure backoff ladder in minutes: 1st -> 15m, 2nd -> 30m, >=3rd -> 2h. */
export const BOARD_FAILURE_BACKOFF_MINUTES: readonly number[] = [15, 30, 120];

export interface BoardTrafficSpec {
  daily_limit?: number;
  per_run_limit?: number;
  active_hours?: [number, number];
}

export interface BoardSiteProfile {
  source_id: BoardSourceId;
  label: string;
  enable_env_key: string;
  profile_dir: BoardSourceId;
  search_url: (params: { keyword: string; location: string; page: number; hire_type: HireCategory }) => string;
  list_mode: "xhr_json" | "ssr_state" | "dom";
  list_url_pattern: RegExp;
  detail_url_pattern: RegExp;
  detail_mode: "none" | "xhr_json" | "page_dom";
  login_url: string;
  cookie_names: readonly string[];
  login_check: BoardLoginCheckSpec;
  risk_codes: BoardRiskSignalSpec;
  pacing: BoardPacingPolicy;
  max_pages: number;
  selectors: BoardSelectorsSpec;
  /** City names with a verified code in `search_url`; anything else warns and falls back to national search. */
  known_cities?: readonly string[];
  /** Optional traffic overrides; defaults are 120 ops/day, 16 ops/run, 08:00–22:00. */
  traffic?: BoardTrafficSpec;
  field_map: {
    parse_list: (raw: unknown, ctx: { pageUrl: string; keyword: string }) => { items: RawJob[]; has_more: boolean };
    /** SSR / rendered HTML fallback for boards whose first page is not an XHR. */
    parse_html?: (html: string, ctx: { pageUrl: string; keyword: string }) => { items: RawJob[]; has_more: boolean };
    parse_detail?: (raw: unknown, item: RawJob) => Partial<RawJob>;
    parse_detail_html?: (html: string, item: RawJob) => Partial<RawJob>;
  };
  verification_status: "verified" | "partial_verified" | "pending_verification";
}
