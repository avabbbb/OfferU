// Multi-source job acquisition contracts (pure core). Adapters live in the
// companion; the core only knows each source's declared capabilities, the
// normalized job shape, and how a run/action is reported back to the Agent.

import type { Json } from "../../types";

export type AcquisitionSourceId =
  | "shixiseng"
  | "beisen"
  | "feishu"
  | "moka"
  | "ats_greenhouse"
  | "ats_lever"
  | "ats_ashby"
  | "ats_workable"
  | "ats_smartrecruiters"
  | "ats_workday"
  | "boss"
  | "zhilian"
  | "job51"
  | "liepin";

export const ACQUISITION_SOURCE_IDS: readonly AcquisitionSourceId[] = [
  "shixiseng",
  "beisen",
  "feishu",
  "moka",
  "ats_greenhouse",
  "ats_lever",
  "ats_ashby",
  "ats_workable",
  "ats_smartrecruiters",
  "ats_workday",
  "boss",
  "zhilian",
  "job51",
  "liepin",
];

/** How a source is reached. `cli` sources may fall back to `browser`. */
export type SessionKind = "http" | "browser" | "cli";

export type HireCategory = "intern" | "campus" | "experienced" | "any";

export interface SourceCapabilities {
  /** Job families this source is useful for. */
  hires: readonly HireCategory[];
  /** Geographic coverage of the source itself, not the requested city. */
  coverage: "city" | "national" | "global";
  supports_keywords: boolean;
  supports_pagination: boolean;
  /** Hard per-run page ceiling chosen by the source, never above the site policy. */
  max_pages: number;
  /** Adapter-side politeness baseline; board sources override with their profile. */
  requests_per_minute: number;
}

export interface SourceDefinition {
  id: AcquisitionSourceId;
  label: string;
  session_kind: SessionKind;
  default_enabled: boolean;
  requires_login: boolean;
  capabilities: SourceCapabilities;
  /** Human-readable, short; safe to show in the Agent panel. */
  note: string;
}

/** Runtime view returned by the registry/tool status. */
export interface AcquisitionSource extends SourceDefinition {
  /** Enabled by the user/runtime switch right now. */
  enabled: boolean;
  /** An adapter is registered and usable in this runtime. */
  ready: boolean;
}

export interface AcquisitionInput {
  source_ids: AcquisitionSourceId[];
  keywords: string[];
  location: string;
  max_results: number;
  hire_type: HireCategory;
  /** Login-gated sources are only auto-added by the router when true. */
  include_login_sources: boolean;
  /** Backward-compatible alias for include_login_sources. */
  include_boss: boolean;
}

export interface RawJob {
  source: AcquisitionSourceId;
  /** Stable id inside the source. Used before URL/canonical matching. */
  source_job_id?: string;
  title: string;
  company: string;
  location?: string;
  url: string;
  jd?: string;
  salary?: string;
  apply_url?: string;
  posted_at?: string;
  /** 源站给的是发布日（published）还是最近刷新日（refreshed，如实习僧）。 */
  posted_at_kind?: "published" | "refreshed";
  employment_type?: string;
  hire_type?: HireCategory;
  tags?: string[];
  /** Adapter detected an anonymized headhunter company name. */
  company_is_anonymous?: boolean;
  /** Raw salary text from a list/detail surface (may be obfuscated on login boards). */
  salary_raw?: string;
  /** True when the salary text contained obfuscated glyphs; never claim OCR cleanup. */
  salary_obfuscated?: boolean;
  address?: string;
  /** Job is closed and must not be persisted. */
  closed?: boolean;
  /** Source can only provide list summaries (no verified detail fetch yet). */
  list_summary_only?: boolean;
}

export interface NormalizedJob {
  title: string;
  company: string;
  city: string;
  url: string;
  jd: string;
  source: AcquisitionSourceId;
  source_job_id: string;
  canonical_key: string;
  first_seen_at: string;
  last_seen_at: string;
  status: "saved";
  tags: string[];
  salary?: string;
  apply_url?: string;
  posted_at?: string;
  posted_at_kind?: "published" | "refreshed";
  employment_type?: string;
  also_seen_on?: number[];
  [key: string]: unknown;
}

export type UserActionKind =
  | "consent_required"
  | "source_enable_required"
  | "login_required"
  | "verification_required"
  | "risk_locked";

export interface ActionRequired {
  source: AcquisitionSourceId;
  kind: UserActionKind;
  message: string;
  /** Where the user can finish login/verification. */
  login_url?: string;
  /** ISO instant for a risk cooldown; absent for consent/enable/login. */
  locked_until?: string;
  /** Cooldown the source asked the service to persist when this action is returned. */
  cooldown_minutes?: number;
}

export interface ActionRequiredOptions {
  source: AcquisitionSourceId;
  kind: UserActionKind;
  message: string;
  login_url?: string;
  locked_until?: string;
  cooldown_minutes?: number;
}

export function actionRequired(options: ActionRequiredOptions): ActionRequired {
  return { ...options };
}

export type AdapterRunStatus = "completed" | "partial" | "failed" | "waiting_user_action";

export interface AdapterFetchInput {
  keywords: string[];
  location: string;
  max_results: number;
  hire_type: HireCategory;
  /** Opaque cursor persisted across runs by the service. */
  cursor?: string | null;
  signal?: AbortSignal;
}

export interface AdapterFetchResult {
  items: RawJob[];
  status: AdapterRunStatus;
  /** One or many pending user actions; the service always exposes an array. */
  action_required?: ActionRequired | ActionRequired[];
  warnings?: string[];
  error?: string;
  /** Cursor to persist for the next run; null clears it. */
  cursor?: string | null;
  has_more?: boolean;
}

export interface JobSourceAdapter {
  readonly id: AcquisitionSourceId;
  readonly label: string;
  readonly capabilities: SourceCapabilities;
  /** Cheap runtime check (binary present, consent gate, etc.). */
  ready?(): boolean | Promise<boolean>;
  fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult>;
}

export interface TenantHealth {
  key: string;
  failures: number;
  cooldown_until: string | null;
  last_error: string;
  updated_at: string;
}

export interface TenantHealthStore {
  get(key: string): Promise<TenantHealth | null>;
  put(health: TenantHealth): Promise<void>;
}

export interface BoardTraffic {
  source: AcquisitionSourceId;
  daily_day: string;
  daily_ops: number;
  manual_resume_required: boolean;
  updated_at: string;
}

export interface BoardTrafficStore {
  get(source: AcquisitionSourceId): Promise<BoardTraffic | null>;
  put(record: BoardTraffic): Promise<void>;
}

export interface AcquisitionRunContext {
  actor: string;
  now: string;
  today: string;
  /** Per-run cancellation; adapters should stop between pages. */
  signal?: AbortSignal;
  /** URL/source-local keys already stored, for pre-detail dedupe. */
  known_keys?: ReadonlySet<string>;
  /** Epoch ms after which adapters should stop and return `partial`. */
  deadline_at?: number;
  tenant_health?: TenantHealthStore;
  board_traffic?: BoardTrafficStore;
  /** Read-only snapshot of the source's persisted state before this run. */
  source_state?: AcquisitionState | null;
}

export interface SourceRunSummary {
  source: AcquisitionSourceId;
  label: string;
  status: AdapterRunStatus | "skipped";
  total_fetched: number;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  warnings: string[];
  error: string;
  actions_required: ActionRequired[];
  cursor?: string | null;
  skipped_missing_jd?: number;
  skipped_closed?: number;
}

/** Compatibility alias: v1 called this AcquisitionSourceResult. */
export type AcquisitionSourceResult = SourceRunSummary;

export type AcquisitionOutcome = "completed" | "partial" | "failed" | "waiting_user_action";

export type JobAcquisitionResult = Json & {
  outcome_status: AcquisitionOutcome;
  total_fetched: number;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  batch_tag: string;
  warnings: string[];
  error: string;
  source_results: SourceRunSummary[];
  actions_required: ActionRequired[];
  skipped_missing_jd?: number;
  skipped_closed?: number;
};

export interface AcquisitionState {
  source: AcquisitionSourceId;
  consecutive_failures: number;
  risk_locked_until: string | null;
  cursor: string | null;
  last_error: string;
  last_attempt_at: string | null;
  last_success_at: string | null;
  updated_at: string;
}

export interface AcquisitionStateStore {
  get(source: AcquisitionSourceId): Promise<AcquisitionState | null>;
  put(state: AcquisitionState): Promise<void>;
  list(): Promise<AcquisitionState[]>;
  delete(source: AcquisitionSourceId): Promise<void>;
  getTenantHealth?(key: string): Promise<TenantHealth | null>;
  putTenantHealth?(health: TenantHealth): Promise<void>;
  getBoardTraffic?(source: AcquisitionSourceId): Promise<BoardTraffic | null>;
  putBoardTraffic?(record: BoardTraffic): Promise<void>;
}
