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
  checkAutonomyBudget,
  defaultAutonomyPolicy,
  detectProactiveSignals,
  discoverPublicOpportunities,
  distillPersonalSkill,
  draftEmail,
  label,
  nowIso,
  runProactiveReasoningLoop,
  saveRecord,
  syncConnectedMailbox,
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
  /** Optional hook to auto-start timer on companion boot. */
  autoStart?: boolean;
}

const WRITE_TASK_KINDS = new Set<BackgroundTaskKind>([
  "proactive_reasoning",
  "daily_briefing",
  "follow_up_draft",
  "skill_distillation",
  "mail_scan",
]);

export class CompanionAutonomyScheduler implements AutonomySchedulerController {
  readonly ledger: BackgroundTaskLedger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private activeIds = new Set<string>();
  private running = false;
  private lastScheduledTickMs = 0;
  private lastCompletedFingerprint = "";

  constructor(private readonly deps: AutonomySchedulerDeps) {
    this.ledger = new BackgroundTaskLedger(deps.taskStore, () => nowIso());
    if (deps.autoStart) this.start();
  }

  isRunning(): boolean {
    return this.running;
  }

  async recoverOnStartup(): Promise<BackgroundTask[]> {
    return this.ledger.recoverInterrupted();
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
    const policy = await this.deps.getPolicy().catch(() => defaultAutonomyPolicy());
    if (!options.manualTrigger) {
      const intervalMs = Math.max(1, policy.tick_minutes) * 60_000;
      if (this.lastScheduledTickMs > 0 && Date.now() - this.lastScheduledTickMs < intervalMs) {
        return { processed: [], enqueued: [], skipped_reason: `未到下次定时巡检间隔（${policy.tick_minutes} 分钟）` };
      }
      this.lastScheduledTickMs = Date.now();
    }
    const today = todayIso();
    const usage = await this.deps.taskStore.getDailyUsage(today);
    const budget = checkAutonomyBudget(policy, usage, { manualTrigger: options.manualTrigger, requiresWrite: true });
    if (!budget.allowed) {
      return { processed: [], enqueued: [], skipped_reason: budget.reason };
    }

    const enqueued: BackgroundTask[] = [];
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

    // Drain queued tasks up to max_concurrent_background.
    const all = await this.deps.taskStore.listTasks(50);
    const queued = all.filter((t) => t.status === "queued").reverse();
    const processed: BackgroundTask[] = [];
    for (const task of queued) {
      if (this.activeIds.size >= policy.max_concurrent_background) break;
      const latestUsage = await this.deps.taskStore.getDailyUsage(today);
      const check = checkAutonomyBudget(policy, latestUsage, {
        manualTrigger: options.manualTrigger,
        requiresWrite: WRITE_TASK_KINDS.has(task.kind),
      });
      if (!check.allowed) break;
      processed.push(await this.runTaskById(task.id, { manualTrigger: options.manualTrigger }));
    }

    return { processed, enqueued };
  }

  async runTaskById(id: string, options: { manualTrigger?: boolean } = {}): Promise<BackgroundTask> {
    const existing = await this.deps.taskStore.getTask(id);
    if (!existing) throw new CoreError(`后台任务 ${id} 不存在`, "not_found");
    if (existing.status !== "queued") return existing;

    const policy = await this.deps.getPolicy().catch(() => defaultAutonomyPolicy());
    const today = todayIso();
    const usage = await this.deps.taskStore.getDailyUsage(today);
    const budget = checkAutonomyBudget(policy, usage, {
      manualTrigger: options.manualTrigger,
      requiresWrite: WRITE_TASK_KINDS.has(existing.kind),
    });
    if (!budget.allowed) {
      return this.ledger.transition(id, "paused", { error: budget.reason || "超出预算上限" });
    }

    this.activeIds.add(id);
    const engine = this.deps.resolveEngine(policy);
    await this.ledger.transition(id, "running", { executor: engine?.name ?? "rules_only", error: "" });

    try {
      const ctx = { actor: AGENT_ACTOR, now: nowIso(), today };
      const outcome = await this.executeTaskBody(existing, engine, policy, usage, ctx, Boolean(options.manualTrigger));
      if (outcome.counted_run !== false) {
        await this.deps.taskStore.addDailyUsage(today, 1, outcome.tokens_used);
      }
      if (existing.kind === "proactive_reasoning" && typeof existing.payload?.fingerprint === "string") {
        this.lastCompletedFingerprint = existing.payload.fingerprint;
      }
      // Respect user pause/cancel that happened while running!
      const current = await this.deps.taskStore.getTask(id);
      if (current && (current.status === "cancelled" || current.status === "paused")) {
        return current;
      }
      if (outcome.needs_approval) {
        return this.ledger.transition(id, "waiting_approval", {
          result: outcome.result,
          tokens_used: outcome.tokens_used,
          requires_approval: true,
        });
      }
      return this.ledger.transition(id, "completed", {
        result: outcome.result,
        tokens_used: outcome.tokens_used,
      });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const current = await this.deps.taskStore.getTask(id);
      if (current && current.status === "cancelled") return current;
      return this.ledger.transition(id, "failed", { error: msg.slice(0, 400) });
    } finally {
      this.activeIds.delete(id);
    }
  }

  private async executeTaskBody(
    task: BackgroundTask,
    engine: ReasoningEngine | null,
    policy: AutonomyPolicy,
    usage: { day: string; runs: number; tokens: number },
    ctx: { actor: string; now: string; today: string },
    manualTrigger: boolean,
  ): Promise<{ result: Json; tokens_used: number; needs_approval?: boolean; counted_run?: boolean }> {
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

    if (kind === "opportunity_discovery") {
      const queries = Array.isArray(payload.queries) ? payload.queries.map(String) : undefined;
      const discovered = await discoverPublicOpportunities(this.deps.store, this.deps.search?.(), { queries });
      return { result: discovered as unknown as Json, tokens_used: 0 };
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
      return { result: report as unknown as Json, tokens_used: 0 };
    }

    return { result: { kind, note: "已完成检查" }, tokens_used: 0 };
  }
}
