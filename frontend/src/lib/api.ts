// =============================================
// API 客户端 — 统一的后端请求封装
// =============================================
// 所有前端组件通过此模块与后端通信
// 基于 fetch API，支持 SWR 缓存
// =============================================

import { SHOWCASE, SHOWCASE_UNSUPPORTED, showcaseHandle } from "./showcase";
import { bridgeActive, bridgeAuthToken, bridgeHeaders } from "./bridge";
import { resolveApiBase } from "./apiBase";
import { safeClientErrorMessage } from "./safe-error";
import { decideAgentActionInDesktop } from "./desktop-proposal-decision";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { liteToken } from "./liteSession";
import { parseAgentAttachment, type AgentAttachment } from "./agentAttachments";
import type { AgentInputAnswerBody, AgentInputAnswerResult, AgentPermissionMode } from "./agentAsk";
import type { DailyTriageReport, TriagePreviewDiff, TriageScreeningRules, TriagedJobItem } from "@offeru/core";
import type { SyncConflictItem, SyncCorsDiagnosis } from "@offeru/sync";
export interface AgentContextRequest {
  scope: string;
  route: string;
  title: string;
  entity_type: string;
  entity_id: string;
  selection?: Record<string, unknown>;
  filters?: Record<string, unknown>;
  context?: Record<string, unknown>;
  updated_by: string;
}
export type {
  AgentInputAnswerBody,
  AgentInputAnswerResult,
  AgentInputOption,
  AgentInputRequestView,
  AgentPermissionMode,
} from "./agentAsk";

export function dataModeLabel(mode?: unknown): string {
  switch (String(mode || "").trim().toLowerCase()) {
    case "fixture":
      return "Fixture benchmark";
    case "fixture_plugin":
      return "Fixture Plugin";
    case "live":
      return "Live benchmark";
    case "live_backend":
      return "受控后端检索";
    case "live_plugin":
      return "Live Plugin";
    default:
      return "未验证数据模式";
  }
}


function buildQuery(params?: Record<string, unknown>) {
  const sp = new URLSearchParams();
  if (!params) return sp.toString();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    sp.set(key, String(value));
  }
  return sp.toString();
}

function browserTimeZoneHeaders(): Record<string, string> {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? { "X-OfferU-TZ": tz } : {};
  } catch {
    return {};
  }
}

export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  if (SHOWCASE && !bridgeActive()) {
    // 展示站：回放录好的真实响应，改动存在浏览器里（见 lib/showcase）
    return (await showcaseHandle(path, options)) as T;
  }
  let res: Response;
  try {
    res = await fetch(`${resolveApiBase()}${path}`, {
      ...options,
      headers: { "Content-Type": "application/json", ...bridgeHeaders(), ...(options?.headers || {}) },
      redirect: "error",
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || options?.signal?.aborted)) {
      throw error;
    }
    throw new Error("无法连接本地后端，请确认 8766 服务已启动。");
  }
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    const detail = payload?.detail || payload?.message || payload?.error;
    const errorId = res.headers.get("X-OfferU-Error-Id") || payload?.error_id;
    const message = safeClientErrorMessage(detail, `API Error: ${res.status}`);
    throw Object.assign(new Error(errorId ? `${message}（错误 ID: ${errorId}）` : message), { status: res.status, code: payload?.code as string | undefined });
  }
  const text = await res.text();
  return text ? JSON.parse(text) : ({} as T);
}

class AgentStreamFailure extends Error {
  constructor(message: string, readonly terminal: boolean) { super(message); }
}

async function readEventStream<T>(
  path: string,
  options: RequestInit,
  onEvent?: (event: string, data: any) => void,
  signal?: AbortSignal
): Promise<T> {
  if (SHOWCASE && !bridgeActive()) throw new Error(SHOWCASE_UNSUPPORTED);
  const res = await fetch(`${resolveApiBase()}${path}`, {
    ...options,
    headers: { Accept: "text/event-stream", ...bridgeHeaders(), ...(options?.headers || {}) },
    redirect: "error",
    signal,
  });
  if (
    (res.status === 404 || res.status === 405)
    && String(options.method || "GET").toUpperCase() === "POST"
  ) {
    const errorId = res.headers.get("X-OfferU-Error-Id");
    throw new Error(errorId ? `__SSE_UNAVAILABLE__（错误 ID: ${errorId}）` : "__SSE_UNAVAILABLE__");
  }
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    const errorId = res.headers.get("X-OfferU-Error-Id");
    const message = safeClientErrorMessage(payload?.detail || payload?.message || payload?.error, `API Error: ${res.status}`);
    throw new AgentStreamFailure(errorId ? `${message}（错误 ID: ${errorId}）` : message, res.status >= 400 && res.status < 500);
  }
  if (!res.body) throw new Error("Agent 流式响应不可用");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: T | undefined;

  const consume = (block: string) => {
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n");
    let data: any = raw;
    try { data = JSON.parse(raw); } catch { /* keep SSE text payload */ }
    onEvent?.(event, data);
    if (event === "message" && data?.response) result = data.response as T;
    if (event === "error") {
      const message = safeClientErrorMessage(
        data?.error || data?.content,
        "Agent 流式请求失败",
      );
      const errorId = data?.error_id;
      throw new AgentStreamFailure(errorId ? `${message}（错误 ID: ${errorId}）` : message, true);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        consume(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");
      }
      if (done) break;
    }
    if (buffer.trim()) consume(buffer);
    if (!result) throw new Error("Agent 流结束但没有返回结果");
    return result;
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function streamResult<T>(
  path: string,
  body: unknown,
  onEvent?: (event: string, data: any) => void,
  signal?: AbortSignal
): Promise<T> {
  return readEventStream<T>(
    path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    onEvent,
    signal
  );
}

function createAgentRunId() {
  return `run_${crypto.randomUUID().replace(/-/g, "")}`;
}

function waitForReconnect(delayMs: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer: ReturnType<typeof setTimeout> = setTimeout(resolve, delayMs);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

// ---- Main Agent support records ----
/** Inline confirmation cards a message / run carries; only entity ids, state comes from the record. */
export type ConversationCardRef =
  | { kind: "email_draft"; doc_id: number; job_id?: number | null }
  | { kind: "memory_confirm"; memory_id: number };

export interface AgentConversationMessage {
  role: "user" | "assistant";
  content: string;
  // files the user sent with this message; shown as cards above the bubble
  attachments?: { id: string; name: string; kind: "image" | "document" }[];
  /** Inline confirmation cards rendered under this message (email draft / pending memory). */
  cards?: ConversationCardRef[];
  /** Hark-style quote-reply snippet when answering an earlier or steered prompt. */
  reply_to_preview?: string;
  /** Marks a user message sent as mid-turn steering. */
  steered?: boolean;
  /** Durable background notification identity (idempotent auto-display). */
  notification_id?: string;
  background_task_id?: string;
}

export interface AgentToolCall {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
  action_id?: string;
}

export interface AgentProposedAction {
  id: string;
  tool: string;
  summary: string;
  risk_level: "read" | "write" | "confirm";
  requires_confirmation: boolean;
  args: Record<string, unknown>;
  plan_id?: string;
  group_id?: string;
  group_digest?: string;
  projection_only?: boolean;
}

export interface AgentSkill {
  id: string;
  name: string;
  group: string;
  status: "native" | "partial" | "planned" | string;
  description: string;
  featured: boolean;
  order: number;
  missing_capabilities: string[];
  /** Present when the runtime selected this Skill; display-only provenance. */
  routing?: { via?: string; routed_from?: string; reason?: string };
}

export interface AgentCareerPath {
  title: string;
  industry: string;
  fit_reason: string;
  entry_route: string;
  salary_range: string;
  search_keywords: string[];
  application_strategy: string;
}

export interface AgentJobCard {
  id: number;
  title: string;
  company: string;
  location: string;
  salary_text: string;
  source: string;
  apply_url: string;
  summary?: string;
}

export interface GuardianAlert {
  code: string;
  severity: "low" | "medium" | "high" | string;
  title: string;
  message: string;
  action?: string;
}

export interface GuardianSuggestion {
  title: string;
  description: string;
  prompt: string;
}

export interface AgentConversationSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count: number;
  last_message: string;
  job_id?: number | null;
}

export interface AgentConversationDetail {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: AgentConversationMessage[];
  job_id?: number | null;
}

export interface ProactiveAction {
  id: string;
  kind: string;
  priority: "urgent" | "high" | "normal";
  title: string;
  reason: string;
  button_label: string;
  prompt: string;
  route?: string;
  job_id?: number | null;
  record_ids?: number[];
  direct_action?: "confirm_memories" | "open_route";
}

export interface ProactiveInsightEvidence {
  type: "job" | "memory" | "doc" | "event";
  id: number;
  label: string;
}

export interface ProactiveInsightView {
  id: number;
  title: string;
  body: string;
  spec: {
    dedup_key: string;
    category: "competency_gap" | "job_reevaluate" | "follow_up" | "interview_strategy" | "opportunity_discovery" | "goal_alignment";
    priority: "urgent" | "high" | "normal";
    summary: string;
    rationale: string;
    recommended_action_label: string;
    recommended_prompt: string;
    goal_id?: number | null;
    job_id?: number | null;
    evidence_ids: ProactiveInsightEvidence[];
    status: "active" | "adopted" | "dismissed";
    origin: "builtin_llm" | "external_agent";
    executor: string;
    fingerprint: string;
  };
  created_at: string;
  updated_at: string;
}

export interface ProactiveSnapshot {
  today: string;
  actions: ProactiveAction[];
  insights?: ProactiveInsightView[];
  counts: {
    unconfirmed_memories: number;
    unevaluated_jobs: number;
    overdue_events: number;
    upcoming_events: number;
  };
}

/** All send confirmations a run carries: mail_confirmations when present, else the single legacy field. */
export function mailConfirmationsOf(result: { mail_confirmation?: unknown; mail_confirmations?: unknown } | null | undefined): AgentMailConfirmation[] {
  if (!result) return [];
  const list = Array.isArray(result.mail_confirmations) ? result.mail_confirmations : result.mail_confirmation ? [result.mail_confirmation] : [];
  const seen = new Set<number>();
  return (list as AgentMailConfirmation[]).filter((item) => item && typeof item.doc_id === "number" && !seen.has(item.doc_id) && Boolean(seen.add(item.doc_id)));
}

export interface AgentMailConfirmation {
  doc_id: number;
  job_id: number | null;
  account: string;
  to: string[];
  cc: string[];
  subject: string;
  attachments: string[];
}

export interface AgentResponse {
  assistant_message: string;
  mode: string;
  active_skill?: AgentSkill;
  requires_confirmation: boolean;
  tool_calls: AgentToolCall[];
  proposed_actions: AgentProposedAction[];
  career_paths?: AgentCareerPath[];
  job_cards?: AgentJobCard[];
  next_steps?: string[];
  transferable_skills_summary?: string;
  quick_wins?: string[];
  reality_check?: Record<string, any>;
  user_stage?: "unknown" | "campus" | "experienced" | string;
  stage_confidence?: number;
  stage_signals?: string[];
  alerts?: GuardianAlert[];
  proactive_suggestions?: GuardianSuggestion[];
  mail_confirmation?: AgentMailConfirmation | null;
  /** One card per draft when the run asked to send several; mail_confirmation is the first. */
  mail_confirmations?: AgentMailConfirmation[];
  /** Inline confirmation cards produced by this turn. */
  cards?: ConversationCardRef[];
  conversation_id?: string;
  conversation_title?: string;
}

export interface AgentRunStep extends AgentProposedAction {
  idempotency_key: string;
  status: string;
  attempts: number;
  result?: unknown;
  error?: string | null;
}

export interface AgentRunRecord {
  id: string;
  task_id: string;
  conversation_id: string;
  goal: string;
  mode: string;
  skill_id: string;
  skill_version: string;
  skill_snapshot: Record<string, any>;
  status: string;
  steps: AgentRunStep[];
  llm_runtime: Record<string, any>;
  final_result: Record<string, any>;
  failure_reason: string;
  event_sequence: number;
  created_at?: string;
  updated_at?: string;
  harness_name?: string;
  harness_version?: string;
  adapter_name?: string;
  adapter_version?: string;
  lease_id?: string;
  context_version?: number;
}

export interface AgentRunResponse {
  ok: boolean;
  run: AgentRunRecord;
  assistant_message: string;
  pending_action_count?: number;
  active_skill: AgentSkill;
  guardian?: {
    user_stage?: string;
    stage_confidence?: number;
    stage_signals?: string[];
    alerts?: GuardianAlert[];
    proactive_suggestions?: GuardianSuggestion[];
  };
  errors?: string[];
  /** 失败时的结构化分类：config / auth / rate_limit / timeout / upstream / unsupported / other。 */
  error_kind?: string;
  conversation_id?: string;
  conversation_title?: string;
  /** Inline confirmation cards produced by this turn (email drafts / pending memories). */
  cards?: ConversationCardRef[];
  reply_to_preview?: string;
  steered?: boolean;
  deduplicated?: boolean;
}

export type AgentActionStatus = "done" | "undone" | "pending" | "rejected" | "failed";

/** One entry in the agent action timeline (ActionGate). */
export interface AgentActionRecord {
  id: string;
  run_id: string;
  operation: string;
  args: Record<string, unknown>;
  summary: string;
  status: AgentActionStatus;
  result?: Record<string, any>;
  undoable?: boolean;
  delivered?: boolean;
  created_at?: string;
  decided_at?: string | null;
}

export interface AgentActionDecisionResponse {
  ok: boolean;
  action: AgentActionRecord;
  result?: Record<string, any>;
  errors?: string[];
}

export interface AgentConnection {
  id: string;
  name: string;
  installed: boolean;
  compatible: boolean;
  version: string;
  status: "missing" | "incompatible" | "integration_missing" | "outdated" | "check_required" | "ready" | "auth_required" | "blocked" | "failed";
  authenticated: boolean | null;
  connection_verified: boolean;
  integration_status: string;
  skill_status: "NOT_INSTALLED" | "INSTALLED" | "OUTDATED" | "ERROR" | "NOT_SUPPORTED" | string;
  skill_version: string;
  skill_hash: string;
  expected_skill_version: string;
  expected_skill_hash: string;
  can_install_skill: boolean;
  can_live_verify_skill: boolean;
  auth_mode: string;
  checked_at: string | null;
  detected_at: string | null;
  last_error: string;
  provider_checked_at: string | null;
  docs_url: string;
  can_verify_login: boolean;
  live_model_verified: boolean;
  native_auth_state: string;
  live_model_state: string;
  structured_output_state: string;
  streaming_state: string;
  resume_state: string;
  cancel_state: string;
  cwd_isolation_state: string;
  web_search_state: string;
  routing_eval_state: string;
  conformance_checked_at: string | null;
  beginner?: boolean;
  recommended?: boolean;
  transport?: string;
  capabilities?: Record<string, string>;
  verification_challenge?: { provider_id: string; challenge_id: string } | null;
  executable_path?: string;
  skill_path?: string;
}

export interface AgentConnectionsSnapshot {
  items: AgentConnection[];
  checked_at: string;
  connect_prompt: string;
  beginner_provider_ids?: string[];
  recommended_provider_id?: string | null;
}

export interface AgentViewSnapshot {
  route: string;
  title: string;
  entity_id: string;
  version: number;
  updated_at: string;
  context: Record<string, unknown>;
}

/** GET /api/agent/runtime/models: the composer's service › model › reasoning-effort tree (decided by the backend). */
export interface AgentModelEffort { id: "minimal" | "low" | "medium" | "high"; label: string; hint: string }
export interface AgentModelChoice { id: string; name: string; efforts: AgentModelEffort[] }
export interface AgentModelService {
  config_id: string;
  service_name: string;
  provider_id: string;
  active: boolean;
  default_model: string;
  models: AgentModelChoice[];
}

interface RunEventForwarder {
  state: { lastSequence: number; nextDeltaIndex: number };
  forward: (event: string, data: any) => void;
}

/**
 * Run 事件的转发：记下最大序号（断线重连的游标），把 assistant.delta 按 delta_index 去重展开。
 * dropSeen：跟一个已经回放过历史的 Run 时，序号不大于游标的事件直接丢掉。
 */
function createRunEventForwarder(
  onEvent?: (event: string, data: any) => void,
  init: { lastSequence?: number; nextDeltaIndex?: number; dropSeen?: boolean } = {},
): RunEventForwarder {
  const state = { lastSequence: Math.max(0, init.lastSequence || 0), nextDeltaIndex: Math.max(0, init.nextDeltaIndex || 0) };
  const forward = (event: string, eventData: any) => {
    const sequence = Number(eventData?.sequence);
    if (Number.isInteger(sequence)) {
      if (init.dropSeen && sequence <= state.lastSequence) return;
      if (sequence > state.lastSequence) state.lastSequence = sequence;
    }

    if (event !== "assistant.delta" && event !== "message.delta") {
      onEvent?.(event, eventData);
      return;
    }

    const payload = eventData?.payload || {};
    const parts = Array.isArray(payload.parts) ? payload.parts : null;
    if (parts) {
      for (const part of parts) {
        const deltaIndex = Number(part?.delta_index);
        if (!Number.isInteger(deltaIndex) || deltaIndex < state.nextDeltaIndex) continue;
        state.nextDeltaIndex = deltaIndex + 1;
        onEvent?.("assistant.delta", {
          ...eventData,
          payload: {
            ...payload,
            parts: undefined,
            delta: String(part?.delta || ""),
            delta_index: deltaIndex,
          },
        });
      }
      return;
    }

    const deltaIndex = Number(payload.delta_index);
    if (Number.isInteger(deltaIndex)) {
      if (deltaIndex < state.nextDeltaIndex) return;
      state.nextDeltaIndex = deltaIndex + 1;
    }
    onEvent?.("assistant.delta", eventData);
  };
  return { state, forward };
}

/** 按事件游标跟一个 Run 的流，直到它这一轮结束；断线最多重连 8 次。 */
async function followRunEvents(
  runId: string,
  forwarder: RunEventForwarder,
  onEvent?: (event: string, data: any) => void,
  signal?: AbortSignal,
): Promise<AgentRunResponse> {
  let failures = 0;
  while (true) {
    try {
      return await readEventStream<AgentRunResponse>(
        `/api/agent/runtime/runs/${encodeURIComponent(runId)}/events/stream?${buildQuery({
          after_sequence: forwarder.state.lastSequence,
        })}`,
        { method: "GET" },
        forwarder.forward,
        signal
      );
    } catch (error) {
      // 组件已取消（unmount / 手动停止 / 切走）时不重连，直接抛出中止错误
      if (error instanceof Error && (error.name === "AbortError" || signal?.aborted)) {
        throw error;
      }
      if (error instanceof AgentStreamFailure && error.terminal) throw error;
      failures += 1;
      if (failures >= 8) throw error;
      const delayMs = Math.min(250 * (2 ** (failures - 1)), 2000);
      onEvent?.("stream.reconnecting", {
        run_id: runId,
        after_sequence: forwarder.state.lastSequence,
        attempt: failures,
      });
      await waitForReconnect(delayMs, signal);
    }
  }
}

export const agentRuntimeApi = {
  models: () => request<{ services: AgentModelService[] }>("/api/agent/runtime/models"),
  connections: () => request<AgentConnectionsSnapshot>("/api/agent/runtime/connections", {
    signal: AbortSignal.timeout(20000),
  }),
  probeConnection: (providerId: string) => request<AgentConnectionsSnapshot>(
    `/api/agent/runtime/connections/${encodeURIComponent(providerId)}/probe`,
    { method: "POST", signal: AbortSignal.timeout(20000) },
  ),
  connectIntegration: (providerId: string, action: "install" | "update" | "repair") => request<AgentConnectionsSnapshot>(
    `/api/agent/runtime/connections/${encodeURIComponent(providerId)}/integration`,
    { method: "POST", body: JSON.stringify({ action }), signal: AbortSignal.timeout(20000) },
  ),
  syncContext: (data: AgentContextRequest, signal: AbortSignal) => request<{
    ok: boolean; outputs?: AgentViewSnapshot; errors?: string[];
  }>("/api/agent/context", { method: "PUT", body: JSON.stringify(data), signal }),
  runtime: () =>
    request<Record<string, any> & { available: boolean; runtime: string }>("/api/agent/runtime"),
  // 输入框附件：图片交给视觉模型，PDF / PPTX 由后端读成文字
  uploadAttachment: async (file: File): Promise<AgentAttachment> => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(resolveApiBase() + "/api/agent/runtime/attachments", {
      method: "POST",
      body: formData,
      headers: bridgeHeaders(),
      redirect: "error",
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const detail =
        typeof body === "object" && body !== null && "detail" in body && typeof body.detail === "string"
          ? body.detail
          : "上传失败（" + res.status + "）";
      throw new Error(detail);
    }
    const attachment = parseAgentAttachment(body);
    if (!attachment) throw new Error("上传结果格式不对");
    return attachment;
  },
  attachmentUrl: (id: string) => resolveApiBase() + "/api/agent/runtime/attachments/" + encodeURIComponent(id),
  start: async (data: {
    message: string;
    conversation_id?: string | null;
    task_id?: string | null;
    runtime_provider?: string;
    llm_config_id?: string;
    model?: string;
    reasoning_effort?: "" | "minimal" | "low" | "medium" | "high";
    approval_mode?: "auto" | "ask";
    /** 三档权限：read_only / edit / full。 */
    initial_permission_mode?: AgentPermissionMode;
    /** read_only：只读沙箱，Agent 的写类工具一律被拦下。 */
    sandbox?: "read_only" | "workspace_write";
    attachments?: string[];
  }, onEvent?: (event: string, data: any) => void, signal?: AbortSignal) => {
    const runId = createAgentRunId();
    const requestData = { ...data, run_id: runId };
    const forwarder = createRunEventForwarder(onEvent);
    const forwardEvent = forwarder.forward;
    const followExistingRun = () => followRunEvents(runId, forwarder, onEvent, signal);

    try {
      return await streamResult<AgentRunResponse>(
        "/api/agent/runtime/runs/stream",
        requestData,
        forwardEvent,
        signal
      );
    } catch (error) {
      // 组件已取消（unmount / 手动停止）时不进入重连流程，直接抛出中止错误
      if (error instanceof Error && (error.name === "AbortError" || signal?.aborted)) {
        throw error;
      }
      if (error instanceof AgentStreamFailure && error.terminal) throw error;
      if (error instanceof Error && error.message.startsWith("__SSE_UNAVAILABLE__")) {
        return request<AgentRunResponse>("/api/agent/runtime/runs", {
          method: "POST",
          body: JSON.stringify(requestData),
          signal,
        });
      }
      try {
        onEvent?.("stream.reconnecting", {
          run_id: runId,
          after_sequence: forwarder.state.lastSequence,
          attempt: 0,
        });
        return await followExistingRun();
      } catch (followError) {
          if (
            followError instanceof Error
            && followError.message.startsWith("API Error: 404")
          ) {
          throw error;
        }
        throw followError;
      }
    }
  },
  /**
   * 接上一个已经在跑的 Run（切回运行中的对话时用）：GET …/events/stream?after_sequence=，断线按事件游标重连。
   * 序号不大于游标的事件、已见过的 delta_index 都丢掉，所以「回放历史 + 跟流」不会重复。
   */
  follow: (
    runId: string,
    afterSequence: number,
    onEvent?: (event: string, data: any) => void,
    signal?: AbortSignal,
    options: { nextDeltaIndex?: number } = {},
  ) => {
    const forwarder = createRunEventForwarder(onEvent, { lastSequence: afterSequence, nextDeltaIndex: options.nextDeltaIndex, dropSeen: true });
    return followRunEvents(runId, forwarder, onEvent, signal);
  },
  resume: (runId: string) =>
    request<AgentRunResponse>(
      `/api/agent/runtime/runs/${encodeURIComponent(runId)}/resume`,
      { method: "POST" }
    ),
  /** 插话：把一句话交给正在跑的 Run，下一步之前送到模型；Run 已不在跑时返回 not_running。 */
  steer: (runId: string, message: string) =>
    request<{ ok: boolean; disposition: "steered" | "not_running" | string }>(
      `/api/agent/runtime/runs/${encodeURIComponent(runId)}/steer`,
      { method: "POST", body: JSON.stringify({ message }) }
    ),
  /** Hark 式无锁插话（含发单前合并窗口）：直接按 conversation_id 注入当前进行中的 Run。 */
  steerConversation: (conversationId: string, message: string, idempotencyKey?: string) =>
    request<AgentRunResponse>("/api/agent/runtime/runs", {
      method: "POST",
      body: JSON.stringify({
        message,
        conversation_id: conversationId,
        steer_if_busy: true,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      }),
    }),
  perf: () =>
    request<{
      hot_cache: Record<string, unknown>;
      epoch_cache: Record<string, unknown>;
      limiter: Record<string, unknown>;
      runtime: Record<string, unknown>;
    }>("/api/agent/runtime/perf"),
  /**
   * 压缩上下文（点用量环 / /compact）：和 Agent 自己调的 compact_context 是同一套。
   * 有 Run 在跑 → active_run（下一步之前压）；空闲 → next_turn（这个对话下一轮开始前压）。
   */
  compactConversation: (conversationId: string, body: { focus?: string; keep_recent_turns?: number } = {}) =>
    request<{ ok: boolean; status: "active_run" | "next_turn" | string; run_id?: string }>(
      `/api/agent/runtime/conversations/${encodeURIComponent(conversationId)}/compact`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  abort: (runId: string) =>
    request<{ ok: boolean; run: AgentRunRecord }>(
      `/api/agent/runtime/runs/${encodeURIComponent(runId)}/abort`,
      { method: "POST" }
    ),
  /** 按对话立即中止当前运行（包含尚未生成 run_id 的准备窗口）并等待槽位释放完成。 */
  abortConversation: (conversationId: string) =>
    request<{ ok: boolean; aborted: boolean; expired_input_requests?: number; run?: AgentRunRecord }>(
      `/api/agent/runtime/conversations/${encodeURIComponent(conversationId)}/abort`,
      { method: "POST" }
    ),
  getConversationPermissionMode: (conversationId: string) =>
    request<{ conversation_id: string; permission_mode: AgentPermissionMode; persisted: boolean }>(
      `/api/agent/conversations/${encodeURIComponent(conversationId)}/permission-mode`
    ),
  setConversationPermissionMode: (conversationId: string, permission_mode: AgentPermissionMode) =>
    request<{ ok: boolean; conversation_id: string; permission_mode: AgentPermissionMode; persisted: boolean }>(
      `/api/agent/conversations/${encodeURIComponent(conversationId)}/permission-mode`,
      { method: "PUT", body: JSON.stringify({ permission_mode }) }
    ),
  run: (runId: string) =>
    request<{ run: AgentRunRecord }>(`/api/agent/runs/${encodeURIComponent(runId)}`),
  runs: (params?: { conversation_id?: string; task_id?: string; limit?: number }) =>
    request<{ runs: AgentRunRecord[] }>(
      `/api/agent/runs?${buildQuery(params)}`
    ),
  events: (runId: string, afterSequence = 0, signal?: AbortSignal) =>
    request<{
      run_id: string;
      events: Array<{
        event_id: string;
        run_id: string;
        sequence: number;
        type: string;
        timestamp: string;
        payload: Record<string, any>;
      }>;
      last_sequence: number;
    }>(
      `/api/agent/runs/${encodeURIComponent(runId)}/events?${buildQuery({
        after_sequence: afterSequence,
      })}`, { signal }
    ),
  /** Built-in Ask: pending input requests for one run (read-only, no token). */
  inputRequestsPending: (runId: string) =>
    request<{ requests: unknown[] }>(
      `/api/agent/runtime/runs/${encodeURIComponent(runId)}/input-requests/pending`
    ),
  /** Built-in Ask answers are collaboration, not authorization: plain request. */
  answerInputRequest: (
    runId: string,
    requestId: string,
    body: AgentInputAnswerBody,
  ) =>
    request<AgentInputAnswerResult>(
      `/api/agent/runtime/runs/${encodeURIComponent(runId)}/input-requests/${encodeURIComponent(requestId)}/answer`,
      { method: "POST", body: JSON.stringify(body) }
    ),
};

export interface AgentBoardRow {
  id: string;
  display_name: string;
  custom: boolean;
  hidden: boolean;
  executable_found: boolean;
  skill_status: string;
  /** The Agent process is running on this machine right now. */
  running: boolean;
  /** Live: running, and one of its conversations called OfferU within live_window_seconds. */
  connected: boolean;
  last_call: { at?: string; client?: string; session_hint?: string; thread_id?: string };
  skill_path: string;
  error: string;
  last_check: { at?: string; action?: string; skill_status?: string; executable_found?: boolean };
  executable: string;
  docs_url: string;
}

export interface AgentBoardSnapshot {
  agents: AgentBoardRow[];
  live_window_seconds: number;
}

export interface AgentLaunchResult {
  launched: boolean;
  executable: string;
}

export interface CustomAgentInput {
  id?: string;
  display_name: string;
  executable?: string;
  skill_root: string;
}

const agentBoardPath = (agentId: string, suffix = "") => "/api/agent-board/" + encodeURIComponent(agentId) + suffix;

export const agentBoardApi = {
  list: () => request<AgentBoardSnapshot>("/api/agent-board", { signal: AbortSignal.timeout(20000) }),
  add: (body: CustomAgentInput) => request<AgentBoardRow>("/api/agent-board", { method: "POST", body: JSON.stringify(body) }),
  edit: (agentId: string, body: Omit<CustomAgentInput, "id">) =>
    request<AgentBoardRow>(agentBoardPath(agentId), { method: "PATCH", body: JSON.stringify(body) }),
  remove: (agentId: string) => request<Record<string, unknown>>(agentBoardPath(agentId), { method: "DELETE" }),
  setHidden: (agentId: string, hidden: boolean) =>
    request<AgentBoardRow>(agentBoardPath(agentId, "/hidden"), { method: "POST", body: JSON.stringify({ hidden }) }),
  connect: (agentId: string, action: "install" | "update" | "repair") =>
    request<AgentBoardRow>(agentBoardPath(agentId, "/connect"), { method: "POST", body: JSON.stringify({ action }), signal: AbortSignal.timeout(20000) }),
  check: (agentId: string) => request<AgentBoardRow>(agentBoardPath(agentId, "/check"), { method: "POST" }),
  /** Opening a terminal runs a program, so it carries the workbench approval capability like agent action confirm / reject. */
  launch: async (agentId: string): Promise<AgentLaunchResult> => {
    if (isTauri()) return invoke<AgentLaunchResult>("launch_agent", { agentId });
    const token = liteToken() || bridgeAuthToken();
    if (!token) throw new Error("请用 offeru start 打开的工作台打开对话");
    const res = await fetch(resolveApiBase() + agentBoardPath(agentId, "/launch"), { method: "POST", headers: { Authorization: "Bearer " + token, ...bridgeHeaders() }, redirect: "error" });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(res.status === 403 ? "工作台授权已失效，请重新运行 offeru start" : payload?.detail || "打开对话失败：" + res.status);
    return payload as AgentLaunchResult;
  },
};

export const agentActionsApi = {
  list: (params?: { run_id?: string; status?: AgentActionStatus }) =>
    request<{ items: AgentActionRecord[] }>(
      `/api/agent/runtime/actions?${buildQuery(params)}`,
      { signal: AbortSignal.timeout(15000) }
    ),
  /** confirm / reject need the desktop approval token → native command. */
  decide: (actionId: string, decision: "confirm" | "reject") =>
    decideAgentActionInDesktop(actionId, decision) as Promise<AgentActionDecisionResponse>,
  /** Undo only puts back what the Agent changed, so the web version may do it too. */
  undoPreview: (actionId: string) =>
    request<{ changed_after: boolean; message: string }>(
      `/api/agent/runtime/actions/${encodeURIComponent(actionId)}/undo-preview`
    ),
  undo: (actionId: string) =>
    request<AgentActionDecisionResponse>(
      `/api/agent/runtime/actions/${encodeURIComponent(actionId)}/undo`,
      { method: "POST" }
    ),
};

/** Skill Hub：技能注册表里的一项（GET /api/agent/skills）。 */
export interface AgentSkillEntry {
  id: string;
  title: string;
  when: string;
  keywords: string[];
  body: string;
  example: string;
  source?: "builtin" | "distilled";
  version?: number;
  doc_id?: number;
  status?: "draft" | "verified" | "active" | "rolled_back";
}

export interface DistilledSkillEvalReport {
  evaluated_at: string;
  executor: string;
  test_prompt: string;
  rubric_criteria: string[];
  baseline_hits: string[];
  candidate_hits: string[];
  baseline_score: number;
  candidate_score: number;
  delta: number;
  baseline_preview: string;
  candidate_preview: string;
  passed: boolean;
}

export interface DistilledSkillView {
  id: number;
  title: string;
  body: string;
  spec: {
    skill_id: string;
    when: string;
    keywords: string[];
    example: string;
    version: number;
    status: "draft" | "verified" | "active" | "rolled_back";
    source_feedback_ids: number[];
    failure_attributions: string[];
    feedback_quotes: string[];
    eval_report?: DistilledSkillEvalReport | null;
    previous_body?: string | null;
    activated_at?: string | null;
    rolled_back_at?: string | null;
  };
  created_at: string;
  updated_at: string;
}

export interface RsiFeedbackEntry {
  id: number;
  title: string;
  run_id: string;
  task_type: string;
  feedback_quote: string;
  failure_attribution: string;
  expected_behavior: string;
  job_id: number | null;
  created_at: string;
}

export interface AgentSkillCatalog {
  skills: AgentSkillEntry[];
  distilled?: DistilledSkillView[];
  feedbacks?: RsiFeedbackEntry[];
  sandbox: { modes: string[]; default: string; read_only_tools: string[] };
}

export interface CareerGoalItem {
  id: string;
  title: string;
  status: "todo" | "in_progress" | "done";
  due_at?: string;
  skill_gap?: string;
  notes?: string;
}

export interface CareerGoalView {
  id: number;
  title: string;
  body: string;
  spec: {
    target_roles: string[];
    priority_focus: string[];
    strategy: string;
    review_cadence: "daily" | "weekly" | "biweekly";
    milestones: CareerGoalItem[];
    learning_tasks: CareerGoalItem[];
    discovery_queries: string[];
    active: boolean;
  };
  created_at: string;
  updated_at: string;
}

export interface MemoryConflictHint {
  id: string;
  kind: "duplicate" | "preference_conflict" | "missing_evidence";
  memory_ids: number[];
  summary: string;
  suggested_action: string;
}

export interface LayeredMemorySummary {
  global_confirmed: Array<Record<string, unknown> & { id: number; kind: string; title?: string; body?: string; source?: string; quote?: string; said_at?: string; job_id?: number | null; confirmed?: boolean }>;
  project_confirmed: Array<Record<string, unknown> & { id: number; kind: string; title?: string; body?: string; source?: string; quote?: string; said_at?: string; job_id?: number | null; confirmed?: boolean }>;
  preferences: Array<Record<string, unknown> & { id: number; kind: string; title?: string; body?: string; confirmed?: boolean }>;
  pending: Array<Record<string, unknown> & { id: number; kind: string; title?: string; body?: string; source?: string; quote?: string; job_id?: number | null; confirmed?: boolean }>;
  promotable_project_ids: number[];
  conflicts: MemoryConflictHint[];
  job_labels: Record<number, string>;
}

export interface PanelVersionSnapshotView {
  version_id: string;
  saved_at: string;
  title: string;
  note: string;
}

export interface PanelReplyMessageView {
  id: string;
  role: "user" | "assistant";
  text: string;
  action?: "answer" | "updated_panel" | "restored_version";
  at: string;
}

export interface EvaluatedDynamicPanel {
  id: number;
  title: string;
  subtitle: string;
  spec: {
    version: 1;
    kind: "competency_gap" | "pipeline_funnel" | "interview_weakness" | "resume_impact" | "learning_tracker" | "record_table";
    subtitle?: string;
    prompt_origin?: string;
    filter_tags?: string[];
    filter?: { tag?: string; company?: string; status?: string; limit?: number };
    auto_refresh: boolean;
    pinned?: boolean;
    size?: "compact" | "wide";
    order?: number;
    history?: PanelVersionSnapshotView[];
    replies?: PanelReplyMessageView[];
  };
  computed_at: string;
  active_tag: string;
  available_tags: string[];
  headline_insight: string;
  source_counts: { jobs: number; memories: number; reviews: number; evaluations: number; docs: number };
  data:
    | { kind: "competency_gap"; rows: Array<{ dimension: string; evidence_score: number; demand_score: number; gap: number; evidence_ids: number[]; job_ids: number[]; review_mentions: number }> }
    | { kind: "pipeline_funnel"; total_jobs: number; steps: Array<{ status: string; label: string; count: number; ratio: number }>; rejected: number; closed: number }
    | { kind: "interview_weakness"; total_reviews: number; rows: Array<{ topic: string; mentions: number; evidence_docs: Array<{ id: number; title: string; job_id: number | null }>; sample_reflection: string }> }
    | { kind: "resume_impact"; rows: Array<{ doc_id: number; title: string; job_id: number | null; job_label: string; job_status: string; score: number | null; updated_at: string }>; interview_rate: number }
    | { kind: "learning_tracker"; goal_title: string; done_count: number; total_count: number; items: Array<{ id: string; source: "goal_milestone" | "goal_learning" | "event"; goal_id?: number; event_id?: number; title: string; detail: string; status: "todo" | "in_progress" | "done" }> }
    | { kind: "record_table"; columns: string[]; rows: Array<Record<string, unknown>>; total: number };
}

export interface AutonomyPolicy {
  level: "L0" | "L1" | "L2" | "L3";
  enabled: boolean;
  daily_token_budget: number;
  daily_run_limit: number;
  max_runtime_seconds: number;
  max_concurrent_background: number;
  tick_minutes: number;
  preferred_executor: "auto" | "builtin" | "external";
}

export interface BackgroundTaskView {
  id: string;
  kind: string;
  title: string;
  trigger: "schedule" | "event" | "manual";
  dedup_key: string;
  status: "queued" | "running" | "paused" | "waiting_approval" | "waiting_user_action" | "completed" | "failed" | "cancelled";
  requires_approval: boolean;
  executor: string;
  error: string;
  tokens_used: number;
  attempts: number;
  recovered_from_crash: boolean;
  created_at: string;
  updated_at: string;
  result: Record<string, unknown> | null;
}

export interface AutonomyStatusResponse {
  runtime: "node" | "browser" | "worker";
  scheduler_running: boolean;
  policy: AutonomyPolicy;
  usage: { day: string; runs: number; tokens: number };
  active_executor: { origin: "builtin_llm" | "external_agent"; name: string; model: string } | null;
  super_agents: Array<{ id: string; name: string; executable: string | null; available: boolean; headless_supported: boolean }>;
  tasks: BackgroundTaskView[];
}

export interface OpportunityDiscoveryResult {
  queries_used: string[];
  candidates: Array<{
    title: string;
    url: string;
    snippet: string;
    query: string;
    domain: string;
    goal_alignment_score: number;
    matched_keywords: string[];
    already_saved: boolean;
  }>;
  skipped_restricted_count: number;
  skipped_duplicate_count: number;
  search_available: boolean;
  message: string;
}

export interface JobAcquisitionTaskView {
  task_id: string;
  kind: string;
  title: string;
  status: string;
  conversation_id: string;
  source_ids: string[];
  keywords: string[];
  location: string;
  max_results: number | null;
  outcome_status: string | null;
  total_fetched: number;
  created_count: number;
  skipped_count: number;
  batch_tag: string;
  warnings: string[];
  error: string;
  notification: {
    status: string;
    delivery_attempts: number;
    busy_retries: number;
    next_attempt_at: string | null;
    delivered_at: string | null;
    last_error: string;
  } | null;
  updated_at: string;
}

export interface JobAcquisitionTaskList {
  tasks: JobAcquisitionTaskView[];
  has_pending: boolean;
  pending_task_ids: string[];
  latest_notification_failure: { task_id: string; error: string } | null;
}

export const triageApi = {
  get: (dailyFocusLimit?: number) =>
    request<DailyTriageReportView>(
      dailyFocusLimit ? `/api/agent/triage?daily_focus_limit=${dailyFocusLimit}` : "/api/agent/triage",
      { headers: browserTimeZoneHeaders() },
    ),
  preview: (payload: TriagePreviewPayload) =>
    request<TriagePreviewView>("/api/agent/triage/preview", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: browserTimeZoneHeaders(),
    }),
  saveRules: (payload: TriageRulesPayload) =>
    request<TriageRulesSaveResult>("/api/agent/triage/rules", {
      method: "PUT",
      body: JSON.stringify(payload),
      headers: browserTimeZoneHeaders(),
    }),
};

export const careerOsApi = {
  backgroundTasks: (params: { conversation_id?: string; kind?: string; limit?: number } = {}) => {
    const query = buildQuery({
      conversation_id: params.conversation_id,
      kind: params.kind,
      limit: params.limit,
    });
    return request<JobAcquisitionTaskList>(query ? `/api/agent/background/tasks?${query}` : "/api/agent/background/tasks");
  },
  retryTaskNotify: (id: string) =>
    request<{ task: JobAcquisitionTaskView }>(`/api/agent/background/tasks/${encodeURIComponent(id)}/retry-notify`, {
      method: "POST",
    }),
  goals: () => request<{ active: CareerGoalView | null; goals: CareerGoalView[] }>("/api/agent/goals"),
  saveGoal: (payload: Record<string, unknown>) =>
    request<{ goal: CareerGoalView; change_id: number | null }>("/api/agent/goals", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateGoalItem: (goalId: number, bucket: "milestones" | "learning_tasks", itemId: string, status: "todo" | "in_progress" | "done") =>
    request<{ goal: CareerGoalView }>(`/api/agent/goals/${goalId}/items/${bucket}/${encodeURIComponent(itemId)}`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),
  memoryLayers: () => request<LayeredMemorySummary>("/api/agent/memory/layers"),
  promoteMemory: (id: number) =>
    request<{ record: Record<string, unknown>; change_id: number | null }>(`/api/agent/memory/${id}/promote`, { method: "POST" }),
  confirmMemory: (
    id: number,
    input: { title?: string; body?: string; start?: string; end?: string; mode?: string; promote_global?: boolean } = {},
  ) =>
    request<{ record: Record<string, unknown>; change_id: number | null }>(`/api/agent/memories/${id}/confirm-fact`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  debriefEvolve: (id: number) =>
    request<InterviewDebriefView>(`/api/agent/interviews/${id}/debrief-evolve`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  panels: (tag?: string, panelId?: number) => {
    const query = buildQuery({ tag, panel_id: panelId });
    return request<{ panels: EvaluatedDynamicPanel[] }>(query ? `/api/agent/panels?${query}` : "/api/agent/panels");
  },
  savePanel: (payload: { id?: number; title: string; spec: Record<string, unknown> }) =>
    request<{ panel: EvaluatedDynamicPanel; change_id: number | null }>("/api/agent/panels", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  generatePanel: (prompt: string) =>
    request<{ panel: EvaluatedDynamicPanel; change_id: number | null; reasoning: { executor: string; origin: string; duration_ms: number; tokens_used: number } }>(
      "/api/agent/panels/generate",
      { method: "POST", body: JSON.stringify({ prompt }) },
    ),
  replyPanel: (id: number, message: string) =>
    request<{ panel: EvaluatedDynamicPanel; action: "answer" | "updated_panel" | "restored_version"; reply: string; change_id: number | null; executor: string }>(
      `/api/agent/panels/${id}/reply`,
      { method: "POST", body: JSON.stringify({ message }) },
    ),
  restorePanel: (id: number, versionId = "latest") =>
    request<{ panel: EvaluatedDynamicPanel; change_id: number | null; restored_version_id: string }>(
      `/api/agent/panels/${id}/restore`,
      { method: "POST", body: JSON.stringify({ version_id: versionId }) },
    ),
  updatePanelLayout: (id: number, patch: { pinned?: boolean; size?: "compact" | "wide"; order?: number; title?: string }) =>
    request<{ panel: EvaluatedDynamicPanel; change_id: number | null }>(
      `/api/agent/panels/${id}`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  proactiveThink: (force = true) =>
    request<{ ran_reasoning: boolean; skipped_reason?: string; created_insights: ProactiveInsightView[]; deduplicated_count: number; executor?: string; origin?: string; duration_ms: number }>(
      "/api/agent/proactive/think",
      { method: "POST", body: JSON.stringify({ force }) },
    ),
  setInsightStatus: (id: number, status: "active" | "adopted" | "dismissed") =>
    request<{ insight: ProactiveInsightView }>(`/api/agent/insights/${id}/status`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),
  discoverOpportunities: (queries?: string[]) =>
    request<OpportunityDiscoveryResult>("/api/agent/opportunities/discover", {
      method: "POST",
      body: JSON.stringify({ ...(queries?.length ? { queries } : {}) }),
    }),
  rsiOverview: () => request<{ skills: DistilledSkillView[]; feedbacks: RsiFeedbackEntry[] }>("/api/agent/rsi/overview"),
  recordFeedback: (payload: { task_type: string; feedback_quote: string; failure_attribution?: string; expected_behavior?: string }) =>
    request<{ feedback: RsiFeedbackEntry }>("/api/agent/rsi/feedback", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  distillSkill: (payload: { task_type?: string; focus?: string; existing_doc_id?: number | null }) =>
    request<{ skill: DistilledSkillView; reasoning: { executor: string; duration_ms: number } }>("/api/agent/rsi/distill", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  verifySkill: (id: number, payload: { test_prompt?: string; rubric?: string[] } = {}) =>
    request<{ skill: DistilledSkillView; report: DistilledSkillEvalReport }>(`/api/agent/rsi/skills/${id}/verify`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  activateSkill: (id: number) =>
    request<{ skill: DistilledSkillView }>(`/api/agent/rsi/skills/${id}/activate`, { method: "POST" }),
  rollbackSkill: (id: number) =>
    request<{ skill: DistilledSkillView }>(`/api/agent/rsi/skills/${id}/rollback`, { method: "POST" }),
  saveSpecialty: (payload: {
    doc_id?: number | null;
    skill_id?: string | null;
    instruction?: string | null;
    title?: string | null;
    when?: string | null;
    keywords?: string[] | null;
    example?: string | null;
    body?: string | null;
  }) =>
    request<{ skill: DistilledSkillView; change_id: number | null; mode: "llm" | "deterministic" }>("/api/agent/rsi/specialties", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  autonomy: () => request<AutonomyStatusResponse>("/api/agent/autonomy"),
  updateAutonomy: (policy: AutonomyPolicy) =>
    request<{ ok: boolean; policy: AutonomyPolicy }>("/api/agent/autonomy", {
      method: "PUT",
      body: JSON.stringify({ policy }),
    }),
  runBackgroundTick: (force = false) =>
    request<{ processed: BackgroundTaskView[]; enqueued: BackgroundTaskView[]; skipped_reason?: string }>("/api/agent/background/tick", {
      method: "POST",
      body: JSON.stringify({ force }),
    }),
  controlBackgroundTask: (id: string, action: "pause" | "resume" | "cancel" | "approve" | "run") =>
    request<{ task: JobAcquisitionTaskView }>(`/api/agent/background/tasks/${encodeURIComponent(id)}/${action}`, {
      method: "POST",
    }),
  inboxFeed: () => request<InboxFeedResponse>("/api/agent/inbox/feed"),
  syncInbox: (payload: { days?: number; limit?: number; page_size?: number; max_pages?: number; backfill?: boolean; use_model?: boolean; body_policy?: "smart" | "full" | "compact"; account?: string | null; emails?: Array<{ id?: string; from?: string; subject: string; date?: string; text: string; html?: string | null; message_id?: string | null; account?: string | null }> } = {}) =>
    request<InboxSyncReportView>("/api/agent/inbox/sync", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  confirmInboxItem: (payload: {
    email_key: string;
    action: "attach_job" | "create_job" | "ignore";
    job_id?: number | null;
    company?: string | null;
    role_title?: string | null;
    application_cycle?: string | null;
  }) =>
    request<{ item: InboxAutomationItemView; change_ids: number[] }>("/api/agent/inbox/confirm", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  undoInboxItem: (emailKey: string) =>
    request<{ item: InboxAutomationItemView; change_ids: number[] }>("/api/agent/inbox/undo", {
      method: "POST",
      body: JSON.stringify({ email_key: emailKey }),
    }),
  triage: (dailyFocusLimit?: number) => triageApi.get(dailyFocusLimit),
  triagePreview: (payload: TriagePreviewPayload) => triageApi.preview(payload),
  saveTriageRules: (payload: TriageRulesPayload) => triageApi.saveRules(payload),
  roleIntelligence: (jobId: number, opts?: { extra_samples?: string[] }) =>
    request<{ doc_id: number; spec: RoleIntelligenceSpecView; duration_ms: number }>(`/api/agent/jobs/${jobId}/role-intelligence`, {
      method: "POST",
      body: JSON.stringify(opts?.extra_samples?.length ? { extra_samples: opts.extra_samples } : {}),
    }),
  tailorGrounded: (jobId: number, refreshRoleIntelligence = false) =>
    request<GroundedTailoringResultView>(`/api/agent/jobs/${jobId}/tailor-grounded`, {
      method: "POST",
      body: JSON.stringify({ refresh_role_intelligence: refreshRoleIntelligence }),
    }),
  exportSkill: (id: string) =>
    request<{ id: string; title: string; markdown: string; permissions: string[]; tools_required: string[] }>(`/api/agent/skills/${encodeURIComponent(id)}/export`),
  importSkill: (markdown: string) =>
    request<{ id: number; skill_id: string; title: string; permissions: string[]; status: string }>("/api/agent/skills/import", {
      method: "POST",
      body: JSON.stringify({ markdown }),
    }),
  schedules: () => request<{ schedules: CareerScheduleView[] }>("/api/agent/schedules"),
  catchUpSchedules: () =>
    request<{
      now: string;
      executed: Array<{ schedule_id: number; title: string; action_kind: string; summary: string; change_id: number | null; next_run_at: string }>;
      skipped: Array<{ schedule_id: number; title: string; reason: string }>;
    }>("/api/agent/schedules/catch-up", { method: "POST", body: JSON.stringify({}) }),
  unifiedSkills: () => request<{ skills: UnifiedSkillView[]; total: number }>("/api/agent/skills/unified"),
  resolveSyncConflict: (uid: string, choice: "local" | "remote") =>
    request<unknown>("/api/sync/conflicts/resolve", { method: "POST", body: JSON.stringify({ uid, choice }) }),
  diagnoseSyncCors: (input: { endpoint?: string; bucket?: string; origin?: string; region?: string; prefix?: string; pathStyle?: boolean }) =>
    request<SyncCorsDiagnosis>("/api/sync/diagnose-cors", { method: "POST", body: JSON.stringify(input) }),
  createSchedule: (payload: {
    id?: number;
    title?: string;
    instruction: string;
    cadence?: CareerScheduleView["spec"]["cadence"];
    time_of_day?: string;
    action_kind?: CareerScheduleView["spec"]["action_kind"];
    daily_focus_limit?: 1 | 2 | 3;
    enabled?: boolean;
  }) =>
    request<{ schedule: CareerScheduleView; change_id: number | null }>("/api/agent/schedules", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  toggleSchedule: (id: number, enabled: boolean) =>
    request<{ schedule: CareerScheduleView; change_id: number | null }>(`/api/agent/schedules/${id}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  runSchedule: (id: number) =>
    request<{ schedule: CareerScheduleView; summary: string; details: Record<string, unknown>; change_id: number | null }>(
      `/api/agent/schedules/${id}/run`,
      { method: "POST" },
    ),
  deleteSchedule: (id: number) =>
    request<{ deleted: number; change_id: number }>(`/api/agent/schedules/${id}`, { method: "DELETE" }),
  byoaStatus: () =>
    request<ByoaStatusResponse>("/api/agent/byoa/status"),
  byoaContext: (params?: { job_id?: number; query?: string }) => {
    const q = buildQuery(params);
    return request<Record<string, unknown>>(q ? `/api/agent/byoa/context?${q}` : "/api/agent/byoa/context");
  },
  byoaBatch: (calls: Array<{ id?: string; tool: string; args?: Record<string, unknown> }>) =>
    request<{ ok: boolean; count: number; succeeded: number; failed: number; parallel_batches: number; total_ms: number; results: unknown[] }>(
      "/api/agent/byoa/batch",
      { method: "POST", body: JSON.stringify({ calls }) },
    ),
  byoaSyncSpecialties: () =>
    request<{ ok: boolean; specialty_count: number; synced_agents: string[]; files_written: string[] }>(
      "/api/agent/byoa/sync-specialties",
      { method: "POST" },
    ),
  infraTelemetry: () => request<InfraTelemetryView>("/api/agent/infra/telemetry"),
  instantTriage: (payload: { text: string; url?: string; save?: boolean }) =>
    request<InstantTriageView>("/api/agent/triage/instant", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  seedSampleWorkspace: () =>
    request<{ seeded: boolean; counts: Record<string, number>; sample_pack: string }>(
      "/api/agent/demo/seed",
      { method: "POST", body: JSON.stringify({}) },
    ),
  clearSampleWorkspace: () =>
    request<{ deleted: number }>(
      "/api/agent/demo/clear",
      { method: "POST", body: JSON.stringify({}) },
    ),
  resumeDiffPreview: (docId: number, jobId: number) =>
    request<ResumeDiffPreviewView>("/api/agent/resume/diff-preview", {
      method: "POST",
      body: JSON.stringify({ doc_id: docId, job_id: jobId }),
    }),
  applyResumeDiff: (
    docId: number,
    edits: Array<{ section_id: string; item_id: string; bullet_index: number; after_text: string; before_text?: string }>,
    options?: { jobId?: number | null; preserveOriginal?: boolean },
  ) =>
    request<{
      doc_id: number;
      source_doc_id?: number;
      cloned?: boolean;
      applied_count: number;
      change_id: number | null;
      resume: unknown;
      skipped_count?: number;
    }>(
      "/api/agent/resume/apply-diff",
      {
        method: "POST",
        body: JSON.stringify({
          doc_id: docId,
          edits,
          ...(options?.jobId ? { job_id: options.jobId } : {}),
          ...(options?.preserveOriginal !== undefined ? { preserve_original: options.preserveOriginal } : {}),
        }),
      },
    ),
  profileDreamPreview: () =>
    request<ProductDreamPreviewView>("/api/agent/profile/dream-preview", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  profileDreamApply: (actionIds: string[]) =>
    request<ProductDreamApplyView>("/api/agent/profile/dream-apply", {
      method: "POST",
      body: JSON.stringify({ action_ids: actionIds }),
    }),
};

export interface InterviewDebriefView {
  review_id: number;
  job_id: number | null;
  expression_gaps: Array<{ topic: string; observation: string; drill: string }>;
  evidence_gaps: Array<{ requirement: string; missing_proof: string; question_for_candidate: string }>;
  skill_gaps: Array<{ skill: string; severity: "high" | "normal"; learning_action: string }>;
  external_factors: string[];
  proposed_fact_memory_ids: number[];
  added_learning_tasks: string[];
  executor: string;
}

export interface ProductDreamActionView {
  id: string;
  op: "MERGE" | "CORRECT" | "PROMOTE";
  op_label: string;
  title: string;
  why: string;
  target_memory_id: number;
  duplicate_memory_id?: number;
  before_preview: string;
  after_preview: string;
  metrics_preserved: string[];
}

export interface ProductDreamPreviewView {
  status: "READY" | "NOOP";
  elapsed_ms: number;
  tokens_used: 0;
  privacy: {
    local_only: true;
    cloud_upload_bytes: 0;
    git_isolated: true;
  };
  stats: {
    total_memories: number;
    confirmed_memories: number;
    pending_memories: number;
    proposed_actions: number;
  };
  headline: string;
  actions: ProductDreamActionView[];
}

export interface ProductDreamApplyView {
  applied_count: number;
  change_ids: number[];
  remaining_actions: number;
  status: "READY" | "NOOP";
}

export interface ProvenanceCitationView {
  memory_id: number;
  title: string;
  kind: string;
  quote: string;
  verified: true;
}

export interface ResumeDiffHunkView {
  id: string;
  section_id: string;
  section_title: string;
  item_id: string;
  item_title: string;
  bullet_index: number;
  before_text: string;
  after_text: string;
  quadrant: "full_match" | "partial_match" | "gap_important";
  quadrant_label: string;
  why_changed: string;
  jd_keywords_hit: string[];
  citations: ProvenanceCitationView[];
  fact_gate: {
    passed: boolean;
    factuality_score: number;
    blocked_claims: string[];
    ai_fluff_removed: string[];
  };
  score_gain: number;
}

export interface RoleIntelBriefCardView {
  common_ground: Array<{ skill: string; why: string }>;
  senior_plus_one: Array<{ level: "+1" | "+2"; capability: string; phrasing: string; inferred_without_samples?: boolean }>;
  evidence_gaps: Array<{ requirement: string; honest_question: string }>;
  source_mode?: "verified_ri" | "heuristic_fallback";
  sample_count?: number;
  valid_full_jd_count?: number;
  confidence?: "high" | "medium" | "low";
  senior_benchmark_mode?: "grounded" | "snippet_only" | "inferred_without_samples";
  peer_benchmark_mode?: "grounded" | "snippet_only" | "target_jd_only";
  doc_id?: number;
  citations?: Array<{ sample_id: string; label: string; url?: string; quote: string; is_target_jd?: boolean }>;
  role_delta?: Array<{ skill: string; why_differentiating: string; is_inference: boolean }>;
}

export interface ResumeDiffPreviewView {
  doc_id: number;
  job_id: number;
  job_label: string;
  company: string;
  role_title: string;
  score_before: number;
  score_after_all: number;
  tokens_used: 0;
  elapsed_ms: number;
  factuality_summary: {
    passed: boolean;
    total_hunks: number;
    cited_hunks: number;
    blocked_hallucinations: number;
    ai_fluff_cleaned: number;
    /** 候选改写过事实核对的占比（0–100）；没有候选时为 null。老后端没有这个字段。 */
    factuality_score?: number | null;
    checked_hunks?: number;
  };
  role_intelligence: RoleIntelBriefCardView;
  hunks: ResumeDiffHunkView[];
}

export interface AgUiEventView {
  type: string;
  runId?: string;
  stepId?: string;
  label?: string;
  detail?: string;
  elapsedMs?: number;
  toolName?: string;
  tokensUsed?: number;
  summary?: string;
  prefixHitRate?: number;
  tokensSaved?: number;
  timestamp: string;
}

export interface InstantTriageView {
  company: string;
  title: string;
  city: string;
  url: string;
  is_official_source: boolean;
  triage_score: number;
  bucket: "focus_today" | "worth_eval" | "uncertain" | "low_priority";
  bucket_label: string;
  confidence: "high" | "medium" | "low";
  tokens_used: 0;
  elapsed_ms: number;
  extracted_skills: string[];
  matched_signals: string[];
  risk_flags: string[];
  role_delta_preview: {
    common_ground: string[];
    senior_plus_one: string[];
    evidence_gap: string;
  };
  resume_diff_preview: {
    before_line: string;
    after_line: string;
    evidence_badge: string;
  };
  duplicate_job_id: number | null;
  saved_job_id: number | null;
  ag_ui_events: AgUiEventView[];
}

export interface CapabilityTierItemView {
  id: string;
  title: string;
  detail: string;
  badge: string;
  active: boolean;
}

export interface InfraTelemetryView {
  generated_at: string;
  runtime: string;
  storage: string;
  is_sample_workspace: boolean;
  data_sovereignty: {
    local_only: true;
    cloud_upload_bytes: 0;
    record_count: number;
    confirmed_evidence_count: number;
    undoable_changes_count: number;
  };
  kv_cache: {
    measured?: boolean;
    prefix_hit_rate_pct: number | null;
    system_prefix_immutable: boolean;
    cache_aware_clears: number;
    tokens_saved: number;
    speedup_factor: number;
    provider_cached_tokens: number;
  };
  recap: {
    shielded_evidence_count: number;
    reversible_handles_count: number;
    compression_ratio: number;
    estimated_savings_pct: number;
    sample_graph: {
      totalTokens: number;
      retainedTokens: number;
      effectiveBilledTokens: number;
      compressionRatio: number;
      estimatedSavingsPct: number;
    };
  };
  gepa_rsi: {
    active_specialties: number;
    verified_skills: number;
    feedback_count: number;
    noise_rejection_pct: number;
    best_factuality_score: number | null;
  };
  protocols: {
    ag_ui_version: string;
    a2ui_enabled: boolean;
    mcp_http_ready: boolean;
    mcp_endpoint: string;
  };
  capability_layers: {
    local_free: CapabilityTierItemView[];
    agentic_accelerator: CapabilityTierItemView[];
  };
}

export interface ByoaSuperAgentView {
  id: string;
  name: string;
  executable: string | null;
  available: boolean;
  headless_supported: boolean;
  health?: {
    calls: number;
    successes: number;
    failures: number;
    avg_latency_ms: number;
    last_error: string | null;
    last_ok_at: string | null;
    circuit_open: boolean;
  };
}

export interface ByoaStatusResponse {
  runtime: string;
  companion_available: boolean;
  super_agents: ByoaSuperAgentView[];
  failover_chain: string[];
  syncable_specialties: number;
  can_sync_specialties: boolean;
  quick_commands: {
    context: string;
    batch: string;
    doctor: string;
  };
}

export interface CareerScheduleView {
  id: number;
  title: string;
  spec: {
    cadence: "daily" | "weekdays" | "weekly" | "interval_hours";
    time_of_day: string;
    day_of_week?: number | null;
    interval_hours?: number | null;
    action_kind: "daily_briefing" | "triage_focus" | "interview_countdown" | "weekly_review" | "custom_prompt";
    instruction: string;
    enabled: boolean;
    daily_focus_limit?: 1 | 2 | 3;
    run_count: number;
    last_run_at: string | null;
    next_run_at: string;
    last_summary: string | null;
    last_run_status?: "ok" | "failed" | null;
    last_run_error?: string | null;
    consecutive_failures?: number;
    retry_after?: string | null;
  };
  created_at: string;
  updated_at: string;
}

export interface UnifiedSkillView {
  id: string;
  source: "skill" | "user_skill";
  doc_id: number;
  title: string;
  description: string;
  body: string;
  version: string;
  status: "draft" | "verified" | "active" | "rolled_back" | "disabled";
  enabled: boolean;
  applies_to: string[];
  match: { company: string[]; role: string[] };
  keywords: string[];
  when: string;
  updated_at: string;
  factuality_score: number | null;
}

export type SyncConflictView = SyncConflictItem;
export type { SyncCorsDiagnosis };

export interface InboxEvidenceView {
  message_id: string | null;
  email_key: string;
  uid: string | null;
  subject: string;
  from: string;
  date: string | null;
  date_local: string | null;
  date_label: string | null;
  quote: string;
  links: Array<{ url: string; kind: "meeting" | "assessment" | "portal" | "other"; label?: string }>;
  body_coverage: string;
}

export interface InboxAutomationItemView {
  email_id: string;
  email_key?: string;
  subject: string;
  from: string;
  date: string | null;
  intent:
    | "interview_invite"
    | "test_invite"
    | "reschedule"
    | "cancellation"
    | "deadline"
    | "application_receipt"
    | "offer"
    | "rejection"
    | "recruiter_followup"
    | "interview_feedback"
    | "irrelevant";
  company: string;
  role_title: string;
  job_id: number | null;
  job_label: string;
  before_status: string | null;
  after_status: string | null;
  event_id: number | null;
  event_title: string | null;
  event_at: string | null;
  event_timezone?: string | null;
  event_url: string | null;
  source_quote: string;
  change_ids: number[];
  created_job: boolean;
  deduplicated: boolean;
  needs_confirmation?: boolean;
  ambiguity_reason?: string | null;
  candidate_job_ids?: number[];
  evidence?: InboxEvidenceView;
  department?: string | null;
  round?: string | null;
  application_cycle?: string | null;
  confidence?: number;
  confirmation_kind?: string | null;
  candidate_jobs?: Array<{ id: number; label: string; status: string; application_cycle?: string | null }>;
  undone?: boolean;
  ignored?: boolean;
  /** Pending only: what confirming writes, e.g. 「将把 X 从「面试中」改为「offer」」. */
  proposed_status?: string | null;
  proposed_from?: string | null;
  proposed_change?: string | null;
}

export interface InboxFeedResponse {
  connected: boolean;
  account: string | null;
  cursor: string | null;
  last_synced_at: string | null;
  items: InboxAutomationItemView[];
  pending_confirmations?: InboxAutomationItemView[];
  backfill_done?: boolean;
  has_more?: boolean;
}

export interface InboxSyncReportView {
  synced_at: string;
  duration_ms: number;
  scanned_count: number;
  listed_count?: number;
  job_related_count: number;
  updated_count: number;
  deduplicated_count: number;
  ambiguous_count?: number;
  new_cursor: string | null;
  has_more?: boolean;
  backfill_done?: boolean;
  next_before_uid?: string | null;
  items: InboxAutomationItemView[];
  summary: string;
}

// 零 Token 分桶契约直接复用 @offeru/core 的形状，避免前后端各自手写一份漂移。
export type TriagedJobItemView = TriagedJobItem;
export type DailyTriageReportView = DailyTriageReport;

export interface TriageRulesPayload {
  screening_rules: TriageScreeningRules;
  target_roles?: string[];
  preferred_cities?: string[];
  daily_focus_limit?: 1 | 2 | 3;
}

export interface TriagePreviewPayload {
  screening_rules: TriageScreeningRules;
  target_roles?: string[];
  preferred_cities?: string[];
  daily_focus_limit?: 1 | 2 | 3;
}

export interface TriagePreviewView {
  current: DailyTriageReport;
  preview: DailyTriageReport;
  diff: TriagePreviewDiff;
}

export interface TriageRulesSaveResult {
  screening_rules: TriageScreeningRules;
  triage: DailyTriageReport;
}

export interface RoleIntelligenceSampleQualityView {
  valid_full_jd_count: number;
  snippet_only_count: number;
  excluded_sample_count: number;
  peer_count: number;
  plus1_count: number;
  plus2_count: number;
  web_search_used: boolean;
  backfill_rounds: number;
  confidence_reasons: string[];
}

export interface RoleIntelligenceSampleView {
  sample_id: string;
  label: string;
  kind: "target_jd" | "local_peer_jd" | "public_full_jd" | "public_search_snippet" | "user_pasted_jd";
  tier: "target" | "peer" | "+1" | "+2";
  url?: string;
  date?: string;
  source_verified: boolean;
  full_jd_fetched: boolean;
  expired: boolean;
  role_relevance_score: number;
  excluded_reason?: string;
  excerpt: string;
}

export interface CapabilityCitationItemView {
  capability: string;
  peer_frequency: string;
  senior_frequency: string;
  tier_signal: "common_ground" | "role_delta" | "senior_benchmark";
  citations: Array<{ sample_id: string; label: string; url?: string; quote: string; is_target_jd?: boolean }>;
}

export interface RoleIntelligenceSpecView {
  version: 1 | 2;
  job_id: number;
  target_role: string;
  sample_count: number;
  confidence: "high" | "medium" | "low";
  sources?: Array<{ label: string; kind: string; url?: string; date?: string; tier?: string; full_jd_fetched?: boolean }>;
  samples?: RoleIntelligenceSampleView[];
  sample_quality?: RoleIntelligenceSampleQualityView;
  capability_matrix?: CapabilityCitationItemView[];
  common_ground: Array<{ skill: string; evidence_note: string }>;
  role_delta: Array<{ skill: string; why_differentiating: string; is_inference: boolean }>;
  senior_benchmark: Array<{ level: "+1" | "+2"; capability: string; authentic_phrasing: string; inferred_without_samples?: boolean }>;
  evidence_gaps: Array<{ requirement: string; priority: "high" | "normal"; mining_question: string }>;
  senior_benchmark_mode?: "grounded" | "snippet_only" | "inferred_without_samples";
  peer_benchmark_mode?: "grounded" | "snippet_only" | "target_jd_only";
  generated_at?: string;
  executor?: string;
}

export interface GroundedTailoringResultView {
  job_id: number;
  job_label: string;
  role_intelligence_doc_id: number;
  resume_doc_id?: number;
  reused_role_intelligence?: boolean;
  is_draft_only?: boolean;
  draft_notice?: string | null;
  conflicts_detected?: string[];
  role_intelligence: RoleIntelligenceSpecView;
  quadrant_mapping: Array<{
    requirement: string;
    quadrant: "full_match" | "partial_match" | "gap_important" | "gap_minor";
    matched_memory_ids: number[];
    authentic_phrasing: string;
    scoped_bullet: string;
    follow_up_question?: string;
  }>;
  tailored_bullets: string[];
  socratic_asks: string[];
  rubric: {
    version: "v1";
    total_score_100: number;
    fact_veto_triggered: boolean;
    fact_veto_reason: string | null;
    passed: boolean;
    dimensions: Array<{ dimension: string; weight: number; score_5: number; weighted_points: number; rationale: string }>;
    ai_fluff_hits: string[];
    cited_memory_ids: number[];
  };
  status: "ready_for_review" | "waiting_for_user" | "blocked_fact_veto";
  executor: string;
  duration_ms: number;
}

export const agentSupportApi = {
  /** Skill Hub：技能目录 + 沙箱说明（只读）。 */
  skills: () => request<AgentSkillCatalog>("/api/agent/skills"),
  /** Hark 式主动建议与一键动作按钮。 */
  proactive: () => request<ProactiveSnapshot>("/api/agent/proactive"),
  conversations: () =>
    request<{ conversations: AgentConversationSummary[] }>("/api/agent/conversations"),
  conversation: (id: string) =>
    request<AgentConversationDetail>(`/api/agent/conversations/${encodeURIComponent(id)}`),
  deleteConversation: (id: string) =>
    request<{ ok: boolean }>(`/api/agent/conversations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  /** 从某条消息分叉：前 upto 条消息复制成新对话；content / role 用来校正下标。 */
  branchConversation: (id: string, data: { upto: number; content?: string; role?: "user" | "assistant" }) =>
    request<AgentConversationDetail & { message_count: number; branched_from: string }>(
      `/api/agent/conversations/${encodeURIComponent(id)}/branch`,
      { method: "POST", body: JSON.stringify(data) },
    ),
  /** User-only: promote a candidate memory (confirmed=false) into a long-term fact. */
  confirmMemoryFact: (id: number) =>
    request<{ record: unknown; change_id: number | null }>(`/api/agent/memories/${id}/confirm-fact`, {
      method: "POST",
    }),
};

export interface UserDataExport {
  schema_version: string;
  exported_at: string;
  scope: string;
  redactions: string[];
  counts: Record<string, number>;
  data: Record<string, unknown[]>;
}

export interface DataSafetyStatus {
  database: { exists: boolean; filename: string };
  backup_count: number;
  invalid_backup_count: number;
  pending_restore: {
    backup_id: string;
    staged_at: string;
    pending_restart: boolean;
  } | null;
  storage_mode: "managed_local" | string;
}

export interface PrivacyHygieneStatus {
  schema_version: string;
  status: "attention_required" | "clear" | string;
  legacy_email_notification_bodies: {
    records: number;
    characters: number;
  };
  synthetic_email_test_data: Record<string, number>;
  safe_to_publish: boolean;
}

export interface DataIntegrityReport {
  status: "ok" | "failed" | string;
  integrity_check: string[];
  foreign_key_violations: unknown[][];
  schema: { user_version: number; schema_version: number };
  checked_at: string;
}

export interface DataBackupItem {
  backup_id: string;
  version: string;
  schema: { user_version: number; schema_version: number };
  hash: string;
  created_at: string;
  reason: "user" | "pre_restore" | "pre_migration" | string;
  size_bytes: number;
}

export interface DataBackupList {
  items: DataBackupItem[];
  invalid: { backup_id: string; error: string }[];
}

export interface DiagnosticBundle {
  schema_version: string;
  created_at: string;
  app: {
    version: string;
    build_mode: string;
    runtime_mode: string;
    python: string;
    platform: string;
  };
  database: {
    status: string;
    database_exists: boolean;
    backup_count: number;
    invalid_backup_count: number;
    pending_restore: boolean;
    storage_mode: string;
    foreign_key_violation_count: number;
  };
  startup_recovery: {
    status: string;
    checks: Record<string, { status: string; error_id?: string }>;
    failed_checks: string[];
  };
  agent_providers: {
    provider_id: string;
    status: string;
    available: boolean;
    authenticated: boolean | null;
    blocked: boolean;
    version: string;
    auth_mode: string;
    protocol_version: string;
    capability_names: string[];
    last_error: string;
    checked_at: string;
  }[];
  durable_failures:
    | {
        status: string;
        career_tasks: {
          task_id: string;
          task_type: string;
          status: string;
          runtime_provider: string;
          run_id: string;
          error_id: string;
          error: string;
          retryable: boolean;
          attempt_count: number;
          updated_at: string;
          finished_at: string;
        }[];
        automation_events: {
          event_id: string;
          event_type: string;
          status: string;
          error_id: string;
          error: string;
          created_at: string;
          processed_at: string;
        }[];
        role_benchmarks: {
          run_id: string;
          status: string;
          runtime_id: string;
          error_id: string;
          error: string;
          attempts: number;
          updated_at: string;
          completed_at: string;
        }[];
        job_research: {
          run_id: string;
          status: string;
          runtime_id: string;
          error_id: string;
          error: string;
          attempts: number;
          updated_at: string;
          completed_at: string;
        }[];
        counts: {
          career_tasks: number;
          automation_events: number;
          role_benchmarks: number;
          job_research: number;
        };
      }
    | { status: string; error: string };
  recent_errors: {
    error_id: string;
    occurred_at: string;
    method: string;
    path: string;
    status_code: number;
    kind: string;
    message: string;
    run_id?: string;
    task_id?: string;
    operation_id?: string;
    provider_id?: string;
  }[];
  privacy: Record<string, boolean | string>;
}

/** 「导出全部数据」 summary (backend-ts/src/data-bundle.ts ExportSummary). */
export interface DataExportSummary {
  counts: Record<string, number>;
  files: number;
  attachments: number;
  config: string[];
  secrets: boolean;
  secret_items: string[];
}

/** 从导出恢复的报告（BundleImportReport，没有 writes）。 */
export interface DataImportReport {
  dry_run: boolean;
  created: Array<{ path: string; type: string; id: number }>;
  updated: Array<{ path: string; type: string; id: number }>;
  unchanged: number;
  conflicts: Array<{ uid: string; paths: string[] }>;
  errors: Array<{ path: string; error: string; code: string }>;
  warnings: Array<{ path: string; warning: string }>;
  restored: { config: string[]; attachments: number; exported_pdfs: number; agent_attachments: number; backups: number; conversations: number; agent_runs: number };
  secrets: "restored" | "skipped" | "none";
  not_restored: string[];
  ui: Record<string, string> | null;
}

/**
 * 导出全部数据 / 从导出恢复 (docs/vault.md). zip + upload: every runtime (the web build answers in the page);
 * target / exportToFolder / importFolder: desktop companion only.
 */
export const dataExportApi = {
  zip: async (body: { passphrase?: string; ui?: Record<string, string> }) => {
    const res = await fetch(`${resolveApiBase()}/api/data/export-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...bridgeHeaders() },
      body: JSON.stringify(body),
      redirect: "error",
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      throw new Error(safeClientErrorMessage(payload?.detail || payload?.error, `API Error: ${res.status}`));
    }
    const summary = JSON.parse(decodeURIComponent(res.headers.get("X-OfferU-Export") || "%7B%7D")) as DataExportSummary;
    return { blob: await res.blob(), summary };
  },
  target: () => request<{ dir: string }>("/api/data/export-all/target"),
  exportToFolder: (body: { dir?: string; passphrase?: string; ui?: Record<string, string> }) =>
    request<{ dir: string; zip: string | null; summary: DataExportSummary; orphans: string[] }>("/api/data/export-all/folder", { method: "POST", body: JSON.stringify(body) }),
  importZip: async (file: File, passphrase?: string) => {
    const form = new FormData();
    form.append("file", file);
    if (passphrase) form.append("passphrase", passphrase);
    const res = await fetch(`${resolveApiBase()}/api/data/import-all`, { method: "POST", body: form, headers: bridgeHeaders(), redirect: "error" });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(safeClientErrorMessage(payload?.detail || payload?.error, `API Error: ${res.status}`));
    return payload as DataImportReport;
  },
  importFolder: (body: { dir: string; passphrase?: string }) =>
    request<DataImportReport>("/api/data/import-all/folder", { method: "POST", body: JSON.stringify(body) }),
};

export const dataSafetyApi = {
  exportUserData: () => request<UserDataExport>("/api/agent/data/export"),
  resetDemoData: () =>
    request<{
      reset: boolean;
      scope: { source: string; batch_id: string };
      matched_jobs?: number;
      reason?: string;
      deleted: Record<string, number>;
      real_data_preserved: boolean;
    }>("/api/agent/data/demo/reset", {
      method: "POST",
    }),
  status: () => request<DataSafetyStatus>("/api/agent/data/safety/status"),
  privacyHygieneStatus: () => request<PrivacyHygieneStatus>("/api/agent/data/privacy-hygiene"),
  scrubLegacyEmailBodies: () =>
    request<{
      scrubbed_records: number;
      status: PrivacyHygieneStatus;
    }>("/api/agent/data/privacy-hygiene/scrub", {
      method: "POST",
    }),
  purgeSyntheticEmailTestData: () =>
    request<{
      purged: Record<string, number>;
      status: Record<string, number>;
    }>("/api/agent/data/privacy-hygiene/purge-synthetic", {
      method: "POST",
    }),
  checkIntegrity: () => request<DataIntegrityReport>("/api/agent/data/safety/integrity"),
  listBackups: () => request<DataBackupList>("/api/agent/data/backups"),
  createBackup: () => request<DataBackupItem & { archive_sha256: string }>("/api/agent/data/backups", {
    method: "POST",
  }),
  stageRestore: (backupId: string) =>
    request<{ backup_id: string; staged_at: string; pending_restart: boolean; database_replaced: boolean }>(
      "/api/agent/data/restore",
      { method: "POST", body: JSON.stringify({ backup_id: backupId }) },
    ),
  cancelRestore: () =>
    request<{ cancelled: boolean; backup_id?: string; backup_preserved?: boolean }>(
      "/api/agent/data/restore/cancel",
      { method: "POST" },
    ),
};

export const diagnosticsApi = {
  bundle: () => request<DiagnosticBundle>("/api/agent/diagnostics/bundle"),
};

// ---- JobSource / Connections ----

export interface JobSourceConnection {
  source_id: string;
  label: string;
  description: string;
  experimental: boolean;
  status: "READY" | "AUTH_REQUIRED" | "DEGRADED" | "UNAVAILABLE" | "EXPERIMENTAL";
  connected: boolean;
  capabilities: string[];
  last_sync: string | null;
}

export const connectionsApi = {
  list: () =>
    request<{ ok: boolean; connections: JobSourceConnection[] }>("/api/connections/"),
};

export type BoardLoginSource = "boss" | "zhilian" | "job51" | "liepin";
export type BoardLoginView = { source: BoardLoginSource; logged_in: boolean | null; login_url: string; message: string };

export const boardLoginApi = {
  status: (source: BoardLoginSource) =>
    request<BoardLoginView>(`/api/companion/board-login/${source}`),
  start: (source: BoardLoginSource) =>
    request<BoardLoginView>(`/api/companion/board-login/${source}/start`, { method: "POST" }),
  cancel: (source: BoardLoginSource) =>
    request<BoardLoginView>(`/api/companion/board-login/${source}/cancel`, { method: "POST" }),
  logout: (source: BoardLoginSource) =>
    request<BoardLoginView>(`/api/companion/board-login/${source}/logout`, { method: "POST" }),
};

/** 浏览器插件发来、等你在 OfferU 里点头的写操作（本机 OfferU 才有；网页版没有这个队列）。 */
export type ExtensionApproval = {
  id: string; method: string; path: string; created_at: string; expires_at: string;
  status: "pending" | "approved" | "rejected" | "expired" | "stale" | "failed";
  action_label: string; preview_lines: string[]; error?: string; http_status?: number;
};

export interface ExtensionApprovalList {
  items: ExtensionApproval[];
  /** 仅在请求 includeExpired 时返回：已过期或执行失败的请求，可重试执行或清除。 */
  expired?: ExtensionApproval[];
}

export const extensionApprovalsApi = {
  list: (options?: { includeExpired?: boolean }) => {
    const query = buildQuery({ include_expired: options?.includeExpired ? 1 : undefined });
    const endpoint = query
      ? `/api/companion/extension-approvals?${query}`
      : "/api/companion/extension-approvals";
    return request<ExtensionApprovalList>(endpoint);
  },
  approve: (id: string) => request<ExtensionApproval>(`/api/companion/extension-approvals/${encodeURIComponent(id)}/approve`, { method: "POST" }),
  reject: (id: string) => request<ExtensionApproval>(`/api/companion/extension-approvals/${encodeURIComponent(id)}/reject`, { method: "POST" }),
  /** 重试执行过期 / 失败的请求；默认让后端重新排队并执行一次（execute=false 只重新排队）。 */
  retry: (id: string, execute = true) => request<ExtensionApproval & { detail?: string; result?: unknown }>(
    `/api/companion/extension-approvals/${encodeURIComponent(id)}/retry`,
    { method: "POST", body: JSON.stringify({ execute }) },
  ),
  /** 清除一条已过期 / 失败的请求。 */
  dismiss: (id: string) => request<{ ok: boolean; id: string; removed: boolean }>(
    `/api/companion/extension-approvals/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  ),
};

export type BoardPlatformView = "boss" | "zhilian" | "job51" | "liepin";
export type BoardActivityStatusView = "greeted" | "delivered" | "viewed" | "replied" | "interview" | "rejected";
export type BoardFollowupKind = "hr_replied" | "stale_applied" | "upcoming_interview";
export type FollowupDraftKind = "greet" | "followup" | "interview_confirm";

export interface BoardSyncStatusItem {
  platform: BoardPlatformView;
  board_status: BoardActivityStatusView;
  company: string;
  title: string;
  url?: string;
  job_id?: number;
  hr_name?: string;
  last_message?: string;
  interview_at?: string;
  occurred_at?: string;
}

export interface BoardActivitySyncResult {
  ok: true;
  total: number;
  created: number;
  updated: number;
  unchanged: number;
  pending_confirmation: number;
  skipped: number;
  op: string;
  change_ids: number[];
  items: Array<Record<string, unknown>>;
}

export interface BoardFollowupItemView {
  id: string;
  kind: BoardFollowupKind;
  job_id: number;
  company: string;
  title: string;
  status: string;
  platform: BoardPlatformView | null;
  board_status: BoardActivityStatusView | null;
  reason: string;
  draft_kind: FollowupDraftKind;
  hr_name?: string;
  last_message?: string;
  since?: string;
  event_id?: number;
  due_at?: string;
  last_sync_at?: string;
}

export interface BoardFollowupListResponse {
  items: BoardFollowupItemView[];
  counts: Record<BoardFollowupKind, number>;
  generated_at: string;
}

export interface FollowupDraftView {
  kind: FollowupDraftKind;
  job_id: number;
  platform: BoardPlatformView | null;
  company: string;
  title: string;
  hr_name: string | null;
  subject: string;
  body: string;
  copy_only: true;
  auto_send: false;
  grounded_fields: string[];
}

/** 国内 4 站站内进度与跟进：只读同步、只生成复制话术（OfferU 不自动发消息）。 */
export const boardFollowupApi = {
  list: () => request<BoardFollowupListResponse>("/api/boards/followups"),
  draft: (jobId: number, kind: FollowupDraftKind) =>
    request<FollowupDraftView>("/api/boards/followups/draft", {
      method: "POST",
      body: JSON.stringify({ job_id: jobId, kind }),
    }),
  syncStatus: (items: BoardSyncStatusItem[]) =>
    request<BoardActivitySyncResult>("/api/boards/sync-status", {
      method: "POST",
      body: JSON.stringify({ items }),
    }),
};

export interface SubmissionReceiptPayload {
  job_id: number;
  applied_resume_id?: number | null;
  source_url: string;
  company?: string;
  role?: string;
  application_id?: string;
  occurred_at?: number;
  idempotency_key: string;
}

export interface SubmissionReceiptResult {
  ok: boolean;
  status: "processed" | "already-processed";
  job_id: number;
  job_status: string;
  applied_resume_id: number | null;
  change_id: number | null;
  idempotency_key: string;
}

/** 插件提交回执：网页版（local-web）由页面内的本地后端处理，本机版由伴侣处理。 */
export const submissionReceiptApi = {
  submit: (payload: SubmissionReceiptPayload) =>
    request<SubmissionReceiptResult>("/api/companion/submit/receipt", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};

/** Config connection probe (replaces raw fetch in settings page; carries bridgeHeaders + showcase guard). */
export function testLlmConfig() {
  return request<{ success: boolean; provider?: string; model?: string; message?: string }>("/api/config/test-llm", {
    method: "POST",
  });
}

/** 100-Agent Canvas batch orchestration endpoints (replaces raw fetch in canvas page). */

// ---- Multi-source acquisition config & batch launcher ----

export interface AcquisitionConfigSource {
  id: string;
  label: string;
  enabled: boolean;
  default_enabled: boolean;
  requires_login: boolean;
  ready: boolean;
  note: string;
  verification_status?: string;
  badges: string[];
  consent_required: boolean;
  consent_agreed: boolean;
  manual_resume_required: boolean;
  locked_until?: string | null;
  daily_ops: number;
  daily_day?: string;
  daily_limit: number;
}

export interface AcquisitionPreferences {
  preferred_industries: string[];
  expand_cross_industry: boolean;
}

export interface AcquisitionIndustry {
  id: string;
  label: string;
}

export interface AcquisitionConfigTenant {
  source_id: string;
  key: string;
  name: string;
  industry?: string | null;
  custom: boolean;
  enabled: boolean;
  last_verified_at?: string | null;
  slug?: string;
  org?: string;
  siteId?: string;
  site?: string;
  host?: string;
  region?: string;
}

export interface AcquisitionConfig {
  sources: AcquisitionConfigSource[];
  preferences: AcquisitionPreferences;
  industries: AcquisitionIndustry[];
  tenants: AcquisitionConfigTenant[];
  consent: { agreed: boolean };
}

export interface ParsedPortalUrl {
  source_id: string;
  key: string;
  name: string;
  tenant: Record<string, unknown>;
}

export interface AcquisitionTenantPatch {
  enabled?: boolean;
  name?: string;
}

export interface AcquisitionLaunchPayload {
  source_ids: string[];
  keywords: string[];
  query: string;
  location: string;
  max_results: number;
  hire_type: "intern" | "campus" | "experienced" | "any";
  include_login_sources: boolean;
  include_boss: boolean;
}

export interface EnqueueBackgroundTaskBody {
  kind: string;
  title: string;
  trigger?: "schedule" | "event" | "manual";
  dedup_key?: string;
  payload?: Record<string, unknown>;
  requires_approval?: boolean;
}

export interface EnqueueBackgroundTaskResult {
  task?: BackgroundTaskView;
  deduplicated?: boolean;
}

export const acquisitionApi = {
  config: () => request<AcquisitionConfig>("/api/acquisition/config"),
  setSource: (id: string, enabled: boolean) =>
    request<{ ok?: boolean; source?: AcquisitionConfigSource }>(`/api/acquisition/sources/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  setPreferences: (preferences: AcquisitionPreferences) =>
    request<{ preferences: AcquisitionPreferences }>("/api/acquisition/preferences", {
      method: "PUT",
      body: JSON.stringify({
        preferred_industries: preferences.preferred_industries,
        expand_cross_industry: preferences.expand_cross_industry,
      }),
    }),
  parseUrl: (url: string) =>
    request<{ parsed: ParsedPortalUrl }>("/api/acquisition/tenants/parse-url", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),
  addTenant: (body: Record<string, unknown>) =>
    request<{ tenant: AcquisitionConfigTenant }>("/api/acquisition/tenants", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchTenant: (sourceId: string, key: string, patch: AcquisitionTenantPatch) =>
    request<{ tenant: AcquisitionConfigTenant }>(
      `/api/acquisition/tenants/${encodeURIComponent(sourceId)}/${encodeURIComponent(key)}`,
      { method: "PATCH", body: JSON.stringify(patch) },
    ),
  removeTenant: (sourceId: string, key: string) =>
    request<{ ok: true }>(
      `/api/acquisition/tenants/${encodeURIComponent(sourceId)}/${encodeURIComponent(key)}`,
      { method: "DELETE" },
    ),
  resumeBoard: (id: string) =>
    request<{ ok: true; source?: AcquisitionConfigSource }>(
      `/api/acquisition/boards/${encodeURIComponent(id)}/resume`,
      { method: "POST" },
    ),
  enqueueBackgroundTask: (body: EnqueueBackgroundTaskBody) =>
    request<EnqueueBackgroundTaskResult>("/api/agent/background/tasks", {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    }),
  enqueueAcquisition: (input: Partial<AcquisitionLaunchPayload> & { title?: string; dedup_key?: string }) => {
    const keywords = (input.keywords ?? []).map((keyword) => keyword.trim()).filter(Boolean);
    const query = (input.query ?? keywords.join("、")).trim();
    return acquisitionApi.enqueueBackgroundTask({
      kind: "job_acquisition",
      title: input.title ?? `采集岗位：${query || "关键词"}`,
      trigger: "manual",
      dedup_key: input.dedup_key ?? `job_acquisition:manual:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
      payload: {
        source_ids: input.source_ids ?? [],
        keywords,
        query,
        location: input.location ?? "",
        max_results: input.max_results ?? 30,
        hire_type: input.hire_type ?? "any",
        include_login_sources: Boolean(input.include_login_sources),
        include_boss: Boolean(input.include_boss),
      },
    });
  },
  wakeScheduler: () =>
    request<{ processed?: unknown[]; enqueued?: unknown[]; skipped_reason?: string }>("/api/agent/background/tick", {
      method: "POST",
      body: JSON.stringify({ force: false }),
    }),
};
