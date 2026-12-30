// /api/agent — the embedded Agent: runs (sync + SSE stream + follow),
// resume / steer / abort, structured Ask, run history, conversations, and the
// Agent-writes timeline. Port of backend/app/routes/main_agent.py (the parts
// the frontend calls for the chat). Runtime-agnostic: no node:* here, so the
// same module serves the Node companion and the in-browser Hono app (TO C web:
// IndexedDB rows + the user's own key).

import type { Context, Hono } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import {
  LlmConfigError,
  CoreError,
  MAX_UPLOAD_BYTES,
  MemoryAgentRunStore,
  RingDeque,
  globalPromptCache,
  loadAttachment,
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
  type ConversationCardRef,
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
      // 给不出模型时报设置解析的真实原因（缺 Base URL、被禁用、env: 没解析……），不一律说「没配模型」。
      llm: async (options) => {
        const choice = { llmConfigId: options.llm_config_id, model: options.model };
        if (deps.config) await deps.config.get().catch(() => undefined);
        const client = deps.llm?.(choice) ?? null;
        if (client) return client;
        const why = deps.config?.llmError?.(choice);
        if (why) throw new LlmConfigError(why);
        return null;
      },
      // Every registry tool this runtime can run, with the same deps HTTP / CLI get (tools.ts toolDeps):
      // search / fetch / model tools, companion files, PDF export, page measuring. The call's abort signal and
      // tool-call id ride along so a long tool stops with its run and a write can be matched on resume.
      toolDeps: (ctx, call) => {
        const { ctx: _ctx, ...rest } = toolDeps(
          toolRuntime(deps),
          ctx.actor,
          call?.signal,
          call?.callId,
          call?.conversationId,
          call?.runId,
        );
        return rest;
      },
      handlers: deps.companion?.handlers,
      // Context window and step budget from settings: per-service / global, capped at the model's known limit.
      contextWindow: async (llm, options) => agentContextWindow(deps.config ? await deps.config.get() : null, llm.metadata.model, options.llm_config_id || "").tokens,
      // Settings page「并发数」: read on every admission, so a change applies without a restart.
      maxConcurrentRuns: async () => (deps.config ? (await deps.config.get()).max_concurrent_agent_runs : 3),
      defaultMaxSteps: async () => (deps.config ? normalizeMaxSteps((await deps.config.get()).agent_max_steps) : undefined),
      defaultPermissionMode: async () => (deps.config ? (await deps.config.get()).agent_default_permission_mode : undefined),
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

export function requireRunStorage(deps: AppDeps): void {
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
  initial_permission_mode?: "read_only" | "edit" | "full";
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
  const initialPermission = body.initial_permission_mode === undefined || body.initial_permission_mode === null || body.initial_permission_mode === ""
    ? undefined
    : str(body.initial_permission_mode);
  if (initialPermission !== undefined && initialPermission !== "read_only" && initialPermission !== "edit" && initialPermission !== "full") {
    throw new CoreError("initial_permission_mode 只能是 read_only / edit / full", "invalid");
  }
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
    ...(initialPermission ? { initial_permission_mode: initialPermission as NonNullable<RunRequest["initial_permission_mode"]> } : {}),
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
    initial_permission_mode: body.initial_permission_mode,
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
  let closed = false;
  return {
    push(event: RawRunEvent) {
      if (closed) return;
      if (!items.push(event)) return; // durable log stays authoritative
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async next(timeoutMs: number): Promise<RawRunEvent | null> {
      const first = items.shift();
      if (first !== undefined) return first;
      if (closed) return null;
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

    if (!body.steer_if_busy) host.assertConversationAvailable(body.conversation_id);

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
      // The route awaits `task` below; attach a no-op handler so a preparation failure
      // that is reported as the SSE `error` frame is not also an unhandled rejection.
      task.catch(() => undefined);
      stream.onAbort(() => {
        queue.close();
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
    const cards = Array.isArray(result.cards) ? result.cards as ConversationCardRef[] : [];
    const conversation = conversationId ? await host.conversations.get(conversationId) : null;
    if (conversation && assistant) {
      const saved = await host.conversations.save(conversationId, [...conversation.messages, { role: "assistant", content: assistant, ...(cards.length ? { cards } : {}) }]);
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
    return c.json({ ok: true, disposition: result.disposition || "not_running" });
  });

  app.post("/api/agent/runtime/runs/:runId/abort", async (c) => {
    const host = agentHost(c.get("deps"));
    return c.json(await host.abortRun(c.req.param("runId")));
  });

  app.post("/api/agent/runtime/conversations/:conversationId/abort", async (c) => {
    const host = agentHost(c.get("deps"));
    return c.json(await host.abortConversation(c.req.param("conversationId")));
  });

  // 用户点用量环 / 「/compact」：和 Agent 的 compact_context 同一套压缩（trace 里 trigger=user）。
  // 有 Run 在跑 → 下一步之前压缩；空闲 → 这个对话下一轮开始前压缩。
  app.post("/api/agent/runtime/conversations/:conversationId/compact", async (c) => {
    const host = agentHost(c.get("deps"));
    const raw = await c.req.json().catch(() => ({})) as Json;
    const focus = str(raw?.focus).trim();
    if (focus.length > 1000) throw new CoreError("focus 最多 1000 个字符", "invalid");
    const keep = raw?.keep_recent_turns === undefined || raw?.keep_recent_turns === null ? undefined : Number(raw.keep_recent_turns);
    if (keep !== undefined && (!Number.isInteger(keep) || keep < 1 || keep > 6)) throw new CoreError("keep_recent_turns 需要 1–6 的整数", "invalid");
    return c.json(await host.requestCompaction(c.req.param("conversationId"), { ...(focus ? { focus } : {}), ...(keep ? { keepRecentTurns: keep } : {}) }));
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
    if (raw?.action_overrides !== undefined && raw?.action_overrides !== null) {
      if (typeof raw.action_overrides !== "object" || Array.isArray(raw.action_overrides)) {
        throw new CoreError("action_overrides 必须是对象", "invalid");
      }
    }
    const selected = raw.selected_option_ids;
    if (selected !== undefined && selected !== null && !Array.isArray(selected)) throw new CoreError("selected_option_ids 必须是数组", "invalid");
    const decisions = raw.decisions === undefined || raw.decisions === null
      ? undefined
      : raw.decisions;
    if (decisions !== undefined) {
      if (!decisions || typeof decisions !== "object" || Array.isArray(decisions)) throw new CoreError("decisions 必须是对象", "invalid");
      for (const value of Object.values(decisions as Record<string, unknown>)) {
        if (value !== "allow" && value !== "deny") throw new CoreError("decisions 的值只能是 allow / deny", "invalid");
      }
    }
    const result = await host.answerInput(c.req.param("runId"), c.req.param("requestId"), {
      answer_id: answerId,
      selected_option_ids: (selected as unknown[] | undefined || []).map(String),
      free_text: str(raw.free_text),
      skipped: Boolean(raw.skipped),
      ...(decisions ? { decisions: decisions as Record<string, "allow" | "deny"> } : {}),
      ...(raw.action_overrides && typeof raw.action_overrides === "object" && !Array.isArray(raw.action_overrides)
        ? { action_overrides: raw.action_overrides as Record<string, unknown> }
        : {}),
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

  app.get("/api/agent/conversations/:id/permission-mode", async (c) => {
    const host = agentHost(c.get("deps"));
    return c.json(await host.getConversationPermissionMode(c.req.param("id")));
  });

  app.put("/api/agent/conversations/:id/permission-mode", async (c) => {
    const host = agentHost(c.get("deps"));
    const raw = await jsonBody(c) as Json;
    return c.json(await host.setConversationPermissionMode(c.req.param("id"), raw?.permission_mode ?? raw?.mode));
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
    const host = agentHost(c.get("deps"));
    const ok = await host.conversations.delete(id);
    await host.state.store.deleteConversationEntries(id);
    return c.json({ ok, conversation_id: id });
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
}
