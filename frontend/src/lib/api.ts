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
import type { AgentInputAnswerBody, AgentInputAnswerResult } from "./agentAsk";
import type { components } from "./api-types.generated";
type Schemas = components["schemas"];
export type {
  AgentInputAnswerBody,
  AgentInputAnswerResult,
  AgentInputOption,
  AgentInputRequestView,
} from "./agentAsk";

const API_BASE = resolveApiBase();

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

export function isFixtureDataMode(mode?: unknown): boolean {
  const value = String(mode || "").trim().toLowerCase();
  return value === "fixture" || value === "fixture_plugin";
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
  const res = await fetch(`${API_BASE}${path}`, {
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

export const jobsApi = {
  get: (id: number) => request(`/api/jobs/${id}`),

  batches: (limit = 30) => request(`/api/jobs/batches?limit=${limit}`),

  stats: (period = "week") => request(`/api/jobs/stats?period=${period}`),

  /** 粘贴原文或链接 → 待确认岗位草稿；不写库。 */
  captureDraft: (text: string) =>
    request<JobCaptureDraft>("/api/jobs/capture/draft", { method: "POST", body: JSON.stringify({ text }) }),

  /** 用户确认草稿后建岗位；同一份正文重复确认返回已有岗位。 */
  capture: (data: JobCaptureFields) =>
    request<{ job_id: number; duplicate: boolean }>("/api/jobs/capture", { method: "POST", body: JSON.stringify(data) }),
};

export interface JobCaptureFields {
  title: string;
  company: string;
  location: string;
  url: string;
  jd_text: string;
}

export interface JobCaptureDraft {
  status: "ready" | "incomplete" | "needs_text";
  source_kind: "text" | "structured" | "page" | "url";
  /** llm：模型指认（只取原文子串）；rules：模型不可用时的规则兜底；structured：页面自带 JobPosting。 */
  extractor?: "llm" | "rules" | "structured" | "structured+llm" | "none";
  /** 页面结构化数据与模型读到的值不一致的字段，交给用户裁决。 */
  conflicts?: Array<{ field: "title" | "company" | "location"; structured: string; llm: string }>;
  message: string;
  draft: JobCaptureFields;
  missing: Array<"title" | "company" | "jd_text">;
}

// ---- Pools API ----
export const poolsApi = {
  list: (scope?: "inbox" | "picked" | "ignored") =>
    request(`/api/pools/?${buildQuery({ scope })}`),

  delete: (id: number, scope?: "inbox" | "picked" | "ignored") =>
    request(`/api/pools/${id}?${buildQuery({ scope })}`, { method: "DELETE" }),
};
export const resumeApi = {
  updateDesign: (id: number, data: { expected_revision: number; style_config?: Record<string, string | number>; photo?: { content_b64: string; content_type: string }; logo?: { content_b64: string; content_type: string }; remove_photo?: boolean; remove_logo?: boolean }) =>
    request(`/api/resume/${id}/design`, { method: "PATCH", body: JSON.stringify({ ...data, resume_id: id }) }),
  create: (data: any) =>
    request("/api/resume/", { method: "POST", body: JSON.stringify(data) }),

  update: (id: number, data: any) =>
    request(`/api/resume/${id}`, { method: "PUT", body: JSON.stringify(data) }),

  delete: (id: number) =>
    request(`/api/resume/${id}`, { method: "DELETE" }),

  // 段落管理
  createSection: (resumeId: number, data: any) =>
    request(`/api/resume/${resumeId}/sections`, { method: "POST", body: JSON.stringify(data) }),

  updateSection: (resumeId: number, sectionId: number, data: any) =>
    request(`/api/resume/${resumeId}/sections/${sectionId}`, { method: "PUT", body: JSON.stringify(data) }),

  deleteSection: (resumeId: number, sectionId: number) =>
    request(`/api/resume/${resumeId}/sections/${sectionId}`, { method: "DELETE" }),

  reorderSections: (resumeId: number, items: { id: number; sort_order: number }[]) =>
    request(`/api/resume/${resumeId}/sections/reorder`, { method: "PUT", body: JSON.stringify({ items }) }),

  // 文件上传
  uploadPhoto: async (resumeId: number, file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(`${API_BASE}/api/resume/${resumeId}/photo`, {
      method: "POST",
      body: formData,
      headers: bridgeHeaders(),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`API Error: ${res.status}`);
    return res.json();
  },

  resolveLogo: (resumeId: number, schoolName: string) =>
    request<{ school_name: string; schoolLogoUrl: string; source: string }>(`/api/resume/${resumeId}/logo/resolve`, { method: "POST", body: JSON.stringify({ school_name: schoolName }) }),

  uploadLogo: async (resumeId: number, file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(`${API_BASE}/api/resume/${resumeId}/logo`, {
      method: "POST", body: formData, headers: bridgeHeaders(), redirect: "error",
    });
    if (!res.ok) throw new Error(`API Error: ${res.status}`);
    return res.json();
  },

  // 导出
  exportPdf: (id: number) =>
    fetch(`${API_BASE}/api/resume/${id}/export/pdf`, { method: "POST", headers: bridgeHeaders(), redirect: "error" }),

  exportPdfUrl: (id: number) => `${API_BASE}/api/resume/${id}/export/pdf`,

  workspace: (id: number) =>
    request<ResumeWorkspace>(`/api/resume/workspace/${id}`),

  ensureWorkspace: (data: {
    job_id: number;
    proposal_id?: string;
    reference_resume_id?: number;
  }) =>
    request<ResumeWorkspace>("/api/resume/workspace/ensure", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  reviewProposalItems: (
    proposalId: string,
    data: { resume_id: number; change_ids: string[]; action: "accept" | "reject" },
  ) => request<ResumeWorkspace>(
    `/api/resume/workspace/proposals/${encodeURIComponent(proposalId)}/review-items`,
    { method: "POST", body: JSON.stringify(data) },
  ),

  reviewProposalItem: (
    proposalId: string,
    data: {
      resume_id: number;
      change_id: string;
      action: "accept" | "reject";
      edited_text?: string;
    },
  ) =>
    request<ResumeWorkspace>(
      `/api/resume/workspace/proposals/${encodeURIComponent(proposalId)}/review-item`,
      { method: "POST", body: JSON.stringify(data) },
    ),

  createVersion: (id: number, data?: { change_summary?: string; created_by?: string }) =>
    request<ResumeVersionSummary>(`/api/resume/${id}/versions`, {
      method: "POST",
      body: JSON.stringify(data || {}),
    }),

  listVersions: (id: number) =>
    request<ResumeVersionSummary[]>(`/api/resume/${id}/versions`),

  getVersion: (id: number, versionId: number) =>
    request<ResumeVersionDetail>(`/api/resume/${id}/versions/${versionId}`),

  restoreVersion: (id: number, versionId: number) =>
    request<Record<string, any>>(`/api/resume/${id}/versions/${versionId}/restore`, {
      method: "POST",
    }),

  // 模板
};

export interface ResumeVersionSummary {
  id: number;
  resume_id: number;
  version_number: number;
  change_summary: string;
  created_by: string;
  created_at: string;
  is_current?: boolean;
}

export interface ResumeVersionDetail extends ResumeVersionSummary {
  content_snapshot: Record<string, any>;
}

export interface ResumePacketAssetBaseState {
  exists: boolean;
  ready: boolean;
  status?: string;
}

export interface ResumePacketResumeState extends ResumePacketAssetBaseState {
  adopted: boolean;
  adoption_status?: string;
  adoption_source?: string | null;
  adoption_source_version_id?: number | null;
  current_version_matches_resume?: boolean;
  current_version_id?: number | null;
  current_version_number?: number | null;
}

export interface ResumePacketResearchState extends ResumePacketAssetBaseState {
  adopted: boolean;
  linked_to_resume: boolean;
  verification_status?: string;
  data_mode?: string | null;
  run_id?: string | null;
  proposal_run_id?: string | null;
  review_status?: string | null;
  schema_version?: string | null;
  runtime_id?: string | null;
  runtime_version?: string | null;
  target_job_id?: number | null;
  target_job_matches?: boolean;
}

export interface ResumePacketBenchmarkState extends ResumePacketAssetBaseState {
  run_id?: string | null;
  verification_status?: string;
  data_mode?: string | null;
  benchmark_status?: string;
  sample_sufficient?: boolean;
  artifact_verification?: RoleBenchmarkArtifactVerification | null;
  schema_version?: string | null;
  result_schema?: string | null;
  algorithm_version?: string | null;
  taxonomy_version?: string | null;
  runtime_id?: string | null;
  runtime_version?: string | null;
  target_snapshot?: {
    exists: boolean;
    verified: boolean;
    job_id?: number | null;
    source_ref?: string | null;
    description_hash?: string | null;
  };
  valid_sample_count?: number | null;
  minimum_sample_count?: number | null;
}

export interface ResumePacketInterviewFocusState extends ResumePacketAssetBaseState {
  interview_id?: number | null;
  resume_id?: number | null;
  focus_schema?: string | null;
  benchmark_run_id?: string | null;
}

export interface ResumePacketDocumentState {
  id: string | number | null;
  artifact_type?: string | null;
  created_at?: string | null;
  resume_id?: number | null;
  resume_version_id?: number | null;
  version_matches_resume?: boolean | null;
  matches_current_version?: boolean;
}

export interface ResumePacketArtifactState {
  resume: ResumePacketResumeState;
  research: ResumePacketResearchState;
  benchmark: ResumePacketBenchmarkState;
  interview_focus: ResumePacketInterviewFocusState;
  documents: {
    exists: boolean;
    count: number;
    items: ResumePacketDocumentState[];
  };
}

export interface ResumePacketExternalAttempt {
  attempt_id: number | null;
  job_id: number | null;
  resume_id: number | null;
  status: string | null;
  resume_version_id: number | null;
  matches_current_version: boolean;
}

export interface ResumePacketExternalSubmission extends ResumePacketExternalAttempt {
  scope: "recorded_only";
  receipt_verified: false;
  recorded: boolean;
  completed: boolean;
  latest_attempt: ResumePacketExternalAttempt | null;
}

export interface ResumeApplicationPacket {
  job_id: number | null;
  resume_id: number;
  current_version_id: number | null;
  current_version_number: number | null;
  status: string;
  status_scope?: string;
  application_id: number | null;
  application_attempt_id: number | null;
  artifacts: Record<string, boolean>;
  artifact_state?: ResumePacketArtifactState;
  external_submission?: ResumePacketExternalSubmission;
}

export interface ResumeWorkspace {
  resume: Record<string, any> & {
    id: number;
    target_job_id?: number | null;
    current_version_id?: number | null;
    workspace_revision?: number;
  };
  job: {
    id: number;
    title: string;
    company: string;
    location?: string;
    url?: string;
    apply_url?: string;
    summary?: string;
    raw_description?: string;
    keywords?: string[];
  } | null;
  workspace: {
    revision: number;
    content_hash: string;
    is_tailored: boolean;
  };
  application_packet: ResumeApplicationPacket;
  proposals: ResumeOptimizationProposalDetail[];
  versions: ResumeVersionSummary[];
}

// ---- Calendar API ----
export const calendarApi = {
  events: (start?: string, end?: string) => {
    const params = new URLSearchParams();
    if (start) params.set("start", start);
    if (end) params.set("end", end);
    return request(`/api/calendar/events?${params}`);
  },
  
  createEvent: (data: any) =>
    request("/api/calendar/events", { method: "POST", body: JSON.stringify(data) }),
  
  autoFill: () =>
    request("/api/calendar/auto-fill", { method: "POST" }),
};

// ---- Email API ----
export const emailApi = {
  auth: () => request("/api/email/auth", { method: "POST" }),
  
  notifications: () => request("/api/email/notifications"),
  
  sync: () => request("/api/email/sync", { method: "POST" }),
};

// ---- Config API ----
export const configApi = {
  get: () => request("/api/config/"),
  
  update: (data: any) =>
    request("/api/config/", { method: "PUT", body: JSON.stringify(data) }),
};

// ---- Main Agent support records ----
export interface AgentConversationMessage {
  role: "user" | "assistant";
  content: string;
  // files the user sent with this message; shown as cards above the bubble
  attachments?: { id: string; name: string; kind: "image" | "document" }[];
  /** Hark-style quote-reply snippet when answering an earlier or steered prompt. */
  reply_to_preview?: string;
  /** Marks a user message sent as mid-turn steering. */
  steered?: boolean;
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
  conversation_id?: string;
  conversation_title?: string;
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

export interface HostedExecutorEvent {
  event_id: string;
  sequence: number;
  type: string;
  provider_event: string;
  payload: Record<string, any>;
  created_at: string;
}

export interface HostedExecutorSession {
  session_id: string;
  task_type: string;
  task_id: string;
  executor_id: string;
  protocol: string;
  external_session_id: string;
  external_turn_id: string;
  status: string;
  capability_grant: Record<string, any>;
  recovery_cursor: Record<string, any>;
  error: string;
  event_sequence: number;
  created_at: string;
  updated_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface HostedExecutorSessionDetail extends HostedExecutorSession {
  result: Record<string, any>;
  events: HostedExecutorEvent[];
}

export interface JobResearchRunSummary {
  run_id: string;
  job_id: number;
  runtime_id: string;
  runtime_version?: string | null;
  data_mode?: "fixture" | "live" | string;
  status: string;
  review_status: "pending" | "candidate" | "accepted" | "rejected" | "not_available";
  review_note: string;
  reviewed_at?: string | null;
  attempts: number;
  source_count: number;
  finding_count: number;
  error?: string | null;
  error_id?: string | null;
  created_at: string;
  updated_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface JobResearchEvidence {
  id: number;
  source_ref: string;
  url: string;
  title: string;
  publisher: string;
  source_class: string;
  published_at?: string | null;
  retrieved_at: string;
  excerpt: string;
}

export interface JobResearchFinding {
  id: number;
  finding_type: string;
  statement: string;
  details: Record<string, any>;
  source_refs: string[];
  evidence_level: string;
}

export interface JobResearchRunDetail extends JobResearchRunSummary {
  report_markdown: string;
  result: {
    schema?: string;
    gaps?: string[];
    [key: string]: any;
  };
  trace: Record<string, any>;
  evidence: JobResearchEvidence[];
  findings: JobResearchFinding[];
}

export interface ResumeOptimizationProposalSummary {
  proposal_id: string;
  status: string;
  job_id: number;
  job_title: string;
  company: string;
  profile_id: number;
  research_run_id: string;
  reference_resume_id?: number | null;
  change_count: number;
  fact_gate_status: string;
  /** applied = JD-tailored rewrite ran; degraded = rewrite failed, original
   * wording preserved; skipped = fixture/replay intentionally unrewritten. */
  rewrite_status?: "applied" | "degraded" | "skipped" | string;
  fact_gate_warnings_count: number;
  accepted_resume_id?: number | null;
  accepted_resume_version_id?: number | null;
  review_note: string;
  created_at: string;
  updated_at: string;
  reviewed_at?: string | null;
  workspace_resume_id?: number | null;
  workspace_snapshot_hash?: string;
  item_reviews?: Record<string, { action: "accept" | "reject"; edited_text?: string; reviewed_at?: string }>;
}

export interface ResumeOptimizationProposalDetail extends ResumeOptimizationProposalSummary {
  source_section_ids: number[];
  source_snapshot_hash: string;
  research_snapshot_hash: string;
  original_summary: string;
  proposed_summary: string;
  original_rows: Array<Record<string, any>>;
  proposed_rows: Array<Record<string, any>>;
  diff: Array<Record<string, any>>;
  strategy: Record<string, any>;
  presentation: Record<string, any>;
  fact_gates: Record<string, any>;
  trace: Record<string, any>;
  workspace_resume_id?: number | null;
  workspace_snapshot_hash?: string;
  item_reviews?: Record<string, { action: "accept" | "reject"; edited_text?: string; reviewed_at?: string }>;
}

export type RoleBenchmarkDirection =
  | "common"
  | "distinctive"
  | "highly_distinctive"
  | "missing_common";

export interface RoleBenchmarkObservation {
  id: number;
  capability_id: string;
  raw_capability: string;
  category: string;
  importance: "must_have" | "strong" | "nice_to_have";
  evidence_text: string;
  source_section: string;
  confidence: number;
  canonicalization_status: string;
}

export interface RoleBenchmarkEvidenceGap {
  schema: string;
  role_distinctiveness: number;
  evidence_strength: number;
  evidence_gap: number;
  training_priority: number;
  status: "missing" | "partial" | "supported" | string;
  matched_evidence: Array<{
    profile_section_id: number;
    section_type: string;
    title: string;
    tier: string;
    confidence: number;
    excerpt: string;
  }>;
}

export interface RoleBenchmarkDocument {
  id: number;
  job_id: number | null;
  document_kind: "target" | "comparator" | string;
  source_ref: string;
  source: string;
  url: string;
  title: string;
  company: string;
  location: string;
  industry: string;
  raw_description: string;
  role_profile: Record<string, any>;
  inclusion_status: string;
  exclusion_reason: string;
  created_at: string;
  capability_observations: RoleBenchmarkObservation[];
}

export interface RoleBenchmarkSignal {
  id: number;
  capability_id: string;
  category: string;
  target_importance: "must_have" | "strong" | "nice_to_have" | "not_present" | string;
  target_occurrence_count: number;
  comparator_count: number;
  comparator_total: number;
  market_frequency: number;
  direction: RoleBenchmarkDirection;
  confidence: number;
  priority: number;
  evidence_refs: string[];
  target_evidence: RoleBenchmarkObservation[];
  market_evidence: Array<{
    source_ref: string;
    url: string;
    company: string;
    title: string;
    observation: RoleBenchmarkObservation;
  }>;
  evidence_gap: RoleBenchmarkEvidenceGap;
}

export interface RoleBenchmarkSummary {
  found?: boolean;
  run_id?: string | null;
  target_job_id: number | null;
  cohort?: Record<string, string>;
  requested_sample_count?: number;
  minimum_sample_count?: number;
  maximum_sample_count?: number;
  valid_sample_count?: number;
  company_count?: number;
  source_summary?: Record<string, any>;
  schema_version?: string;
  algorithm_version?: string;
  taxonomy_version?: string;
  runtime_id?: string;
  runtime_version?: string | null;
  data_mode?: "fixture" | "live" | string;
  status?: string;
  benchmark_status?: "READY" | "INSUFFICIENT_SAMPLE" | "BLOCKED_EXTERNAL" | string;
  sample_sufficient?: boolean;
  artifact_verification?: RoleBenchmarkArtifactVerification | null;
  last_error?: string | null;
  error_id?: string | null;
  provider_blocked?: boolean;
  latest_attempt?: RoleBenchmarkSummary | null;
  attempts?: number;
  created_at?: string;
  updated_at?: string;
  started_at?: string | null;
  completed_at?: string | null;
  scheduled?: boolean;
  reused_active_run?: boolean;
}

export interface RoleBenchmarkArtifactVerification {
  ready: boolean;
  status: "verified" | "unverified" | string;
  reasons: string[];
  target_snapshot: {
    exists: boolean;
    verified: boolean;
  };
}

export interface RoleBenchmarkDetail extends RoleBenchmarkSummary {
  target_job?: {
    id: number;
    title: string;
    company: string;
    url: string;
  } | null;
  target_profile?: Record<string, any>;
  documents?: RoleBenchmarkDocument[];
  signals?: RoleBenchmarkSignal[];
}

export type RoleBenchmarkBuildRequest = Partial<Omit<Schemas["RoleBenchmarkRequest"], "runtime_id">> & {
  runtime_id?: "codex" | "claude" | "gemini" | "omp" | "pi" | "opencode" | "codebuddy" | "fixture" | "replay" | "boss-fixture" | `plugin:${string}`;
};

export const roleBenchmarkApi = {
  forJob: (jobId: number) =>
    request<RoleBenchmarkDetail>(`/api/research/role-benchmarks/job/${jobId}`),
  build: (jobId: number, data: RoleBenchmarkBuildRequest = {}) =>
    request<RoleBenchmarkSummary>(`/api/research/role-benchmarks/${jobId}/build`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  refresh: (jobId: number, data: RoleBenchmarkBuildRequest = {}) =>
    request<RoleBenchmarkSummary>(`/api/research/role-benchmarks/${jobId}/refresh`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
};

export type PreApplicationDecisionChoice =
  | "go"
  | "conditional_go"
  | "no_go"
  | "insufficient_evidence";

export interface PreApplicationDecisionEvidence {
  source_refs: string[];
  claim: string;
  kind: "candidate_fact" | "job_requirement" | "research_fact" | "inference";
}

export interface PreApplicationDecisionRecord {
  id: string;
  job_id: number;
  status: "ready_for_review" | "reviewed" | string;
  agent_recommendation: PreApplicationDecisionChoice | null;
  decision_source?: "agent" | "manual" | string;
  final_decision: PreApplicationDecisionChoice | null;
  review_note: string;
  reviewed_at?: string | null;
  created_at: string;
  updated_at: string;
  decision: {
    recommendation: PreApplicationDecisionChoice;
    rationale: string;
    strengths: string[];
    gaps: string[];
    conditions: string[];
    missing_evidence: string[];
    evidence: PreApplicationDecisionEvidence[];
  };
}

export interface PreApplicationState {
  stage: string;
  job: Record<string, any>;
  profile_id: number;
  profile_evidence_count: number;
  research_run?: {
    run_id: string;
    status: string;
    finding_count?: number;
    source_count?: number;
    error?: string;
    error_id?: string;
    attempts?: number;
  } | null;
  stale_decision_id?: string | null;
  manual_decision_without_research?: boolean;
  research_refresh_available?: boolean;
  decision?: PreApplicationDecisionRecord | null;
  resume_proposal?: {
    proposal_id: string;
    status: string;
    created_at: string;
  } | null;
}

export interface AgentProviderHealth {
  provider_id: string;
  available: boolean;
  authenticated: boolean | null;
  blocked: boolean;
  status: "ready" | "blocked" | "auth_required" | "unavailable" | "unprobed" | string;
  version: string;
  auth_mode: string;
  protocol_version: string;
  capabilities: Record<string, any>;
  last_error: string;
  checked_at?: string | null;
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
  syncContext: (data: Schemas["AgentContextRequest"], signal: AbortSignal) => request<{
    ok: boolean; outputs?: AgentViewSnapshot; errors?: string[];
  }>("/api/agent/context", { method: "PUT", body: JSON.stringify(data), signal }),
  runtime: () =>
    request<Record<string, any> & { available: boolean; runtime: string }>("/api/agent/runtime"),
  providerHealth: () =>
    request<{ providers: AgentProviderHealth[] }>("/api/agent/runtime/providers/health"),
  // 输入框附件：图片交给视觉模型，PDF / PPTX 由后端读成文字
  uploadAttachment: async (file: File): Promise<AgentAttachment> => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(API_BASE + "/api/agent/runtime/attachments", {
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
  attachmentUrl: (id: string) => API_BASE + "/api/agent/runtime/attachments/" + encodeURIComponent(id),
  start: async (data: {
    message: string;
    conversation_id?: string | null;
    task_id?: string | null;
    runtime_provider?: string;
    llm_config_id?: string;
    model?: string;
    reasoning_effort?: "" | "minimal" | "low" | "medium" | "high";
    approval_mode?: "auto" | "ask";
    /** read_only：只读沙箱，Agent 的写类工具一律被拦下。 */
    sandbox?: "read_only" | "workspace_write";
    attachments?: string[];
  }, onEvent?: (event: string, data: any) => void, signal?: AbortSignal) => {
    const runId = createAgentRunId();
    const requestData = { ...data, run_id: runId };
    let lastSequence = 0;
    let nextDeltaIndex = 0;

    const forwardEvent = (event: string, eventData: any) => {
      const sequence = Number(eventData?.sequence);
      if (Number.isInteger(sequence) && sequence > lastSequence) {
        lastSequence = sequence;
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
          if (!Number.isInteger(deltaIndex) || deltaIndex < nextDeltaIndex) continue;
          nextDeltaIndex = deltaIndex + 1;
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
        if (deltaIndex < nextDeltaIndex) return;
        nextDeltaIndex = deltaIndex + 1;
      }
      onEvent?.("assistant.delta", eventData);
    };

    const followExistingRun = async () => {
      let failures = 0;
      while (true) {
        try {
          return await readEventStream<AgentRunResponse>(
            `/api/agent/runtime/runs/${encodeURIComponent(runId)}/events/stream?${buildQuery({
              after_sequence: lastSequence,
            })}`,
            { method: "GET" },
            forwardEvent,
            signal
          );
        } catch (error) {
          // 组件已取消（unmount / 手动停止）时不重连，直接抛出中止错误
          if (error instanceof Error && (error.name === "AbortError" || signal?.aborted)) {
            throw error;
          }
          if (error instanceof AgentStreamFailure && error.terminal) throw error;
          failures += 1;
          if (failures >= 8) throw error;
          const delayMs = Math.min(250 * (2 ** (failures - 1)), 2000);
          onEvent?.("stream.reconnecting", {
            run_id: runId,
            after_sequence: lastSequence,
            attempt: failures,
          });
          await waitForReconnect(delayMs, signal);
        }
      }
    };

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
          after_sequence: lastSequence,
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
  abort: (runId: string) =>
    request<{ ok: boolean; run: AgentRunRecord }>(
      `/api/agent/runtime/runs/${encodeURIComponent(runId)}/abort`,
      { method: "POST" }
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
    const res = await fetch(API_BASE + agentBoardPath(agentId, "/launch"), { method: "POST", headers: { Authorization: "Bearer " + token, ...bridgeHeaders() }, redirect: "error" });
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

export const hostedExecutorApi = {
  sessions: (params?: { task_type?: string; task_id?: string; limit?: number }) =>
    request<{ items: HostedExecutorSession[] }>(
      `/api/agent/runtime/hosted-sessions?${buildQuery(params)}`
    ),
  session: (sessionId: string) =>
    request<HostedExecutorSessionDetail>(
      `/api/agent/runtime/hosted-sessions/${encodeURIComponent(sessionId)}`
    ),
  cancel: (sessionId: string) =>
    request<Record<string, any>>(
      `/api/agent/runtime/hosted-sessions/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ confirmed: true }),
      }
    ),
  resume: (sessionId: string) =>
    request<Record<string, any>>(
      `/api/agent/runtime/hosted-sessions/${encodeURIComponent(sessionId)}/resume`,
      {
        method: "POST",
        body: JSON.stringify({ confirmed: true }),
      }
  ),
};

export const jobResearchApi = {
  runs: (params?: { job_id?: number; status?: string; limit?: number }) =>
    request<{ total: number; items: JobResearchRunSummary[] }>(
      `/api/research/job-runs?${buildQuery(params)}`
    ),
  run: (runId: string) =>
    request<JobResearchRunDetail>(
      `/api/research/job-runs/${encodeURIComponent(runId)}`
    ),
  review: (
    runId: string,
    data: { action: "accept" | "reject"; note?: string }
  ) =>
    request<JobResearchRunDetail>(
      `/api/research/job-runs/${encodeURIComponent(runId)}/review`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
  ),
};

export const preApplicationApi = {
  state: (jobId: number) =>
    request<PreApplicationState>(`/api/research/pre-application/${jobId}`),
  prepare: (jobId: number, researchRunId?: string | null) =>
    request<PreApplicationDecisionRecord>(
      `/api/research/pre-application/${jobId}/prepare`,
      {
        method: "POST",
        body: JSON.stringify({ research_run_id: researchRunId || null }),
      }
    ),
  review: (
    decisionId: string,
    data: Omit<Schemas["PreApplicationDecisionReviewRequest"], "final_decision"> & {
      final_decision: PreApplicationDecisionChoice;
    }
  ) =>
    request<PreApplicationDecisionRecord>(
      `/api/research/pre-application/decisions/${encodeURIComponent(decisionId)}/review`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
    ),
  manual: (jobId: number, data: { final_decision: PreApplicationDecisionChoice; rationale?: string }) =>
    request<PreApplicationDecisionRecord>(
      `/api/research/pre-application/${jobId}/manual`,
      {
        method: "POST",
        body: JSON.stringify(data),
      }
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
  status: "queued" | "running" | "paused" | "waiting_approval" | "completed" | "failed" | "cancelled";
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

export const careerOsApi = {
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
    request<{ task: BackgroundTaskView }>(`/api/agent/background/tasks/${encodeURIComponent(id)}/${action}`, {
      method: "POST",
    }),
  inboxFeed: () => request<InboxFeedResponse>("/api/agent/inbox/feed"),
  syncInbox: (payload: { days?: number; limit?: number; use_model?: boolean; emails?: Array<{ id?: string; from?: string; subject: string; date?: string; text: string }> } = {}) =>
    request<InboxSyncReportView>("/api/agent/inbox/sync", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  triage: (dailyFocusLimit = 1) =>
    request<DailyTriageReportView>(`/api/agent/triage?daily_focus_limit=${dailyFocusLimit}`),
  roleIntelligence: (jobId: number) =>
    request<{ doc_id: number; spec: RoleIntelligenceSpecView; duration_ms: number }>(`/api/agent/jobs/${jobId}/role-intelligence`, {
      method: "POST",
      body: JSON.stringify({}),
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
};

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
  };
  created_at: string;
  updated_at: string;
}

export interface InboxAutomationItemView {
  email_id: string;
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
}

export interface InboxFeedResponse {
  connected: boolean;
  account: string | null;
  cursor: string | null;
  last_synced_at: string | null;
  items: InboxAutomationItemView[];
}

export interface InboxSyncReportView {
  synced_at: string;
  duration_ms: number;
  scanned_count: number;
  job_related_count: number;
  updated_count: number;
  deduplicated_count: number;
  ambiguous_count?: number;
  new_cursor: string | null;
  items: InboxAutomationItemView[];
  summary: string;
}

export interface TriagedJobItemView {
  job_id: number;
  label: string;
  company: string;
  title: string;
  city: string;
  status: string;
  triage_score: number;
  existing_llm_score: number | null;
  bucket: "focus_today" | "worth_eval" | "uncertain" | "low_priority";
  confidence?: "high" | "medium" | "low";
  matched_signals: string[];
  risk_flags: string[];
  has_tailored_resume: boolean;
  expired?: boolean;
  duplicate_of_job_id?: number | null;
  is_official_source?: boolean;
}

export interface DailyTriageReportView {
  daily_focus_limit: 1 | 2 | 3;
  total_saved_jobs: number;
  focus_today: TriagedJobItemView[];
  worth_eval: TriagedJobItemView[];
  uncertain?: TriagedJobItemView[];
  low_priority: TriagedJobItemView[];
  estimated_token_savings_pct: number;
  summary: string;
}

export interface RoleIntelligenceSpecView {
  version: 1;
  job_id: number;
  target_role: string;
  sample_count: number;
  confidence: "high" | "medium" | "low";
  common_ground: Array<{ skill: string; evidence_note: string }>;
  role_delta: Array<{ skill: string; why_differentiating: string; is_inference: boolean }>;
  senior_benchmark: Array<{ level: "+1" | "+2"; capability: string; authentic_phrasing: string }>;
  evidence_gaps: Array<{ requirement: string; priority: "high" | "normal"; mining_question: string }>;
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

// ---- Profile API ----
export interface ProfileAgentPatch {
  action: "ask_user" | "propose_patch" | "apply_patch" | "generate_resume" | "finish";
  assistant_message: string;
  base_info: Record<string, string>;
  target_roles: string[];
  sections: {
    section_type: string;
    category_label?: string;
    title: string;
    content_json: Record<string, any>;
    confidence: number;
  }[];
  next_question?: string;
  confidence?: number;
}

export interface ProfileAgentResponse {
  session_id: number;
  state: Record<string, any>;
  assistant_message: string;
  patch: ProfileAgentPatch;
  agent_trace?: Record<string, any>[];
  stop_reason?: string;
}

export interface ProfileAgentSessionDetail {
  id: number;
  status: string;
  state: Record<string, any>;
  pending_patch?: ProfileAgentPatch | null;
  messages_json: Record<string, any>[];
}

export const profileApi = {
  get: () => request("/api/profile/"),

  update: (data: any) =>
    request("/api/profile/", { method: "PUT", body: JSON.stringify(data) }),

  listTargetRoles: () => request("/api/profile/target-roles"),

  createTargetRole: (data: { role_name: string; role_level?: string; fit?: string }) =>
    request("/api/profile/target-roles", { method: "POST", body: JSON.stringify(data) }),

  // 兼容旧组件调用签名
  addTargetRole: (data: { title: string; fit_level?: string; role_level?: string }) =>
    request("/api/profile/target-roles", {
      method: "POST",
      body: JSON.stringify({
        role_name: data.title,
        role_level: data.role_level,
        fit: data.fit_level || "primary",
      }),
    }),

  deleteTargetRole: (id: number) =>
    request(`/api/profile/target-roles/${id}`, { method: "DELETE" }),

  createSection: (data: any) =>
    request("/api/profile/sections", { method: "POST", body: JSON.stringify(data) }),

  updateSection: (id: number, data: any) =>
    request(`/api/profile/sections/${id}`, { method: "PUT", body: JSON.stringify(data) }),

  deleteSection: (id: number) =>
    request(`/api/profile/sections/${id}`, { method: "DELETE" }),

  chat: async (data: { topic: string; message: string; session_id?: number }) => {
    if (SHOWCASE && !bridgeActive()) throw new Error(SHOWCASE_UNSUPPORTED);
    const res = await fetch(`${API_BASE}/api/profile/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...bridgeHeaders() },
      body: JSON.stringify(data),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`API Error: ${res.status}`);
    return res;
  },

  importResume: async (file: File, parseMode: "ai" | "mechanical" = "ai") => {
    const formData = new FormData();
    formData.append("file", file);
    const params = new URLSearchParams({ parse_mode: parseMode });
    const res = await fetch(`${API_BASE}/api/profile/import-resume?${params.toString()}`, {
      method: "POST",
      body: formData,
      headers: bridgeHeaders(),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`API Error: ${res.status}`);
    return res.json();
  },

  listChatSessions: (limit = 20) =>
    request(`/api/profile/chat/sessions?limit=${limit}`),

  getChatSession: (sessionId: number) =>
    request(`/api/profile/chat/sessions/${sessionId}`),

  confirmBullet: (data: { session_id: number; bullet_index: number; edits?: Record<string, any> }) =>
    request("/api/profile/chat/confirm", { method: "POST", body: JSON.stringify(data) }),

  instantDraft: (data: { experiences: string[]; target_roles?: string[] }) =>
    request("/api/profile/instant-draft", { method: "POST", body: JSON.stringify(data) }),

  generateNarrative: () =>
    request("/api/profile/generate-narrative", { method: "POST" }),

  startProfileAgent: async (data: {
    file?: File | null;
    resume_text?: string;
    target_role?: string;
    target_city?: string;
    job_goal?: string;
  }): Promise<ProfileAgentResponse> => {
    const formData = new FormData();
    if (data.file) formData.append("file", data.file);
    formData.append("resume_text", data.resume_text || "");
    formData.append("target_role", data.target_role || "");
    formData.append("target_city", data.target_city || "");
    formData.append("job_goal", data.job_goal || "");

    const res = await fetch(`${API_BASE}/api/profile/agent/start`, {
      method: "POST",
      body: formData,
      headers: bridgeHeaders(),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`API Error: ${res.status}`);
    return res.json();
  },

  sendProfileAgentMessage: (data: { session_id: number; message: string }) =>
    request<ProfileAgentResponse>("/api/profile/agent/message", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  getProfileAgentSession: (sessionId: number) =>
    request<ProfileAgentSessionDetail>(`/api/profile/agent/sessions/${sessionId}`),

  applyProfileAgentPatch: (data: { session_id: number; patch?: ProfileAgentPatch }) =>
    request("/api/profile/agent/apply-patch", {
      method: "POST",
      body: JSON.stringify(data),
    }),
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

export interface JobSourceObservation {
  source: string;
  external_job_id: string;
  source_url: string;
  title: string;
  company: string;
  location: string;
  salary: string;
  experience: string;
  education: string;
  captured_at: string;
  raw_hash: string;
  metadata: Record<string, unknown>;
}

export interface JobSourceSearchResult {
  ok: boolean;
  observations: JobSourceObservation[];
  source_statuses: Record<string, JobSourceConnection["status"]>;
  source_errors: Record<string, string>;
  source_counts: Record<string, number>;
}

export const connectionsApi = {
  list: () =>
    request<{ ok: boolean; connections: JobSourceConnection[] }>("/api/connections/"),

  search: (params: { keywords: string; location?: string; limit?: number; sources?: string[] }) => {
    const qs = new URLSearchParams();
    qs.set("keywords", params.keywords);
    if (params.location) qs.set("location", params.location);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.sources?.length) qs.set("sources", params.sources.join(","));
    return request<JobSourceSearchResult>(`/api/jobs/source-search?${qs.toString()}`);
  },
};

// ---- 可信主动交付（TRUSTWORTHY_PROACTIVE_DELIVERY_V1）----
//
// delivery 由后端 resolve_deliveries 从已持久化实体解析而来：state=ready 只表示
// 对应 artifact/proposal 已在存储中且可被引用。任何更早阶段都只能标记为
// suggested / preparing，绝不能把 actions[].expected_outcome 当成已完成成果。

export type CareerDeliveryState =
  | "suggested"
  | "preparing"
  | "ready"
  | "blocked"
  | "failed"
  | "stale";

export type CareerDeliveryArtifactType =
  | "tailored_resume_proposal"
  | "interview_prep"
  | "follow_up_draft"
  | "reengagement_candidate"
  | string;

export interface CareerDeliveryProvenance {
  task_id?: string;
  evidence_refs?: string[];
  source_fingerprint?: string;
  fingerprints?: Record<string, unknown>;
  last_seen_at?: string | null;
}

export interface CareerDelivery {
  state: CareerDeliveryState;
  task_id?: string;
  artifact_id?: string | null;
  artifact_type?: CareerDeliveryArtifactType | CareerArtifact["artifact_type"];
  job_id?: number | null;
  application_id?: number | string | null;
  action_key?: string;
  title?: string;
  href?: string;
  reason?: string;
  created_at?: string | null;
  calendar_event_id?: number | null;
  resume_id?: number | null;
  application_type?: string;
  /** follow_up_draft 恒为 false：草稿只持久化，绝不自动发送。 */
  sent?: boolean;
  /** interview_prep 已持久化练习进度。 */
  practice?: { answered: number; total: number; completed: boolean };
  starts_in_past?: boolean;
  provenance?: CareerDeliveryProvenance;
}

export interface CareerArtifact {
  id: string;
  artifact_type: string;
  title: string;
  content_markdown: string;
  created_at?: string;
  related_job_id?: number | null;
  related_application_id?: number | null;
  metadata?: Record<string, unknown>;
}

/** Read prepared career material through the UI's Operation Registry projection. */
export function getCareerArtifact(artifactId: string): Promise<CareerArtifact> {
  return request<CareerArtifact>(
    `/api/agent/runtime/career-artifacts/${encodeURIComponent(String(artifactId || ""))}`,
  );
}

export interface CareerQuestionAnswer {
  status: "pending" | "deferred" | "accepted" | "rejected" | "revoked" | "invalidated" | string;
  observation_id?: number | null;
  /** 记忆审核提案 id（注意：与 request 里的 resume proposal_id 不同） */
  proposal_id?: number | null;
  answer?: string;
  answered_at?: string | null;
  reviewed_at?: string | null;
}

export interface CareerQuestion {
  question_index: number;
  question: string;
  why_needed?: string;
  unlocks?: string;
  optional?: boolean;
  scope?: "discovery" | "resume_preparation" | string;
  requirement?: string;
  source_section_ids?: number[];
  job_id?: number | null;
  resume_proposal_id?: string | null;
  answer?: CareerQuestionAnswer | null;
}

export interface CareerQuestionsResponse {
  task_id: string;
  task_status?: string;
  questions: CareerQuestion[];
}

export interface CareerAnswerResponse {
  task_id: string;
  question_index: number;
  scope?: string;
  job_id?: number | null;
  resume_proposal_id?: string | null;
  observation_id?: number;
  /** 记忆审核提案 id，不是简历提案 id */
  proposal_id?: number;
  status: string;
  duplicate?: boolean;
  answered_at?: string | null;
}

export const careerQuestionsApi = {
  list: (taskId: string) =>
    request<CareerQuestionsResponse>(
      `/api/profile/career-questions/${encodeURIComponent(taskId)}`
    ),
  /** proposal_id 是简历提案 ResumeOptimizationProposal.proposal_id（投递前评审语境）。 */
  submit: (
    taskId: string,
    data: { question_index: number; answer: string; proposal_id?: string },
  ) =>
    request<CareerAnswerResponse>(
      `/api/profile/career-questions/${encodeURIComponent(taskId)}/answers`,
      { method: "POST", body: JSON.stringify(data) },
    ),
};
