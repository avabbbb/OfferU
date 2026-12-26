// Companion Always-on Autonomous Scheduler (Hark+):
// Runs independently of the browser tab inside the Node companion process.
// Features:
//  - Startup crash recovery (requeues interrupted `running` tasks with zero duplication)
//  - Periodic scheduled tick (proactive reasoning + daily briefing + opportunity discovery)
//  - Debounced record-change event trigger
//  - Strict AutonomyPolicy (L0-L3) & daily token/run/concurrency budget enforcement
//  - Approval gating for external actions (follow_up_draft / mail send never fire unapproved)

import {
  AGENT_ACTOR,
  BackgroundTaskLedger,
  CoreError,
  classifyLlmError,
  checkAutonomyBudget,
  defaultAutonomyPolicy,
  detectProactiveSignals,
  discoverPublicOpportunities,
  distillPersonalSkill,
  draftEmail,
  isZeroLlmSchedule,
  label,
  listCareerSchedules,
  nowIso,
  recordCareerScheduleFailure,
  runCareerScheduleNow,
  runProactiveReasoningLoop,
  saveRecord,
  syncConnectedMailbox,
  syncUserTimeZoneFromStore,
  todayIso,
  type AutonomyPolicy,
  type BackgroundTask,
  type BackgroundTaskKind,
  type BackgroundTaskStore,
  type CoreStore,
  type Json,
  type MailClient,
  type ReasoningEngine,
  type SearchClient,
  type TaskNotifier,
} from "@offeru/core";
import type { AutonomySchedulerController } from "../career-os";

export type { AutonomySchedulerController };

export interface AutonomySchedulerDeps {
  store: CoreStore;
  taskStore: BackgroundTaskStore;
  getPolicy: () => Promise<AutonomyPolicy>;
  resolveEngine: (policy: AutonomyPolicy) => ReasoningEngine | null;
  search?: () => SearchClient | null;
  mail?: () => MailClient | null;
  /** Durable terminal-notification engine; wired after the scheduler exists. */
  notifier?: TaskNotifier | null;
  /** Job acquisition execution (P9a); absent means the task fails honestly. */
  jobAcquisition?: (task: BackgroundTask, ctx: { actor: string; now: string; today: string }) => Promise<{
    result: Json;
    tokens_used: number;
    needs_approval?: boolean;
    needs_user_action?: boolean;
    counted_run?: boolean;
  }>;
  /** Optional hook to auto-start timer on companion boot. */
  autoStart?: boolean;
}

/** 连续多少次模型失败（限流 / 服务出错 / 超时）后暂停后台任务。 */
export const MODEL_FAILURE_BREAKER = 3;

const WRITE_TASK_KINDS = new Set<BackgroundTaskKind>([
  "proactive_reasoning",
  "daily_briefing",
  "follow_up_draft",
  "skill_distillation",
  "mail_scan",
  "job_acquisition",
  "career_schedule",
]);

export class CompanionAutonomyScheduler implements AutonomySchedulerController {
  readonly ledger: BackgroundTaskLedger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private activeIds = new Set<string>();
  private running = false;
  private ticking = false;
  private lastScheduledTickMs = 0;
  private lastCompletedFingerprint = "";
  /** 连续几次因模型失败（429 / 5xx / 超时）结束的任务；成功一次清零。到 MODEL_FAILURE_BREAKER 次就暂停。 */
  private modelFailureStreak = 0;

  constructor(private readonly deps: AutonomySchedulerDeps) {
    this.ledger = new BackgroundTaskLedger(deps.taskStore, () => nowIso());
    if (deps.autoStart) this.start();
  }

  isRunning(): boolean {
    return this.running;
  }

  setNotifier(notifier: TaskNotifier | null): void {
    this.deps.notifier = notifier;
  }

  async recoverOnStartup(): Promise<BackgroundTask[]> {
    const recovered = await this.ledger.recoverInterrupted({ maxAttempts: 3 });
    await this.reconcileTerminalNotifications();
    await this.deps.notifier?.deliverPending();
    return recovered;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Light 60s heartbeat that checks policy.tick_minutes internally without busy spinning.
    this.timer = setInterval(() => {
      void this.tick({ manualTrigger: false }).catch(() => undefined);
    }, 60_000);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    this.running = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
  }

  /** Event-triggered hook: debounces rapid edits into a single proactive signal check. */
  notifyRecordChange(reason: string): void {
    if (!this.running) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      void this.enqueueSignalTask("event", reason).catch(() => undefined);
    }, 3_000);
    if (typeof this.debounceTimer.unref === "function") this.debounceTimer.unref();
  }

  private async enqueueSignalTask(trigger: "schedule" | "event" | "manual", reason: string): Promise<BackgroundTask | null> {
    await syncUserTimeZoneFromStore(this.deps.store);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today: todayIso() };
    const signals = await detectProactiveSignals(this.deps.store, ctx);
    const dedupKey = `proactive:${signals.fingerprint}`;
    const { task, deduplicated } = await this.ledger.enqueue({
      kind: "proactive_reasoning",
      title: `主动职业推理（${reason}）`,
      trigger,
      dedup_key: dedupKey,
      payload: { fingerprint: signals.fingerprint, reason },
    });
    return deduplicated ? null : task;
  }

  async tick(options: { manualTrigger?: boolean; forceReasoning?: boolean } = {}): Promise<{ processed: BackgroundTask[]; enqueued: BackgroundTask[]; skipped_reason?: string }> {
    if (this.ticking) return { processed: [], enqueued: [], skipped_reason: "已有后台任务在执行" };
    this.ticking = true;
    try {
      const result = await this.tickInternal(options);
      await this.reconcileTerminalNotifications();
      await this.deps.notifier?.deliverPending();
      return result;
    } finally {
      this.ticking = false;
    }
  }

  private async reconcileTerminalNotifications(): Promise<void> {
    const terminal = await this.deps.taskStore.listTasksNeedingNotification();
    for (const task of terminal) {
      if (task.kind !== "job_acquisition" || !task.conversation_id) continue;
      try {
        await this.ledger.markNotificationPending(task.id);
      } catch {
        // One bad row must not suppress other pending deliveries; retry next tick.
      }
    }
  }

  /**
   * The user's career schedules whose next_run_at (user-zone wall clock, YYYY-MM-DDTHH:mm) has come:
   * one ledger task per due time (dedup schedule:<id>:<next_run_at>), so a missed time runs once, not N times.
   */
  private async enqueueDueSchedules(policy: AutonomyPolicy): Promise<BackgroundTask[]> {
    const now = nowIso().slice(0, 16);
    const enqueued: BackgroundTask[] = [];
    for (const schedule of await listCareerSchedules(this.deps.store)) {
      const due = schedule.spec.next_run_at;
      if (!schedule.spec.enabled || !due || due > now) continue;
      const zeroLlm = isZeroLlmSchedule(schedule.spec);
      if (policy.level === "L0" && !zeroLlm) continue;
      if (schedule.spec.retry_after && schedule.spec.retry_after > now) continue;
      const failures = Math.max(0, schedule.spec.consecutive_failures ?? 0);
      const dedupKey = failures > 0 ? `schedule:${schedule.id}:${due}:retry:${failures}` : `schedule:${schedule.id}:${due}`;
      const { task, deduplicated } = await this.ledger.enqueue({
        kind: "career_schedule",
        title: `定时任务：${schedule.title}`,
        trigger: "schedule",
        dedup_key: dedupKey,
        payload: { schedule_id: schedule.id, due_at: due, ...(zeroLlm ? { zero_llm: true } : {}) },
      });
      if (!deduplicated) enqueued.push(task);
    }
    return enqueued;
  }

  private async tickInternal(options: { manualTrigger?: boolean; forceReasoning?: boolean } = {}): Promise<{ processed: BackgroundTask[]; enqueued: BackgroundTask[]; skipped_reason?: string }> {
    const policy = await this.deps.getPolicy().catch(() => defaultAutonomyPolicy());
    await syncUserTimeZoneFromStore(this.deps.store); // 后台巡检不经 HTTP，也按档案时区算「今天」和定时任务的到点时间
    const isZeroLlmTask = (task: BackgroundTask) => task.kind === "career_schedule"
      && (task.payload as Json | undefined)?.zero_llm === true;
    // Schedules are checked on every heartbeat (60s), not only every tick_minutes: 9:00 means 9:00.
    // 0-LLM schedules run even at L0 (daily briefing / triage focus / interview countdown / weekly review).
    const dueSchedules = policy.enabled ? await this.enqueueDueSchedules(policy) : [];
    if (!options.manualTrigger) {
      const intervalMs = Math.max(1, policy.tick_minutes) * 60_000;
      if (this.lastScheduledTickMs > 0 && Date.now() - this.lastScheduledTickMs < intervalMs) {
        const processed = await this.drainQueued(policy, todayIso(), options, (task) => task.kind === "career_schedule");
        return { processed, enqueued: dueSchedules, skipped_reason: `未到下次定时巡检间隔（${policy.tick_minutes} 分钟）` };
      }
      this.lastScheduledTickMs = Date.now();
    }
    const today = todayIso();
    const usage = await this.deps.taskStore.getDailyUsage(today);
    const budget = checkAutonomyBudget(policy, usage, { manualTrigger: options.manualTrigger, requiresWrite: true });
    if (!budget.allowed) {
      // L0 / exhausted budget: still drain explicit zero-LLM schedule tasks.
      const processed = await this.drainQueued(policy, today, options, isZeroLlmTask);
      return { processed, enqueued: dueSchedules, skipped_reason: budget.reason };
    }

    const enqueued: BackgroundTask[] = [...dueSchedules];
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today };

    // On scheduled / manual tick, check whether signals changed before enqueueing proactive reasoning (avoids idle no-op churn).
    const signals = await detectProactiveSignals(this.deps.store, ctx);
    const shouldEnqueueProactive = Boolean(options.forceReasoning)
      || Boolean(options.manualTrigger)
      || signals.fingerprint !== this.lastCompletedFingerprint;
    if (shouldEnqueueProactive) {
      const proactiveDedup = options.forceReasoning ? `proactive:force:${Date.now()}` : `proactive:${signals.fingerprint}`;
      const enq = await this.ledger.enqueue({
        kind: "proactive_reasoning",
        title: "跨岗位主动推理与策略更新",
        trigger: options.manualTrigger ? "manual" : "schedule",
        dedup_key: proactiveDedup,
        payload: { force: Boolean(options.forceReasoning), fingerprint: signals.fingerprint },
      });
      if (!enq.deduplicated) enqueued.push(enq.task);
    }

    // If L3 authorized automation & goal has discovery queries & search is available, queue daily discovery once/day.
    if ((policy.level === "L3" || options.manualTrigger) && signals.discovery_queries.length && this.deps.search?.()?.available) {
      const disc = await this.ledger.enqueue({
        kind: "opportunity_discovery",
        title: "公开渠道岗位机会发现",
        trigger: options.manualTrigger ? "manual" : "schedule",
        dedup_key: `discover:${today}:${signals.active_goal_id ?? 0}`,
        payload: { queries: signals.discovery_queries },
      });
      if (!disc.deduplicated) enqueued.push(disc.task);
    }

    const processed = await this.drainQueued(policy, today, options);
    return { processed, enqueued };
  }

  /** Drain queued tasks up to max_concurrent_background (not only the newest page). */
  private async drainQueued(
    policy: AutonomyPolicy,
    today: string,
    options: { manualTrigger?: boolean },
    only: (task: BackgroundTask) => boolean = () => true,
  ): Promise<BackgroundTask[]> {
    const queued = (await this.deps.taskStore.listTasksByStatus(["queued"], 1000)).reverse().filter(only);
    const processed: BackgroundTask[] = [];
    for (const task of queued) {
      if (this.activeIds.size >= Math.max(1, policy.max_concurrent_background)) break;
      const zeroLlmExempt = task.kind === "career_schedule" && (task.payload as Json | undefined)?.zero_llm === true;
      const latestUsage = await this.deps.taskStore.getDailyUsage(today);
      const check = zeroLlmExempt
        ? { allowed: true }
        : checkAutonomyBudget(policy, latestUsage, {
          manualTrigger: options.manualTrigger,
          requiresWrite: WRITE_TASK_KINDS.has(task.kind),
        });
      if (!check.allowed) break;
      processed.push(await this.runTaskById(task.id, { manualTrigger: options.manualTrigger }));
    }
    return processed;
  }

  async runTaskById(id: string, options: { manualTrigger?: boolean } = {}): Promise<BackgroundTask> {
    const existing = await this.deps.taskStore.getTask(id);
    if (!existing) throw new CoreError(`后台任务 ${id} 不存在`, "not_found");
    if (existing.status !== "queued" || this.activeIds.has(id)) return existing;

    const policy = await this.deps.getPolicy().catch(() => defaultAutonomyPolicy());
    const today = todayIso();
    const usage = await this.deps.taskStore.getDailyUsage(today);
    const claimed = await this.ledger.claim(id);
    if (!claimed) return (await this.deps.taskStore.getTask(id)) ?? existing;
    this.activeIds.add(id);
    const zeroLlmExempt = claimed.kind === "career_schedule"
      && (claimed.payload as Json | undefined)?.zero_llm === true;
    try {
      const engine = this.deps.resolveEngine(policy);
      const budget = zeroLlmExempt
        ? { allowed: true, reason: undefined }
        : checkAutonomyBudget(policy, usage, {
          manualTrigger: options.manualTrigger,
          requiresWrite: WRITE_TASK_KINDS.has(claimed.kind),
        });
      if (!budget.allowed) {
        return this.ledger.transition(id, "paused", { error: budget.reason || "超出预算上限" });
      }
      const prepared = await this.ledger.patchRunning(id, { executor: engine?.name ?? "rules_only", error: "" });
      if (!prepared || prepared.status !== "running") return prepared ?? claimed;

      const ctx = { actor: AGENT_ACTOR, now: nowIso(), today };
      const outcome = await this.executeTaskBody(prepared, engine, policy, usage, ctx, Boolean(options.manualTrigger));
      this.modelFailureStreak = 0;
      if (outcome.counted_run !== false && !zeroLlmExempt) {
        await this.deps.taskStore.addDailyUsage(today, 1, outcome.tokens_used);
      }
      if (claimed.kind === "proactive_reasoning" && typeof claimed.payload?.fingerprint === "string") {
        this.lastCompletedFingerprint = claimed.payload.fingerprint;
      }
      // Respect user pause/cancel that happened while running!
      const current = await this.deps.taskStore.getTask(id);
      if (current && (current.status !== "running" || current.attempts !== claimed.attempts)) {
        return current;
      }
      if (outcome.needs_approval) {
        return this.ledger.transition(id, "waiting_approval", {
          result: outcome.result,
          tokens_used: outcome.tokens_used,
          requires_approval: true,
        });
      }
      const outcomeStatus = outcome.result && typeof outcome.result === "object" && !Array.isArray(outcome.result)
        ? outcome.result.outcome_status
        : undefined;
      if (outcome.needs_user_action || outcomeStatus === "waiting_user_action") {
        const result = outcome.result && typeof outcome.result === "object" && !Array.isArray(outcome.result)
          ? outcome.result as Record<string, unknown>
          : {};
        const sourceResults = Array.isArray(result.source_results) ? result.source_results as Array<Record<string, unknown>> : [];
        const pendingSources = sourceResults
          .filter((item) => item.status === "waiting_user_action")
          .map((item) => String(item.source ?? ""))
          .filter(Boolean);
        const waiting = await this.ledger.transition(id, "waiting_user_action", {
          result: outcome.result,
          tokens_used: outcome.tokens_used,
          ...(pendingSources.length
            ? { payload: { ...(prepared.payload ?? {}), pending_source_ids: pendingSources } }
            : {}),
        });
        await this.handleWaitingUserAction(waiting);
        return waiting;
      }
      const failedOutcome = outcomeStatus === "failed";
      const terminal = await this.ledger.transition(id, failedOutcome ? "failed" : "completed", {
        result: outcome.result,
        tokens_used: outcome.tokens_used,
        ...(failedOutcome
          ? { error: String(outcome.result.error || "采集失败").slice(0, 400) }
          : {}),
      });
      await this.handleTerminal(terminal);
      return terminal;
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (claimed.kind === "career_schedule" && typeof claimed.payload?.schedule_id === "number") {
        await recordCareerScheduleFailure(this.deps.store, Number(claimed.payload.schedule_id), msg, {
          actor: AGENT_ACTOR,
          now: nowIso(),
          today,
        }).catch(() => null);
      }
      // 失败也算一次运行，计入每日上限：Key 坏了不会每 15 分钟无限重跑（0-LLM 豁免任务不占模型预算）。
      if (!zeroLlmExempt) await this.deps.taskStore.addDailyUsage(today, 1, 0).catch(() => undefined);
      const current = await this.deps.taskStore.getTask(id);
      if (current && (current.status !== "running" || current.attempts !== claimed.attempts)) return current;
      // 熔断：Key / 配置错了立刻暂停（重试只会一样失败）；限流、服务出错、超时连续 MODEL_FAILURE_BREAKER 次也暂停。
      // 暂停的任务占着去重键，同类任务不会再被排进来，等用户在后台任务里恢复。
      const { kind, detail } = classifyLlmError(cause);
      const modelFailure = kind !== "other" && kind !== "unsupported";
      this.modelFailureStreak = modelFailure ? this.modelFailureStreak + 1 : 0;
      if (kind === "auth" || kind === "config" || (modelFailure && this.modelFailureStreak >= MODEL_FAILURE_BREAKER)) {
        const reason = kind === "auth" || kind === "config"
          ? `模型服务不可用（${detail.slice(0, 200)}），已暂停后台任务；去「设置 › 模型服务」修好后恢复`
          : `模型连续 ${this.modelFailureStreak} 次失败（${detail.slice(0, 200)}），已暂停后台任务；稍后在后台任务里恢复`;
        return this.ledger.transition(id, "paused", { error: reason.slice(0, 400) });
      }
      const failed = await this.ledger.transition(id, "failed", { error: msg.slice(0, 400) });
      await this.handleTerminal(failed);
      return failed;
    } finally {
      this.activeIds.delete(id);
    }
  }

  private async handleTerminal(task: BackgroundTask): Promise<void> {
    if (task.kind !== "job_acquisition" || !task.conversation_id) return;
    if (task.status !== "completed" && task.status !== "failed") return;
    try {
      await this.deps.notifier?.onTaskTerminal(task);
    } catch {
      // The terminal state is already committed; reconcile retries the outbox.
    }
  }

  private async handleWaitingUserAction(task: BackgroundTask): Promise<void> {
    if (task.kind !== "job_acquisition" || !task.conversation_id) return;
    if (task.status !== "waiting_user_action") return;
    try {
      await this.deps.notifier?.onTaskTerminal(task);
    } catch {
      // Notification bookkeeping must never turn a recoverable wait into a failed task.
      // The next reconcile pass retries the pending notification.
    }
  }

  private async executeTaskBody(
    task: BackgroundTask,
    engine: ReasoningEngine | null,
    policy: AutonomyPolicy,
    usage: { day: string; runs: number; tokens: number },
    ctx: { actor: string; now: string; today: string },
    manualTrigger: boolean,
  ): Promise<{ result: Json; tokens_used: number; needs_approval?: boolean; needs_user_action?: boolean; counted_run?: boolean }> {
    const { kind, payload } = task;
    if (kind === "proactive_reasoning" || kind === "daily_briefing") {
      const loop = await runProactiveReasoningLoop(this.deps.store, ctx, {
        engine,
        policy,
        usage,
        force: Boolean(payload.force) || kind === "daily_briefing",
        manualTrigger,
      });
      return {
        result: {
          ran_reasoning: loop.ran_reasoning,
          skipped_reason: loop.skipped_reason ?? null,
          created_count: loop.created_insights.length,
          created_ids: loop.created_insights.map((i) => i.id),
          deduplicated_count: loop.deduplicated_count,
          executor: loop.executor ?? null,
          origin: loop.origin ?? null,
          duration_ms: loop.duration_ms,
        },
        tokens_used: loop.tokens_used,
        counted_run: loop.ran_reasoning,
      };
    }

    if (kind === "career_schedule") {
      // Same execution as 「立即运行」: writes the schedule doc (run_count, last_run_at, next_run_at,
      // last_summary) as a change row; the task result is the receipt.
      const ran = await runCareerScheduleNow(this.deps.store, Number(payload.schedule_id), ctx, { engine });
      return {
        result: {
          schedule_id: ran.schedule.id,
          title: ran.schedule.title,
          due_at: typeof payload.due_at === "string" ? payload.due_at : null,
          summary: ran.summary,
          next_run_at: ran.schedule.spec.next_run_at,
          change_id: ran.change_id,
        },
        tokens_used: Number(ran.details.tokens_used) || 0,
      };
    }

    if (kind === "opportunity_discovery") {
      const queries = Array.isArray(payload.queries) ? payload.queries.map(String) : undefined;
      const discovered = await discoverPublicOpportunities(this.deps.store, this.deps.search?.(), { queries });
      return { result: discovered as unknown as Json, tokens_used: 0 };
    }

    if (kind === "job_acquisition") {
      if (!this.deps.jobAcquisition) {
        return {
          result: {
            outcome_status: "failed",
            error: "当前运行环境未启用实习僧采集执行器",
            total_fetched: 0,
            created_count: 0,
            skipped_count: 0,
          },
          tokens_used: 0,
        };
      }
      return this.deps.jobAcquisition(task, ctx);
    }

    if (kind === "follow_up_draft") {
      // H1.3: If user already approved the prepared draft, finalize cleanly instead of creating duplicate drafts forever!
      if (task.approved_at) {
        return {
          result: {
            ...(task.result && typeof task.result === "object" ? task.result : {}),
            approved_at: task.approved_at,
            approval_note: "用户已确认跟进草稿（仍需在岗位详情邮件卡片或邮箱客户端由本人最终发送）。",
          },
          tokens_used: 0,
          needs_approval: false,
          counted_run: false,
        };
      }
      const jobId = Number(payload.job_id);
      if (!Number.isInteger(jobId) || jobId <= 0) {
        return { result: { message: "缺少有效 job_id，未生成草稿" }, tokens_used: 0 };
      }
      try {
        const drafted = await draftEmail({ store: this.deps.store, ctx }, jobId);
        // Always stop at waiting_approval before anything external could happen!
        return {
          result: { ...drafted, approval_note: "跟进邮件草稿已生成，发送前必须由你审核确认。" } as unknown as Json,
          tokens_used: 0,
          needs_approval: true,
        };
      } catch {
        // No HR email in JD yet: save an editable follow-up draft doc and pause for user review & approval.
        const job = await this.deps.store.get("job", jobId);
        const jobTitle = job ? label(job) : `岗位 #${jobId}`;
        const saved = await saveRecord(this.deps.store, {
          type: "doc",
          data: {
            kind: "email",
            job_id: jobId,
            title: `跟进邮件草稿 · ${jobTitle}`,
            body: `收件人：【待补充 HR 邮箱】\n主题：关于「${jobTitle}」投递进度跟进\n\n您好：\n\n此前已投递贵司「${jobTitle}」岗位，想礼貌跟进一下目前的筛选或面试进展。近期我也补充了相关项目进展，如有需要可随时提供最新简历。\n\n期待您的回复，感谢！`,
          },
        }, ctx);
        return {
          result: {
            doc_id: saved.record.id,
            job_id: jobId,
            missing: ["收件人邮箱"],
            approval_note: "跟进草稿已生成，补充收件人并确认后才可发送。",
          },
          tokens_used: 0,
          needs_approval: true,
        };
      }
    }

    if (kind === "skill_distillation") {
      const distilled = await distillPersonalSkill(this.deps.store, {
        task_type: typeof payload.task_type === "string" ? payload.task_type : undefined,
        focus: typeof payload.focus === "string" ? payload.focus : undefined,
      }, engine, ctx);
      return {
        result: {
          skill_doc_id: distilled.skill.id,
          skill_id: distilled.skill.spec.skill_id,
          title: distilled.skill.title,
          status: distilled.skill.spec.status,
        },
        tokens_used: distilled.reasoning.tokens_used,
      };
    }

    if (kind === "mail_scan") {
      const client = this.deps.mail?.() ?? null;
      if (!client) return { result: { skipped: true, reason: "未连接邮箱" }, tokens_used: 0 };
      const report = await syncConnectedMailbox(this.deps.store, client, ctx, { engine });
      // The real model spend of this scan (two-stage triage + extraction), not 0.
      return { result: report as unknown as Json, tokens_used: report.progress?.tokens_used ?? 0 };
    }

    return { result: { kind, note: "已完成检查" }, tokens_used: 0 };
  }
}
