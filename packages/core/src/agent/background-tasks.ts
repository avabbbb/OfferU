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
  | "mail_scan";

export type BackgroundTaskStatus =
  | "queued"
  | "running"
  | "paused"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type BackgroundTaskTrigger = "schedule" | "event" | "manual";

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
}

export interface BackgroundTaskStore {
  getTask(id: string): Promise<BackgroundTask | null>;
  putTask(task: BackgroundTask): Promise<void>;
  listTasks(limit?: number): Promise<BackgroundTask[]>;
  findActiveByDedupKey(dedupKey: string): Promise<BackgroundTask | null>;
  getDailyUsage(day: string): Promise<{ day: string; runs: number; tokens: number }>;
  addDailyUsage(day: string, runsDelta: number, tokensDelta: number): Promise<{ day: string; runs: number; tokens: number }>;
}

const VALID_TRANSITIONS: Readonly<Record<BackgroundTaskStatus, readonly BackgroundTaskStatus[]>> = {
  queued: ["running", "paused", "waiting_approval", "cancelled", "failed"],
  running: ["completed", "failed", "paused", "waiting_approval", "cancelled", "queued"],
  paused: ["queued", "cancelled"],
  waiting_approval: ["queued", "cancelled", "completed"],
  completed: [],
  failed: ["queued"],
  cancelled: [],
};

export const ACTIVE_TASK_STATUSES: ReadonlySet<BackgroundTaskStatus> = new Set([
  "queued",
  "running",
  "paused",
  "waiting_approval",
]);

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
    const next: BackgroundTask = {
      ...current,
      ...patch,
      status,
      updated_at: at,
      ...(status === "running" && !current.started_at ? { started_at: at } : {}),
      ...(status === "running" ? { attempts: current.attempts + 1 } : {}),
      ...(["completed", "failed", "cancelled"].includes(status) ? { finished_at: at } : {}),
    };
    await this.store.putTask(next);
    return next;
  }

  async pause(id: string): Promise<BackgroundTask> {
    return this.transition(id, "paused");
  }

  async resume(id: string): Promise<BackgroundTask> {
    const current = await this.store.getTask(id);
    if (!current) throw new CoreError(`后台任务 ${id} 不存在`, "not_found");
    if (current.status === "waiting_approval" && !current.approved_at) {
      throw new CoreError("该任务等待审批，请先点击批准再恢复执行。", "conflict");
    }
    return this.transition(id, "queued", { error: "" });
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
  async recoverInterrupted(): Promise<BackgroundTask[]> {
    const all = await this.store.listTasks(200);
    const recovered: BackgroundTask[] = [];
    for (const task of all) {
      if (task.status === "running") {
        const next = await this.transition(task.id, "queued", {
          recovered_from_crash: true,
          error: "上次进程退出时任务中断，已自动重新排队恢复。",
        });
        recovered.push(next);
      }
    }
    return recovered;
  }
}
