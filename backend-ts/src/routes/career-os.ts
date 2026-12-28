// /api/agent/* Hark+ Career OS routes:
//  - Long-term Career Goals (/api/agent/goals)
//  - Hierarchical Memory Governance (/api/agent/memory/layers, /promote)
//  - Dynamic / Generative Business Panels (/api/agent/panels, /generate)
//  - Hybrid Proactive Reasoning & Insights (/api/agent/proactive/think, /insights/:id/status)
//  - Public Opportunity Discovery (/api/agent/opportunities/discover)
//  - RSI & Skill Distillation (/api/agent/rsi/*)
//  - Autonomy Governance & Always-on Background Tasks (/api/agent/autonomy, /api/agent/background/*)
// Runtime-agnostic: zero node:* imports, runs on Node companion and browser local-web.

import type { Hono } from "hono";
import {
  AGENT_ACTOR,
  USER_ACTOR,
  BackgroundTaskLedger,
  CAREER_LIFECYCLE_LABELS,
  type BackgroundTask,
  CoreError,
  MemoryBackgroundTaskStore,
  applyGroundedResumeDiff,
  applyProductDreamActions,
  buildByoaContextPack,
  buildGroundedResumeDiff,
  buildInfraTelemetrySnapshot,
  buildInterviewPrepPlan,
  buildRsiCompoundingLedger,
  catchUpCareerSchedules,
  clearSampleCareerWorkspace,
  confirmCandidateFactMemory,
  curateRsiFeedback,
  debriefInterviewAndEvolve,
  defaultAutonomyPolicy,
  deleteCareerSchedule,
  discoverPublicOpportunities,
  distillPersonalSkill,
  executeByoaBatch,
  exportSkillMarkdown,
  generateDynamicPanel,
  getActiveCareerGoal,
  getPerceptibleInboxFeed,
  globalPromptCache,
  ingestJobEmails,
  resolvePendingInboxItem,
  undoInboxItem,
  listCareerGoals,
  listCareerSchedules,
  listDistilledSkills,
  listEvaluatedPanels,
  listUnifiedSkills,
  listProactiveInsights,
  listRsiFeedback,
  llmClientToReasoningEngine,
  loadAggregatedInboxFeed,
  loadAllSkills,
  materializeGroundedResumeDoc,
  normalizeAutonomyPolicy,
  nowIso,
  parseImportedSkillMarkdown,
  previewProductDreaming,
  promoteMemoryToGlobal,
  recordRsiFeedback,
  replyToPanel,
  restorePanelVersion,
  runCareerScheduleNow,
  runGroundedResumeWorkflow,
  runInstantZeroTokenTriage,
  runProactiveReasoningLoop,
  runRoleIntelligence,
  computeTriageDiff,
  normalizeScreeningRules,
  runZeroTokenJobTriage,
  saveDynamicPanel,
  saveRecord,
  seedSampleCareerWorkspace,
  updatePanelLayout,
  setDistilledSkillActivation,
  setInsightStatus,
  skillCatalog,
  summarizeLayeredMemory,
  syncConnectedMailbox,
  todayIso,
  toggleCareerSchedule,
  transitionCareerLifecycle,
  updateGoalItemStatus,
  upsertCareerGoal,
  upsertCareerSchedule,
  upsertPersonalSpecialty,
  verifyDistilledSkillAB,
  type AutonomyPolicy,
  type BackgroundTaskKind,
  type CareerLifecyclePhase,
  type GoalItemStatus,
  type InboxSyncReport,
  type InsightStatus,
  type Json,
  type RawInboxEmail,
  type ReasoningEngine,
} from "@offeru/core";

import {
  agentContext,
  BodyTooLarge,
  jsonBody,
  requestContext,
  requireUserActor,
  type AppDeps,
  type AppEnv,
  type AutonomySchedulerController,
  type SuperAgentDescriptor,
  type SuperAgentHealth,
  type SuperAgentService,
} from "../app-context";
import { callTool } from "../tools";
import { toolRuntime } from "./tools";

export type { AutonomySchedulerController, SuperAgentDescriptor, SuperAgentHealth, SuperAgentService };

const fallbackLedgers = new WeakMap<AppDeps, BackgroundTaskLedger>();

function getLedger(deps: AppDeps): BackgroundTaskLedger {
  if (deps.autonomyScheduler) return deps.autonomyScheduler.ledger;
  let ledger = fallbackLedgers.get(deps);
  if (!ledger) {
    ledger = new BackgroundTaskLedger(new MemoryBackgroundTaskStore(), () => nowIso());
    fallbackLedgers.set(deps, ledger);
  }
  return ledger;
}

function backgroundTaskView(task: BackgroundTask) {
  const result = task.result && typeof task.result === "object" && !Array.isArray(task.result) ? task.result : {};
  const payload = task.payload && typeof task.payload === "object" && !Array.isArray(task.payload) ? task.payload : {};
  return {
    task_id: task.id,
    kind: task.kind,
    title: task.title,
    status: task.status,
    conversation_id: task.conversation_id ?? "",
    source_ids: Array.isArray(payload.source_ids) ? payload.source_ids : [],
    keywords: Array.isArray(payload.keywords) ? payload.keywords : [],
    location: typeof payload.location === "string" ? payload.location : "",
    max_results: typeof payload.max_results === "number" ? payload.max_results : null,
    outcome_status: typeof result.outcome_status === "string" ? result.outcome_status : null,
    total_fetched: typeof result.total_fetched === "number" ? result.total_fetched : 0,
    created_count: typeof result.created_count === "number" ? result.created_count : 0,
    skipped_count: typeof result.skipped_count === "number" ? result.skipped_count : 0,
    batch_tag: typeof result.batch_tag === "string" ? result.batch_tag : "",
    warnings: Array.isArray(result.warnings) ? result.warnings.map(String) : [],
    error: task.error,
    notification: task.notify
      ? {
        status: task.notify.status,
        delivery_attempts: task.notify.delivery_attempts,
        busy_retries: task.notify.busy_retries,
        next_attempt_at: task.notify.next_attempt_at,
        delivered_at: task.notify.delivered_at,
        last_error: task.notify.last_error,
      }
      : null,
    updated_at: task.updated_at,
  };
}

/** Resolve active ReasoningEngine: respects preferred_executor (auto | builtin | external). */
export function resolveReasoningEngine(deps: AppDeps, policy: AutonomyPolicy, preferredExternalId?: string): ReasoningEngine | null {
  const builtin = () => llmClientToReasoningEngine(deps.llm?.() ?? null);
  const external = () => deps.superAgent?.engine(preferredExternalId) ?? null;

  if (policy.preferred_executor === "builtin") return builtin();
  if (policy.preferred_executor === "external") return external() ?? builtin();
  // "auto": try BYOK built-in first; automatically inherit authenticated local Super Agent if no BYOK key!
  return builtin() ?? external();
}

export async function currentAutonomyPolicy(deps: AppDeps): Promise<AutonomyPolicy> {
  if (!deps.config) return defaultAutonomyPolicy();
  const cfg = await deps.config.get().catch(() => null);
  return normalizeAutonomyPolicy(cfg?.autonomy_policy);
}

function positiveIdParam(raw: string | undefined, field = "id"): number {
  const n = Number(raw);
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
    throw new CoreError(`${field} 必须是正整数`, "invalid");
  }
  return n;
}

export function registerCareerOs(app: Hono<AppEnv>): void {
  // ---- 1. Career Goals ----

  app.get("/api/agent/goals", async (c) => {
    const store = c.get("deps").store;
    const [active, goals] = await Promise.all([getActiveCareerGoal(store), listCareerGoals(store)]);
    return c.json({ active, goals });
  });

  app.post("/api/agent/goals", async (c) => {
    const body = await jsonBody(c) as Json;
    const ctx = requestContext(c);
    const result = await upsertCareerGoal(c.get("deps").store, body as unknown as Parameters<typeof upsertCareerGoal>[1], ctx);
    c.get("deps").autonomyScheduler?.notifyRecordChange("goal_updated");
    return c.json(result);
  });

  app.post("/api/agent/goals/lifecycle", async (c) => {
    const body = await jsonBody(c) as Json;
    const phase = String(body.phase ?? "").trim() as CareerLifecyclePhase;
    const allowed: CareerLifecyclePhase[] = [
      "daily_intern",
      "summer_intern",
      "return_offer_defense",
      "campus_recruit",
      "career_growth",
    ];
    if (!allowed.includes(phase)) {
      throw new CoreError(`不支持的职业周期阶段 ${phase}（支持 ${allowed.join(" / ")}）`, "invalid");
    }
    const ctx = requestContext(c);
    const result = await transitionCareerLifecycle(c.get("deps").store, phase, ctx, {
      offerLabel: typeof body.offer_label === "string" ? body.offer_label : undefined,
      strategyNote: typeof body.strategy_note === "string" ? body.strategy_note : undefined,
    });
    c.get("deps").autonomyScheduler?.notifyRecordChange("goal_lifecycle_transition");
    return c.json({ ...result, phase_label: CAREER_LIFECYCLE_LABELS[phase] });
  });

  app.post("/api/agent/goals/:id/items/:bucket/:itemId", async (c) => {
    const body = await jsonBody(c) as Json;
    const id = positiveIdParam(c.req.param("id"), "goal_id");
    const bucket = c.req.param("bucket");
    if (bucket !== "milestones" && bucket !== "learning_tasks") {
      throw new CoreError("bucket 只能是 milestones 或 learning_tasks", "invalid");
    }
    const ctx = requestContext(c);
    const result = await updateGoalItemStatus(
      c.get("deps").store,
      id,
      bucket,
      c.req.param("itemId"),
      String(body.status ?? "done") as GoalItemStatus,
      ctx,
    );
    return c.json(result);
  });

  // ---- 2. Hierarchical Memory Governance ----

  app.get("/api/agent/memory/layers", async (c) => {
    return c.json(await summarizeLayeredMemory(c.get("deps").store));
  });

  app.post("/api/agent/memory/:id/promote", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "memory_id");
    const ctx = requestContext(c);
    const result = await promoteMemoryToGlobal(c.get("deps").store, id, ctx);
    c.get("deps").autonomyScheduler?.notifyRecordChange("memory_promoted");
    return c.json(result);
  });

  // ---- 3. Dynamic / Generative Business Panels ----

  app.get("/api/agent/panels", async (c) => {
    const ctx = requestContext(c);
    const tagParam = c.req.query("tag") || "";
    const panelIdParam = Number(c.req.query("panel_id") || 0);
    const map: Record<number, string> = {};
    if (tagParam) {
      if (panelIdParam > 0) map[panelIdParam] = tagParam;
      else {
        const docs = (await c.get("deps").store.all("doc")).filter((d) => d.kind === "panel");
        for (const doc of docs) map[doc.id] = tagParam;
      }
    }
    const panels = await listEvaluatedPanels(c.get("deps").store, ctx, map);
    return c.json({ panels });
  });

  app.post("/api/agent/panels", async (c) => {
    const body = await jsonBody(c) as Json;
    const ctx = requestContext(c);
    return c.json(await saveDynamicPanel(c.get("deps").store, {
      id: typeof body.id === "number" ? body.id : undefined,
      title: String(body.title ?? ""),
      spec: body.spec,
    }, ctx));
  });

  app.post("/api/agent/panels/generate", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy, typeof body.executor === "string" ? body.executor : undefined);
    const ctx = agentContext(c);
    const result = await generateDynamicPanel(deps.store, String(body.prompt ?? ""), engine, ctx);
    await getLedger(deps).store.addDailyUsage(todayIso(), 1, result.reasoning.tokens_used);
    return c.json(result);
  });

  app.post("/api/agent/panels/:id/reply", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "panel_id");
    const body = await jsonBody(c) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy, typeof body.executor === "string" ? body.executor : undefined);
    const ctx = requestContext(c);
    return c.json(await replyToPanel(deps.store, id, String(body.message ?? ""), engine, ctx));
  });

  app.post("/api/agent/panels/:id/restore", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "panel_id");
    const body = await jsonBody(c) as Json;
    const ctx = requestContext(c);
    return c.json(await restorePanelVersion(c.get("deps").store, id, String(body.version_id ?? "latest"), ctx));
  });

  app.patch("/api/agent/panels/:id", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "panel_id");
    const body = await jsonBody(c) as Json;
    const ctx = requestContext(c);
    return c.json(await updatePanelLayout(c.get("deps").store, id, {
      ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
      ...(body.size === "wide" || body.size === "compact" ? { size: body.size } : {}),
      ...(typeof body.order === "number" ? { order: body.order } : {}),
      ...(typeof body.title === "string" ? { title: body.title } : {}),
    }, ctx));
  });

  // ---- 4. Hybrid Proactive Loop & Insights ----

  app.post("/api/agent/proactive/think", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const ledger = getLedger(deps);
    const today = todayIso();
    const usage = await ledger.store.getDailyUsage(today);
    const engine = resolveReasoningEngine(deps, policy, typeof body.executor === "string" ? body.executor : undefined);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today };
    const result = await runProactiveReasoningLoop(deps.store, ctx, {
      engine,
      policy,
      usage,
      force: body.force !== false,
      manualTrigger: true,
      maxInsights: typeof body.max_insights === "number" ? body.max_insights : 3,
    });
    if (result.ran_reasoning) {
      await ledger.store.addDailyUsage(today, 1, result.tokens_used);
    }
    return c.json(result);
  });

  app.get("/api/agent/insights", async (c) => {
    const status = c.req.query("status") as InsightStatus | undefined;
    return c.json({ insights: await listProactiveInsights(c.get("deps").store, status) });
  });

  app.post("/api/agent/insights/:id/status", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "insight_id");
    const body = await jsonBody(c) as Json;
    const status = String(body.status ?? "").trim() as InsightStatus;
    if (!["active", "adopted", "dismissed"].includes(status)) {
      throw new CoreError("status 只能是 active / adopted / dismissed", "invalid");
    }
    const ctx = requestContext(c);
    return c.json(await setInsightStatus(c.get("deps").store, id, status, ctx));
  });

  // ---- 5. Public Opportunity Discovery ----

  app.post("/api/agent/opportunities/discover", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const queries = Array.isArray(body.queries) ? body.queries.map(String) : undefined;
    const limit = typeof body.limit_per_query === "number" ? body.limit_per_query : 6;
    return c.json(await discoverPublicOpportunities(deps.store, deps.search?.(), { queries, limitPerQuery: limit }));
  });

  // ---- 6. RSI & Skill Distillation ----

  app.get("/api/agent/rsi/overview", async (c) => {
    const store = c.get("deps").store;
    const [skills, feedbacks, compounding_ledger] = await Promise.all([
      listDistilledSkills(store),
      listRsiFeedback(store),
      buildRsiCompoundingLedger(store),
    ]);
    const curated = curateRsiFeedback(feedbacks);
    return c.json({
      skills,
      feedbacks,
      compounding_ledger,
      curator_summary: {
        total: curated.total,
        admitted_count: curated.admitted.length,
        filtered_count: curated.total - curated.admitted.length,
        noise_rejection_rate: curated.noise_rejection_rate,
      },
    });
  });

  app.get("/api/agent/rsi/ledger", async (c) => {
    return c.json(await buildRsiCompoundingLedger(c.get("deps").store));
  });

  app.post("/api/agent/rsi/feedback", async (c) => {
    const body = await jsonBody(c) as Json;
    const ctx = requestContext(c);
    return c.json(await recordRsiFeedback(c.get("deps").store, {
      run_id: typeof body.run_id === "string" ? body.run_id : undefined,
      task_type: String(body.task_type ?? "interview-prep"),
      feedback_quote: String(body.feedback_quote ?? ""),
      failure_attribution: typeof body.failure_attribution === "string" ? body.failure_attribution : undefined,
      expected_behavior: typeof body.expected_behavior === "string" ? body.expected_behavior : undefined,
      job_id: typeof body.job_id === "number" ? body.job_id : null,
    }, ctx));
  });

  app.post("/api/agent/rsi/distill", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy, typeof body.executor === "string" ? body.executor : undefined);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today: todayIso() };
    const result = await distillPersonalSkill(deps.store, {
      task_type: typeof body.task_type === "string" ? body.task_type : undefined,
      focus: typeof body.focus === "string" ? body.focus : undefined,
      existing_doc_id: typeof body.existing_doc_id === "number" ? body.existing_doc_id : null,
    }, engine, ctx);
    await getLedger(deps).store.addDailyUsage(todayIso(), 1, result.reasoning.tokens_used);
    return c.json(result);
  });

  app.post("/api/agent/rsi/skills/:id/verify", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "skill_id");
    const body = await jsonBody(c) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy, typeof body.executor === "string" ? body.executor : undefined);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today: todayIso() };
    const result = await verifyDistilledSkillAB(deps.store, id, {
      test_prompt: typeof body.test_prompt === "string" ? body.test_prompt : undefined,
      rubric: Array.isArray(body.rubric) ? body.rubric.map(String) : undefined,
    }, engine, ctx);
    return c.json(result);
  });

  app.post("/api/agent/rsi/skills/:id/activate", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "skill_id");
    const ctx = requestContext(c);
    return c.json(await setDistilledSkillActivation(c.get("deps").store, id, "activate", ctx));
  });

  app.post("/api/agent/rsi/skills/:id/rollback", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "skill_id");
    const ctx = requestContext(c);
    return c.json(await setDistilledSkillActivation(c.get("deps").store, id, "rollback", ctx));
  });

  app.post("/api/agent/rsi/specialties", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy, typeof body.executor === "string" ? body.executor : undefined);
    const ctx = requestContext(c);
    const result = await upsertPersonalSpecialty(deps.store, {
      doc_id: typeof body.doc_id === "number" ? body.doc_id : null,
      skill_id: typeof body.skill_id === "string" ? body.skill_id : null,
      instruction: typeof body.instruction === "string" ? body.instruction : null,
      title: typeof body.title === "string" ? body.title : null,
      when: typeof body.when === "string" ? body.when : null,
      keywords: Array.isArray(body.keywords) ? body.keywords.map(String) : null,
      example: typeof body.example === "string" ? body.example : null,
      body: typeof body.body === "string" ? body.body : null,
    }, ctx, engine);
    return c.json(result);
  });

  // ---- 7. Autonomy Governance & Always-on Background Runtime ----

  app.get("/api/agent/autonomy", async (c) => {
    const deps = c.get("deps");
    const policy = await currentAutonomyPolicy(deps);
    const ledger = getLedger(deps);
    const today = todayIso();
    const [usage, tasks] = await Promise.all([
      ledger.store.getDailyUsage(today),
      ledger.store.listTasks(40),
    ]);
    const superAgents = deps.superAgent?.listExecutors() ?? [];
    const activeEngine = resolveReasoningEngine(deps, policy);
    return c.json({
      runtime: deps.runtime,
      scheduler_running: Boolean(deps.autonomyScheduler?.isRunning()),
      policy,
      usage,
      active_executor: activeEngine ? { origin: activeEngine.origin, name: activeEngine.name, model: activeEngine.model ?? "" } : null,
      super_agents: superAgents,
      tasks,
    });
  });

  app.put("/api/agent/autonomy", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const nextPolicy = normalizeAutonomyPolicy(body.policy ?? body);
    if (deps.config) {
      await deps.config.update({ autonomy_policy: nextPolicy });
    }
    return c.json({ ok: true, policy: nextPolicy });
  });

  app.get("/api/agent/background/tasks", async (c) => {
    const deps = c.get("deps");
    const ledger = getLedger(deps);
    const conversationId = String(c.req.query("conversation_id") || "").trim();
    const kind = String(c.req.query("kind") || "").trim();
    const limitRaw = Number(c.req.query("limit") || 50);
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(200, limitRaw) : 50;
    const all = conversationId
      ? await ledger.store.listTasksByConversation(conversationId, limit)
      : await ledger.store.listTasks(limit);
    const tasks = all.filter((task) => !kind || task.kind === kind);
    const pending = tasks.filter((task) => task.status === "queued"
      || task.status === "running"
      || task.notify?.status === "pending"
      || task.notify?.status === "delivering");
    const failed = tasks.find((task) => task.notify?.status === "failed_permanent");
    return c.json({
      tasks: tasks.map(backgroundTaskView),
      has_pending: pending.length > 0,
      pending_task_ids: pending.map((task) => task.id),
      latest_notification_failure: failed
        ? { task_id: failed.id, error: failed.notify?.last_error || "通知投递失败" }
        : null,
    });
  });

  app.post("/api/agent/background/tasks", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const kind = String(body.kind ?? "proactive_reasoning") as BackgroundTaskKind;
    const allowed: BackgroundTaskKind[] = [
      "proactive_reasoning",
      "daily_briefing",
      "opportunity_discovery",
      "interview_prep",
      "follow_up_draft",
      "skill_distillation",
      "mail_scan",
      "job_acquisition",
    ];
    if (!allowed.includes(kind)) throw new CoreError(`不支持的后台任务类型 ${kind}`, "invalid");
    const ledger = getLedger(deps);
    const enqueued = await ledger.enqueue({
      kind,
      title: String(body.title ?? kind),
      trigger: body.trigger === "schedule" || body.trigger === "event" ? body.trigger : "manual",
      dedup_key: String(body.dedup_key ?? `${kind}:${Date.now()}`),
      requires_approval: Boolean(body.requires_approval),
      payload: body.payload && typeof body.payload === "object" ? body.payload as Json : {},
      ...(typeof body.conversation_id === "string" && body.conversation_id.trim()
        ? { conversation_id: body.conversation_id.trim().slice(0, 128) }
        : {}),
      ...(typeof body.origin_run_id === "string" && body.origin_run_id.trim()
        ? { origin_run_id: body.origin_run_id.trim().slice(0, 128) }
        : {}),
    });
    return c.json(enqueued);
  });

  app.post("/api/agent/background/tick", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c).catch(() => ({})) as Json;
    if (deps.autonomyScheduler) {
      return c.json(await deps.autonomyScheduler.tick({
        manualTrigger: true,
        forceReasoning: Boolean(body.force),
      }));
    }
    // Web local-web fallback: run one foreground proactive reasoning tick without Node daemon.
    const policy = await currentAutonomyPolicy(deps);
    const ledger = getLedger(deps);
    const today = todayIso();
    const usage = await ledger.store.getDailyUsage(today);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today };
    const result = await runProactiveReasoningLoop(deps.store, ctx, {
      engine,
      policy,
      usage,
      force: Boolean(body.force),
      manualTrigger: true,
    });
    if (result.ran_reasoning) await ledger.store.addDailyUsage(today, 1, result.tokens_used);
    return c.json({ processed: [], enqueued: [], foreground_result: result });
  });

  app.post("/api/agent/background/tasks/:id/:action", async (c) => {
    const deps = c.get("deps");
    const id = c.req.param("id");
    const action = c.req.param("action");
    const ledger = getLedger(deps);
    if (action === "pause") return c.json({ task: await ledger.pause(id) });
    if (action === "resume") return c.json({ task: await ledger.resume(id) });
    if (action === "cancel") return c.json({ task: await ledger.cancel(id) });
    if (action === "approve") return c.json({ task: await ledger.approve(id) });
    if (action === "retry-notify") {
      if (!deps.taskNotifier) {
        throw new CoreError("当前运行环境未启用后台通知引擎（仅桌面伴侣支持）。", "unsupported");
      }
      const task = await ledger.markNotificationPending(id);
      if (!task) throw new CoreError("任务没有目标会话或不存在，无法重投通知", "invalid");
      return c.json({ task: await deps.taskNotifier.deliverTask(task) });
    }
    if (action === "run") {
      if (!deps.autonomyScheduler) {
        throw new CoreError("当前运行环境未启用本机后台守护调度器（仅桌面伴侣支持后台执行任务）。", "unsupported");
      }
      return c.json({ task: await deps.autonomyScheduler.runTaskById(id, { manualTrigger: true }) });
    }
    throw new CoreError(`不支持的操作 ${action}（支持 pause / resume / cancel / approve / run / retry-notify）`, "invalid");
  });

  // ---- 8. P0 Perceptible Inbox Automation (Golden 3s / 1min) ----

  const inboxItemDateMs = (item: { date?: string | null }): number => {
    const ms = typeof item.date === "string" && item.date ? Date.parse(item.date) : Number.NaN;
    return Number.isFinite(ms) ? ms : 0;
  };

  /** Mixed-account extension batches: sum the per-account reports and keep items newest-first. */
  const mergeInboxSyncReports = (reports: InboxSyncReport[], account: string | null): InboxSyncReport => {
    if (reports.length === 1) return reports[0]!;
    const sum = (pick: (report: InboxSyncReport) => number | undefined) => reports.reduce((total, report) => total + (pick(report) ?? 0), 0);
    const items = reports.flatMap((report) => report.items).sort((a, b) => inboxItemDateMs(b) - inboxItemDateMs(a));
    const pending = reports.flatMap((report) => report.needs_confirmation ?? []);
    const updated = sum((report) => report.updated_count);
    const listed = sum((report) => report.listed_count ?? report.scanned_count);
    const related = sum((report) => report.job_related_count);
    const dedup = sum((report) => report.deduplicated_count);
    const ambiguous = sum((report) => report.ambiguous_count);
    const progress = {
      window_days: Math.max(0, ...reports.map((report) => report.progress?.window_days ?? 0)),
      head_uid: null,
      backfill_before_uid: null,
      ai_calls: sum((report) => report.progress?.ai_calls),
      tokens_used: sum((report) => report.progress?.tokens_used),
    };
    const summary = updated > 0
      ? `已识别并更新 ${updated} 项求职进度${ambiguous ? `，另有 ${ambiguous} 封待你确认（确认前不改看板）` : ""}（检查 ${listed} 封，求职相关 ${related} 封，去重 ${dedup} 封）。`
      : `已检查 ${listed} 封邮件，暂无新增求职状态变化（求职相关 ${related} 封，去重 ${dedup} 封）。`;
    return {
      synced_at: reports[reports.length - 1]?.synced_at ?? "",
      duration_ms: sum((report) => report.duration_ms),
      scanned_count: sum((report) => report.scanned_count),
      listed_count: listed,
      checked_count: listed,
      body_read_count: sum((report) => report.body_read_count),
      job_related_count: related,
      updated_count: updated,
      created_jobs_count: sum((report) => report.created_jobs_count),
      deduplicated_count: dedup,
      skipped_noise_count: sum((report) => report.skipped_noise_count),
      ambiguous_count: ambiguous,
      new_cursor: null,
      has_more: reports.some((report) => report.has_more === true),
      backfill_done: reports.every((report) => report.backfill_done === true),
      next_before_uid: null,
      account,
      accounts: reports.map((report) => report.account).filter((value): value is string => typeof value === "string" && value.length > 0),
      triage_mode: reports.some((report) => report.triage_mode === "ai_two_stage") ? "ai_two_stage" : "deterministic_fallback",
      needs_confirmation: pending,
      progress,
      items,
      summary,
    };
  };

  app.get("/api/agent/inbox/feed", async (c) => {
    const deps = c.get("deps");
    const mailStatus = deps.mail ? await deps.mail.status().catch(() => null) : null;
    const account = mailStatus?.account?.address ?? null;
    const feed = await loadAggregatedInboxFeed(deps.store, account);
    return c.json({
      connected: Boolean(mailStatus?.connected),
      account,
      cursor: feed.cursor,
      last_synced_at: feed.last_synced_at,
      items: feed.items,
      pending_confirmations: feed.pending_confirmations,
      backfill_done: feed.backfill_done,
      // Before the first sync there is nothing to "continue": only offer backfill once a head exists.
      has_more: Boolean(mailStatus?.connected) && feed.has_more,
    });
  });

  app.post("/api/agent/inbox/sync", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c).catch(() => ({})) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = requestContext(c);
    const mailStatus = deps.mail ? await deps.mail.status().catch(() => null) : null;
    const primaryAccount = mailStatus?.account?.address ?? null;
    const bodyAccount = typeof body.account === "string" && body.account.trim() ? body.account.trim() : null;

    if (Array.isArray(body.emails) && body.emails.length > 0) {
      // Group a mixed batch by account (multiple open webmail tabs sync together as ext:<provider>;
      // pasted/manual mail falls back to the body account or the connected IMAP account).
      const groups = new Map<string, { account: string | null; emails: RawInboxEmail[] }>();
      body.emails.forEach((item, idx) => {
        const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const objAccount = typeof obj.account === "string" && obj.account.trim() ? obj.account.trim() : null;
        const emailAccount = objAccount ?? bodyAccount ?? primaryAccount;
        const email: RawInboxEmail = {
          id: String(obj.id ?? `pasted_${Date.now()}_${idx}`),
          from: String(obj.from ?? "HR <hr@company.com>"),
          subject: String(obj.subject ?? "求职进度通知"),
          date: typeof obj.date === "string" ? obj.date : ctx.now,
          text: String(obj.text ?? ""),
          html: typeof obj.html === "string" ? obj.html : null,
          message_id: typeof obj.message_id === "string" && obj.message_id.trim() ? obj.message_id : null,
          account: emailAccount,
        };
        const groupKey = emailAccount ? emailAccount.trim().toLowerCase() : "mail";
        let group = groups.get(groupKey);
        if (!group) {
          group = { account: emailAccount, emails: [] };
          groups.set(groupKey, group);
        }
        group.emails.push(email);
      });
      const bodyPolicy: "full" | "compact" | "smart" = body.body_policy === "full" || body.body_policy === "compact" ? body.body_policy : "smart";
      const options = {
        engine: body.use_model === false ? null : engine,
        useModel: body.use_model !== false,
        bodyPolicy,
      };
      const reports: InboxSyncReport[] = [];
      for (const group of groups.values()) {
        reports.push(await ingestJobEmails(deps.store, group.emails, ctx, { ...options, account: group.account }));
      }
      if (reports.length === 1) return c.json(reports[0]);
      return c.json(mergeInboxSyncReports(reports, bodyAccount ?? primaryAccount));
    }

    const client = deps.mail?.client() ?? null;
    return c.json(await syncConnectedMailbox(deps.store, client, ctx, {
      days: typeof body.days === "number" ? body.days : 90,
      pageSize: typeof body.page_size === "number" ? body.page_size : typeof body.limit === "number" ? body.limit : 50,
      maxPages: typeof body.max_pages === "number" ? body.max_pages : 4,
      backfill: body.backfill !== false,
      useModel: body.use_model !== false,
      bodyPolicy: body.body_policy === "full" || body.body_policy === "compact" ? body.body_policy : "smart",
      engine: body.use_model === false ? null : engine,
    }));
  });

  app.post("/api/agent/inbox/confirm", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const emailKey = typeof body.email_key === "string" ? body.email_key : "";
    const action = body.action;
    if (!emailKey || (action !== "attach_job" && action !== "create_job" && action !== "ignore")) {
      throw new CoreError("confirm 需要 email_key 和 action（attach_job / create_job / ignore）", "invalid");
    }
    return c.json(await resolvePendingInboxItem(deps.store, emailKey, {
      action,
      job_id: typeof body.job_id === "number" ? body.job_id : null,
      company: typeof body.company === "string" ? body.company : null,
      role_title: typeof body.role_title === "string" ? body.role_title : null,
      application_cycle: typeof body.application_cycle === "string" ? body.application_cycle : null,
    }, requestContext(c)));
  });

  app.post("/api/agent/inbox/undo", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const emailKey = typeof body.email_key === "string" ? body.email_key : "";
    if (!emailKey) throw new CoreError("undo 需要 email_key", "invalid");
    return c.json(await undoInboxItem(deps.store, emailKey, requestContext(c)));
  });

  // ---- 9. P1 CareerOps Two-Stage Zero-Token Triage & Daily Focus Budget ----

  app.get("/api/agent/triage", async (c) => {
    const ctx = requestContext(c);
    const limitQuery = c.req.query("daily_focus_limit");
    const limitRaw = limitQuery !== undefined && limitQuery !== "" ? limitQuery : c.req.query("limit");
    const limit = limitRaw !== undefined && limitRaw !== "" ? Number(limitRaw) : undefined;
    return c.json(await runZeroTokenJobTriage(c.get("deps").store, {
      today: ctx.today,
      ...(limit !== undefined && Number.isFinite(limit) ? { dailyFocusLimit: limit } : {}),
    }));
  });

  app.post("/api/agent/triage/preview", async (c) => {
    const deps = c.get("deps");
    const ctx = requestContext(c);
    const parsed = await jsonBody(c);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ detail: "请求体需要是 JSON 对象", code: "bad_request" }, 400);
    }
    const body = parsed as Json;
    if (Object.prototype.hasOwnProperty.call(body, "screening_rules")
      && (!body.screening_rules || typeof body.screening_rules !== "object" || Array.isArray(body.screening_rules))) {
      return c.json({ detail: "screening_rules 需要是 JSON 对象", code: "bad_request" }, 400);
    }
    const rawRules = body.screening_rules && typeof body.screening_rules === "object" && !Array.isArray(body.screening_rules)
      ? body.screening_rules as Record<string, unknown>
      : body;
    const limit = body.daily_focus_limit !== undefined ? Number(body.daily_focus_limit) : undefined;
    const topCities = Array.isArray(body.preferred_cities)
      ? body.preferred_cities.map((x) => String(x ?? "").trim()).filter(Boolean)
      : undefined;
    const rules = normalizeScreeningRules({
      ...rawRules,
      ...(limit !== undefined && Number.isFinite(limit) ? { daily_focus_limit: limit } : {}),
      ...(topCities !== undefined ? { preferred_cities: topCities } : {}),
    });
    const overrideTargetRoles = Array.isArray(body.target_roles)
      ? body.target_roles.map((x) => String(x ?? "").trim()).filter(Boolean)
      : undefined;
    const current = await runZeroTokenJobTriage(deps.store, { today: ctx.today });
    const preview = await runZeroTokenJobTriage(deps.store, {
      today: ctx.today,
      dailyFocusLimit: rules.daily_focus_limit,
      screeningRules: rules,
      ...(overrideTargetRoles !== undefined ? { overrideTargetRoles } : {}),
      ...(topCities !== undefined ? { overrideProfileCity: rules.preferred_cities.join(" / ") } : {}),
    });
    return c.json({
      current,
      preview,
      diff: computeTriageDiff(current, preview),
    });
  });

  app.put("/api/agent/triage/rules", async (c) => {
    requireUserActor(c, "修改分桶筛选规则只能由用户本人发起");
    const deps = c.get("deps");
    const ctx = requestContext(c, USER_ACTOR);
    const parsed = await jsonBody(c);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ detail: "请求体需要是 JSON 对象", code: "bad_request" }, 400);
    }
    const body = parsed as Json;
    if (Object.prototype.hasOwnProperty.call(body, "screening_rules")
      && (!body.screening_rules || typeof body.screening_rules !== "object" || Array.isArray(body.screening_rules))) {
      return c.json({ detail: "screening_rules 需要是 JSON 对象", code: "bad_request" }, 400);
    }
    const rawRules = body.screening_rules && typeof body.screening_rules === "object" && !Array.isArray(body.screening_rules)
      ? body.screening_rules as Record<string, unknown>
      : body;
    const limit = body.daily_focus_limit !== undefined ? Number(body.daily_focus_limit) : undefined;
    const topCities = Array.isArray(body.preferred_cities)
      ? body.preferred_cities.map((x) => String(x ?? "").trim()).filter(Boolean)
      : undefined;
    const rules = normalizeScreeningRules({
      ...rawRules,
      ...(limit !== undefined && Number.isFinite(limit) ? { daily_focus_limit: limit } : {}),
      ...(topCities !== undefined ? { preferred_cities: topCities } : {}),
    });
    const existing = await deps.store.first("profile");
    const profilePatch: Json = { screening_rules: rules };
    if (Array.isArray(body.target_roles)) {
      const roles = body.target_roles.map((x) => String(x ?? "").trim()).filter(Boolean);
      // 显式传 [] 表示用户清空目标方向（不能静默保留旧值）；不传 target_roles 才表示不改 profile.target。
      profilePatch.target = roles.length ? roles.join(" / ") : "";
    }
    if (topCities !== undefined) {
      // 显式传 preferred_cities（含 []）时同步 profile.city，空数组清空；与 preview 的 overrideProfileCity 保持一致。
      profilePatch.city = rules.preferred_cities.join(" / ");
    }
    await saveRecord(deps.store, {
      type: "profile",
      ...(existing ? { id: existing.id } : {}),
      data: profilePatch,
    }, { ...ctx, actor: USER_ACTOR });
    const triage = await runZeroTokenJobTriage(deps.store, { today: ctx.today, dailyFocusLimit: rules.daily_focus_limit });
    return c.json({ screening_rules: rules, triage });
  });

  // ---- 10. P2 Evidence-Grounded Role Intelligence & 「原汤化原食」 Tailoring Workflow ----

  app.post("/api/agent/jobs/:id/role-intelligence", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "job_id");
    const parsedBody = await jsonBody(c).catch((cause) => {
      if (cause instanceof BodyTooLarge) throw cause;
      return {};
    });
    const body = (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody) ? parsedBody : {}) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await runRoleIntelligence(deps.store, id, engine, ctx, {
      search: deps.search?.() ?? null,
      fetch: deps.fetch ?? null,
      spaRender: deps.spaRender ?? null,
      extra_samples: body.extra_samples as string[] | null | undefined,
    }));
  });

  // Canonical command alias named by the interview 501 notices.
  app.post("/api/agent/role-intelligence/run", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c).catch(() => ({})) as Json;
    const rawJobId = body.job_id ?? body.id;
    const id = positiveIdParam(typeof rawJobId === "number" || typeof rawJobId === "string" ? String(rawJobId) : undefined, "job_id");
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await runRoleIntelligence(deps.store, id, engine, ctx, {
      search: deps.search?.() ?? null,
      fetch: deps.fetch ?? null,
    }));
  });

  app.post("/api/agent/jobs/:id/tailor-grounded", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "job_id");
    const body = await jsonBody(c).catch(() => ({})) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today: todayIso() };
    const result = await runGroundedResumeWorkflow(deps.store, id, engine, ctx, {
      search: deps.search?.() ?? null,
      fetch: deps.fetch ?? null,
      spaRender: deps.spaRender ?? null,
      refreshRoleIntelligence: Boolean(body.refresh_role_intelligence),
    });
    // Unify with official Resume Editor doc (doc kind=resume) so users edit & export PDF from the single official pipeline
    if (body.save_to_resume !== false) {
      await materializeGroundedResumeDoc(deps.store, result, ctx);
    }
    return c.json(result);
  });

  // ---- 10.5. P3 Self-Evolving Interview System (Prep Reuse -> Debrief -> User Confirm Fact) ----

  app.get("/api/agent/jobs/:id/interview-prep", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "job_id");
    return c.json(await buildInterviewPrepPlan(c.get("deps").store, id));
  });
  app.post("/api/agent/jobs/:id/interview-prep", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "job_id");
    return c.json(await buildInterviewPrepPlan(c.get("deps").store, id));
  });

  app.post("/api/agent/interviews/:id/debrief-evolve", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "review_id");
    const body = await jsonBody(c).catch(() => ({})) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = { actor: AGENT_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await debriefInterviewAndEvolve(deps.store, id, engine, ctx, {
      syncToGoal: body.sync_to_goal !== false,
    }));
  });

  app.post("/api/agent/memories/:id/confirm-fact", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "memory_id");
    const rawBody = await jsonBody(c).catch(() => ({}));
    const body = (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? rawBody : {}) as Json;
    const ctx = requestContext(c);
    const input: { title?: string; body?: string; start?: string; end?: string; mode?: string; promote_global?: boolean } = {};
    for (const key of ["title", "body", "start", "end", "mode"] as const) {
      if (typeof body[key] === "string") input[key] = body[key] as string;
    }
    if (body.promote_global === true) input.promote_global = true;
    return c.json(await confirmCandidateFactMemory(c.get("deps").store, id, ctx, input));
  });

  app.get("/api/agent/skills/unified", async (c) => {
    const skills = await listUnifiedSkills(c.get("deps").store);
    return c.json({ skills, total: skills.length });
  });

  // ---- 11. P6 Open Agent Skills Standard Export / Import ----

  app.get("/api/agent/skills/:id/export", async (c) => {
    const id = c.req.param("id");
    const allSkills = await loadAllSkills(c.get("deps").store);
    const entry = skillCatalog(allSkills).find((s) => s.id === id);
    if (!entry) throw new CoreError(`技能 ${id} 不存在`, "not_found");
    return c.json({ id: entry.id, title: entry.title, markdown: exportSkillMarkdown(entry), permissions: entry.permissions, tools_required: entry.tools_required });
  });

  app.post("/api/agent/skills/import", async (c) => {
    const body = await jsonBody(c) as Json;
    const markdown = String(body.markdown ?? "");
    if (!markdown.trim()) throw new CoreError("请提供 SKILL.md 内容（markdown）", "invalid");
    let parsed;
    try {
      parsed = parseImportedSkillMarkdown(markdown);
    } catch (cause) {
      throw new CoreError(cause instanceof Error ? cause.message : "Skill 解析失败", "forbidden");
    }
    const ctx = requestContext(c);
    const saved = await saveRecord(c.get("deps").store, {
      type: "doc",
      data: {
        kind: "skill",
        title: parsed.title,
        body: parsed.body,
        skill_spec: {
          skill_id: parsed.skill_id,
          when: parsed.when,
          keywords: parsed.keywords,
          example: `按 ${parsed.title} 方法帮我处理当前任务`,
          version: 1,
          status: "draft",
          source_feedback_ids: [],
          failure_attributions: [],
          feedback_quotes: [],
          permissions: parsed.permissions,
        },
      },
    }, ctx);
    return c.json({ id: saved.record.id, skill_id: parsed.skill_id, title: parsed.title, permissions: parsed.permissions, status: "draft", change_id: saved.change_id });
  });

  // ---- 12. Hark Pro++ Scheduled Career Tasks ----

  app.get("/api/agent/schedules", async (c) => {
    return c.json({ schedules: await listCareerSchedules(c.get("deps").store) });
  });

  app.post("/api/agent/schedules", async (c) => {
    const parsed = await jsonBody(c);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ detail: "请求体需要是 JSON 对象", code: "bad_request" }, 400);
    }
    const body = parsed as Json;
    const ctx = requestContext(c);
    const result = await upsertCareerSchedule(c.get("deps").store, {
      id: typeof body.id === "number" ? body.id : undefined,
      title: typeof body.title === "string" ? body.title : undefined,
      instruction: String(body.instruction ?? ""),
      cadence: typeof body.cadence === "string" ? body.cadence as "daily" | "weekdays" | "weekly" | "interval_hours" : undefined,
      time_of_day: typeof body.time_of_day === "string" ? body.time_of_day : undefined,
      day_of_week: typeof body.day_of_week === "number" ? body.day_of_week : undefined,
      interval_hours: typeof body.interval_hours === "number" ? body.interval_hours : undefined,
      action_kind: typeof body.action_kind === "string"
        ? body.action_kind as "daily_briefing" | "triage_focus" | "interview_countdown" | "weekly_review" | "custom_prompt"
        : undefined,
      daily_focus_limit: body.daily_focus_limit === 1 || body.daily_focus_limit === 2 || body.daily_focus_limit === 3
        ? body.daily_focus_limit
        : undefined,
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
    }, ctx);
    return c.json(result);
  });

  app.post("/api/agent/schedules/:id/toggle", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "schedule_id");
    const body = await jsonBody(c).catch(() => ({})) as Json;
    const ctx = requestContext(c);
    return c.json(await toggleCareerSchedule(c.get("deps").store, id, body.enabled !== false, ctx));
  });

  app.post("/api/agent/schedules/:id/run", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "schedule_id");
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = agentContext(c);
    return c.json(await runCareerScheduleNow(deps.store, id, ctx, { engine }));
  });

  app.delete("/api/agent/schedules/:id", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "schedule_id");
    const ctx = requestContext(c);
    return c.json(await deleteCareerSchedule(c.get("deps").store, id, ctx));
  });

  app.post("/api/agent/schedules/catch-up", async (c) => {
    const ctx = requestContext(c);
    return c.json(await catchUpCareerSchedules(c.get("deps").store, ctx));
  });

  // ---- 13. BYOA (Bring Your Own Agent) Protocol: 1-Shot Context Pack, Parallel Batch, Failover Status & Specialty Sync ----

  app.get("/api/agent/byoa/context", async (c) => {
    const jobRaw = c.req.query("job_id");
    const jobId = jobRaw ? positiveIdParam(jobRaw, "job_id") : null;
    const query = c.req.query("query") ?? null;
    // External BYOA callers default to AGENT_ACTOR when X-OfferU-Actor is omitted (never silently inherit USER_ACTOR).
    const ctx = agentContext(c);
    return c.json(await buildByoaContextPack(c.get("deps").store, ctx, { jobId, query }));
  });

  app.post("/api/agent/byoa/batch", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    // SECURITY: never inherit app.ts default USER_ACTOR ("你") when an external BYOA Agent omits X-OfferU-Actor!
    const { actor } = agentContext(c);
    const runtime = toolRuntime(deps);
    return c.json(await executeByoaBatch(body.calls, (tool, args) => callTool(tool, args, runtime, actor)));
  });

  app.get("/api/agent/byoa/status", async (c) => {
    const deps = c.get("deps");
    const service = deps.superAgent;
    const executors = service
      ? (service.probeExecutors ? await service.probeExecutors() : service.listExecutors())
      : [];
    const failoverChain = executors
      .filter((e) => e.available
        && e.headless_supported !== false
        && e.auth_status !== "unauthenticated"
        && !e.health?.circuit_open)
      .map((e) => e.id);
    // SECURITY (C2): only user-activated (`active`) specialties are eligible for external Agent sync.
    const specialties = (await listDistilledSkills(deps.store)).filter((s) => s.spec.status === "active");
    return c.json({
      runtime: deps.runtime,
      companion_available: deps.runtime === "node",
      super_agents: executors,
      failover_chain: failoverChain,
      syncable_specialties: specialties.length,
      can_sync_specialties: Boolean(deps.agentBoard?.syncSpecialties),
      quick_commands: {
        context: "offeru context --pretty",
        batch: "offeru batch '[{\"tool\":\"overview\"},{\"tool\":\"triage_jobs\"}]'",
        doctor: "offeru doctor --byoa",
      },
    });
  });

  app.post("/api/agent/byoa/sync-specialties", async (c) => {
    const deps = c.get("deps");
    if (!deps.agentBoard?.syncSpecialties) {
      throw new CoreError("同步个人专长到本机外部 Agent 仅在桌面伴侣运行环境中可用", "unsupported");
    }
    // SECURITY (C2): only user-activated (`active`) specialties may be synced into external Agent skill directories.
    const activeSkills = (await listDistilledSkills(deps.store)).filter((s) => s.spec.status === "active");
    const payload = activeSkills.map((s) => ({
      slug: s.spec.skill_id,
      markdown: exportSkillMarkdown({
        id: s.spec.skill_id,
        title: s.title,
        when: s.spec.when,
        example: s.spec.example,
        body: s.body,
        keywords: s.spec.keywords,
        source: "distilled",
        version: s.spec.version,
        doc_id: s.id,
        status: s.spec.status,
        permissions: s.spec.permissions ?? ["read:records"],
        tools_required: ["get", "search", "save"],
      }),
    }));
    const synced = await deps.agentBoard.syncSpecialties(payload);
    return c.json({
      ok: true,
      specialty_count: payload.length,
      ...synced,
    });
  });

  // ---- Golden 3 Seconds · AG-UI / A2UI · ReCAP & KV Infra Telemetry ----

  app.get("/api/agent/infra/telemetry", async (c) => {
    const deps = c.get("deps");
    const cfg = deps.config ? await deps.config.get().catch(() => null) : null;
    const active = (cfg?.active ?? {}) as Record<string, unknown>;
    const modelConfigured = Boolean(
      active.api_key
      || active.base_url
      || deps.llm?.()
      || (deps.superAgent?.listExecutors() ?? []).some((e) => e.available),
    );
    const snapshot = await buildInfraTelemetrySnapshot(deps.store, globalPromptCache.stats(), {
      runtime: deps.runtime,
      storage: deps.storage,
      mcpHttpReady: deps.runtime === "node",
      modelConfigured,
    });
    return c.json(snapshot);
  });

  app.post("/api/agent/triage/instant", async (c) => {
    const deps = c.get("deps");
    const parsed = await jsonBody(c);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ detail: "请求体需要是 JSON 对象", code: "bad_request" }, 400);
    }
    const body = parsed as Json;
    const text = String(body.text ?? "").trim();
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!text && !url) throw new CoreError("请粘贴一段岗位 JD 或招聘链接", "invalid");
    const save = body.save === true;
    const result = await runInstantZeroTokenTriage(
      deps.store,
      { text: text || url, url, save },
      requestContext(c),
    );
    return c.json(result);
  });

  app.post("/api/agent/ag-ui/stream", async (c) => {
    const deps = c.get("deps");
    const parsed = await jsonBody(c);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ detail: "请求体需要是 JSON 对象", code: "bad_request" }, 400);
    }
    const body = parsed as Json;
    const text = String(body.text ?? "").trim();
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!text && !url) throw new CoreError("请提供待流式分析的岗位文本或链接", "invalid");
    const save = body.save === true;
    const result = await runInstantZeroTokenTriage(
      deps.store,
      { text: text || url, url, save },
      requestContext(c),
    );
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const ev of result.ag_ui_events) {
          controller.enqueue(encoder.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
        }
        controller.enqueue(encoder.encode(`event: DONE\ndata: ${JSON.stringify(result)}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  });

  app.post("/api/agent/demo/seed", async (c) => {
    const deps = c.get("deps");
    const res = await seedSampleCareerWorkspace(deps.store, requestContext(c));
    return c.json(res);
  });

  app.post("/api/agent/demo/clear", async (c) => {
    const deps = c.get("deps");
    const res = await clearSampleCareerWorkspace(deps.store, requestContext(c));
    return c.json(res);
  });

  // ---- Round 3 · Cursor-Style Grounded Resume Diff & +1 Role Intelligence ----

  app.post("/api/agent/resume/diff-preview", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const docId = positiveIdParam(String(body.doc_id ?? ""), "doc_id");
    const jobId = positiveIdParam(String(body.job_id ?? ""), "job_id");
    const result = await buildGroundedResumeDiff(deps.store, { docId, jobId });
    return c.json(result);
  });

  app.post("/api/agent/resume/apply-diff", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const docId = positiveIdParam(String(body.doc_id ?? ""), "doc_id");
    const rawEdits = Array.isArray(body.edits) ? body.edits : [];
    const edits = rawEdits
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
      .map((e) => ({
        section_id: String(e.section_id ?? ""),
        item_id: String(e.item_id ?? ""),
        bullet_index: Math.trunc(Number(e.bullet_index ?? -1)),
        after_text: String(e.after_text ?? ""),
        // 按原句定位（不只看下标）：预览之后插删过要点也不会改到另一句上。
        ...(typeof e.before_text === "string" ? { before_text: e.before_text } : {}),
      }));
    if (!edits.length) throw new CoreError("请至少勾选 1 条改动再写入简历", "invalid");
    const jobId = body.job_id != null && body.job_id !== "" ? positiveIdParam(String(body.job_id), "job_id") : null;
    const preserveOriginal = body.preserve_original === undefined ? true : Boolean(body.preserve_original);
    const result = await applyGroundedResumeDiff(
      deps.store,
      { docId, edits, jobId, preserveOriginal },
      requestContext(c),
    );
    return c.json(result);
  });

  // ---- Local-First Product Dreaming (End-User Career Memory Consolidation, 0 KB Cloud Upload) ----

  app.post("/api/agent/profile/dream-preview", async (c) => {
    const deps = c.get("deps");
    const result = await previewProductDreaming(deps.store);
    return c.json(result);
  });

  app.post("/api/agent/profile/dream-apply", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const actionIds = Array.isArray(body.action_ids)
      ? body.action_ids.map((x) => String(x)).filter(Boolean)
      : [];
    const result = await applyProductDreamActions(deps.store, actionIds, requestContext(c));
    return c.json(result);
  });
}
