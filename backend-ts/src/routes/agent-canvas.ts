// /api/agent/canvas/* — 100-Agent High-Concurrency Canvas API (Vegas/AIMD + DRR + Singleflight + Prompt Cache).
// Extracted from routes/agent.ts so the core chat runtime stays decoupled from the multi-agent canvas orchestrator.
// Runtime-agnostic: zero node:* imports; runs identically on Node companion and browser local-web.

import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  CoreError,
  MAX_CONCURRENT_AGENT_RUNS,
  MemoryAgentRunStore,
  createAgentRuntime,
  globalPromptCache,
  type AgentHost,
  type ChatRequest,
  type Json,
  type LlmClient,
  type LlmStreamEvent,
  type SchedulerPriority,
} from "@offeru/core";

import { jsonBody, type AppDeps, type AppEnv } from "../app-context";
import { toolDeps } from "../tools";
import { agentHost, requireRunStorage } from "./agent";
import { toolRuntime } from "./tools";

interface CanvasTaskInput {
  id: string;
  label?: string;
  persona?: string;
  category?: string;
  message: string;
  conversation_id?: string;
  priority?: SchedulerPriority;
  group?: string;
  job_id?: number | null;
  sandbox?: "read_only" | "workspace_write";
  max_steps?: number;
}

type CanvasRunner = AgentHost & { _registerSimLlm?: (id: string, llm: LlmClient) => void };

const str = (value: unknown): string => (typeof value === "string" ? value : value === null || value === undefined ? "" : String(value));

function parseCanvasBatch(raw: unknown): { tasks: CanvasTaskInput[]; maxConcurrency: number; simulation: boolean } {
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Json : {};
  const list = Array.isArray(body.tasks) ? body.tasks : [];
  if (!list.length || list.length > MAX_CONCURRENT_AGENT_RUNS) {
    throw new CoreError(`tasks 需要 1–${MAX_CONCURRENT_AGENT_RUNS} 项`, "invalid");
  }
  const maxConcurrency = Math.min(
    MAX_CONCURRENT_AGENT_RUNS,
    Math.max(1, Math.trunc(Number(body.max_concurrency ?? 100)) || 100),
  );
  const simulation = Boolean(body.simulation);
  const tasks: CanvasTaskInput[] = list.map((item, idx) => {
    const obj = item && typeof item === "object" && !Array.isArray(item) ? item as Json : {};
    const message = str(obj.message ?? obj.prompt).trim();
    if (!message || message.length > 4000) throw new CoreError(`tasks[${idx}].message 需要 1–4000 字符`, "invalid");
    const rawPri = str(obj.priority || "canvas");
    const priority: SchedulerPriority = rawPri === "interactive" || rawPri === "background" ? rawPri : "canvas";
    const rawSandbox = str(obj.sandbox || "read_only");
    const sandbox = rawSandbox === "workspace_write" ? "workspace_write" : "read_only";
    return {
      id: str(obj.id || `agent_${idx + 1}`).slice(0, 64),
      label: str(obj.label || `Agent #${idx + 1}`).slice(0, 80),
      persona: str(obj.persona || "").slice(0, 80),
      category: str(obj.category || "general").slice(0, 48),
      message,
      conversation_id: obj.conversation_id ? str(obj.conversation_id).slice(0, 80) : undefined,
      priority,
      group: str(obj.group || obj.category || "canvas").slice(0, 48),
      job_id: typeof obj.job_id === "number" && Number.isInteger(obj.job_id) && obj.job_id > 0 ? obj.job_id : null,
      sandbox,
      max_steps: Math.min(12, Math.max(1, Math.trunc(Number(obj.max_steps || 4)) || 4)),
    };
  });
  return { tasks, maxConcurrency, simulation };
}

/**
 * Deterministic offline trace LlmClient used ONLY when caller explicitly sets `simulation: true`
 * (e.g. 100-agent canvas stress test & Playwright 100-trace replay). Executes real OfferU tools
 * (overview / search / get / list / skill_read) through the full AgentHost + PromptCacheEngine loop.
 */
function createSimulationLlm(task: CanvasTaskInput): LlmClient {
  let step = 0;
  return {
    provider: "canvas-sim",
    model: "offeru-canvas-trace-v1",
    async chat() { return "模拟完成"; },
    async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
      step += 1;
      const sysText = String(request.messages[0]?.content ?? "");
      const staticChars = request.cacheHints?.staticSystemChars ?? 0;
      const sharedChars = request.cacheHints?.sharedSystemChars ?? staticChars;
      const totalChars = Math.max(1, sysText.length);
      const estimatedInput = Math.ceil(totalChars / 3);
      const cachedTokens = Math.min(estimatedInput, Math.ceil(sharedChars / 3));

      if (step === 1) {
        const toolCalls = task.job_id
          ? [
            { id: `sim_${task.id}_1`, name: "get", arguments: JSON.stringify({ type: "job", id: task.job_id }), args: { type: "job", id: task.job_id } },
            { id: `sim_${task.id}_2`, name: "overview", arguments: "{}", args: {} },
          ]
          : [
            { id: `sim_${task.id}_1`, name: "overview", arguments: "{}", args: {} },
            { id: `sim_${task.id}_2`, name: "search", arguments: JSON.stringify({ query: task.category || "简历", limit: 3 }), args: { query: task.category || "简历", limit: 3 } },
          ];
        yield {
          type: "done",
          result: {
            provider: "canvas-sim",
            model: "offeru-canvas-trace-v1",
            content: "",
            reasoning: "",
            toolCalls,
            finishReason: "tool_calls",
            usage: { input_tokens: estimatedInput, output_tokens: 42, total_tokens: estimatedInput + 42, estimated: false, cached_input_tokens: cachedTokens },
          },
        };
        return;
      }
      const reply = `[${task.label}] 已完成「${task.category}」核查（KV 缓存命中 ${Math.round((cachedTokens / Math.max(1, estimatedInput)) * 100)}%，prefix=${request.cacheHints?.promptCacheKey ?? "none"}），已基于真实记录产出可执行建议。`;
      yield { type: "text_delta", text: reply };
      yield {
        type: "done",
        result: {
          provider: "canvas-sim",
          model: "offeru-canvas-trace-v1",
          content: reply,
          reasoning: "",
          toolCalls: [],
          finishReason: "stop",
          usage: { input_tokens: estimatedInput + 180, output_tokens: 58, total_tokens: estimatedInput + 238, estimated: false, cached_input_tokens: estimatedInput },
        },
      };
    },
  };
}

function createCanvasRunner(deps: AppDeps, maxConcurrency: number, simulation: boolean): CanvasRunner {
  if (!simulation) {
    const host = agentHost(deps);
    host.canvasScheduler.setMaxConcurrency(maxConcurrency);
    return host;
  }
  const taskLlmByConv = new Map<string, LlmClient>();
  const simHost = createAgentRuntime({
    store: deps.store,
    runs: new MemoryAgentRunStore(),
    llm: (options) => {
      const key = options.journey_id || "";
      return taskLlmByConv.get(key) ?? createSimulationLlm({ id: key || "sim", message: "" });
    },
    toolDeps: (ctx, call) => {
      const { ctx: _ctx, ...rest } = toolDeps(toolRuntime(deps), ctx.actor, call?.signal, call?.callId);
      return rest;
    },
    handlers: deps.companion?.handlers,
    maxConcurrentRuns: maxConcurrency,
    streamGuard: false,
    compaction: false,
  }) as CanvasRunner;
  simHost.canvasScheduler.setMaxConcurrency(maxConcurrency);
  simHost._registerSimLlm = (id, llm) => {
    taskLlmByConv.set(id, llm);
  };
  return simHost;
}

/** Shared task mapper used by both /api/agent/canvas/batch and /api/agent/canvas/stream. */
function buildCanvasTasks(runner: CanvasRunner, tasks: CanvasTaskInput[], simulation: boolean) {
  return tasks.map((task) => {
    if (simulation) runner._registerSimLlm?.(task.id, createSimulationLlm(task));
    const convId = task.conversation_id || (task.job_id ? `conv_job_${task.job_id}_${task.id}` : `conv_canvas_${task.id}`);
    return {
      id: task.id,
      label: task.label,
      priority: task.priority,
      group: task.group,
      lockKey: convId,
      execute: async () => {
        const res = await runner.startRun({
          message: task.message,
          conversationId: convId,
          options: {
            max_steps: task.max_steps,
            sandbox: task.sandbox,
            journey_id: task.id,
          },
        });
        return {
          id: task.id,
          label: task.label,
          persona: task.persona,
          category: task.category,
          run_id: res.run.id,
          ok: res.ok,
          steps_used: Number(res.run.final_result?.steps_used ?? 0),
          assistant_message: res.assistant_message,
        };
      },
    };
  });
}

function promptCacheDelta(before: ReturnType<typeof globalPromptCache.stats>, after: ReturnType<typeof globalPromptCache.stats>) {
  return {
    hits: after.l3CompiledHits - before.l3CompiledHits,
    misses: after.misses - before.misses,
    provider_cached_tokens: after.providerCachedTokens - before.providerCachedTokens,
    provider_input_tokens: after.providerInputTokens - before.providerInputTokens,
  };
}

export async function executeCanvasBatch(deps: AppDeps, raw: unknown): Promise<Record<string, unknown>> {
  requireRunStorage(deps);
  const { tasks, maxConcurrency, simulation } = parseCanvasBatch(raw);
  const runner = createCanvasRunner(deps, maxConcurrency, simulation);
  const cacheBefore = globalPromptCache.stats();

  const batch = await runner.canvasScheduler.runBatch(buildCanvasTasks(runner, tasks, simulation));

  const cacheAfter = globalPromptCache.stats();
  const succeeded = batch.outcomes.filter((o) => o.status === "completed" && o.value?.ok).length;
  const failed = batch.outcomes.length - succeeded;

  return {
    ok: failed === 0,
    total: batch.outcomes.length,
    succeeded,
    failed,
    simulation,
    wall_clock_ms: batch.wallClockMs,
    scheduler: batch.metrics,
    prompt_cache: cacheAfter,
    prompt_cache_delta: promptCacheDelta(cacheBefore, cacheAfter),
    results: batch.outcomes.map((o) => ({
      id: o.id,
      status: o.status,
      queued_ms: Number(o.queuedMs.toFixed(3)),
      duration_ms: Number(o.durationMs.toFixed(3)),
      ...(o.value ? o.value : {}),
      ...(o.error ? { error: o.error } : {}),
    })),
  };
}

export function registerAgentCanvas(app: Hono<AppEnv>): void {
  app.get("/api/agent/canvas/metrics", (c) => {
    const host = agentHost(c.get("deps"));
    const mem = typeof (globalThis as { process?: { memoryUsage?: () => { heapUsed: number; heapTotal: number; rss: number } } }).process?.memoryUsage === "function"
      ? (globalThis as unknown as { process: { memoryUsage(): { heapUsed: number; heapTotal: number; rss: number } } }).process.memoryUsage()
      : null;
    return c.json({
      runtime: host.status(),
      scheduler: host.canvasScheduler.metrics(),
      prompt_cache: globalPromptCache.stats(),
      memory: mem ? { heap_used_bytes: mem.heapUsed, heap_total_bytes: mem.heapTotal, rss_bytes: mem.rss } : null,
    });
  });

  app.post("/api/agent/canvas/cancel", (c) => {
    const host = agentHost(c.get("deps"));
    return c.json({ ok: true, cancelled: host.canvasScheduler.cancelAll() });
  });

  app.post("/api/agent/canvas/batch", async (c) => {
    const result = await executeCanvasBatch(c.get("deps"), await jsonBody(c));
    return c.json(result);
  });

  app.post("/api/agent/canvas/stream", async (c) => {
    const deps = c.get("deps");
    requireRunStorage(deps);
    const { tasks, maxConcurrency, simulation } = parseCanvasBatch(await jsonBody(c));
    const runner = createCanvasRunner(deps, maxConcurrency, simulation);

    return streamSSE(c, async (stream) => {
      const cacheBefore = globalPromptCache.stats();
      const ctrl = new AbortController();
      stream.onAbort(() => ctrl.abort());
      await stream.writeSSE({
        event: "canvas.started",
        data: JSON.stringify({ total: tasks.length, max_concurrency: maxConcurrency, simulation }),
      });

      const batch = await runner.canvasScheduler.runBatch(
        buildCanvasTasks(runner, tasks, simulation),
        {
          signal: ctrl.signal,
          onProgress: (outcome, completed, total) => {
            if (stream.aborted) return;
            void stream.writeSSE({
              event: "canvas.progress",
              data: JSON.stringify({
                completed,
                total,
                id: outcome.id,
                status: outcome.status,
                queued_ms: Number(outcome.queuedMs.toFixed(2)),
                duration_ms: Number(outcome.durationMs.toFixed(2)),
                ...(outcome.value ? outcome.value : {}),
                ...(outcome.error ? { error: outcome.error } : {}),
              }),
            }).catch(() => undefined);
          },
        },
      );

      if (!stream.aborted) {
        const cacheAfter = globalPromptCache.stats();
        const succeeded = batch.outcomes.filter((o) => o.status === "completed" && o.value?.ok).length;
        await stream.writeSSE({
          event: "canvas.completed",
          data: JSON.stringify({
            ok: succeeded === batch.outcomes.length,
            total: batch.outcomes.length,
            succeeded,
            failed: batch.outcomes.length - succeeded,
            wall_clock_ms: batch.wallClockMs,
            scheduler: batch.metrics,
            prompt_cache: cacheAfter,
            prompt_cache_delta: promptCacheDelta(cacheBefore, cacheAfter),
          }),
        });
      }
    });
  });
}
