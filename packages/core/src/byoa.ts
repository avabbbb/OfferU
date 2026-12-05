// BYOA (Bring Your Own Agent) Protocol Primitives (Pure TS, zero node:*/DOM deps):
//   1. `buildByoaContextPack`: 1-shot grounded career snapshot (<5ms on L1 hot cache) so external Agents
//      (Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, Pi, OMP, WorkBuddy) start with full context
//      in ONE command (`offeru context` / `GET /api/agent/byoa/context`) instead of 5-6 sequential tool turns.
//   2. `executeByoaBatch`: Read-Parallel / Write-Serial batch execution (`offeru batch` / `POST /api/agent/byoa/batch`)
//      sharing one hot-cached store and returning structured per-call results in exact input order.

import { epochCached } from "./concurrency";
import { isReadOnlyCall } from "./agent/sandbox";
import { getActiveCareerGoal } from "./agent/goals";
import { hierarchicalMemoryIndex } from "./agent/memory-layer";
import { preferenceRules } from "./agent/prompt";
import { listDistilledSkills } from "./agent/rsi";
import { listCareerSchedules } from "./agent/schedules";
import { exportCareerVault } from "./career-vault";
import { userTimeZone, userTimeZoneSource, type UserTimeZoneSource } from "./labels";
import { overview } from "./operations";
import { CoreError, isCoreError, type CoreContext, type CoreStore, type Json, type StoredRecord } from "./types";

export interface ByoaContextPackOptions {
  jobId?: number | null;
  query?: string | null;
  maxMemories?: number;
}

export interface ByoaContextPack {
  schema_version: "offeru.byoa.context.v1";
  generated_at: string;
  today: string;
  /** IANA 时区；today / generated_at 都是这个时区的墙钟。 */
  timezone: string;
  /** 时区来源：profile（档案设置）| env（OFFERU_TZ / TZ）| system（系统默认）| default（兜底 UTC）。default 或 UTC 时应问用户所在城市并存到 profile.timezone。 */
  timezone_source: UserTimeZoneSource;
  overview: {
    stage: string;
    next_step: { title: string; why: string; link: string };
    jobs: Record<string, number>;
    todos: {
      overdue: number;
      today: number;
      week: number;
      upcoming_items: Array<{ id: number; kind: string; title: string; at: string | null; job_id: number | null }>;
    };
  };
  profile: StoredRecord | null;
  active_goal: {
    id: number;
    title: string;
    target_role: string;
    focus_skills: string[];
    open_learning_tasks: Array<{ id: string; title: string; status: string }>;
  } | null;
  memories: {
    index: string;
    preferences: string;
  };
  active_job: {
    job: StoredRecord;
    docs: Array<{ id: number; kind: string; title: string; updated_at: string }>;
    events: Array<{ id: number; kind: string; title: string; at: string | null; done: boolean }>;
    role_intelligence_excerpt: string | null;
    evaluation_excerpt: string | null;
  } | null;
  specialties: Array<{ id: number; skill_id: string; title: string; when: string; status: string; version: number }>;
  schedules: Array<{ id: number; title: string; cadence: string; action_kind: string; enabled: boolean; next_run_at: string }>;
  vault: {
    total_files: number;
    sample_paths: string[];
  };
  protocol: {
    cli_context: string;
    cli_batch: string;
    write_semantics: string;
  };
}

/** Assemble a grounded, compact 1-shot Career Context Pack for external BYOA Agents (epoch-cached for <0.02ms warm hits). */
export async function buildByoaContextPack(
  store: CoreStore,
  ctx: CoreContext,
  options: ByoaContextPackOptions = {},
): Promise<ByoaContextPack> {
  const jobId = typeof options.jobId === "number" && Number.isSafeInteger(options.jobId) && options.jobId > 0 ? options.jobId : null;
  const query = typeof options.query === "string" && options.query.trim() ? options.query.trim().slice(0, 200) : null;
  const maxMemories = Math.max(5, Math.min(60, Math.trunc(options.maxMemories ?? 25)));

  const cacheKey = `byoa:ctx:${ctx.today}:${userTimeZone()}:${userTimeZoneSource()}:${jobId ?? ""}:${query ?? ""}:${maxMemories}`;
  const cached = await epochCached(store, cacheKey, async () => {
    const [view, profile, goal, memIndex, prefs, specialties, schedules, vault, jobDetail] = await Promise.all([
      overview(store, ctx),
      store.first("profile"),
      getActiveCareerGoal(store),
      hierarchicalMemoryIndex(store, jobId, maxMemories, 2800, query ? [query] : []),
      preferenceRules(store),
      listDistilledSkills(store),
      listCareerSchedules(store),
      exportCareerVault(store, ctx.now),
      jobId
        ? Promise.all([store.get("job", jobId), store.all("doc", jobId), store.all("event", jobId)])
        : Promise.resolve(null),
    ]);

    let activeJob: ByoaContextPack["active_job"] = null;
    if (jobDetail && jobDetail[0]) {
      const [job, docs, events] = jobDetail;
      const research = docs.find((d) => d.kind === "research");
      const evaluation = docs.find((d) => d.kind === "evaluation");
      activeJob = {
        job,
        docs: docs.map((d) => ({ id: d.id, kind: String(d.kind ?? "note"), title: String(d.title ?? ""), updated_at: d.updated_at })),
        events: events.map((e) => ({
          id: e.id,
          kind: String(e.kind ?? "todo"),
          title: String(e.title ?? ""),
          at: typeof e.at === "string" ? e.at : null,
          done: Boolean(e.done),
        })),
        role_intelligence_excerpt: research ? String(research.body ?? "").slice(0, 1200) : null,
        evaluation_excerpt: evaluation ? String(evaluation.body ?? "").slice(0, 1000) : null,
      };
    }

    const upcomingItems = [...view.todos.overdue, ...view.todos.today, ...view.todos.week].slice(0, 10).map((e) => ({
      id: e.id,
      kind: String(e.kind ?? "todo"),
      title: String(e.title ?? e.label ?? ""),
      at: typeof e.at === "string" ? e.at : null,
      job_id: typeof e.job_id === "number" ? e.job_id : null,
    }));

    return {
      schema_version: "offeru.byoa.context.v1" as const,
      generated_at: ctx.now,
      today: view.today,
      timezone: userTimeZone(),
      timezone_source: userTimeZoneSource(),
      overview: {
        stage: view.stage,
        next_step: view.next_step,
        jobs: Object.fromEntries(Object.entries(view.jobs).filter(([, n]) => n > 0)),
        todos: {
          overdue: view.todos.overdue.length,
          today: view.todos.today.length,
          week: view.todos.week.length,
          upcoming_items: upcomingItems,
        },
      },
      profile,
      active_goal: goal
        ? {
          id: goal.id,
          title: goal.title,
          target_role: goal.spec.target_roles[0] ?? goal.title,
          focus_skills: goal.spec.priority_focus.slice(0, 8),
          open_learning_tasks: goal.spec.learning_tasks
            .filter((t) => t.status !== "done")
            .slice(0, 8)
            .map((t) => ({ id: t.id, title: t.title, status: t.status })),
        }
        : null,
      memories: {
        index: memIndex,
        preferences: prefs,
      },
      active_job: activeJob,
      specialties: specialties
        .filter((s) => s.spec.status === "active")
        .map((s) => ({
          id: s.id,
          skill_id: s.spec.skill_id,
          title: s.title,
          when: s.spec.when,
          status: s.spec.status,
          version: s.spec.version,
        })),
      schedules: schedules.map((s) => ({
        id: s.id,
        title: s.title,
        cadence: s.spec.cadence,
        action_kind: s.spec.action_kind,
        enabled: s.spec.enabled,
        next_run_at: s.spec.next_run_at,
      })),
      vault: {
        total_files: vault.files.length,
        sample_paths: vault.files.slice(0, 12).map((f) => f.path),
      },
      protocol: {
        cli_context: "offeru context [--job <id>] [--query <text>]",
        cli_batch: "offeru batch '[{\"tool\":\"overview\"},{\"tool\":\"search\",\"args\":{\"query\":\"...\"}}]'",
        write_semantics: "所有写入直接生效并记入 changes 可一键撤销；对外发邮件与提交网申只写草稿，永远由用户本人确认。",
      },
    };
  });
  return { ...cached, generated_at: ctx.now };
}

export interface ByoaBatchCall {
  id?: string;
  tool: string;
  args?: Json;
}

export interface ByoaBatchItemResult {
  index: number;
  id: string;
  tool: string;
  ok: boolean;
  duration_ms: number;
  result?: unknown;
  error?: { message: string; code: string };
}

export interface ByoaBatchResponse {
  ok: boolean;
  count: number;
  succeeded: number;
  failed: number;
  parallel_batches: number;
  total_ms: number;
  results: ByoaBatchItemResult[];
}

export const MAX_BYOA_BATCH_CALLS = 32;

/**
 * Execute multiple OfferU tools in one shot with Read-Parallel / Write-Serial Barrier:
 *   - Consecutive read-only calls run concurrently via Promise.all over the shared L1 hot cache
 *   - Write calls run strictly serially in order so changes/undo remain deterministic and conflict-free
 */
export async function executeByoaBatch(
  rawCalls: unknown,
  runner: (tool: string, args: Json) => Promise<unknown>,
): Promise<ByoaBatchResponse> {
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) {
    throw new CoreError("calls 必须是非空数组，每项含 { tool, args? }", "invalid");
  }
  if (rawCalls.length > MAX_BYOA_BATCH_CALLS) {
    throw new CoreError(`单次批量最多执行 ${MAX_BYOA_BATCH_CALLS} 个工具调用`, "invalid");
  }
  const calls: ByoaBatchCall[] = rawCalls.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CoreError(`calls[${idx}] 必须是对象`, "invalid");
    }
    const obj = item as Record<string, unknown>;
    const tool = String(obj.tool ?? "").trim();
    if (!tool) throw new CoreError(`calls[${idx}].tool 不能为空`, "invalid");
    const args = obj.args && typeof obj.args === "object" && !Array.isArray(obj.args) ? (obj.args as Json) : {};
    return {
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `call_${idx + 1}`,
      tool,
      args,
    };
  });

  const tAll = performance.now();
  const results: ByoaBatchItemResult[] = new Array(calls.length);
  let parallelBatches = 0;

  const runOne = async (call: ByoaBatchCall, index: number): Promise<ByoaBatchItemResult> => {
    const t0 = performance.now();
    try {
      const value = await runner(call.tool, call.args ?? {});
      return {
        index,
        id: call.id!,
        tool: call.tool,
        ok: true,
        duration_ms: +(performance.now() - t0).toFixed(2),
        result: value,
      };
    } catch (cause) {
      return {
        index,
        id: call.id!,
        tool: call.tool,
        ok: false,
        duration_ms: +(performance.now() - t0).toFixed(2),
        error: {
          message: cause instanceof Error ? cause.message : String(cause),
          code: isCoreError(cause) ? cause.code : "internal",
        },
      };
    }
  };

  for (let i = 0; i < calls.length; ) {
    if (isReadOnlyCall(calls[i].tool, calls[i].args ?? {})) {
      let end = i + 1;
      while (end < calls.length && isReadOnlyCall(calls[end].tool, calls[end].args ?? {})) end += 1;
      if (end - i >= 2) {
        parallelBatches += 1;
        const slice = calls.slice(i, end);
        const batchOut = await Promise.all(slice.map((call, offset) => runOne(call, i + offset)));
        for (let k = 0; k < batchOut.length; k += 1) results[i + k] = batchOut[k];
        i = end;
        continue;
      }
    }
    results[i] = await runOne(calls[i], i);
    i += 1;
  }

  const succeeded = results.filter((r) => r.ok).length;
  return {
    ok: succeeded === results.length,
    count: results.length,
    succeeded,
    failed: results.length - succeeded,
    parallel_batches: parallelBatches,
    total_ms: +(performance.now() - tAll).toFixed(2),
    results,
  };
}
