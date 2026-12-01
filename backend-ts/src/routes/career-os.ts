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
  BackgroundTaskLedger,
  CoreError,
  MemoryBackgroundTaskStore,
  USER_ACTOR,
  buildByoaContextPack,
  buildInterviewPrepPlan,
  confirmCandidateFactMemory,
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
  ingestJobEmails,
  listCareerGoals,
  listCareerSchedules,
  listDistilledSkills,
  listEvaluatedPanels,
  listProactiveInsights,
  listRsiFeedback,
  llmClientToReasoningEngine,
  loadAllSkills,
  materializeGroundedResumeDoc,
  normalizeAutonomyPolicy,
  nowIso,
  parseImportedSkillMarkdown,
  promoteMemoryToGlobal,
  recordRsiFeedback,
  replyToPanel,
  restorePanelVersion,
  runCareerScheduleNow,
  runGroundedResumeWorkflow,
  runProactiveReasoningLoop,
  runRoleIntelligence,
  runZeroTokenJobTriage,
  saveDynamicPanel,
  saveRecord,
  updatePanelLayout,
  setDistilledSkillActivation,
  setInsightStatus,
  skillCatalog,
  summarizeLayeredMemory,
  syncConnectedMailbox,
  todayIso,
  toggleCareerSchedule,
  updateGoalItemStatus,
  upsertCareerGoal,
  upsertCareerSchedule,
  upsertPersonalSpecialty,
  verifyDistilledSkillAB,
  type AutonomyPolicy,
  type BackgroundTaskKind,
  type GoalItemStatus,
  type InsightStatus,
  type Json,
  type LlmClient,
  type RawInboxEmail,
  type ReasoningEngine,
} from "@offeru/core";

import { jsonBody, type AppDeps, type AppEnv } from "../app";
import { callTool } from "../tools";
import { toolRuntime } from "./tools";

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
  health?: SuperAgentHealth;
}

export interface SuperAgentService {
  listExecutors(): SuperAgentDescriptor[];
  engine(preferredId?: string): ReasoningEngine | null;
}

export interface AutonomySchedulerController {
  readonly ledger: BackgroundTaskLedger;
  isRunning(): boolean;
  start(): void;
  stop(): void;
  recoverOnStartup(): Promise<import("@offeru/core").BackgroundTask[]>;
  notifyRecordChange(reason: string): void;
  tick(options?: { manualTrigger?: boolean; forceReasoning?: boolean }): Promise<{
    processed: import("@offeru/core").BackgroundTask[];
    enqueued: import("@offeru/core").BackgroundTask[];
    skipped_reason?: string;
  }>;
  runTaskById(id: string, options?: { manualTrigger?: boolean }): Promise<import("@offeru/core").BackgroundTask>;
}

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

/** Wrap a Built-in BYOK LlmClient as a unified ReasoningEngine. */
export function llmToReasoningEngine(client: LlmClient): ReasoningEngine {
  return llmClientToReasoningEngine(client)!;
}

/** Resolve active ReasoningEngine: respects preferred_executor (auto | builtin | external). */
export function resolveReasoningEngine(deps: AppDeps, policy: AutonomyPolicy, preferredExternalId?: string): ReasoningEngine | null {
  const builtin = () => {
    const client = deps.llm?.();
    return client ? llmToReasoningEngine(client) : null;
  };
  const external = () => deps.superAgent?.engine(preferredExternalId) ?? null;

  if (policy.preferred_executor === "builtin") return builtin();
  if (policy.preferred_executor === "external") return external() ?? builtin();
  // "auto": try BYOK built-in first; automatically inherit authenticated local Super Agent if no BYOK key!
  return builtin() ?? external();
}

async function currentAutonomyPolicy(deps: AppDeps): Promise<AutonomyPolicy> {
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    const result = await upsertCareerGoal(c.get("deps").store, body as unknown as Parameters<typeof upsertCareerGoal>[1], ctx);
    c.get("deps").autonomyScheduler?.notifyRecordChange("goal_updated");
    return c.json(result);
  });

  app.post("/api/agent/goals/:id/items/:bucket/:itemId", async (c) => {
    const body = await jsonBody(c) as Json;
    const id = positiveIdParam(c.req.param("id"), "goal_id");
    const bucket = c.req.param("bucket");
    if (bucket !== "milestones" && bucket !== "learning_tasks") {
      throw new CoreError("bucket 只能是 milestones 或 learning_tasks", "invalid");
    }
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    const result = await promoteMemoryToGlobal(c.get("deps").store, id, ctx);
    c.get("deps").autonomyScheduler?.notifyRecordChange("memory_promoted");
    return c.json(result);
  });

  // ---- 3. Dynamic / Generative Business Panels ----

  app.get("/api/agent/panels", async (c) => {
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const ctx = { actor: c.get("actor") || AGENT_ACTOR, now: nowIso(), today: todayIso() };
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await replyToPanel(deps.store, id, String(body.message ?? ""), engine, ctx));
  });

  app.post("/api/agent/panels/:id/restore", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "panel_id");
    const body = await jsonBody(c) as Json;
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await restorePanelVersion(c.get("deps").store, id, String(body.version_id ?? "latest"), ctx));
  });

  app.patch("/api/agent/panels/:id", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "panel_id");
    const body = await jsonBody(c) as Json;
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const [skills, feedbacks] = await Promise.all([listDistilledSkills(store), listRsiFeedback(store)]);
    return c.json({ skills, feedbacks });
  });

  app.post("/api/agent/rsi/feedback", async (c) => {
    const body = await jsonBody(c) as Json;
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await setDistilledSkillActivation(c.get("deps").store, id, "activate", ctx));
  });

  app.post("/api/agent/rsi/skills/:id/rollback", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "skill_id");
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await setDistilledSkillActivation(c.get("deps").store, id, "rollback", ctx));
  });

  app.post("/api/agent/rsi/specialties", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy, typeof body.executor === "string" ? body.executor : undefined);
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    if (action === "run") {
      if (!deps.autonomyScheduler) {
        throw new CoreError("当前运行环境未启用本机后台守护调度器（仅桌面伴侣支持后台执行任务）。", "unsupported");
      }
      return c.json({ task: await deps.autonomyScheduler.runTaskById(id, { manualTrigger: true }) });
    }
    throw new CoreError(`不支持的操作 ${action}（支持 pause / resume / cancel / approve / run）`, "invalid");
  });

  // ---- 8. P0 Perceptible Inbox Automation (Golden 3s / 1min) ----

  app.get("/api/agent/inbox/feed", async (c) => {
    const deps = c.get("deps");
    const [feed, mailStatus] = await Promise.all([
      getPerceptibleInboxFeed(deps.store),
      deps.mail ? deps.mail.status().catch(() => null) : Promise.resolve(null),
    ]);
    return c.json({
      connected: Boolean(mailStatus?.connected),
      account: mailStatus?.account?.address ?? null,
      ...feed,
    });
  });

  app.post("/api/agent/inbox/sync", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c).catch(() => ({})) as Json;
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };

    // Support both pasted/batch emails (web + desktop) AND incremental connected IMAP sync (desktop)
    if (Array.isArray(body.emails) && body.emails.length > 0) {
      const emails: RawInboxEmail[] = body.emails.map((item, idx) => {
        const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        return {
          id: String(obj.id ?? `pasted_${Date.now()}_${idx}`),
          from: String(obj.from ?? "HR <hr@company.com>"),
          subject: String(obj.subject ?? "求职进度通知"),
          date: typeof obj.date === "string" ? obj.date : ctx.now,
          text: String(obj.text ?? ""),
          html: typeof obj.html === "string" ? obj.html : null,
        };
      });
      return c.json(await ingestJobEmails(deps.store, emails, ctx, { engine: body.use_model === true ? engine : null }));
    }

    const client = deps.mail?.client() ?? null;
    return c.json(await syncConnectedMailbox(deps.store, client, ctx, {
      days: typeof body.days === "number" ? body.days : 14,
      limit: typeof body.limit === "number" ? body.limit : 30,
      engine: body.use_model === true ? engine : null,
    }));
  });

  // ---- 9. P1 CareerOps Two-Stage Zero-Token Triage & Daily Focus Budget ----

  app.get("/api/agent/triage", async (c) => {
    const limit = Number(c.req.query("daily_focus_limit") || c.req.query("limit") || 1);
    return c.json(await runZeroTokenJobTriage(c.get("deps").store, { dailyFocusLimit: limit }));
  });

  // ---- 10. P2 Evidence-Grounded Role Intelligence & 「原汤化原食」 Tailoring Workflow ----

  app.post("/api/agent/jobs/:id/role-intelligence", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "job_id");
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await confirmCandidateFactMemory(c.get("deps").store, id, ctx));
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const body = await jsonBody(c) as Json;
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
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
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await toggleCareerSchedule(c.get("deps").store, id, body.enabled !== false, ctx));
  });

  app.post("/api/agent/schedules/:id/run", async (c) => {
    const deps = c.get("deps");
    const id = positiveIdParam(c.req.param("id"), "schedule_id");
    const policy = await currentAutonomyPolicy(deps);
    const engine = resolveReasoningEngine(deps, policy);
    const ctx = { actor: c.get("actor") || AGENT_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await runCareerScheduleNow(deps.store, id, ctx, { engine }));
  });

  app.delete("/api/agent/schedules/:id", async (c) => {
    const id = positiveIdParam(c.req.param("id"), "schedule_id");
    const ctx = { actor: c.get("actor") || USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await deleteCareerSchedule(c.get("deps").store, id, ctx));
  });

  // ---- 13. BYOA (Bring Your Own Agent) Protocol: 1-Shot Context Pack, Parallel Batch, Failover Status & Specialty Sync ----

  app.get("/api/agent/byoa/context", async (c) => {
    const jobRaw = c.req.query("job_id");
    const jobId = jobRaw ? positiveIdParam(jobRaw, "job_id") : null;
    const query = c.req.query("query") ?? null;
    // External BYOA callers default to AGENT_ACTOR when X-OfferU-Actor is omitted (never silently inherit USER_ACTOR).
    const actor = c.req.header("x-offeru-actor")?.trim() || AGENT_ACTOR;
    const ctx = { actor, now: nowIso(), today: todayIso() };
    return c.json(await buildByoaContextPack(c.get("deps").store, ctx, { jobId, query }));
  });

  app.post("/api/agent/byoa/batch", async (c) => {
    const deps = c.get("deps");
    const body = await jsonBody(c) as Json;
    // SECURITY: never inherit app.ts default USER_ACTOR ("你") when an external BYOA Agent omits X-OfferU-Actor!
    const actor = c.req.header("x-offeru-actor")?.trim() || AGENT_ACTOR;
    const runtime = toolRuntime(deps);
    return c.json(await executeByoaBatch(body.calls, (tool, args) => callTool(tool, args, runtime, actor)));
  });

  app.get("/api/agent/byoa/status", async (c) => {
    const deps = c.get("deps");
    const executors = deps.superAgent?.listExecutors() ?? [];
    const failoverChain = executors.filter((e) => e.available && !e.health?.circuit_open).map((e) => e.id);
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
}
