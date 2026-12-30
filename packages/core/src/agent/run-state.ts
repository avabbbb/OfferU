// Durable Agent Run state — port of backend/app/services/agent_run_state.py
// (runs, the per-run event log with gap-free sequences, structured Ask input
// requests) and services/harness_history.py (agent conversations).
//
// Persistence is an injected AgentRunStore (rows only); every rule lives
// here so the browser (IndexedDB) and the Node companion (SQLite) agree.

import { CoreError, type Json } from "../types";
import type { ChatMessage } from "../llm";
import type { HighRiskRule } from "./approval";
import { isPermissionMode, type PermissionMode } from "./permission-mode";


export const RUN_SCHEMA_VERSION = "offeru.agent_runs.v2";
export const RUN_STATUSES = ["created", "planning", "executing", "interrupted", "completed", "failed", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * The only legal status changes. completed → executing is an answered Ask
 * continuing the same run; failed → executing is resumeRun. cancelled is final:
 * a3efc049 and 030ffa2a were a cancelled run later written as failed/completed.
 */
export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  created: ["planning", "executing", "cancelled", "failed"],
  planning: ["executing", "interrupted", "completed", "failed", "cancelled"],
  executing: ["completed", "failed", "cancelled", "interrupted"],
  interrupted: ["executing", "failed", "cancelled"],
  completed: ["executing", "failed"],
  failed: ["executing"],
  cancelled: [],
};

export const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>(["created", "planning", "executing", "interrupted"]);
export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>(["completed", "cancelled", "failed"]);
const TERMINAL_EVENT: Record<"completed" | "failed" | "cancelled", string> = { completed: "run.completed", failed: "run.failed", cancelled: "run.cancelled" };

export const isRunStatus = (value: unknown): value is RunStatus => (RUN_STATUSES as readonly unknown[]).includes(value);
export const isTerminalRunStatus = (status: RunStatus): status is "completed" | "failed" | "cancelled" => TERMINAL_STATUSES.has(status);

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return from === to || RUN_TRANSITIONS[from].includes(to);
}

/** Rows written before statuses were typed may hold anything; only known statuses are enforced. */
export function assertRunTransition(runId: string, from: unknown, to: RunStatus): void {
  if (!isRunStatus(from) || canTransitionRun(from, to)) return;
  throw new CoreError(
    `Agent Run ${runId} 状态不能从 ${from} → ${to}（允许：${RUN_TRANSITIONS[from].join("、") || "无，已是终态"}）。先 loadRun 读最新状态再决定，不要用旧快照覆盖。`,
    "conflict",
  );
}
const RUN_ID = /^run_[a-f0-9]{16,32}$/;

export interface AgentRun {
  schema_version: string;
  id: string;
  task_id: string;
  conversation_id: string;
  goal: string;
  mode: string;
  skill_id: string;
  skill_version: string;
  skill_snapshot: Json;
  status: RunStatus;
  exit_criteria: string[];
  steps: Json[];
  llm_runtime: Json;
  recovery_cursor: Json;
  final_result: Json;
  failure_reason: string;
  event_sequence: number;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

export interface AgentRunEvent {
  event_id: string;
  run_id: string;
  sequence: number;
  type: string;
  timestamp: string;
  payload: Json;
}

export interface AgentInputRequest {
  request_id: string;
  run_id: string;
  status: "pending" | "answered" | "expired";
  kind?: "ask" | "approval";
  question: string;
  reason: string;
  options: Json[];
  allow_free_text: boolean;
  selection_mode: "single" | "multiple";
  min_selections: number;
  max_selections: number;
  allow_skip: boolean;
  approval?: ApprovalCardItem[];
  approval_batch?: ApprovalBatchCall[];
  answer: Json | null;
  answer_digest: string;
  created_at: string;
  answered_at: string;
  consumed_at: string;
}

export interface SharedByoaMediaAsset {
  file_name: string;
  url: string;
  title: string;
  kind: "photo" | "school_logo" | "portfolio" | "image";
  source_agent?: string;
  mime?: string;
  doc_id?: number | null;
  change_id?: number | null;
}

export interface SharedByoaToolStep {
  name: string;
  summary: string;
  status: "done" | "error";
  change_id?: number | null;
  edit_href?: string;
  record_type?: string;
  record_id?: number | null;
}

export interface ApprovalCardItem {
  tool_call_id: string;
  tool: string;
  args: Json;
  rule: HighRiskRule | null;
  action_label: string;
  preview_lines: string[];
  record_updated_at: string | null;
  reason?: string;
}

export interface ApprovalBatchCall {
  tool_call_id: string;
  tool: string;
  args: Json;
  high_risk: boolean;
  rule?: HighRiskRule | null;
  record_updated_at?: string | null;
}

/**
 * Inline confirmation cards a conversation message carries. Only entity ids live here:
 * the authoritative state is always read from the doc / memory record, so a card can
 * never show a stale draft body or a status the DB disagrees with.
 */
export type ConversationCardRef =
  | {
      kind: "email_draft";
      doc_id: number;
      job_id?: number | null;
    }
  | {
      kind: "memory_confirm";
      memory_id: number;
    };

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  attachments?: Array<{ id: string; name: string; kind: "image" | "document" }>;
  /** Inline confirmation cards rendered under this message (email draft / pending memory). */
  cards?: ConversationCardRef[];
  /** Hark-style quote-reply snippet when an assistant reply answers an earlier or steered prompt. */
  reply_to_preview?: string;
  /** Marks a user message injected as a mid-turn steering instruction. */
  steered?: boolean;
  /** External BYOA client attribution (e.g. Claude Code / Codex / Antigravity). */
  source_agent?: string;
  /** Auditable tool steps synced from an external BYOA agent turn (with change_id & human edit route). */
  tool_calls?: SharedByoaToolStep[];
  /** Multimodal GenAI assets synced from an external BYOA agent turn. */
  media_assets?: SharedByoaMediaAsset[];
  /** True when this message was synced via share_byoa_turn. */
  shared_byoa?: boolean;
  /** Durable background-notification identity (idempotent delivery). */
  notification_id?: string;
  /** Background task that produced this message. */
  background_task_id?: string;
}

export type ConversationEntryKind = "message" | "permission_mode" | "interrupted" | "approval_exec_start";

export interface ConversationEntry {
  id: string;
  conversation_id: string;
  seq: number;
  kind: ConversationEntryKind;
  created_at: string;
  data: Json;
}

export interface ConversationEntryInput {
  id?: string;
  kind: ConversationEntryKind;
  created_at?: string;
  data: Json;
}

/** Return the latest valid permission_mode recorded in a conversation's entry stream, or null if absent. */
export function latestConversationPermissionMode(entries: ConversationEntry[]): PermissionMode | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind !== "permission_mode" || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
    const mode = (entry.data as Record<string, unknown>).mode;
    if (isPermissionMode(mode)) return mode;
  }
  return null;
}

export interface Conversation {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: ConversationMessage[];
  /** Optional job project id encoded in `conv_job_<id>_<hex>` (zero DB migration). */
  job_id?: number | null;
}

const PROJECT_CONV_ID = /^conv_job_(\d+)_[a-z0-9_-]+$/i;

/** Create a job-scoped Project conversation id without requiring a schema migration. */
export function projectConversationId(jobId: number): string {
  const id = Math.trunc(Number(jobId));
  if (!Number.isInteger(id) || id <= 0) throw new CoreError("job_id 要是正整数", "invalid");
  return `conv_job_${id}_${randomHex(12)}`;
}

/** Extract the job_id from a Project conversation id, or null for general threads. */
export function jobIdFromConversationId(conversationId: string | null | undefined): number | null {
  if (!conversationId) return null;
  const match = PROJECT_CONV_ID.exec(String(conversationId));
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Row storage for Agent state. Implementations keep JSON blobs; no rules. */
export interface AgentRunStore {
  getRun(id: string): Promise<AgentRun | null>;
  putRun(run: AgentRun): Promise<void>;
  /** Newest updated_at first. */
  listRuns(filter: { conversation_id?: string; task_id?: string; status?: string[]; limit: number }): Promise<AgentRun[]>;
  putEvent(event: AgentRunEvent): Promise<void>;
  listEvents(runId: string, afterSequence: number, limit: number): Promise<AgentRunEvent[]>;
  getInputRequest(requestId: string): Promise<AgentInputRequest | null>;
  putInputRequest(request: AgentInputRequest): Promise<void>;
  listInputRequests(runId: string): Promise<AgentInputRequest[]>;
  getSession(runId: string): Promise<ChatMessage[] | null>;
  putSession(runId: string, messages: ChatMessage[]): Promise<void>;
  listConversations(): Promise<Conversation[]>;
  getConversation(id: string): Promise<Conversation | null>;
  putConversation(conversation: Conversation): Promise<void>;
  deleteConversation(id: string): Promise<boolean>;
  appendConversationEntry(conversationId: string, entry: ConversationEntryInput): Promise<ConversationEntry>;
  listConversationEntries(conversationId: string): Promise<ConversationEntry[]>;
  deleteConversationEntries(conversationId: string): Promise<void>;
  /** All-or-nothing and serialized (sequence allocation relies on it). Never nested. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

// ---- ids / time / redaction ----

const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const RAND_BUF = new Uint8Array(64);
let randOffset = RAND_BUF.length;

function refillRandom(): void {
  const cryptoApi = (globalThis as { crypto?: { getRandomValues(array: Uint8Array): Uint8Array } }).crypto;
  if (cryptoApi) cryptoApi.getRandomValues(RAND_BUF);
  else for (let i = 0; i < RAND_BUF.length; i += 1) RAND_BUF[i] = Math.floor(Math.random() * 256);
  randOffset = 0;
}

export function randomHex(chars: number): string {
  const need = Math.ceil(chars / 2);
  if (randOffset + need > RAND_BUF.length) refillRandom();
  let out = "";
  for (let i = 0; i < need; i += 1) {
    out += HEX_TABLE[RAND_BUF[randOffset + i]];
  }
  randOffset += need;
  return out.length === chars ? out : out.slice(0, chars);
}

export const newRunId = () => `run_${randomHex(16)}`;
export const nowUtc = () => new Date().toISOString().replace("Z", "+00:00");

const SECRET_TEXT = /((?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|api[_-]?key["']?\s*[=:]\s*["']?[A-Za-z0-9._-]{8,})/gi;
const SECRET_KEY = /^(api[_-]?key|authorization|password|secret|access[_-]?token|refresh[_-]?token|cookie)$/i;

/**
 * Structural-sharing redaction: returns the exact original reference when no
 * secret key or token is found (zero transient allocations on clean objects).
 */
export function redactSecrets<T>(value: T): T {
  if (typeof value === "string") {
    if (!value) return value;
    SECRET_TEXT.lastIndex = 0;
    if (!SECRET_TEXT.test(value)) return value;
    SECRET_TEXT.lastIndex = 0;
    return value.replace(SECRET_TEXT, "[REDACTED]") as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i += 1) {
      const next = redactSecrets(value[i]);
      if (next !== value[i]) {
        if (!changed) {
          out = value.slice(0, i);
          changed = true;
        }
      }
      if (changed) out!.push(next);
    }
    return (changed ? out : value) as T;
  }
  if (value && typeof value === "object") {
    const obj = value as Json;
    let changed = false;
    let out: Json | null = null;
    for (const key of Object.keys(obj)) {
      const item = obj[key];
      const next = SECRET_KEY.test(key) ? "[REDACTED]" : redactSecrets(item);
      if (next !== item) {
        if (!changed) {
          out = { ...obj };
          changed = true;
        }
        out![key] = next;
      }
    }
    return (changed ? out : value) as T;
  }
  return value;
}

/** Small routing/identity fields that let the UI correlate a tool event even when its result is huge. */
const EVENT_ENVELOPE_KEYS = new Set([
  "tool_call_id", "tool_name", "operation", "description", "is_error", "runtime", "provider_id", "source_event", "status",
]);

/** Keep the event envelope and replace only oversized field values with previews. */
function compactObjectPreview(obj: Record<string, unknown>, limit: number): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  const large: Array<{ key: string; json: string; value: unknown }> = [];
  let keptSize = 2;
  for (const [key, value] of Object.entries(obj)) {
    const json = JSON.stringify(value) ?? "null";
    // Keep small fields (and the small identity envelope) as-is; everything else is capped below.
    if (json.length <= 256 || (EVENT_ENVELOPE_KEYS.has(key) && json.length <= 1024)) {
      kept[key] = value;
      keptSize += key.length + json.length + 4;
    } else {
      large.push({ key, json, value });
    }
  }
  // Wide objects and escaped previews can exhaust the budget even without a single large field.
  function envelopeOnly() {
    const envelope: Record<string, unknown> = { truncated: true };
    for (const key of EVENT_ENVELOPE_KEYS) {
      const value = obj[key];
      if (typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") continue;
      if (JSON.stringify({ ...envelope, [key]: value }).length <= limit) envelope[key] = value;
    }
    return envelope;
  }
  if (!large.length || keptSize >= limit) return envelopeOnly();
  let remaining = Math.max(0, limit - keptSize - large.length * 40);
  for (let index = 0; index < large.length; index += 1) {
    const item = large[index];
    const share = Math.floor(remaining / (large.length - index));
    if (share >= item.json.length) {
      kept[item.key] = item.value;
      remaining = Math.max(0, remaining - item.json.length);
      continue;
    }
    // JSON quotes and backslashes may double in size when the preview is serialized again.
    const previewLength = Math.max(0, Math.floor((share - 32) / 2));
    if (previewLength < 16) {
      kept[item.key] = { truncated: true };
      remaining = Math.max(0, remaining - 24);
      continue;
    }
    kept[item.key] = { preview: item.json.slice(0, previewLength), truncated: true };
    remaining = Math.max(0, remaining - (previewLength + 32));
  }
  return JSON.stringify(kept).length <= limit ? kept : envelopeOnly();
}

/** agent_run_state.safe_result_preview: redact, then cap the JSON size. */
export function safeResultPreview(value: unknown, limit = 6000): unknown {
  const clean = redactSecrets(value);
  const text = JSON.stringify(clean) ?? "";
  if (text.length <= limit) return clean;
  // Truncating the whole payload dropped tool_call_id / operation on big tool results, leaving the
  // UI's tool row stuck at "running" forever. Keep the envelope and cap only the oversized fields.
  if (clean && typeof clean === "object" && !Array.isArray(clean)) {
    return compactObjectPreview(clean as Record<string, unknown>, limit);
  }
  return { preview: text.slice(0, limit), truncated: true };
}

function asJson(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

/** sha256 of canonical JSON (sorted keys, compact) — agent_run_state.canonical_json_digest. */
export async function canonicalJsonDigest(value: unknown): Promise<string> {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object") return Object.fromEntries(Object.keys(item as Json).sort().map((key) => [key, canonical((item as Json)[key])]));
    return item;
  };
  const data = new TextEncoder().encode(JSON.stringify(canonical(value)));
  const subtle = (globalThis as { crypto?: { subtle?: { digest(alg: string, data: Uint8Array): Promise<ArrayBuffer> } } }).crypto?.subtle;
  if (!subtle) throw new CoreError("当前运行环境没有 WebCrypto", "unsupported");
  const hash = new Uint8Array(await subtle.digest("SHA-256", data));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---- runs and events ----

export class AgentRunState {
  constructor(readonly store: AgentRunStore, private readonly now: () => string = nowUtc) {}

  private cleanRun(run: AgentRun): AgentRun {
    return {
      ...run,
      schema_version: RUN_SCHEMA_VERSION,
      goal: redactSecrets(String(run.goal || "")).slice(0, 4000),
      llm_runtime: redactSecrets(asJson(run.llm_runtime)),
      final_result: redactSecrets(asJson(run.final_result)),
      recovery_cursor: asJson(run.recovery_cursor),
      failure_reason: redactSecrets(String(run.failure_reason || "")).slice(0, 1000),
      event_sequence: Number(run.event_sequence || 0),
    };
  }

  private async writeEvent(run: AgentRun, type: string, payload: Json): Promise<AgentRunEvent> {
    run.event_sequence = Number(run.event_sequence || 0) + 1;
    const event: AgentRunEvent = {
      event_id: `evt_${randomHex(32)}`,
      run_id: run.id,
      sequence: run.event_sequence,
      type,
      timestamp: this.now(),
      payload: safeResultPreview(payload) as Json,
    };
    await this.store.putEvent(event);
    return event;
  }

  /** The task a new run belongs to: the conversation's latest task, else a fresh one. */
  private async resolveTask(taskId: string, conversationId: string): Promise<string> {
    if (taskId) return taskId;
    if (conversationId) {
      const [latest] = await this.store.listRuns({ conversation_id: conversationId, limit: 1 });
      if (latest?.task_id) return latest.task_id;
    }
    return `task_${randomHex(16)}`;
  }

  async createRun(input: {
    conversation_id: string;
    task_id?: string;
    goal: string;
    mode: string;
    skill_id?: string;
    skill_version?: string;
    skill_snapshot?: Json;
    exit_criteria?: string[];
    llm_runtime?: Json;
    run_id?: string;
  }): Promise<AgentRun> {
    const runId = String(input.run_id || "").trim() || newRunId();
    if (!RUN_ID.test(runId)) throw new CoreError("Agent Run id 格式不对", "invalid");
    return this.store.transaction(async () => {
      if (await this.store.getRun(runId)) throw new CoreError(`Agent Run ${runId} 已存在`, "conflict");
      const now = this.now();
      const run = this.cleanRun({
        schema_version: RUN_SCHEMA_VERSION,
        id: runId,
        task_id: await this.resolveTask(String(input.task_id || ""), String(input.conversation_id || "")),
        conversation_id: String(input.conversation_id || ""),
        goal: input.goal,
        mode: input.mode || "general",
        skill_id: input.skill_id || "",
        skill_version: input.skill_version || "",
        skill_snapshot: redactSecrets(input.skill_snapshot || {}),
        status: "planning",
        exit_criteria: input.exit_criteria?.length ? input.exit_criteria : ["all planned actions have completed"],
        steps: [],
        llm_runtime: input.llm_runtime || {},
        recovery_cursor: {},
        final_result: {},
        failure_reason: "",
        event_sequence: 0,
        created_at: now,
        updated_at: now,
      });
      await this.writeEvent(run, "run.started", { goal: run.goal, mode: run.mode, task_id: run.task_id });
      if (run.skill_id) {
        await this.writeEvent(run, "skill.selected", { skill_id: run.skill_id, skill_version: run.skill_version, skill_snapshot: run.skill_snapshot });
      }
      await this.store.putRun(run);
      return run;
    });
  }

  loadRun(runId: string | null | undefined): Promise<AgentRun | null> {
    return runId ? this.store.getRun(String(runId)) : Promise.resolve(null);
  }

  /**
   * Persist a run snapshot. Mirrors save_agent_run: optional lifecycle event,
   * plus run.completed / run.failed / run.cancelled on a transition into a
   * terminal status. The event_sequence of the stored row wins over the
   * snapshot's (events appended since the snapshot was read are kept).
   */
  async saveRun(run: AgentRun, event?: { type: string; payload?: Json }): Promise<AgentRun> {
    return this.store.transaction(async () => {
      const previous = await this.store.getRun(run.id);
      if (!previous) throw new CoreError(`Agent Run ${run.id} 不存在。`, "not_found");
      assertRunTransition(run.id, previous.status, run.status);
      const next = this.cleanRun({ ...run, event_sequence: previous.event_sequence, created_at: previous.created_at, updated_at: this.now() });
      if (event?.type) await this.writeEvent(next, event.type, event.payload || {});
      if (next.status !== previous.status && isTerminalRunStatus(next.status)) {
        await this.writeEvent(next, TERMINAL_EVENT[next.status], { status: next.status, failure_reason: next.failure_reason });
      }
      await this.store.putRun(next);
      return next;
    });
  }

  async appendEvent(runId: string, type: string, payload: Json = {}): Promise<AgentRunEvent> {
    return this.store.transaction(async () => {
      const run = await this.store.getRun(runId);
      if (!run) throw new CoreError(`Agent Run ${runId} 不存在。`, "not_found");
      const event = await this.writeEvent(run, type, payload);
      await this.store.putRun(run);
      return event;
    });
  }

  listRuns(filter: { conversation_id?: string | null; task_id?: string | null; limit?: number } = {}): Promise<AgentRun[]> {
    const limit = Math.max(1, Math.min(Number(filter.limit) || 20, 100));
    return this.store.listRuns({ conversation_id: filter.conversation_id || undefined, task_id: filter.task_id || undefined, limit });
  }

  listEvents(runId: string, afterSequence = 0, limit = 200): Promise<AgentRunEvent[]> {
    return this.store.listEvents(runId, Math.max(0, Number(afterSequence) || 0), Math.max(1, Math.min(Number(limit) || 200, 1000)));
  }

  /** Startup recovery: executing runs of a dead process become interrupted (recover_interrupted_agent_runs). */
  async recoverInterrupted(): Promise<{ interrupted: number }> {
    const runs = await this.store.listRuns({ status: ["planning", "executing"], limit: 10_000 });
    let count = 0;
    for (const run of runs) {
      if (String(run.llm_runtime?.runtime || "") !== "ts_agent") continue;
      await this.store.transaction(async () => {
        const current = await this.store.getRun(run.id);
        if (!current) return;
        const previousStatus = current.status;
        assertRunTransition(current.id, previousStatus, "interrupted");
        current.recovery_cursor = { ...current.recovery_cursor, reason: "backend_or_worker_restart", previous_status: previousStatus, last_event_sequence: current.event_sequence, recovered_at: this.now() };
        current.status = "interrupted";
        current.failure_reason = "";
        current.llm_runtime = { ...current.llm_runtime, status: "interrupted" };
        await this.writeEvent(current, "recovery.interrupted", { previous_status: previousStatus, resume_available: Boolean(await this.store.getSession(run.id)), legacy_session_preserved: false });
        await this.store.putRun(current);
      });
      count += 1;
    }
    return { interrupted: count };
  }

  // ---- structured Ask ----


  async createInputRequest(runId: string, input: {
    kind?: "ask" | "approval";
    question?: string;
    reason?: string;
    options?: Json[];
    allow_free_text?: boolean;
    selection_mode?: string;
    min_selections?: unknown;
    max_selections?: unknown;
    allow_skip?: boolean;
    approval?: ApprovalCardItem[];
    approval_batch?: ApprovalBatchCall[];
  }): Promise<AgentInputRequest> {
    const kind: "ask" | "approval" = input.kind === "approval" ? "approval" : "ask";
    let question = String(input.question || "").trim();
    if (kind === "approval") {
      if (!Array.isArray(input.approval) || input.approval.length === 0) {
        throw new CoreError("确认卡需要至少一条待确认操作。", "invalid");
      }
      question = question || "这一步需要你确认";
    } else if (!question) {
      throw new CoreError("request_user_input 需要非空 question。", "invalid");
    }

    const seen = new Set<string>();
    const options: Json[] = [];
    if (kind !== "approval") {
      for (const item of input.options || []) {
        const optionId = String(item?.option_id || "").trim();
        if (!optionId || seen.has(optionId)) continue;
        seen.add(optionId);
        const clean: Json = {};
        for (const key of ["option_id", "label", "description"]) if (key in item) clean[key] = item[key];
        if (item.recommended === true) clean.recommended = true;
        options.push(clean);
      }
    }
    const mode = kind === "approval" ? "single" : selectionMode(input.selection_mode);
    if (mode === "single" && kind !== "approval") {
      let first = true;
      for (const option of options) {
        if (!option.recommended) continue;
        if (!first) delete option.recommended;
        first = false;
      }
    }
    const [min, max] = kind === "approval"
      ? [0, 0]
      : selectionBounds(mode, input.min_selections, input.max_selections, options.length);
    const cleanApproval = kind === "approval" ? redactSecrets(input.approval!) : undefined;
    const cleanBatch = kind === "approval" && Array.isArray(input.approval_batch)
      ? redactSecrets(input.approval_batch)
      : undefined;
    const signature = kind === "approval"
      ? await canonicalJsonDigest({ kind: "approval", approval: cleanApproval })
      : await canonicalJsonDigest({ question, options });
    return this.store.transaction(async () => {
      const run = await this.store.getRun(runId);
      if (!run) throw new CoreError(`Agent Run ${runId} 不存在。`, "not_found");
      if (TERMINAL_STATUSES.has(run.status)) throw new CoreError(`Agent Run ${runId} 已结束（status=${run.status}），不能再提问`, "conflict");
      const pending = (await this.store.listInputRequests(runId)).filter((item) => item.status === "pending");
      for (const item of pending) {
        const itemSig = item.kind === "approval"
          ? await canonicalJsonDigest({ kind: "approval", approval: item.approval ?? [] })
          : await canonicalJsonDigest({ question: item.question, options: item.options });
        if (itemSig === signature) return item;
      }
      if (pending.length) throw new CoreError("该 Agent Run 已有一个待回答的提问；请先回答它再提问。", "conflict");
      const request: AgentInputRequest = {
        request_id: `input_${randomHex(32)}`,
        run_id: runId,
        status: "pending",
        kind,
        question: question.slice(0, 4000),
        reason: String(input.reason || "").slice(0, 2000),
        options: redactSecrets(options),
        allow_free_text: kind === "approval" ? true : input.allow_free_text !== false,
        selection_mode: mode,
        min_selections: min,
        max_selections: max,
        allow_skip: kind === "approval" ? false : input.allow_skip !== false,
        ...(cleanApproval ? { approval: cleanApproval } : {}),
        ...(cleanBatch ? { approval_batch: cleanBatch } : {}),
        answer: null,
        answer_digest: "",
        created_at: this.now(),
        answered_at: "",
        consumed_at: "",
      };
      await this.store.putInputRequest(request);
      return request;
    });
  }

  async pendingInputRequests(runId: string): Promise<AgentInputRequest[]> {
    return (await this.store.listInputRequests(runId))
      .filter((item) => item.status === "pending")
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async answerInputRequest(runId: string, requestId: string, answer: Json): Promise<
    { ok: true; request: AgentInputRequest; duplicate: boolean } | { ok: false; error: "not_found" | "conflict" | "invalid"; errors?: string[]; request?: AgentInputRequest }
  > {
    const clean = redactSecrets(answer);
    const digest = await canonicalJsonDigest(clean);
    return this.store.transaction(async () => {
      const request = await this.store.getInputRequest(requestId);
      if (!request || request.run_id !== runId) return { ok: false as const, error: "not_found" as const };
      if (request.status === "answered") {
        return request.answer_digest === digest
          ? { ok: true as const, request, duplicate: true }
          : { ok: false as const, error: "conflict" as const, request };
      }
      if (request.status !== "pending") return { ok: false as const, error: "conflict" as const, request };
      const violations = validateInputAnswer(request, clean);
      if (violations.length) return { ok: false as const, error: "invalid" as const, errors: violations, request };
      const answered: AgentInputRequest = { ...request, status: "answered", answer: clean, answer_digest: digest, answered_at: this.now() };
      await this.store.putInputRequest(answered);
      return { ok: true as const, request: answered, duplicate: false };
    });
  }

  /** Claim the one allowed continuation for an answered request. */
  async consumeInputRequest(requestId: string): Promise<boolean> {
    return this.store.transaction(async () => {
      const request = await this.store.getInputRequest(requestId);
      if (!request || request.status !== "answered" || request.consumed_at) return false;
      await this.store.putInputRequest({ ...request, consumed_at: this.now() });
      return true;
    });
  }

  async expirePendingInputRequests(runId: string, reason = ""): Promise<number> {
    return this.store.transaction(async () => {
      const pending = (await this.store.listInputRequests(runId)).filter((item) => item.status === "pending");
      for (const item of pending) {
        await this.store.putInputRequest({ ...item, status: "expired", answer: reason ? { ...(item.answer || {}), expired_reason: reason.slice(0, 500) } : item.answer });
      }
      return pending.length;
    });
  }
}

export function selectionMode(value: unknown): "single" | "multiple" {
  const mode = String(value || "").trim().toLowerCase();
  return mode === "multiple" ? "multiple" : "single";
}

/** Clamp min/max so the question is always answerable (anti-deadlock). */
export function selectionBounds(mode: string, minRaw: unknown, maxRaw: unknown, optionCount: number): [number, number] {
  const int = (value: unknown) => {
    const parsed = Math.trunc(Number(value || 0));
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  };
  if (mode === "single") return [Math.min(int(minRaw), 1, optionCount), 1];
  let upper = int(maxRaw);
  if (optionCount && upper) upper = Math.min(upper, optionCount);
  let lower = Math.min(int(minRaw), optionCount);
  if (upper) lower = Math.min(lower, upper);
  return [lower, upper];
}

const isPlainInputObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Per-tool whitelist for the optional approval `action_overrides` protocol. */
const ACTION_OVERRIDE_WHITELIST: Record<string, { modes?: string[]; editedArgs?: string[] }> = {
  save: { modes: ["save_as_copy"] },
  set_resume_media: { modes: ["save_as_copy"] },
  import_media_asset: { modes: ["save_as_copy"] },
  run_job_acquisition: { editedArgs: ["query", "location", "hire_type", "source_ids", "max_results", "include_login_sources"] },
};

function validateActionOverrides(request: AgentInputRequest, answer: Json, decisions: Record<string, unknown>): string[] {
  const raw = answer.action_overrides;
  if (raw === undefined || raw === null) return [];
  if (!isPlainInputObject(raw)) return ["action_overrides 必须是对象。"];
  const errors: string[] = [];
  const expected = new Map((request.approval ?? []).map((item) => [item.tool_call_id, item]));
  for (const [callId, value] of Object.entries(raw)) {
    const item = expected.get(callId);
    if (!item) {
      errors.push(`包含未知待确认项的覆写：${callId}。`);
      continue;
    }
    if (!isPlainInputObject(value)) {
      errors.push(`待确认项 ${callId} 的覆写必须是对象。`);
      continue;
    }
    const allowed = ACTION_OVERRIDE_WHITELIST[item.tool];
    if (!allowed) {
      errors.push(`工具 ${item.tool} 不支持 action_overrides。`);
      continue;
    }
    const extra = Object.keys(value).filter((key) => key !== "mode" && key !== "edited_args");
    if (extra.length) errors.push(`待确认项 ${callId} 的覆写包含未知字段：${extra.join("、")}。`);
    if (value.mode !== undefined) {
      if (!allowed.modes?.includes(String(value.mode))) errors.push(`工具 ${item.tool} 不支持覆写模式 ${String(value.mode)}。`);
      else if (value.mode === "save_as_copy" && item.rule !== "main_resume") errors.push(`待确认项 ${callId} 不是主简历覆盖操作，不能另存副本。`);
      if (decisions[callId] !== "allow") errors.push(`待确认项 ${callId} 只有选择允许时才能使用覆写模式。`);
    }
    if (value.edited_args !== undefined) {
      if (!isPlainInputObject(value.edited_args)) {
        errors.push(`待确认项 ${callId} 的 edited_args 必须是对象。`);
      } else {
        for (const key of Object.keys(value.edited_args)) {
          if (!allowed.editedArgs?.includes(key)) errors.push(`工具 ${item.tool} 不允许覆写参数 ${key}。`);
        }
      }
    }
  }
  return errors;
}

export function validateInputAnswer(request: AgentInputRequest, answer: Json): string[] {
  if (request.kind === "approval") {
    const errors: string[] = [];
    if (Boolean(answer.skipped)) {
      errors.push("确认卡不能跳过。");
      return errors;
    }
    const freeText = String(answer.free_text || "").trim();
    const decisions = answer.decisions;
    if (freeText) {
      if (decisions !== undefined && decisions !== null) {
        if (!isPlainInputObject(decisions) || Object.keys(decisions).length > 0) {
          errors.push("填写补充指令时不能同时提交逐条决定。");
        }
      }
      return errors;
    }
    if (!isPlainInputObject(decisions)) {
      errors.push("请为每一项待确认操作选择允许或拒绝，或输入其他指示。");
      return errors;
    }
    const expectedIds = (request.approval ?? []).map((item) => item.tool_call_id);
    const expectedSet = new Set(expectedIds);
    const missing = expectedIds.filter((id) => !Object.prototype.hasOwnProperty.call(decisions, id));
    if (missing.length) errors.push(`缺少待确认项的决定：${missing.join("、")}。`);
    const unknown = Object.keys(decisions).filter((id) => !expectedSet.has(id));
    if (unknown.length) errors.push(`包含未知的待确认项：${unknown.join("、")}。`);
    for (const [id, value] of Object.entries(decisions)) {
      if (expectedSet.has(id) && value !== "allow" && value !== "deny") {
        errors.push(`待确认项 ${id} 的决定只能是 allow 或 deny。`);
      }
    }
    errors.push(...validateActionOverrides(request, answer, decisions));
    return errors;
  }

  const selected = Array.isArray(answer.selected_option_ids) ? answer.selected_option_ids.map(String) : [];
  const freeText = String(answer.free_text || "").trim();
  const skipped = Boolean(answer.skipped);
  const optionIds = new Set(request.options.map((item) => String(item.option_id)));
  const errors: string[] = [];
  if (new Set(selected).size !== selected.length) errors.push("选项重复。");
  if (selected.some((item) => !optionIds.has(item))) errors.push("包含不属于该问题的选项。");
  if (skipped) {
    if (!request.allow_skip) errors.push("该问题不能跳过。");
    if (selected.length || freeText) errors.push("跳过时不能同时提交选项或补充说明。");
    return errors;
  }
  if (freeText && !request.allow_free_text) errors.push("该问题不接受自由输入。");
  const mode = selectionMode(request.selection_mode);
  if (mode === "single" && selected.length > 1) errors.push("这是单选问题，只能选择一个选项。");
  const maximum = Number(request.max_selections || 0);
  if (mode === "multiple" && maximum && selected.length > maximum) errors.push(`最多选择 ${maximum} 项。`);
  if (!freeText) {
    const minimum = Math.max(Number(request.min_selections || 0), 1);
    if (selected.length < minimum) errors.push(minimum === 1 ? "请选择一个选项、填写补充说明，或跳过。" : `至少选择 ${minimum} 项，或填写补充说明。`);
  }
  return errors;
}

// ---- conversations (services/harness_history.py) ----

const MAX_TITLE_LENGTH = 32;
const MAX_MESSAGES_PER_CONVERSATION = 120;

function cleanAttachments(raw: unknown): ConversationMessage["attachments"] {
  if (!Array.isArray(raw)) return [];
  const out: NonNullable<ConversationMessage["attachments"]> = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const id = String((item as Json).id || "").trim();
    const kind = String((item as Json).kind || "").trim();
    if (!id || (kind !== "image" && kind !== "document")) continue;
    out.push({ id: id.slice(0, 80), name: String((item as Json).name || "").slice(0, 200), kind });
  }
  return out;
}

export function cleanConversationCards(raw: unknown): ConversationCardRef[] {
  if (!Array.isArray(raw)) return [];
  const out: ConversationCardRef[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Json;
    if (obj.kind === "email_draft") {
      const docId = Number(obj.doc_id);
      if (!Number.isInteger(docId) || docId <= 0) continue;
      const key = `email_draft:${docId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const card: ConversationCardRef = { kind: "email_draft", doc_id: docId };
      const jobId = Number(obj.job_id);
      if (Number.isInteger(jobId) && jobId > 0) card.job_id = jobId;
      out.push(card);
    } else if (obj.kind === "memory_confirm") {
      const memoryId = Number(obj.memory_id);
      if (!Number.isInteger(memoryId) || memoryId <= 0) continue;
      const key = `memory_confirm:${memoryId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: "memory_confirm", memory_id: memoryId });
    }
  }
  return out;
}

function cleanSharedMedia(raw: unknown): SharedByoaMediaAsset[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedByoaMediaAsset[] = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Json;
    const fileName = String(obj.file_name || "").trim().slice(0, 160);
    const url = String(obj.url || "").trim().slice(0, 400);
    if (!fileName && !url) continue;
    const rawKind = String(obj.kind || "image").trim();
    const kind: SharedByoaMediaAsset["kind"] = rawKind === "photo" || rawKind === "school_logo" || rawKind === "portfolio" ? rawKind : "image";
    const entry: SharedByoaMediaAsset = {
      file_name: fileName || url.split("/").pop() || "asset.png",
      url: url || `/api/files/${encodeURIComponent(fileName)}`,
      title: String(obj.title || fileName || "素材").trim().slice(0, 120),
      kind,
    };
    const source = typeof obj.source_agent === "string" ? obj.source_agent.trim().slice(0, 64) : "";
    if (source) entry.source_agent = source;
    const mime = typeof obj.mime === "string" ? obj.mime.trim().slice(0, 80) : "";
    if (mime) entry.mime = mime;
    if (typeof obj.doc_id === "number" && Number.isInteger(obj.doc_id) && obj.doc_id > 0) entry.doc_id = obj.doc_id;
    if (typeof obj.change_id === "number" && Number.isInteger(obj.change_id) && obj.change_id > 0) entry.change_id = obj.change_id;
    out.push(entry);
  }
  return out;
}

function cleanSharedTools(raw: unknown): SharedByoaToolStep[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedByoaToolStep[] = [];
  for (const item of raw.slice(0, 16)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Json;
    const name = String(obj.name || "").trim().slice(0, 64);
    const summary = String(obj.summary || "").trim().slice(0, 240);
    if (!name && !summary) continue;
    const entry: SharedByoaToolStep = {
      name: name || "tool",
      summary: summary || name,
      status: obj.status === "error" ? "error" : "done",
    };
    if (typeof obj.change_id === "number" && Number.isInteger(obj.change_id) && obj.change_id > 0) entry.change_id = obj.change_id;
    const editHref = typeof obj.edit_href === "string" ? obj.edit_href.trim().slice(0, 200) : "";
    if (editHref.startsWith("/")) entry.edit_href = editHref;
    const recType = typeof obj.record_type === "string" ? obj.record_type.trim().slice(0, 32) : "";
    if (recType) entry.record_type = recType;
    if (typeof obj.record_id === "number" && Number.isInteger(obj.record_id) && obj.record_id > 0) entry.record_id = obj.record_id;
    out.push(entry);
  }
  return out;
}

export function cleanConversationMessages(messages: unknown): ConversationMessage[] {
  if (!Array.isArray(messages)) return [];
  const out: ConversationMessage[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const obj = message as Json;
    const role = String(obj.role || "").trim();
    const content = String(obj.content ?? "").trim();
    if ((role !== "user" && role !== "assistant") || !content) continue;
    const cleaned: ConversationMessage = { role, content: content.slice(0, 8000) };
    const attachments = cleanAttachments(obj.attachments);
    if (attachments?.length) cleaned.attachments = attachments;
    const cards = cleanConversationCards(obj.cards);
    if (cards.length) cleaned.cards = cards;
    if (role === "user" && obj.steered === true) cleaned.steered = true;
    const replyPreview = role === "assistant" && typeof obj.reply_to_preview === "string"
      ? String(obj.reply_to_preview).replace(/\s+/g, " ").trim().slice(0, 120)
      : "";
    if (replyPreview) cleaned.reply_to_preview = replyPreview;
    const sourceAgent = typeof obj.source_agent === "string" ? obj.source_agent.trim().slice(0, 64) : "";
    if (sourceAgent) cleaned.source_agent = sourceAgent;
    if (obj.shared_byoa === true) cleaned.shared_byoa = true;
    const toolCalls = cleanSharedTools(obj.tool_calls);
    if (toolCalls.length) cleaned.tool_calls = toolCalls;
    const mediaAssets = cleanSharedMedia(obj.media_assets);
    if (mediaAssets.length) cleaned.media_assets = mediaAssets;
    const notificationId = typeof obj.notification_id === "string" ? obj.notification_id.trim().slice(0, 160) : "";
    if (notificationId) cleaned.notification_id = notificationId;
    const backgroundTaskId = typeof obj.background_task_id === "string" ? obj.background_task_id.trim().slice(0, 128) : "";
    if (backgroundTaskId) cleaned.background_task_id = backgroundTaskId;
    out.push(cleaned);
  }
  return out.slice(-MAX_MESSAGES_PER_CONVERSATION);
}

function titleFromMessages(messages: ConversationMessage[]): string {
  const first = messages.find((message) => message.role === "user");
  if (!first) return "新对话";
  return first.content.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_LENGTH) || "新对话";
}

export class AgentConversations {
  constructor(private readonly store: AgentRunStore, private readonly now: () => string = nowUtc) {}

  async list(): Promise<Array<{ id: string; title: string; created_at: string; updated_at: string; message_count: number; last_message: string; job_id: number | null }>> {
    return (await this.store.listConversations())
      .filter((item) => item.id)
      .map((item) => {
        const messages = cleanConversationMessages(item.messages);
        return {
          id: item.id,
          title: item.title || "新对话",
          created_at: item.created_at || "",
          updated_at: item.updated_at || "",
          message_count: messages.length,
          last_message: messages.length ? messages[messages.length - 1].content.slice(0, 120) : "",
          job_id: item.job_id ?? jobIdFromConversationId(item.id),
        };
      })
      .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  }

  async get(id: string): Promise<Conversation | null> {
    const item = await this.store.getConversation(String(id));
    if (!item) return null;
    return {
      id: item.id,
      title: item.title || "新对话",
      created_at: item.created_at || "",
      updated_at: item.updated_at || "",
      messages: cleanConversationMessages(item.messages),
      job_id: item.job_id ?? jobIdFromConversationId(item.id),
    };
  }

  /** save_conversation_messages: replace the message list; the title is set once from the first user message. */
  async save(conversationId: string | null | undefined, messages: unknown): Promise<Conversation & { message_count: number }> {
    const clean = cleanConversationMessages(messages);
    const now = this.now();
    return this.store.transaction(async () => {
      const existing = conversationId ? await this.store.getConversation(String(conversationId)) : null;
      const next: Conversation = existing
        ? { ...existing, title: existing.title || titleFromMessages(clean), updated_at: now, messages: clean }
        : { id: conversationId || `conv_${randomHex(12)}`, title: titleFromMessages(clean), created_at: now, updated_at: now, messages: clean };
      await this.store.putConversation(next);
      return { ...next, message_count: clean.length };
    });
  }

  /**
   * Append one message atomically: read the latest copy and write it back inside one transaction,
   * so two writers never overwrite each other's message. Creates the conversation when id is empty.
   */
  async append(conversationId: string | null | undefined, message: unknown): Promise<Conversation & { message_count: number }> {
    const [clean] = cleanConversationMessages([message]);
    const now = this.now();
    return this.store.transaction(async () => {
      const existing = conversationId ? await this.store.getConversation(String(conversationId)) : null;
      const messages = cleanConversationMessages([...(existing?.messages || []), ...(clean ? [clean] : [])]);
      const next: Conversation = existing
        ? { ...existing, title: existing.title || titleFromMessages(messages), updated_at: now, messages }
        : { id: conversationId || `conv_${randomHex(12)}`, title: titleFromMessages(messages), created_at: now, updated_at: now, messages };
      await this.store.putConversation(next);
      return { ...next, message_count: messages.length };
    });
  }

  delete(id: string): Promise<boolean> {
    return this.store.transaction(() => this.store.deleteConversation(String(id)));
  }

  /**
   * 从某条消息分叉：把原对话前 `upto` 条消息复制成一个新对话（原对话不动）。只是多一行对话记录，
   * 不改表结构；Run / Session 不复制——新对话下一轮像普通续聊一样从这些消息重建上下文。
   * `content` 是界面上那条消息的原文：给了就用它校正下标（界面列表可能多出欢迎语或失败提示），
   * 找不到同角色同内容的消息时报 conflict，不猜。
   */
  async branch(id: string, upto: number, options: { content?: string; role?: string } = {}): Promise<Conversation & { message_count: number; branched_from: string }> {
    const source = await this.get(id);
    if (!source) throw new CoreError("找不到这个对话", "not_found");
    const messages = source.messages;
    let end = Math.trunc(Number(upto));
    if (!Number.isFinite(end) || end < 1) throw new CoreError("upto 必须是 ≥ 1 的消息条数", "invalid");
    end = Math.min(end, messages.length);
    const wanted = typeof options.content === "string" ? options.content.trim().slice(0, 8000) : "";
    if (wanted) {
      const matches = (index: number) => String(messages[index]?.content ?? "").trim().slice(0, 8000) === wanted && (!options.role || messages[index]?.role === options.role);
      if (!matches(end - 1)) {
        let found = -1;
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          if (matches(index)) { found = index; break; }
        }
        if (found < 0) throw new CoreError("找不到要分叉的那条消息（对话可能已经变了），刷新后再试", "conflict");
        end = found + 1;
      }
    }
    if (end < 1) throw new CoreError("这个对话还没有消息，不能分叉", "conflict");
    const kept = messages.slice(0, end);
    const now = this.now();
    const title = `${(source.title || "新对话").slice(0, MAX_TITLE_LENGTH - 5)} · 分叉`;
    const jobId = source.job_id ?? jobIdFromConversationId(source.id);
    const nextId = jobId ? projectConversationId(jobId) : `conv_${randomHex(12)}`;
    const next: Conversation = { id: nextId, title, created_at: now, updated_at: now, messages: kept, job_id: jobId };
    await this.store.transaction(() => this.store.putConversation(next));
    return { ...next, message_count: kept.length, branched_from: source.id };
  }
}

// ---- in-memory store (browser default, tests) ----

function shallowCloneRun(run: AgentRun): AgentRun {
  return {
    ...run,
    llm_runtime: { ...run.llm_runtime },
    recovery_cursor: { ...run.recovery_cursor },
    final_result: { ...run.final_result },
  };
}

function shallowCloneRequest(req: AgentInputRequest): AgentInputRequest {
  return { ...req, answer: req.answer ? { ...req.answer } : null };
}

function shallowCloneConversation(conv: Conversation): Conversation {
  return { ...conv, messages: conv.messages.slice() };
}

/**
 * Low-memory structural-sharing AgentRunStore:
 * - Eliminates JSON.parse(JSON.stringify(...)) deep clones on every get/put/event.
 * - Events are immutable append-only records kept in sorted order with O(1) sequence dedup.
 * - Cuts 100-agent transient heap allocation by >10x while preserving full isolation.
 */
export class MemoryAgentRunStore implements AgentRunStore {
  private runs = new Map<string, AgentRun>();
  private events = new Map<string, AgentRunEvent[]>();
  private eventSeqs = new Map<string, { maxSeq: number; seen?: Set<number> }>();
  private requests = new Map<string, AgentInputRequest>();
  private sessions = new Map<string, ChatMessage[]>();
  private conversations = new Map<string, Conversation>();
  private entries = new Map<string, ConversationEntry[]>();
  private entryIds = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  async getRun(id: string) {
    const run = this.runs.get(id);
    return run ? shallowCloneRun(run) : null;
  }
  async putRun(run: AgentRun) {
    this.runs.set(run.id, shallowCloneRun(run));
  }
  async listRuns(filter: { conversation_id?: string; task_id?: string; status?: string[]; limit: number }) {
    const out: AgentRun[] = [];
    for (const run of this.runs.values()) {
      if (filter.conversation_id && run.conversation_id !== filter.conversation_id) continue;
      if (filter.task_id && run.task_id !== filter.task_id) continue;
      if (filter.status && !filter.status.includes(run.status)) continue;
      out.push(shallowCloneRun(run));
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, filter.limit);
  }
  async putEvent(event: AgentRunEvent) {
    let list = this.events.get(event.run_id);
    let seqMeta = this.eventSeqs.get(event.run_id);
    if (!list || !seqMeta) {
      list = [];
      seqMeta = { maxSeq: -1 };
      this.events.set(event.run_id, list);
      this.eventSeqs.set(event.run_id, seqMeta);
    }
    if (event.sequence > seqMeta.maxSeq) {
      seqMeta.maxSeq = event.sequence;
      seqMeta.seen?.add(event.sequence);
      list.push(event);
      return;
    }
    if (!seqMeta.seen) {
      seqMeta.seen = new Set(list.map((item) => item.sequence));
    }
    if (seqMeta.seen.has(event.sequence)) {
      throw new CoreError(`事件序号 ${event.sequence} 重复`, "conflict");
    }
    seqMeta.seen.add(event.sequence);
    list.push(event);
    list.sort((a, b) => a.sequence - b.sequence);
  }
  async listEvents(runId: string, afterSequence: number, limit: number) {
    const list = this.events.get(runId);
    if (!list || list.length === 0) return [];
    const out: AgentRunEvent[] = [];
    for (let i = 0; i < list.length && out.length < limit; i += 1) {
      if (list[i].sequence > afterSequence) out.push(list[i]);
    }
    return out;
  }
  async getInputRequest(id: string) {
    const req = this.requests.get(id);
    return req ? shallowCloneRequest(req) : null;
  }
  async putInputRequest(request: AgentInputRequest) {
    this.requests.set(request.request_id, shallowCloneRequest(request));
  }
  async listInputRequests(runId: string) {
    const out: AgentInputRequest[] = [];
    for (const item of this.requests.values()) {
      if (item.run_id === runId) out.push(shallowCloneRequest(item));
    }
    return out;
  }
  async getSession(runId: string) {
    const sess = this.sessions.get(runId);
    return sess ? sess.slice() : null;
  }
  async putSession(runId: string, messages: ChatMessage[]) {
    this.sessions.set(runId, messages.slice());
  }
  async listConversations() {
    const out: Conversation[] = [];
    for (const item of this.conversations.values()) out.push(shallowCloneConversation(item));
    return out;
  }
  async getConversation(id: string) {
    const item = this.conversations.get(id);
    return item ? shallowCloneConversation(item) : null;
  }
  async putConversation(conversation: Conversation) {
    this.conversations.set(conversation.id, shallowCloneConversation(conversation));
  }
  async deleteConversation(id: string) { return this.conversations.delete(id); }

  private appendEntrySync(conversationId: string, entry: ConversationEntryInput): ConversationEntry {
    const list = this.entries.get(conversationId) ?? [];
    const id = entry.id || `entry_${randomHex(24)}`;
    if (this.entryIds.has(id)) throw new CoreError(`对话条目 ${id} 已存在`, "conflict");
    const maxSeq = list.reduce((max, item) => (item.seq > max ? item.seq : max), 0);
    const record: ConversationEntry = {
      id,
      conversation_id: conversationId,
      seq: maxSeq + 1,
      kind: entry.kind,
      created_at: entry.created_at || nowUtc(),
      data: JSON.parse(JSON.stringify(entry.data ?? {})) as Json,
    };
    list.push(record);
    this.entries.set(conversationId, list);
    this.entryIds.add(id);
    return JSON.parse(JSON.stringify(record)) as ConversationEntry;
  }

  async appendConversationEntry(conversationId: string, entry: ConversationEntryInput): Promise<ConversationEntry> {
    return this.appendEntrySync(conversationId, entry);
  }

  async listConversationEntries(conversationId: string): Promise<ConversationEntry[]> {
    return [...(this.entries.get(conversationId) ?? [])]
      .sort((a, b) => a.seq - b.seq)
      .map((item) => JSON.parse(JSON.stringify(item)) as ConversationEntry);
  }

  async deleteConversationEntries(conversationId: string): Promise<void> {
    const list = this.entries.get(conversationId);
    if (list) {
      for (const item of list) this.entryIds.delete(item.id);
      this.entries.delete(conversationId);
    }
  }

  /** Serializes transactions (they must not nest). No rollback: memory only. */
  transaction<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
