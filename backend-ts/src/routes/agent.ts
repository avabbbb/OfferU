// /api/agent — the embedded Agent: runs (sync + SSE stream + follow),
// resume / steer / abort, structured Ask, run history, conversations, and the
// Agent-writes timeline. Port of backend/app/routes/main_agent.py (the parts
// the frontend calls for the chat). Runtime-agnostic: no node:* here, so the
// same module serves the Node companion and the in-browser Hono app (TO C web:
// IndexedDB rows + the user's own key).

import type { Context, Hono } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import {
  CoreError,
  MAX_CONCURRENT_AGENT_RUNS,
  MAX_UPLOAD_BYTES,
  MemoryAgentRunStore,
  RingDeque,
  globalPromptCache,
  loadAttachment,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
  type SchedulerPriority,
  prepareAttachmentMessage,
  saveAttachment,
  type AttachmentDeps,
  agentActionUndoPreview,
  agentActions,
  buildHybridProactiveSnapshot,
  canonicalAgentRunEvent,
  getHotCacheMetrics,
  storeCacheStats,
  agentContextWindow,
  isReasoningEffort,
  listDistilledSkills,
  listRsiFeedback,
  loadAllSkills,
  normalizeMaxSteps,
  llmModelCatalog,
  type ReasoningEffort,
  createAgentRuntime,
  READ_ONLY_TOOLS,
  SANDBOX_MODES,
  skillCatalog,
  randomHex,
  runtimeResponseFromRun,
  runtimeTurnIsFinished,
  sanitizeLlmError,
  undoAgentAction,
  type AgentHost,
  type Json,
  type RawRunEvent,
  type RunOptions,
  USER_ACTOR,
  nowIso,
  todayIso,
} from "@offeru/core";

import { jsonBody, type AppDeps, type AppEnv } from "../app-context";
import { toolDeps } from "../tools";
import { toolRuntime } from "./tools";

const RUN_ID = /^run_[a-f0-9]{16,32}$/;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]*$/;
const FOLLOW_POLL_MS = 250;

const hosts = new WeakMap<AppDeps, AgentHost>();

/** One AgentHost per app instance (its active-run table lives in memory). */
export function agentHost(deps: AppDeps): AgentHost {
  let host = hosts.get(deps);
  if (!host) {
    host = createAgentRuntime({
      store: deps.store,
      runs: deps.agentRuns ?? new MemoryAgentRunStore(),
      llm: (options) => deps.llm?.({ llmConfigId: options.llm_config_id, model: options.model }) ?? null,
      // Every registry tool this runtime can run, with the same deps HTTP / CLI get (tools.ts toolDeps):
      // search / fetch / model tools, companion files, PDF export, page measuring. The call's abort signal and
      // tool-call id ride along so a long tool stops with its run and a write can be matched on resume.
      toolDeps: (ctx, call) => {
        const { ctx: _ctx, ...rest } = toolDeps(toolRuntime(deps), ctx.actor, call?.signal, call?.callId);
        return rest;
      },
      handlers: deps.companion?.handlers,
      // Context window and step budget from settings: per-service / global, capped at the model's known limit.
      contextWindow: async (llm, options) => agentContextWindow(deps.config ? await deps.config.get() : null, llm.metadata.model, options.llm_config_id || "").tokens,
      // Settings page「并发数」: read on every admission, so a change applies without a restart.
      maxConcurrentRuns: async () => (deps.config ? (await deps.config.get()).max_concurrent_agent_runs : 3),
      defaultMaxSteps: async () => (deps.config ? normalizeMaxSteps((await deps.config.get()).agent_max_steps) : undefined),
      prepareAttachments: deps.attachmentFiles
        ? (message, ids) => prepareAttachmentMessage(attachmentDeps(deps), message, ids)
        : undefined,
    });
    hosts.set(deps, host);
  }
  return host;
}

function attachmentDeps(deps: AppDeps): AttachmentDeps {
  if (!deps.attachmentFiles) throw new CoreError("这个运行环境不保存附件；请在网页本地版或本机 OfferU 里发送文件", "unsupported");
  return { files: deps.attachmentFiles, pdfText: deps.pdfText ?? undefined };
}

function requireRunStorage(deps: AppDeps): void {
  if (deps.storage === "none" && !deps.agentRuns) {
    throw new CoreError("这个运行环境不保存数据，不能运行 Agent；请在网页本地版或本机 OfferU 里使用", "unsupported");
  }
}

export interface RunRequest {
  message: string;
  max_steps: number;
  journey_id: string;
  skill_id: string;
  conversation_id: string | null;
  task_id: string | null;
  run_id: string | null;
  runtime_provider: string;
  llm_config_id: string;
  model: string;
  reasoning_effort: ReasoningEffort;
  approval_mode: "auto" | "ask";
  sandbox?: "read_only" | "workspace_write";
  attachments: string[];
  steer_if_busy?: boolean;
  idempotency_key?: string;
}

const str = (value: unknown) => (value === undefined || value === null ? "" : String(value));

/** PiAgentRunRequest validation (Python 422 → 400 here, by decision). */
export function parseRunRequest(raw: unknown): RunRequest {
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Json : {};
  const message = str(body.message);
  if (!message || message.length > 20_000) throw new CoreError("message 需要 1–20000 个字符", "invalid");
  const maxSteps = body.max_steps === undefined ? 0 : Number(body.max_steps);
  if (!Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > 40) throw new CoreError("max_steps 需要 0–40 的整数", "invalid");
  const runId = body.run_id === undefined || body.run_id === null ? null : str(body.run_id);
  if (runId !== null && !RUN_ID.test(runId)) throw new CoreError("run_id 格式不对", "invalid");
  const provider = str(body.runtime_provider || "embedded");
  if (provider.length > 40 || !PROVIDER_ID.test(provider)) throw new CoreError("runtime_provider 格式不对", "invalid");
  const effort = str(body.reasoning_effort);
  if (!isReasoningEffort(effort)) throw new CoreError("reasoning_effort 只能是 minimal / low / medium / high", "invalid");
  const approval = str(body.approval_mode || "auto");
  if (approval !== "auto" && approval !== "ask") throw new CoreError("approval_mode 只能是 auto / ask", "invalid");
  const sandbox = body.sandbox === undefined || body.sandbox === null || body.sandbox === "" ? undefined : str(body.sandbox);
  if (sandbox !== undefined && sandbox !== "read_only" && sandbox !== "workspace_write") throw new CoreError("sandbox 只能是 read_only / workspace_write", "invalid");
  const attachments = body.attachments === undefined ? [] : body.attachments;
  if (!Array.isArray(attachments) || attachments.length > 8) throw new CoreError("attachments 最多 8 个", "invalid");
  const skill = str(body.skill_id || "auto");
  if (skill.length > 120) throw new CoreError("skill_id 太长", "invalid");
  const llmConfig = str(body.llm_config_id);
  if (llmConfig.length > 64) throw new CoreError("llm_config_id 太长", "invalid");
  const model = str(body.model).trim();
  if (model.length > 200) throw new CoreError("model 太长", "invalid");
  return {
    message,
    max_steps: maxSteps,
    journey_id: str(body.journey_id).slice(0, 120),
    skill_id: skill,
    conversation_id: body.conversation_id ? str(body.conversation_id) : null,
    task_id: body.task_id ? str(body.task_id) : null,
    run_id: runId,
    runtime_provider: provider,
    llm_config_id: llmConfig,
    model,
    reasoning_effort: effort,
    approval_mode: approval as RunRequest["approval_mode"],
    ...(sandbox ? { sandbox: sandbox as NonNullable<RunRequest["sandbox"]> } : {}),
    attachments: attachments.map(String),
    ...(body.steer_if_busy === true ? { steer_if_busy: true } : {}),
    ...(typeof body.idempotency_key === "string" && body.idempotency_key.trim() ? { idempotency_key: body.idempotency_key.trim().slice(0, 128) } : {}),
  };
}

function runOptions(body: RunRequest): RunOptions {
  return {
    llm_config_id: body.llm_config_id,
    model: body.model,
    reasoning_effort: body.reasoning_effort,
    approval_mode: body.approval_mode,
    sandbox: body.sandbox,
    max_steps: body.max_steps,
    journey_id: body.journey_id,
  };
}

function streamErrorPayload(cause: unknown, ids: { run_id?: string; task_id?: string; provider_id?: string }): Json {
  const message = cause instanceof CoreError || cause instanceof Error
    ? sanitizeLlmError(cause.message, 1000) || "Agent 流式请求失败"
    : "Agent 流式请求失败";
  return {
    error: message,
    error_id: `err_${randomHex(12)}`,
    ...(ids.run_id ? { run_id: ids.run_id } : {}),
    ...(ids.task_id ? { task_id: ids.task_id } : {}),
    ...(ids.provider_id ? { provider_id: ids.provider_id } : {}),
  };
}

async function writeEvent(stream: SSEStreamingApi, event: RawRunEvent, durable?: boolean): Promise<void> {
  const canonical = canonicalAgentRunEvent(event);
  await stream.writeSSE({
    ...(canonical.sequence !== undefined && canonical.sequence !== null ? { id: String(canonical.sequence) } : {}),
    event: String(canonical.type || "reasoning.status"),
    data: JSON.stringify(durable ? { ...canonical, durable: true } : canonical),
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Replay durable events after `after`, then follow until the run's turn is finished (sub-ms EventBus wakeup). */
async function followRun(host: AgentHost, stream: SSEStreamingApi, runId: string, after: number): Promise<void> {
  let cursor = Math.max(0, Math.trunc(after) || 0);
  try {
    while (!stream.aborted) {
      const batch = await host.state.listEvents(runId, cursor, 500);
      for (const event of batch) {
        cursor = event.sequence;
        await writeEvent(stream, event as unknown as RawRunEvent, true);
      }
      const run = await host.state.loadRun(runId);
      if (!run) {
        await stream.writeSSE({ event: "error", data: JSON.stringify(streamErrorPayload(new Error("Agent Run disappeared"), { run_id: runId })) });
        return;
      }
      if (runtimeTurnIsFinished(run) && cursor >= Number(run.event_sequence || 0)) {
        const conversation = run.conversation_id ? await host.conversations.get(run.conversation_id) : null;
        await stream.writeSSE({ event: "message", data: JSON.stringify({ response: runtimeResponseFromRun(run, conversation?.title || "") }) });
        return;
      }
      await host.eventBus.waitFor(runId, FOLLOW_POLL_MS);
    }
  } catch (cause) {
    await stream.writeSSE({ event: "error", data: JSON.stringify(streamErrorPayload(cause, { run_id: runId })) });
  }
}

function followResponse(c: Context<AppEnv>, host: AgentHost, runId: string, after: number) {
  return streamSSE(c, (stream) => followRun(host, stream, runId, after));
}

/** O(1) bounded RingDeque so the run never waits on a slow SSE client and avoids O(N) array shift churn. */
function eventQueue() {
  const items = new RingDeque<RawRunEvent>(64, 1024);
  let wake: (() => void) | null = null;
  return {
    push(event: RawRunEvent) {
      if (!items.push(event)) return; // durable log stays authoritative
      wake?.();
    },
    async next(timeoutMs: number): Promise<RawRunEvent | null> {
      const first = items.shift();
      if (first !== undefined) return first;
      await Promise.race([new Promise<void>((resolve) => { wake = resolve; }), sleep(timeoutMs)]);
      wake = null;
      return items.shift() ?? null;
    },
    get size() { return items.size; },
  };
}

export function registerAgent(app: Hono<AppEnv>): void {
  // ---- runtime ----

  app.get("/api/agent/runtime", (c) => c.json(agentHost(c.get("deps")).status()));

  // Real-time L1 hot-cache, epoch-cache & AIMD concurrency bulkhead observability.
  app.get("/api/agent/runtime/perf", (c) => {
    const deps = c.get("deps");
    return c.json({
      hot_cache: getHotCacheMetrics(deps.store),
      epoch_cache: storeCacheStats(deps.store),
      limiter: deps.modelCalls?.metrics() ?? {},
      runtime: agentHost(deps).status(),
    });
  });

  // Skill Hub：内置技能 + 用户沉淀的个人技能（支持验证、启用与回滚）+ 沙箱模式说明。
  app.get("/api/agent/skills", async (c) => {
    const store = c.get("deps").store;
    const [allSkills, distilled, feedbacks] = await Promise.all([
      loadAllSkills(store),
      listDistilledSkills(store),
      listRsiFeedback(store),
    ]);
    return c.json({
      skills: skillCatalog(allSkills),
      distilled,
      feedbacks,
      sandbox: { modes: SANDBOX_MODES, default: "workspace_write", read_only_tools: [...READ_ONLY_TOOLS] },
    });
  });

  // Hark+ Hybrid Proactive Action Buttons: merges active AI-reasoned insights with deterministic actions.
  app.get("/api/agent/proactive", async (c) => {
    const ctx = { actor: c.get("actor"), now: nowIso(), today: todayIso() };
    return c.json(await buildHybridProactiveSnapshot(c.get("deps").store, ctx));
  });

  // Hosted CLI providers (codex / claude) are a companion feature not ported yet.
  // Composer uploads (Python POST/GET /api/agent/runtime/attachments): multipart field "file".
  app.post("/api/agent/runtime/attachments", async (c) => {
    const files = attachmentDeps(c.get("deps"));
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string") throw new CoreError("请选择要上传的文件");
    const blob = file as File;
    // Python reads MAX_UPLOAD_BYTES + 1 so the size check below still fires.
    const bytes = new Uint8Array(await blob.slice(0, MAX_UPLOAD_BYTES + 1).arrayBuffer());
    return c.json(await saveAttachment(files, blob.name || "", bytes));
  });

  app.get("/api/agent/runtime/attachments/:id", async (c) => {
    let loaded;
    try {
      loaded = await loadAttachment(attachmentDeps(c.get("deps")), c.req.param("id"));
    } catch (error) {
      if (error instanceof CoreError && error.code !== "unsupported") throw new CoreError(error.message, "not_found");
      throw error;
    }
    if (loaded.attachment.kind !== "image") throw new CoreError("只能预览图片附件", "not_found");
    return new Response(loaded.bytes as unknown as ArrayBuffer, { headers: { "Content-Type": loaded.attachment.mime_type } });
  });

  app.get("/api/agent/runtime/providers/health", (c) => c.json({ providers: [] }));

  // The composer's model picker: services → models → reasoning levels, all decided here (core/llm-reasoning).
  app.get("/api/agent/runtime/models", async (c) => {
    const config = c.get("deps").config;
    if (!config) throw new CoreError("这个运行环境没有模型设置", "unsupported");
    return c.json({ services: llmModelCatalog(await config.get()) });
  });

  // ---- runs ----

  app.post("/api/agent/runtime/runs", async (c) => {
    const deps = c.get("deps");
    requireRunStorage(deps);
    const body = parseRunRequest(await jsonBody(c));
    const host = agentHost(deps);
    if (body.run_id) {
      const existing = await host.state.loadRun(body.run_id);
      if (existing) {
        const conversation = existing.conversation_id ? await host.conversations.get(existing.conversation_id) : null;
        return c.json(runtimeResponseFromRun(existing, conversation?.title || ""));
      }
    }
    const result = await host.conversationTurn({
      message: body.message,
      conversation_id: body.conversation_id,
      task_id: body.task_id,
      run_id: body.run_id,
      attachments: body.attachments,
      options: runOptions(body),
      steer_if_busy: body.steer_if_busy,
      idempotency_key: body.idempotency_key,
    });
    return c.json(result);
  });

  app.post("/api/agent/runtime/runs/stream", async (c) => {
    const deps = c.get("deps");
    requireRunStorage(deps);
    const body = parseRunRequest(await jsonBody(c));
    const host = agentHost(deps);
    if (body.run_id && await host.state.loadRun(body.run_id)) return followResponse(c, host, body.run_id, 0);

    return streamSSE(c, async (stream) => {
      const queue = eventQueue();
      let activeRunId = body.run_id || "";
      let done = false;
      const task = host.conversationTurn({
        message: body.message,
        conversation_id: body.conversation_id,
        task_id: body.task_id,
        run_id: body.run_id,
        attachments: body.attachments,
        options: runOptions(body),
        steer_if_busy: body.steer_if_busy,
        idempotency_key: body.idempotency_key,
        listener: (event) => {
          if (event.run_id) activeRunId = String(event.run_id);
          queue.push(event);
        },
      }).finally(() => { done = true; });
      stream.onAbort(() => {
        if (activeRunId) void host.markInterrupted(activeRunId).catch(() => undefined);
      });
      try {
        while (!done || queue.size) {
          const event = await queue.next(FOLLOW_POLL_MS);
          if (event && !stream.aborted) await writeEvent(stream, event);
        }
        const result = await task;
        await stream.writeSSE({ event: "message", data: JSON.stringify({ response: result }) });
      } catch (cause) {
        await stream.writeSSE({
          event: "error",
          data: JSON.stringify(streamErrorPayload(cause, { run_id: activeRunId, task_id: body.task_id || "", provider_id: body.runtime_provider })),
        });
      } finally {
        if (stream.aborted && activeRunId) await host.markInterrupted(activeRunId).catch(() => undefined);
      }
    });
  });

  app.get("/api/agent/runtime/runs/:runId/events/stream", async (c) => {
    const host = agentHost(c.get("deps"));
    const runId = c.req.param("runId");
    if (!await host.state.loadRun(runId)) return c.json({ detail: "Agent Run not found" }, 404);
    return followResponse(c, host, runId, Number(c.req.query("after_sequence") || 0));
  });

  app.post("/api/agent/runtime/runs/:runId/resume", async (c) => {
    const host = agentHost(c.get("deps"));
    let result: Json;
    try {
      result = await host.resumeRun(c.req.param("runId"));
    } catch (cause) {
      // Python maps every ValueError here to 400.
      if (cause instanceof CoreError && cause.code !== "unsupported") throw new CoreError(cause.message, "invalid");
      throw cause;
    }
    const conversationId = String((result.run as Json | undefined)?.conversation_id || "");
    const assistant = String(result.assistant_message || "").trim();
    const conversation = conversationId ? await host.conversations.get(conversationId) : null;
    if (conversation && assistant) {
      const saved = await host.conversations.save(conversationId, [...conversation.messages, { role: "assistant", content: assistant }]);
      result.conversation_id = saved.id;
      result.conversation_title = saved.title;
    }
    return c.json(result);
  });

  app.post("/api/agent/runtime/runs/:runId/steer", async (c) => {
    const host = agentHost(c.get("deps"));
    const raw = await jsonBody(c) as Json;
    const message = str(raw?.message);
    if (!message || message.length > 4000) throw new CoreError("message 需要 1–4000 个字符", "invalid");
    const result = await host.steerRun(c.req.param("runId"), message);
    if (result.disposition === "steered") {
      const conversationId = String((result.run as Json | undefined)?.conversation_id || "");
      if (conversationId) {
        await host.conversations.append(conversationId, { role: "user", content: message, steered: true });
      }
    }
    return c.json({ ok: true, disposition: result.disposition || "not_running" });
  });

  app.post("/api/agent/runtime/runs/:runId/abort", async (c) => {
    const host = agentHost(c.get("deps"));
    return c.json(await host.abortRun(c.req.param("runId")));
  });

  app.get("/api/agent/runtime/runs/:runId/input-requests/pending", async (c) => {
    const host = agentHost(c.get("deps"));
    return c.json({ requests: await host.state.pendingInputRequests(c.req.param("runId")) });
  });

  app.post("/api/agent/runtime/runs/:runId/input-requests/:requestId/answer", async (c) => {
    const host = agentHost(c.get("deps"));
    const raw = await jsonBody(c) as Json;
    const answerId = str(raw?.answer_id).trim();
    if (!answerId) throw new CoreError("answer_id 不能为空", "invalid");
    const selected = raw.selected_option_ids;
    if (selected !== undefined && selected !== null && !Array.isArray(selected)) throw new CoreError("selected_option_ids 必须是数组", "invalid");
    const result = await host.answerInput(c.req.param("runId"), c.req.param("requestId"), {
      answer_id: answerId,
      selected_option_ids: (selected as unknown[] | undefined || []).map(String),
      free_text: str(raw.free_text),
      skipped: Boolean(raw.skipped),
    });
    if (!result.ok) {
      const errors = (result.errors as unknown[] | undefined || []).map(String);
      const code = result.error_code === "invalid" ? "invalid" : result.error_code === "not_found" || errors.some((item) => item.includes("不存在")) ? "not_found" : "conflict";
      throw new CoreError(errors.join("; ") || "回答失败", code);
    }
    return c.json(result);
  });

  app.get("/api/agent/runs", async (c) => {
    const host = agentHost(c.get("deps"));
    const runs = await host.state.listRuns({
      conversation_id: c.req.query("conversation_id") || null,
      task_id: c.req.query("task_id") || null,
      limit: Number(c.req.query("limit") || 20),
    });
    return c.json({ runs });
  });

  app.get("/api/agent/runs/:runId", async (c) => {
    const run = await agentHost(c.get("deps")).state.loadRun(c.req.param("runId"));
    if (!run) return c.json({ detail: "Agent Run not found" }, 404);
    return c.json({ run });
  });

  app.get("/api/agent/runs/:runId/events", async (c) => {
    const host = agentHost(c.get("deps"));
    const runId = c.req.param("runId");
    if (!await host.state.loadRun(runId)) return c.json({ detail: "Agent Run not found" }, 404);
    const after = Math.max(0, Number(c.req.query("after_sequence") || 0) || 0);
    const events = await host.state.listEvents(runId, after, Number(c.req.query("limit") || 200));
    return c.json({
      run_id: runId,
      events: events.map((event) => canonicalAgentRunEvent(event as unknown as RawRunEvent)),
      last_sequence: events.length ? events[events.length - 1].sequence : after,
    });
  });

  // ---- conversations ----

  app.get("/api/agent/conversations", async (c) => c.json({ conversations: await agentHost(c.get("deps")).conversations.list() }));

  app.get("/api/agent/conversations/:id", async (c) => {
    const conversation = await agentHost(c.get("deps")).conversations.get(c.req.param("id"));
    if (!conversation) return c.json({ detail: "Conversation not found" }, 404);
    return c.json(conversation);
  });

  // 从某条消息分叉：复制前 upto 条消息成一个新对话（原对话不动，不复制 Run）。
  app.post("/api/agent/conversations/:id/branch", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { upto?: unknown; content?: unknown; role?: unknown };
    const branched = await agentHost(c.get("deps")).conversations.branch(c.req.param("id"), Number(body.upto), {
      content: typeof body.content === "string" ? body.content : undefined,
      role: body.role === "user" || body.role === "assistant" ? body.role : undefined,
    });
    return c.json(branched);
  });

  app.delete("/api/agent/conversations/:id", async (c) => {
    const id = c.req.param("id");
    return c.json({ ok: await agentHost(c.get("deps")).conversations.delete(id), conversation_id: id });
  });

  // ---- Agent writes timeline (core Agent writes directly; undo is the user's) ----

  app.get("/api/agent/runtime/actions", async (c) => {
    const deps = c.get("deps");
    if (c.req.query("run_id")) return c.json({ items: [] }); // change log rows carry no run id
    return c.json({ items: await agentActions(deps.store, { status: c.req.query("status") || "", limit: Number(c.req.query("limit") || 100) }) });
  });

  app.post("/api/agent/runtime/actions/:actionId/confirm", () => {
    throw new CoreError("没有待确认的动作：Agent 的改动已直接生效，可以撤销", "conflict");
  });

  app.post("/api/agent/runtime/actions/:actionId/reject", () => {
    throw new CoreError("没有待确认的动作：Agent 的改动已直接生效，可以撤销", "conflict");
  });

  app.get("/api/agent/runtime/actions/:actionId/undo-preview", async (c) => {
    return c.json(await agentActionUndoPreview(c.get("deps").store, c.req.param("actionId")));
  });

  app.post("/api/agent/runtime/actions/:actionId/undo", async (c) => {
    const ctx = { actor: USER_ACTOR, now: nowIso(), today: todayIso() };
    return c.json(await undoAgentAction(c.get("deps").store, c.req.param("actionId"), ctx));
  });

  // ---- 100-Agent High-Concurrency Canvas API (Vegas/AIMD + DRR + SingleFlight + Prompt Cache) ----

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
      const message = str(obj.message).trim();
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

  function createCanvasRunner(deps: AppDeps, maxConcurrency: number, simulation: boolean): AgentHost {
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
    });
    simHost.canvasScheduler.setMaxConcurrency(maxConcurrency);
    (simHost as AgentHost & { _registerSimLlm?: (id: string, llm: LlmClient) => void })._registerSimLlm = (id, llm) => {
      taskLlmByConv.set(id, llm);
    };
    return simHost;
  }

  app.post("/api/agent/canvas/batch", async (c) => {
    const deps = c.get("deps");
    requireRunStorage(deps);
    const { tasks, maxConcurrency, simulation } = parseCanvasBatch(await jsonBody(c));
    const runner = createCanvasRunner(deps, maxConcurrency, simulation) as AgentHost & { _registerSimLlm?: (id: string, llm: LlmClient) => void };
    const cacheBefore = globalPromptCache.stats();

    const batch = await runner.canvasScheduler.runBatch(
      tasks.map((task) => {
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
      }),
    );

    const cacheAfter = globalPromptCache.stats();
    const succeeded = batch.outcomes.filter((o) => o.status === "completed" && o.value?.ok).length;
    const failed = batch.outcomes.length - succeeded;

    return c.json({
      ok: failed === 0,
      total: batch.outcomes.length,
      succeeded,
      failed,
      simulation,
      wall_clock_ms: batch.wallClockMs,
      scheduler: batch.metrics,
      prompt_cache: cacheAfter,
      prompt_cache_delta: {
        hits: cacheAfter.l3CompiledHits - cacheBefore.l3CompiledHits,
        misses: cacheAfter.misses - cacheBefore.misses,
        provider_cached_tokens: cacheAfter.providerCachedTokens - cacheBefore.providerCachedTokens,
        provider_input_tokens: cacheAfter.providerInputTokens - cacheBefore.providerInputTokens,
      },
      results: batch.outcomes.map((o) => ({
        id: o.id,
        status: o.status,
        queued_ms: Number(o.queuedMs.toFixed(3)),
        duration_ms: Number(o.durationMs.toFixed(3)),
        ...(o.value ? o.value : {}),
        ...(o.error ? { error: o.error } : {}),
      })),
    });
  });

  app.post("/api/agent/canvas/stream", async (c) => {
    const deps = c.get("deps");
    requireRunStorage(deps);
    const { tasks, maxConcurrency, simulation } = parseCanvasBatch(await jsonBody(c));
    const runner = createCanvasRunner(deps, maxConcurrency, simulation) as AgentHost & { _registerSimLlm?: (id: string, llm: LlmClient) => void };

    return streamSSE(c, async (stream) => {
      const cacheBefore = globalPromptCache.stats();
      const ctrl = new AbortController();
      stream.onAbort(() => ctrl.abort());
      await stream.writeSSE({
        event: "canvas.started",
        data: JSON.stringify({ total: tasks.length, max_concurrency: maxConcurrency, simulation }),
      });

      const batch = await runner.canvasScheduler.runBatch(
        tasks.map((task) => {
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
                options: { max_steps: task.max_steps, sandbox: task.sandbox, journey_id: task.id },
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
        }),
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
            prompt_cache_delta: {
              hits: cacheAfter.l3CompiledHits - cacheBefore.l3CompiledHits,
              misses: cacheAfter.misses - cacheBefore.misses,
              provider_cached_tokens: cacheAfter.providerCachedTokens - cacheBefore.providerCachedTokens,
              provider_input_tokens: cacheAfter.providerInputTokens - cacheBefore.providerInputTokens,
            },
          }),
        });
      }
    });
  });
}
