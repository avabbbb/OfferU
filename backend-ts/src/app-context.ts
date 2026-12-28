// Leaf HTTP contract & request helpers for backend-ts.
// Runtime-agnostic (zero node:* imports, zero imports from app.ts or routes/*)
// so every route module, data-bundle, companion adapter, and app.ts depends strictly downward.

import type { Context } from "hono";
import {
  AGENT_ACTOR,
  CoreError,
  USER_ACTOR,
  nowIso,
  todayIso,
  type AgentRunStore,
  type AcquisitionSourceId,
  type BackgroundTask,
  type BackgroundTaskLedger,
  type BackupFiles,
  type BoardActivityItem,
  type BoardSyncResult,
  type ConfigStore,
  type ConsentStore,
  type CoreContext,
  type CoreErrorCode,
  type CoreStore,
  type FileStore,
  type HttpFetch,
  type JobAcquisitionFetcher,
  type JobAcquisitionToolDeps,
  type LlmChoice,
  type LlmClient,
  type MailAccount,
  type MailAccountView,
  type MailClient,
  type MailProvider,
  type ModelCallLimiter,
  type PageRenderer,
  type ReasoningEngine,
  type SearchClient,
  type SpaRenderer,
  type StoredConfig,
  type TaskNotifier,
  type ToolDeps,
} from "@offeru/core";

import type { SyncConflictItem } from "@offeru/sync";

import type { ToolRuntime } from "./tools";
import type { ExtensionStorePort } from "./extension-gate";

/** Shared, runtime-agnostic login-window contract (no companion imports). */
export type BoardLoginSource = "boss" | "zhilian" | "job51" | "liepin";
export type BoardLoginView = {
  source: BoardLoginSource;
  logged_in: boolean | null;
  login_url: string;
  message: string;
};
export type BoardLoginSession = {
  view(): Promise<BoardLoginView>;
  start(): Promise<BoardLoginView>;
  cancel(): Promise<BoardLoginView>;
  logout(): Promise<BoardLoginView>;
};

/** One row of GET /api/acquisition/config (pinned contract shared with Part B-5). */
export type AcquisitionSourceConfigView = {
  id: AcquisitionSourceId;
  label: string;
  enabled: boolean;
  default_enabled: boolean;
  requires_login: boolean;
  ready: boolean;
  note: string;
  verification_status?: string;
  badges: string[];
  consent_required: boolean;
  consent_agreed: boolean;
  manual_resume_required: boolean;
  locked_until: string | null;
  daily_ops: number;
  daily_day: string;
  daily_limit: number;
};

export type AcquisitionPreferencesView = {
  preferred_industries: string[];
  expand_cross_industry: boolean;
};

export type AcquisitionTenantView = {
  source_id: AcquisitionSourceId;
  key: string;
  name: string;
  industry?: string;
  custom: boolean;
  enabled: boolean;
  last_verified_at: string | null;
  slug?: string;
  org?: string;
  siteId?: string;
  site?: string;
  host?: string;
  region?: string;
};

export type ParsedAcquisitionTenant = {
  source_id: AcquisitionSourceId;
  key: string;
  name?: string;
  tenant: Record<string, unknown>;
};

export type AcquisitionConfigView = {
  sources: AcquisitionSourceConfigView[];
  preferences: AcquisitionPreferencesView;
  industries: Array<{ id: string; label: string }>;
  tenants: AcquisitionTenantView[];
  consent: { agreed: boolean };
};

/** Companion-only /api/acquisition/* service (SQLite-backed in routes/companion/acquisition/config-store.ts). */
export interface AcquisitionConfigService {
  view(): Promise<AcquisitionConfigView>;
  setSourceEnabled(id: AcquisitionSourceId, enabled: boolean): Promise<AcquisitionSourceConfigView>;
  setPreferences(preferences: AcquisitionPreferencesView): Promise<AcquisitionPreferencesView>;
  parseUrl(url: string): ParsedAcquisitionTenant | null;
  addTenant(input: Record<string, unknown>): Promise<AcquisitionTenantView>;
  updateTenant(source_id: AcquisitionSourceId, key: string, patch: Record<string, unknown>): Promise<AcquisitionTenantView>;
  deleteTenant(source_id: AcquisitionSourceId, key: string): Promise<void>;
  resumeBoard(id: BoardLoginSource): Promise<{ ok: true; source: AcquisitionSourceConfigView }>;
  /** Live effective switch (env override > persisted toggle > source default). */
  isSourceEnabled?(id: AcquisitionSourceId): boolean;
}

/** Runtime-agnostic result of the companion's consent-gated read-only BOSS activity pull. */
export type BoardActivitySyncActionKind = "login_required" | "verification_required" | "risk_locked";
export interface BoardActivitySyncActionResult {
  source: "boss";
  kind: BoardActivitySyncActionKind;
  message: string;
  login_url?: string;
  locked_until?: string;
  cooldown_minutes?: number;
}
export interface BoardActivitySyncResult {
  ok: boolean;
  source: "boss";
  status: "completed" | "waiting_user_action";
  items: BoardActivityItem[];
  synced?: BoardSyncResult;
  action_required?: BoardActivitySyncActionResult;
  message: string;
}
/** Implemented by the Node companion (routes/companion/board-followup.ts); web/Worker return 501. */
export interface BoardActivitySyncService {
  sync(): Promise<BoardActivitySyncResult>;
}

/** What the companion implements (routes/companion/agent-board.ts). */
export interface AgentBoardService {
  list(): Promise<Record<string, unknown>>;
  add(raw: Record<string, unknown>): Promise<Record<string, unknown>>;
  update(id: string, raw: Record<string, unknown>): Promise<Record<string, unknown>>;
  remove(id: string): Promise<Record<string, unknown>>;
  setHidden(id: string, hidden: boolean): Promise<Record<string, unknown>>;
  connect(id: string, action: string): Promise<Record<string, unknown>>;
  check(id: string): Promise<Record<string, unknown>>;
  launch(id: string): Promise<Record<string, unknown>>;
  /** CLI actor (--actor / OFFERU_ACTOR) → board Agent; records the call. "" when none matches. */
  recordClientCall(client: string): Promise<string>;
  /** BYOA: export active personal Hark Specialties as portable SKILL.md files into connected external Agents. */
  syncSpecialties?(skills: Array<{ slug: string; markdown: string }>): Promise<{ synced_agents: string[]; files_written: string[] }>;
}

/** What the settings page drives; the Node companion implements it with the boss CLI (routes/companion/boss-cli.ts). */
export interface BossLoginService {
  view(): Promise<unknown> | unknown;
  start(): Promise<unknown>;
  cancel(): Promise<unknown>;
  logout(): Promise<unknown>;
}

/** Contract implemented by ConfigRuntime (routes/config.ts) without creating an app -> routes cycle. */
export interface ConfigService {
  readonly store: ConfigStore;
  get(): Promise<StoredConfig>;
  update(patch: Record<string, unknown>): Promise<StoredConfig>;
  replace(config: StoredConfig): Promise<StoredConfig>;
  llm(choice?: LlmChoice): LlmClient | null;
  /**
   * 为什么 llm(choice) 给不出客户端：设置解析失败的具体原因（缺 Base URL、缺模型名、env: 变量没解析、provider 被禁用、
   * 根本没配……）。能给出客户端或设置还没加载时是 null。调用方拿它报真实原因，不再一律说「没配模型」。
   */
  llmError?(choice?: LlmChoice): string | null;
  search(fetchOverride?: HttpFetch): SearchClient | null;
}

/** What a runtime can say about its build (companion: env from the desktop shell + build metadata). */
export interface RuntimeIdentity {
  runtime_instance_id: string | null;
  version: string | null;
  commit: string | null;
  build_timestamp: string | null;
  dirty: boolean | null;
  source_fingerprint: string | null;
  data_root: string | null;
  runtime_type: string;
  build_source: "package" | "source" | "unknown";
}

export interface RuntimeInfo {
  /** App version (desktop: OFFERU_VERSION = the Tauri version). */
  appVersion: string;
  buildMode: string;
  runtimeMode: string;
  identity: () => RuntimeIdentity;
  /** One-time `#/pair/<code>` codes minted by `offeru-ts start`; null = unknown/expired. */
  exchangePairCode?: (code: string) => string | null;
  /** Mint a one-time pair code (lite `start`). */
  mintPairCode?: (ttlMs?: number) => string;
}

export type MailStatusView = {
  connected: boolean;
  account: MailAccountView | null;
  providers: MailProvider[];
};

export type MailCheck = { ok: boolean; error: string | null };
export type MailTestResult = { ok: boolean; imap: MailCheck; smtp: MailCheck };

export interface MailRuntime {
  status(): Promise<MailStatusView>;
  test(input: Record<string, unknown> | null): Promise<MailTestResult>;
  configure(input: Record<string, unknown>): Promise<MailStatusView>;
  disconnect(): Promise<MailStatusView>;
  /** The connected mailbox for the mail tool; null = nothing connected. */
  client(): MailClient | null;
  /** 「导出全部数据」: the saved account, 授权码 included (it goes into the sealed secrets file only). */
  exportAccount?(): MailAccount | null;
  /** Restore an exported account as-is (no server check: the import may run offline). */
  importAccount?(account: MailAccount): void;
}

export type SyncConfigView = {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string; // masked
};

export type SyncStatusView = {
  configured: boolean;
  config: SyncConfigView | null;
  syncing: boolean;
  device: string | null;
  last_sync_at: string | null;
  pending: number | null;
  last_result: unknown;
  last_error: { code: string; message: string; at: string } | null;
  /** Field-level conflicts awaiting explicit user resolution (optional for Wave-2 backward compatibility). */
  unresolved_conflicts?: SyncConflictItem[];
};

/** The stored sync settings, secrets included: only 「导出全部数据」 reads them (into the sealed secrets file). */
export type SyncSettings = {
  endpoint?: string;
  bucket: string;
  region: string;
  prefix?: string;
  pathStyle?: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  passphrase: string;
};

export interface SyncController {
  status(): Promise<SyncStatusView>;
  configure(input: Record<string, unknown>): Promise<SyncStatusView>;
  syncNow(): Promise<{ result: unknown; status: SyncStatusView }>;
  /** 「导出全部数据」: the settings as stored; null = not set up. */
  exportSettings?(): Promise<SyncSettings | null>;
  /** Restore from an export as-is (no bucket check: the import may run offline). The next sync checks the passphrase. */
  importSettings?(settings: Record<string, unknown>): Promise<void>;
  /** Resolve one persisted field-level conflict by adopting local or remote. */
  resolveConflict?(uid: string, choice: "local" | "remote"): Promise<unknown>;
  /** Real OPTIONS preflight CORS diagnosis + copyable R2/AWS templates. */
  diagnoseCors?(input: Record<string, unknown>): Promise<unknown>;
  /** Companion auto-sync: debounced notification after committed local mutations. */
  notifyRecordChange?(): void;
  /** True while a sync run is in flight (loop prevention for auto-sync hooks). */
  isSyncing?(): boolean;
  /** Clear pending debounce timers on server shutdown. */
  stop?(): void;
}

export interface SuperAgentHealth {
  calls: number;
  successes: number;
  failures: number;
  avg_latency_ms: number;
  last_error: string | null;
  last_ok_at: string | null;
  circuit_open: boolean;
}

export interface SuperAgentDescriptor {
  id: "agy" | "claude" | "codex" | "gemini" | "opencode" | "omp" | "pi";
  name: string;
  executable: string | null;
  available: boolean;
  headless_supported: boolean;
  auth_status?: "ready" | "unauthenticated" | "unknown";
  health?: SuperAgentHealth;
}

export interface SuperAgentService {
  listExecutors(): SuperAgentDescriptor[];
  /** Optional cached async auth-liveness probe (G13). Absent = only listExecutors is used. */
  probeExecutors?(): Promise<SuperAgentDescriptor[]>;
  engine(preferredId?: string): ReasoningEngine | null;
}

export interface AutonomySchedulerController {
  readonly ledger: BackgroundTaskLedger;
  isRunning(): boolean;
  start(): void;
  stop(): void;
  recoverOnStartup(): Promise<BackgroundTask[]>;
  notifyRecordChange(reason: string): void;
  tick(options?: { manualTrigger?: boolean; forceReasoning?: boolean }): Promise<{
    processed: BackgroundTask[];
    enqueued: BackgroundTask[];
    skipped_reason?: string;
  }>;
  runTaskById(id: string, options?: { manualTrigger?: boolean }): Promise<BackgroundTask>;
}

/** What /api/health says about the startup recoveries (frontend providers.tsx shows a banner when degraded). */
export type StartupRecovery = {
  status: "ok" | "running" | "degraded";
  checks: Record<string, { status: "ok" | "running" | "failed"; error_id?: string }>;
  failed_checks: string[];
};

/**
 * Runtime-agnostic HTTP app dependencies. Anything runtime-specific (SQLite file,
 * pairing token file, IMAP, Playwright) is injected through AppDeps.
 */
export interface AppDeps {
  store: CoreStore;
  /** Local pairing secret; undefined on runtimes with no pairing (stateless Worker proxy). */
  pairingToken?: () => string;
  /** Local token that lets the browser extension write captured jobs; undefined = companion ingest is 501. */
  ingestToken?: () => string;
  /** node = desktop companion, worker = Cloudflare Worker (stateless), browser = the in-page backend of the web build. */
  runtime: "node" | "worker" | "browser";
  storage: "sqlite" | "none" | "indexeddb";
  /**
   * The user's configured model (BYOK); called per request so a changed key applies at once. Absent/null = no model.
   * `choice` is the Agent composer's per-run pick (service + model); absent = the active service's model.
   */
  llm?: (choice?: LlmChoice) => LlmClient | null;
  /** Web search (Bocha / Tavily / Serper) built from the user's keys; absent/null = not configured. */
  search?: () => SearchClient | null;
  /** Companion-only Shixiseng fetcher; absent on web / Worker (501/unsupported). */
  jobAcquisitionFetcher?: JobAcquisitionFetcher | null;
  /** Companion-only tool adapter for job acquisition (sources/enqueue/status). */
  jobAcquisition?: JobAcquisitionToolDeps | null;
  /** Companion-only persisted acquisition config (/api/acquisition/*). Absent = 501. */
  acquisitionConfig?: AcquisitionConfigService | null;
  /** Outbound fetch for fetch_page / add_job (global fetch on Node and Workers). */
  fetch?: HttpFetch;
  /** Companion only: headless SPA renderer fallback for thin JS-heavy public pages; absent elsewhere. */
  spaRender?: SpaRenderer | null;
  /** Node companion only: local-file tools (read_file, find_files). */
  companion?: ToolRuntime["companion"];
  /** Uploads (<data>/files on the companion); absent on the stateless Worker. */
  files?: FileStore | null;
  /** HTML → PDF/PNG/page count (Playwright on the companion); absent elsewhere (the web page prints with window.print). */
  renderer?: PageRenderer | null;
  /** Shared per-provider model request budget (created by createApp when absent). */
  modelCalls?: ModelCallLimiter;
  /** Companion only: the PDFs exportResumePdf wrote (<data>/exports), so 「导出全部数据」 carries them. Absent elsewhere. */
  exportFiles?: FileStore | null;
  /** Companion only: print a resume doc to <data>/exports/<name>.pdf (export_resume_pdf, draft_email's attachment). */
  exportResumePdf?: ToolDeps["exportResumePdf"];
  /** Bundled school-emblem PNGs by file name: disk on the companion, a static-asset fetch on the web; null = missing. */
  schoolLogos?: ((file: string) => Promise<Uint8Array | null>) | null;
  /** Companion only: BOSS 直聘 QR login via the boss CLI; absent = 501. */
  bossLogin?: (() => Promise<BossLoginService>) | null;
  /** Companion only: visible login windows for boss/zhilian/job51/liepin; absent = 501. */
  boardLogin?: ((source: BoardLoginSource) => Promise<BoardLoginSession>) | null;
  /** Agent composer uploads (companion: <data>/agent_attachments; web: the browser file store). Absent = 501. */
  attachmentFiles?: FileStore | null;
  /** PDF → text for attachments (companion: poppler pdftotext). Absent = PDF uploads answer 501. */
  pdfText?: ((bytes: Uint8Array) => Promise<string>) | null;
  /** Companion only: the Agent board (/api/agent-board). Absent = 501. */
  agentBoard?: AgentBoardService | null;
  /** Named data backups (companion: <data>/backups). Absent = backup list/create/restore answer 501; export/import still work. */
  backups?: BackupFiles | null;
  /** The user's model settings (/api/config); absent = 501. */
  config?: ConfigService | null;
  /** fetch for model endpoints (the web build routes CORS-less providers through the Worker relay); default = fetch. */
  llmFetch?: HttpFetch;
  /** Agent run rows (SQLite on the companion, IndexedDB in the browser); absent = in-memory. */
  agentRuns?: AgentRunStore;
  /** 100-node concurrent Canvas batch runner (wired by createApp unless storage="none"). */
  canvasBatch?: ToolDeps["runCanvasBatch"];
  /** Logged-in platform collection consent (/api/consent; companion: <data>/platform-consent.json, web: IndexedDB). Absent = 501. */
  consent?: ConsentStore | null;
  /** Companion only: outcome of the startup recoveries (interrupted Agent runs, background tasks); /api/health reports it. */
  startupRecovery?: StartupRecovery | null;
  /** Build / instance identity and lite pairing (companion). Absent = web identity, /api/ui/pair 403. */
  runtimeInfo?: RuntimeInfo | null;
  /** Desktop shell's UI approval token (OFFERU_APPROVAL_TOKEN): accepted like the pairing token for Agent-board launch. */
  approvalToken?: (() => string) | null;
  /** S3/R2 sync (companion: config + state next to the SQLite file). Absent = /api/sync answers 501. */
  sync?: SyncController;
  /** Companion only: the user's mailbox over IMAP / SMTP (account in <data>/offeru-mail.json). Absent = /api/mail answers 501, the mail tool unsupported. */
  mail?: MailRuntime | null;
  /** Companion only: authenticated local Super Agents (agy / claude / codex / omp / opencode) inherited for headless reasoning. */
  superAgent?: SuperAgentService | null;
  /** Companion only: Always-on background autonomous scheduler (timers + event triggers + crash recovery). */
  autonomyScheduler?: AutonomySchedulerController | null;
  /** Companion only: durable terminal-notification engine for background tasks. */
  taskNotifier?: TaskNotifier | null;
  /** Companion only: SQLite persistence for extension approvals, SmartFill cache, feedback, and submission receipts. */
  extensionStore?: ExtensionStorePort | null;
  /** Companion only: consent/risk-gated read-only BOSS in-site activity pull; absent = 501. */
  boardActivitySync?: BoardActivitySyncService | null;
}

export type AppEnv = { Variables: { deps: AppDeps; actor: string; actorExplicit: boolean } };

export const STATUS_OF: Record<CoreErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  conflict: 409,
  forbidden: 403,
  unsupported: 501,
  not_configured: 501,
  upstream: 502,
};

const MAX_BODY = 8 * 1024 * 1024;

export class BodyTooLarge extends Error {
  constructor() {
    super("请求体超过 8 MB");
  }
}

/** Parse a JSON body with a size cap; throws CoreError-shaped errors via onError. */
export async function jsonBody(c: Context): Promise<unknown> {
  const length = Number(c.req.header("content-length") || 0);
  if (length > MAX_BODY) throw new BodyTooLarge();
  const text = await c.req.text();
  if (text.length > MAX_BODY) throw new BodyTooLarge();
  return text ? JSON.parse(text) : {};
}

/** Build a CoreContext using the request's decoded actor (defaults to USER_ACTOR). */
export function requestContext(c: Context<AppEnv>, defaultActor: string = USER_ACTOR): CoreContext {
  const actor = c.get("actorExplicit") ? c.get("actor") : defaultActor;
  return { actor: actor || defaultActor, now: nowIso(), today: todayIso() };
}

/** Build a CoreContext attributed to the built-in Agent unless caller explicitly sent x-offeru-actor. */
export function agentContext(c: Context<AppEnv>): CoreContext {
  return requestContext(c, AGENT_ACTOR);
}

/** Guard endpoints restricted to direct user action (never Agent/CLI). */
export function requireUserActor(c: Context<AppEnv>, message = "这个操作只能由用户本人发起"): void {
  if (c.get("actor") !== USER_ACTOR) throw new CoreError(message, "forbidden");
}
