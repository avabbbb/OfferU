// What a browser extension holding the local ingest token may write (PR #243/#244, decided 2026-12-07):
//   allow   — import jobs, and the new deadline event hung under a job it just saved;
//   confirm — record writes the user approves in their own OfferU window first (HITL);
//   deny    — everything else: anything that spends money (model config, API keys, model calls),
//             sends things out (mail), or overwrites data wholesale (import / restore). Unknown routes deny.
import { buildApprovalPreview, checkApprovalFreshness, type CoreStore, type SmartFillAiMapping } from "@offeru/core";

export type ExtensionWriteTier = "allow" | "confirm" | "deny";

/** Auxiliary non-record POST routes the paired extension may call directly with its ingest token. */
export const EXTENSION_ALLOW_PATHS = new Set<string>([
  "/api/companion/ingest/jobs",
  "/api/companion/submit/receipt",
  "/api/boards/sync-status",
  "/api/profile/smart-fill/ping",
  "/api/profile/smart-fill/map",
  "/api/profile/smart-fill/option-match",
  "/api/profile/smart-fill/field-map",
  "/api/profile/smart-fill/module-count",
  "/api/profile/smart-fill/cache/get",
  "/api/profile/smart-fill/cache/set",
  "/api/profile/smart-fill/runs/log",
  "/api/feedback",
]);

/** Tools (POST /api/tools/:name) an extension may ask for, once the user approves. None calls a model. */
export const CONFIRM_TOOLS = ["save", "delete", "run_job_acquisition", "control_acquisition_task"] as const;
const CONFIRM_TOOL_SET = new Set<string>(CONFIRM_TOOLS);
const BOARD_LOGIN = /^\/api\/companion\/board-login\/(boss|zhilian|job51|liepin)\/(start|cancel|logout)$/;
const BOSS_LOGIN = /^\/api\/applications\/boss-login\/(start|cancel|logout)$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function classifyExtensionWrite(method: string, path: string, body: () => Promise<unknown>): Promise<ExtensionWriteTier> {
  if (method !== "POST") return "deny";
  if (EXTENSION_ALLOW_PATHS.has(path)) return "allow";
  if (BOARD_LOGIN.test(path) || BOSS_LOGIN.test(path)) return "confirm";
  const tool = /^\/api\/tools\/([a-z_]+)$/.exec(path)?.[1];
  if (!tool || !CONFIRM_TOOL_SET.has(tool)) return "deny";
  let parsed: unknown;
  try { parsed = await body(); } catch { return "deny"; }
  if (!isObject(parsed)) return "deny";
  if (tool === "save") {
    const data = isObject(parsed.data) ? parsed.data : null;
    if (parsed.type === "event" && parsed.id === undefined && data?.kind === "deadline") return "allow";
  }
  return "confirm";
}

/** Back-compat: true only for writes the token makes without asking. */
export async function ingestTokenAllows(method: string, path: string, body: () => Promise<unknown>): Promise<boolean> {
  return (await classifyExtensionWrite(method, path, body)) === "allow";
}

export const APPROVAL_TTL_MS = 24 * 60 * 60_000;
export const EXPIRED_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const MAX_PENDING = 20;

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "stale" | "failed";

export interface ExtensionApproval {
  id: string;
  method: string;
  path: string;
  body: string;
  created_at: string;
  expires_at: string;
  status: ApprovalStatus;
  action_label: string;
  preview_lines: string[];
  record_updated_at: string | null;
  http_status?: number;
  error?: string;
}

export type ApprovalView = Omit<ExtensionApproval, "body">;

// No node:* here: app.ts also runs in the browser (local-web). Web Crypto is global in Node 19+ and browsers.
function newId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const BOARD_LABEL: Record<string, string> = { boss: "BOSS 直聘", zhilian: "智联招聘", job51: "前程无忧", liepin: "猎聘" };
const LOGIN_ACTION: Record<string, string> = { start: "打开登录窗口", cancel: "关闭登录窗口", logout: "退出登录" };

function toolOf(path: string): string | null {
  return /^\/api\/tools\/([a-z_]+)$/.exec(path)?.[1] ?? null;
}

export type Replay = (method: string, path: string, body: string) => Promise<{ status: number; body: unknown }>;

export interface SmartFillCacheRow {
  cacheKey: string;
  adapterId: string;
  modelSignature: string;
  mappings: SmartFillAiMapping[];
  channel: "plugin-direct" | "backend" | "none";
  fallbackUsed: boolean;
  runId?: string;
  expiresAt: number;
}

export interface SubmissionReceiptRow {
  idempotency_key: string;
  job_id: number;
  applied_resume_id: number | null;
  source_url: string;
  company: string;
  role: string;
  application_id: string;
  occurred_at: number;
  change_id: number | null;
  created_at: string;
}

export interface ExtensionApprovalPersistence {
  loadAllApprovals(): ExtensionApproval[];
  saveApproval(item: ExtensionApproval, updatedAtMs?: number): void;
  deleteApproval(id: string): void;
}

export interface ExtensionStorePort extends ExtensionApprovalPersistence {
  getCache(cacheKey: string, adapterId: string, modelSignature: string, nowMs: number): SmartFillCacheRow | null;
  setCache(entry: SmartFillCacheRow, nowMs: number): void;
  insertFeedback(id: string, content: string, contact: string, createdAt: string): void;
  getReceipt(idempotencyKey: string): SubmissionReceiptRow | null;
  insertReceipt(row: SubmissionReceiptRow): boolean;
  updateReceiptResult?(idempotencyKey: string, changeId: number | null, appliedResumeId: number | null): void;
  deleteReceipt?(idempotencyKey: string): void;
  countCacheRows?(): number;
}

const VALID_APPROVAL_STATUSES = new Set<ApprovalStatus>(["pending", "approved", "rejected", "expired", "stale", "failed"]);

/**
 * Pending extension writes waiting for the user. When a persistence port is supplied (SQLite on
 * the companion), queued approvals survive restarts; otherwise they stay in memory only. Each one
 * is single-use, expires, and replays exactly the bytes the extension sent (the extension cannot
 * touch a queued item: no route edits one, and the token gate refuses approve / reject).
 */
export class ExtensionApprovals {
  private readonly items = new Map<string, ExtensionApproval>();

  constructor(
    private readonly store: CoreStore | null | undefined,
    private readonly now: () => number = Date.now,
    private readonly persistence: ExtensionApprovalPersistence | null | undefined = null,
  ) {
    if (this.persistence) {
      for (const item of this.persistence.loadAllApprovals()) {
        const expires = Date.parse(item.expires_at);
        if (!VALID_APPROVAL_STATUSES.has(item.status) || !Number.isFinite(expires)) {
          this.persistence.deleteApproval(item.id);
          continue;
        }
        this.items.set(item.id, item);
      }
      this.sweep();
    }
  }

  private sweep(): void {
    const t = this.now();
    for (const item of this.items.values()) {
      if (item.status === "pending" && Date.parse(item.expires_at) <= t) {
        item.status = "expired";
        this.persistence?.saveApproval(item, t);
      }
    }
    // Keep finished ones for a while so the extension can read the outcome or retry, then forget them.
    for (const [id, item] of this.items) {
      if (item.status !== "pending" && Date.parse(item.expires_at) + EXPIRED_RETENTION_MS <= t) {
        this.items.delete(id);
        this.persistence?.deleteApproval(id);
      }
    }
  }

  pendingCount(): number {
    this.sweep();
    return [...this.items.values()].filter((i) => i.status === "pending").length;
  }

  async create(method: string, path: string, body: string): Promise<ApprovalView | null> {
    if (this.pendingCount() >= MAX_PENDING) return null;
    const created = this.now();
    let action_label = "浏览器插件请求写入";
    let preview_lines: string[] = [];
    let record_updated_at: string | null = null;
    const tool = toolOf(path);
    const login = BOARD_LOGIN.exec(path) ?? BOSS_LOGIN.exec(path);
    if (login) {
      const [site, action] = login.length === 3 ? [login[1], login[2]] : ["boss", login[1]];
      action_label = `${BOARD_LABEL[site] ?? site}：${LOGIN_ACTION[action] ?? action}`;
    } else if (tool) {
      let args: Record<string, unknown> = {};
      try { const parsed = JSON.parse(body); if (isObject(parsed)) args = parsed; } catch { /* classified as object already */ }
      if (this.store) {
        const preview = await buildApprovalPreview(this.store, tool, args);
        action_label = preview.action_label;
        preview_lines = preview.preview_lines;
        record_updated_at = preview.record_updated_at;
      } else {
        action_label = `调用工具 ${tool}`;
      }
    }
    const item: ExtensionApproval = {
      id: newId(),
      method, path, body,
      created_at: new Date(created).toISOString(),
      expires_at: new Date(created + APPROVAL_TTL_MS).toISOString(),
      status: "pending",
      action_label: `浏览器插件想要：${action_label}`,
      preview_lines,
      record_updated_at,
    };
    this.items.set(item.id, item);
    this.persistence?.saveApproval(item, created);
    return view(item);
  }

  get(id: string): ApprovalView | null {
    this.sweep();
    const item = this.items.get(id);
    return item ? view(item) : null;
  }

  list(): ApprovalView[] {
    this.sweep();
    return [...this.items.values()].filter((i) => i.status === "pending").map(view);
  }

  /** Expired/failed requests kept for the user to retry or dismiss (never pending ones). */
  listExpired(): ApprovalView[] {
    this.sweep();
    return [...this.items.values()].filter((i) => i.status === "expired" || i.status === "failed").map(view);
  }

  reject(id: string): ApprovalView | null {
    this.sweep();
    const item = this.items.get(id);
    if (!item) return null;
    if (item.status === "pending") {
      item.status = "rejected";
      this.persistence?.saveApproval(item, this.now());
    }
    return view(item);
  }

  /** Re-queue a previously expired/failed request. Keeps record_updated_at so stale edits still fail freshness. */
  retry(id: string): { item: ApprovalView; retried: boolean; full?: boolean } | null {
    this.sweep();
    const item = this.items.get(id);
    if (!item) return null;
    if (item.status !== "expired" && item.status !== "failed") return { item: view(item), retried: false };
    if (this.pendingCount() >= MAX_PENDING) return { item: view(item), retried: false, full: true };
    item.status = "pending";
    item.expires_at = new Date(this.now() + APPROVAL_TTL_MS).toISOString();
    delete item.error;
    delete item.http_status;
    this.persistence?.saveApproval(item, this.now());
    return { item: view(item), retried: true };
  }

  /** Dismiss an expired/failed request; pending/approved/rejected/stale items cannot be deleted this way. */
  dismiss(id: string): { item: ApprovalView; removed: boolean } | null {
    this.sweep();
    const item = this.items.get(id);
    if (!item) return null;
    if (item.status !== "expired" && item.status !== "failed") return { item: view(item), removed: false };
    this.items.delete(id);
    this.persistence?.deleteApproval(id);
    return { item: view(item), removed: true };
  }

  /** Runs the exact request once. Anything but a live pending item is a no-op that reports its status. */
  async approve(id: string, replay: Replay): Promise<{ item: ApprovalView; ran: boolean; result?: unknown } | null> {
    this.sweep();
    const item = this.items.get(id);
    if (!item) return null;
    if (item.status !== "pending") return { item: view(item), ran: false };
    item.status = "approved"; // claim first: a second approve racing this one sees a non-pending item
    this.persistence?.saveApproval(item, this.now()); // persist claim before any await so a crash cannot replay
    try {
      const tool = toolOf(item.path);
      if (tool && this.store) {
        let args: Record<string, unknown> = {};
        try { const parsed = JSON.parse(item.body); if (isObject(parsed)) args = parsed; } catch { /* ignore */ }
        const fresh = await checkApprovalFreshness(this.store, tool, args, item.record_updated_at);
        if (!fresh.fresh) {
          item.status = "stale";
          item.error = fresh.reason;
          this.persistence?.saveApproval(item, this.now());
          return { item: view(item), ran: false };
        }
      }
      const res = await replay(item.method, item.path, item.body);
      item.http_status = res.status;
      if (res.status >= 400) {
        item.status = "failed";
        const detail = isObject(res.body) && typeof res.body.detail === "string" ? res.body.detail : `HTTP ${res.status}`;
        item.error = detail;
      }
      this.persistence?.saveApproval(item, this.now());
      return { item: view(item), ran: true, result: res.body };
    } catch (error) {
      item.status = "failed";
      item.error = error instanceof Error ? error.message : String(error);
      this.persistence?.saveApproval(item, this.now());
      return { item: view(item), ran: false };
    }
  }
}

function view(item: ExtensionApproval): ApprovalView {
  const { body: _body, ...rest } = item;
  return { ...rest, preview_lines: [...rest.preview_lines] };
}
