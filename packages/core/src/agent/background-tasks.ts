// Durable Background Task Ledger & State Machine (Always-on Personal Agent Runtime):
// Pure core state machine; storage adapter lives in SQLite (companion) or memory (tests/web).
// Supports: scheduled ticks, event-triggered tasks, deduplication, pause/resume/cancel,
// approval gating for external actions, crash recovery on restart, and daily budget accounting.

import { CoreError, type Json } from "../types";
import { randomHex } from "./run-state";

export type BackgroundTaskKind =
  | "proactive_reasoning"
  | "daily_briefing"
  | "opportunity_discovery"
  | "interview_prep"
  | "follow_up_draft"
  | "skill_distillation"
  | "mail_scan"
  | "job_acquisition"
  /** A user's career_schedule whose next_run_at came due (payload.schedule_id). */
  | "career_schedule";

export type BackgroundTaskStatus =
  | "queued"
  | "running"
  | "paused"
  | "waiting_approval"
  | "waiting_user_action"
  | "completed"
  | "failed"
  | "cancelled";

export type BackgroundTaskTrigger = "schedule" | "event" | "manual";

export interface TaskNotificationState {
  status: "none" | "pending" | "delivering" | "delivered" | "failed_permanent";
  idempotency_key: string;
  entry_id: string;
  /** A waiting task notifies once in `wait`, then once again in `final` after resume. */
  phase?: "wait" | "final";
  /** Result snapshot for this phase, so a delayed wait still renders its own actions. */
  payload?: Json;
  delivery_attempts: number;
  busy_retries: number;
  next_attempt_at: string | null;
  delivered_at: string | null;
  last_error: string;
}

export interface BackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  title: string;
  trigger: BackgroundTaskTrigger;
  dedup_key: string;
  status: BackgroundTaskStatus;
  requires_approval: boolean;
  approved_at: string | null;
  executor: string;
  payload: Json;
  result: Json | null;
  error: string;
  tokens_used: number;
  attempts: number;
  recovered_from_crash: boolean;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** Conversation to notify when this task reaches a terminal state. */
  conversation_id?: string;
  /** Agent run that created the task (audit / trace only). */
  origin_run_id?: string;
  /** Per-source acquisition counts (safe summary, no raw JD / credentials). */
  source_results?: Json;
  /** Durable terminal-notification delivery state. */
  notify?: TaskNotificationState;
}

export interface BackgroundTaskStore {
  getTask(id: string): Promise<BackgroundTask | null>;
  putTask(task: BackgroundTask): Promise<void>;
  listTasks(limit?: number): Promise<BackgroundTask[]>;
  findActiveByDedupKey(dedupKey: string): Promise<BackgroundTask | null>;
  /** Atomic queued -> running claim. Returns false when another worker won. */
  claimQueuedTask(task: BackgroundTask): Promise<boolean>;
  listTasksByConversation(conversationId: string, limit?: number): Promise<BackgroundTask[]>;
  listTasksByStatus(statuses: BackgroundTaskStatus[], limit?: number): Promise<BackgroundTask[]>;
  listPendingNotifications(limit?: number): Promise<BackgroundTask[]>;
  /** Terminal tasks that still need their first notification outbox row. */
  listTasksNeedingNotification(): Promise<BackgroundTask[]>;
  getDailyUsage(day: string): Promise<{ day: string; runs: number; tokens: number }>;
  addDailyUsage(day: string, runsDelta: number, tokensDelta: number): Promise<{ day: string; runs: number; tokens: number }>;
}

const VALID_TRANSITIONS: Readonly<Record<BackgroundTaskStatus, readonly BackgroundTaskStatus[]>> = {
  queued: ["running", "paused", "waiting_approval", "waiting_user_action", "cancelled", "failed"],
  running: ["completed", "failed", "paused", "waiting_approval", "waiting_user_action", "cancelled", "queued"],
  paused: ["queued", "cancelled"],
  waiting_approval: ["queued", "cancelled", "completed"],
  waiting_user_action: ["queued", "cancelled", "failed", "completed"],
  completed: [],
  failed: ["queued"],
  cancelled: [],
};

export const ACTIVE_TASK_STATUSES: ReadonlySet<BackgroundTaskStatus> = new Set([
  "queued",
  "running",
  "paused",
  "waiting_approval",
  "waiting_user_action",
]);

/** The notification a task should have right now, based on status + attempt. */
export function taskNotificationPhase(task: BackgroundTask): { phase: "wait" | "final"; key: string; entryId: string } | null {
  if (task.status !== "waiting_user_action" && task.status !== "completed" && task.status !== "failed") return null;
  const phase = task.status === "waiting_user_action" ? "wait" : "final";
  const attempt = Math.max(1, task.attempts || 1);
  return {
    phase,
    key: `bg_notify:${phase}:v1:${task.id}:${attempt}`,
    entryId: `entry_bg_notify_${phase}_${task.id}_${attempt}`,
  };
}

export function assertTaskTransition(taskId: string, from: BackgroundTaskStatus, to: BackgroundTaskStatus): void {
  if (from === to) return;
  if (!VALID_TRANSITIONS[from].includes(to)) {
    throw new CoreError(`后台任务 ${taskId} 不能从 ${from} 变为 ${to}`, "conflict");
  }
}

export class MemoryBackgroundTaskStore implements BackgroundTaskStore {
  private tasks = new Map<string, BackgroundTask>();
  private usage = new Map<string, { day: string; runs: number; tokens: number }>();

  async getTask(id: string): Promise<BackgroundTask | null> {
    const t = this.tasks.get(id);
    return t ? structuredClone(t) : null;
  }

  async putTask(task: BackgroundTask): Promise<void> {
    this.tasks.set(task.id, structuredClone(task));
  }

  async listTasks(limit = 50): Promise<BackgroundTask[]> {
    return [...this.tasks.values()]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
      .slice(0, limit)
      .map((t) => structuredClone(t));
  }

  async findActiveByDedupKey(dedupKey: string): Promise<BackgroundTask | null> {
    for (const task of this.tasks.values()) {
      if (task.dedup_key === dedupKey && ACTIVE_TASK_STATUSES.has(task.status)) {
        return structuredClone(task);
      }
    }
    return null;
  }

  async claimQueuedTask(task: BackgroundTask): Promise<boolean> {
    const current = this.tasks.get(task.id);
    if (!current || current.status !== "queued") return false;
    this.tasks.set(task.id, structuredClone(task));
    return true;
  }

  async listTasksByConversation(conversationId: string, limit = 50): Promise<BackgroundTask[]> {
    return [...this.tasks.values()]
      .filter((task) => task.conversation_id === conversationId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
      .slice(0, Math.max(1, Math.min(1000, limit)))
      .map((task) => structuredClone(task));
  }

  async listTasksByStatus(statuses: BackgroundTaskStatus[], limit = 50): Promise<BackgroundTask[]> {
    const wanted = new Set(statuses);
    return [...this.tasks.values()]
      .filter((task) => wanted.has(task.status))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
      .slice(0, Math.max(1, Math.min(1000, limit)))
      .map((task) => structuredClone(task));
  }

  async listPendingNotifications(limit = 50): Promise<BackgroundTask[]> {
    return [...this.tasks.values()]
      .filter((task) => task.notify?.status === "pending" || task.notify?.status === "delivering")
      .sort((a, b) => {
        const aAt = a.notify?.next_attempt_at || a.updated_at;
        const bAt = b.notify?.next_attempt_at || b.updated_at;
        return aAt.localeCompare(bAt) || a.id.localeCompare(b.id);
      })
      .slice(0, Math.max(1, Math.min(1000, limit)))
      .map((task) => structuredClone(task));
  }

  async listTasksNeedingNotification(): Promise<BackgroundTask[]> {
    return [...this.tasks.values()]
      .filter((task) => {
        const expected = taskNotificationPhase(task);
        return Boolean(expected && task.conversation_id && task.notify?.idempotency_key !== expected.key);
      })
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
      .map((task) => structuredClone(task));
  }

  async getDailyUsage(day: string): Promise<{ day: string; runs: number; tokens: number }> {
    return this.usage.get(day) ?? { day, runs: 0, tokens: 0 };
  }

  async addDailyUsage(day: string, runsDelta: number, tokensDelta: number): Promise<{ day: string; runs: number; tokens: number }> {
    const prev = await this.getDailyUsage(day);
    const next = { day, runs: prev.runs + runsDelta, tokens: prev.tokens + tokensDelta };
    this.usage.set(day, next);
    return next;
  }
}

export class BackgroundTaskLedger {
  constructor(
    readonly store: BackgroundTaskStore,
    private readonly now: () => string = () => new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
  ) {}

  async enqueue(input: {
    kind: BackgroundTaskKind;
    title: string;
    trigger: BackgroundTaskTrigger;
    dedup_key: string;
    requires_approval?: boolean;
    payload?: Json;
    conversation_id?: string;
    origin_run_id?: string;
    source_results?: Json;
  }): Promise<{ task: BackgroundTask; deduplicated: boolean }> {
    const existing = await this.store.findActiveByDedupKey(input.dedup_key);
    if (existing) return { task: existing, deduplicated: true };

    const at = this.now();
    const task: BackgroundTask = {
      id: `bgt_${randomHex(12)}`,
      kind: input.kind,
      title: input.title.trim() || input.kind,
      trigger: input.trigger,
      dedup_key: input.dedup_key,
      status: input.requires_approval ? "waiting_approval" : "queued",
      requires_approval: Boolean(input.requires_approval),
      approved_at: null,
      executor: "",
      payload: input.payload ?? {},
      ...(input.conversation_id ? { conversation_id: input.conversation_id } : {}),
      ...(input.origin_run_id ? { origin_run_id: input.origin_run_id } : {}),
      ...(input.source_results ? { source_results: input.source_results } : {}),
      result: null,
      error: "",
      tokens_used: 0,
      attempts: 0,
      recovered_from_crash: false,
      created_at: at,
      updated_at: at,
      started_at: null,
      finished_at: null,
    };
    await this.store.putTask(task);
    return { task, deduplicated: false };
  }

  async transition(id: string, status: BackgroundTaskStatus, patch: Partial<BackgroundTask> = {}): Promise<BackgroundTask> {
    const current = await this.store.getTask(id);
    if (!current) throw new CoreError(`后台任务 ${id} 不存在`, "not_found");
    assertTaskTransition(id, current.status, status);
    const at = this.now();
    const terminal = ["completed", "failed", "cancelled"].includes(status);
    let payload = patch.payload ?? current.payload;
    if (terminal && payload && typeof payload === "object" && !Array.isArray(payload) && "pending_source_ids" in payload) {
      const { pending_source_ids: _pending, ...rest } = payload as Record<string, Json>;
      payload = rest as Json;
    }
    const next: BackgroundTask = {
      ...current,
      ...patch,
      payload,
      status,
      updated_at: at,
      ...(status === "running" && !current.started_at ? { started_at: at } : {}),
      ...(status === "running" ? { attempts: current.attempts + 1 } : {}),
      ...(["completed", "failed", "cancelled"].includes(status) ? { finished_at: at } : {}),
    };
    await this.store.putTask(next);
    return next;
  }

  /** Atomic queued -> running claim; returns null when another worker won. */
  async claim(id: string): Promise<BackgroundTask | null> {
    const current = await this.store.getTask(id);
    if (!current || current.status !== "queued") return null;
    const at = this.now();
    const next: BackgroundTask = {
      ...current,
      status: "running",
      updated_at: at,
      started_at: current.started_at ?? at,
      attempts: current.attempts + 1,
    };
    return (await this.store.claimQueuedTask(next)) ? next : null;
  }

  /** Conditional patch while running: a concurrent cancel/pause is never overwritten. */
  async patchRunning(id: string, patch: Partial<BackgroundTask>): Promise<BackgroundTask | null> {
    const current = await this.store.getTask(id);
    if (!current || current.status !== "running") return current;
    const next: BackgroundTask = { ...current, ...patch, updated_at: this.now() };
    await this.store.putTask(next);
    return next;
  }

  /**
   * Mark a task ready for durable conversation delivery (idempotent per phase).
   * `wait` notifies when a run needs the user; `final` notifies when the same
   * task later finishes. The attempt number makes repeated waits distinct.
   */
  async markNotificationPending(id: string, phase?: "wait" | "final"): Promise<BackgroundTask | null> {
    const current = await this.store.getTask(id);
    // Mail/terminal tasks and acquisition's waiting_user_action both have notifications.
    if (!current || !current.conversation_id || !["completed", "failed", "waiting_user_action"].includes(current.status)) return null;
    const expected = taskNotificationPhase(current);
    if (!expected || (phase && phase !== expected.phase)) return current;
    if (current.notify?.idempotency_key === expected.key) {
      if (current.notify.status === "delivered" || current.notify.status === "pending" || current.notify.status === "delivering") {
        return current;
      }
    }
    // A still-undelivered wait instruction must not be replaced by the final
    // message. Deliver the wait first; the next reconcile adds the final.
    if (
      current.notify?.phase === "wait"
      && expected.phase === "final"
      && (current.notify.status === "pending" || current.notify.status === "delivering")
    ) {
      return current;
    }
    const next: BackgroundTask = {
      ...current,
      notify: {
        status: "pending",
        idempotency_key: expected.key,
        entry_id: expected.entryId,
        phase: expected.phase,
        payload: current.result ?? {},
        delivery_attempts: 0,
        busy_retries: 0,
        next_attempt_at: null,
        delivered_at: null,
        last_error: "",
      },
      updated_at: this.now(),
    };
    await this.store.putTask(next);
    return next;
  }

  /** Patch only the notification sub-state; leaves task status/result untouched. */
  async patchNotification(id: string, patch: Partial<TaskNotificationState>): Promise<BackgroundTask | null> {
    const current = await this.store.getTask(id);
    if (!current || !current.notify) return current;
    if (current.notify.status === "delivered" && patch.status && patch.status !== "delivered") return current;
    const next: BackgroundTask = {
      ...current,
      notify: { ...current.notify, ...patch },
      updated_at: this.now(),
    };
    await this.store.putTask(next);
    return next;
  }

  async pause(id: string): Promise<BackgroundTask> {
    return this.transition(id, "paused");
  }

  async resume(id: string, patch: Partial<BackgroundTask> = {}): Promise<BackgroundTask> {
    const current = await this.store.getTask(id);
    if (!current) throw new CoreError(`后台任务 ${id} 不存在`, "not_found");
    if (current.status === "waiting_approval" && !current.approved_at) {
      throw new CoreError("该任务等待审批，请先点击批准再恢复执行。", "conflict");
    }
    if (!["waiting_user_action", "paused", "failed", "waiting_approval"].includes(current.status)) {
      throw new CoreError(`任务当前状态为 ${current.status}，不能恢复`, "conflict");
    }
    // Acquisition tasks remember which sources suspended, so a resume retries only those instead
    // of re-running sources that already completed and possibly duplicating hours of work.
    const payload = current.payload && typeof current.payload === "object" && !Array.isArray(current.payload)
      ? current.payload as Record<string, Json>
      : {};
    const pending = current.kind === "job_acquisition" && Array.isArray(payload.pending_source_ids)
      ? (payload.pending_source_ids as Json[]).map(String).filter(Boolean)
      : [];
    const hasMarker = current.kind === "job_acquisition" && "pending_source_ids" in payload;
    const { pending_source_ids: _pendingIds, ...withoutPending } = payload;
    // Dropping the marker even when empty keeps a stale wait from narrowing a later retry.
    const selective = hasMarker
      ? { payload: { ...withoutPending, ...(pending.length ? { source_ids: pending } : {}) } as Json }
      : {};
    // The narrowed payload wins over a generic caller patch.
    return this.transition(id, "queued", { error: "", ...patch, ...selective });
  }

  async approve(id: string): Promise<BackgroundTask> {
    const current = await this.store.getTask(id);
    if (!current) throw new CoreError(`后台任务 ${id} 不存在`, "not_found");
    if (current.status !== "waiting_approval") {
      throw new CoreError(`任务当前状态为 ${current.status}，无需审批`, "conflict");
    }
    return this.transition(id, "queued", { approved_at: this.now() });
  }

  async cancel(id: string): Promise<BackgroundTask> {
    return this.transition(id, "cancelled");
  }

  /**
   * Called on companion startup: any task left in `running` from a killed/crashed
   * process is atomically requeued with `recovered_from_crash = true` so it resumes
   * safely without creating a duplicate task.
   */
  async recoverInterrupted(options: { maxAttempts?: number } = {}): Promise<BackgroundTask[]> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    const all = await this.store.listTasksByStatus(["running"], 1000);
    const recovered: BackgroundTask[] = [];
    for (const task of all) {
      if (task.status !== "running") continue;
      if (task.attempts >= maxAttempts) {
        recovered.push(await this.transition(task.id, "failed", {
          error: `超过最大重试次数（${maxAttempts} 次），任务执行中断。`,
        }));
        continue;
      }
      recovered.push(await this.transition(task.id, "queued", {
        recovered_from_crash: true,
        error: "上次进程退出时任务中断，已自动重新排队恢复。",
      }));
    }
    return recovered;
  }
}
