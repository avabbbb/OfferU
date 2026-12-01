// =============================================
// SWR 数据请求 Hooks — OfferU 前端配置与面试数据获取层
// =============================================

import useSWR from "swr";
import { SHOWCASE, showcaseHandle } from "@/lib/showcase";
import { bridgeActive, bridgeHeaders } from "@/lib/bridge";
import { resolveApiBase } from "@/lib/apiBase";
import { safeClientErrorMessage } from "@/lib/safe-error";

function formatBackendNetworkError(_error?: unknown) {
  return "无法连接本地后端，请确认 8766 服务已启动。配置 API Key 时浏览器只会请求本地后端，不会直接连接 DeepSeek。";
}

/**
 * 通用 fetcher：SWR 默认请求函数
 * 自动处理 JSON 解析和错误码
 */
const fetcher = async (url: string) => {
  if (SHOWCASE && !bridgeActive()) {
    const parsed = new URL(url, window.location.href);
    return showcaseHandle(parsed.pathname + parsed.search);
  }
  let res: Response;
  try {
    res = await fetch(url, { redirect: "error", headers: bridgeHeaders() });
  } catch {
    throw new Error(formatBackendNetworkError());
  }
  if (!res.ok) {
    const errorId = res.headers.get("X-OfferU-Error-Id");
    throw new Error(errorId ? `API ${res.status}（错误 ID: ${errorId}）` : `API ${res.status}`);
  }
  return res.json();
};

/**
 * 统一后端请求：非展示模式等价 fetch(resolveApiBase() + path)；
 * 展示站（VITE_SHOWCASE）下回放录好的真实响应（见 lib/showcase）。
 */
async function showcaseFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!SHOWCASE || bridgeActive()) {
    const target = /^https?:\/\//i.test(url)
      ? url
      : `${resolveApiBase()}${url.startsWith("/") ? url : `/${url}`}`;
    return fetch(target, { ...init, headers: { ...bridgeHeaders(), ...(init?.headers || {}) }, redirect: "error" });
  }
  const data = await showcaseHandle(url, init);
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// =============================================
// 系统配置
// =============================================

/** 获取系统配置 */
export function useConfig() {
  return useSWR(`${resolveApiBase()}/api/config/`, fetcher);
}

/** 更新系统配置 */
export async function updateConfig(data: any) {
  let res: Response;
  try {
    res = await showcaseFetch(`/api/config/`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  } catch (error) {
    throw new Error(formatBackendNetworkError(error));
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `更新配置失败 (${res.status})`));
  }
  return res.json();
}

// =============================================
// Interview 面经题库 hooks
// =============================================

export interface InterviewQuestion {
  id: number;
  experience_id: number;
  question_text: string;
  round_type: string;
  category: string;
  difficulty: number;
  frequency: number;
  suggested_answer: string | null;
  job_id: number | null;
  created_at: string | null;
}

export interface InterviewExperience {
  id: number;
  company: string;
  role: string;
  source_platform: string;
  source_url: string | null;
  collected_at: string | null;
  questions_count: number;
}

export function useInterviewQuestions(params?: {
  company?: string;
  role?: string;
  job_id?: number;
  category?: string;
}) {
  const searchParams = new URLSearchParams();
  if (params?.company) searchParams.set("company", params.company);
  if (params?.role) searchParams.set("role", params.role);
  if (params?.job_id) searchParams.set("job_id", String(params.job_id));
  if (params?.category) searchParams.set("category", params.category);
  const qs = searchParams.toString();
  return useSWR<InterviewQuestion[]>(
    `${resolveApiBase()}/api/interview/questions${qs ? `?${qs}` : ""}`,
    fetcher,
  );
}

export function useInterviewExperiences(company?: string) {
  const qs = company ? `?company=${encodeURIComponent(company)}` : "";
  return useSWR<InterviewExperience[]>(
    `${resolveApiBase()}/api/interview/experiences${qs}`,
    fetcher,
  );
}

export async function collectExperience(body: {
  company: string;
  role: string;
  raw_text: string;
  source_url?: string;
  source_platform?: string;
  job_id?: number;
}) {
  const res = await showcaseFetch(`/api/interview/collect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `提交面经失败 (${res.status})`));
  }
  return res.json();
}

export async function extractQuestions(experienceId: number) {
  const res = await showcaseFetch(`/api/interview/extract`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ experience_id: experienceId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `提炼问题失败 (${res.status})`));
  }
  return res.json();
}

export async function generateAnswer(questionId: number) {
  const res = await showcaseFetch(`/api/interview/generate-answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question_id: questionId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `生成回答失败 (${res.status})`));
  }
  return res.json();
}

// =============================================
// AI 模拟面试
// =============================================

export interface InterviewFocusEvidenceRef {
  source_ref?: string;
  observation_id?: number | null;
  profile_section_id?: number | null;
  company?: string;
  title?: string;
  source_section?: string;
  evidence_text?: string;
  excerpt?: string;
  confidence?: number;
}

export interface InterviewFocus {
  capability: string;
  category: string;
  role_importance: string;
  market_frequency: number;
  role_distinctiveness: number;
  evidence_strength: number;
  evidence_gap: number;
  training_priority: number;
  signal_confidence: number;
  direction: string;
  priority_score: number;
  priority_percent: number;
  rationale: string;
  target_jd_evidence_refs: InterviewFocusEvidenceRef[];
  comparator_evidence_refs: InterviewFocusEvidenceRef[];
  candidate_evidence_refs: InterviewFocusEvidenceRef[];
}

export interface InterviewFocusPlan {
  schema: string;
  benchmark_run_id: string;
  target_job_id: number;
  profile_id: number | null;
  source: {
    data_mode: string;
    runtime_id: string;
    valid_sample_count: number;
    company_count: number;
    sample_sufficient: boolean;
  };
  target_job: { id: number; title: string; company: string; url: string };
  role_profile: Record<string, any>;
  focuses: InterviewFocus[];
  question_blueprint: Array<{
    question_index: number;
    capability: string;
    mode: "proof" | "depth" | "trade_off" | "scenario" | "contradiction";
  }>;
  question_count: number;
  interviewer_mode: {
    coach_feedback_during_session: false;
    follow_up_on_vague_or_missing_evidence: true;
    clarify_evidence_mismatch_neutrally: true;
  };
}

export interface AIInterviewQuestion {
  question: string;
  type: "behavioral" | "technical" | "case" | string;
  focus: string;
  tips: string;
  mode?: "proof" | "depth" | "trade_off" | "scenario" | "contradiction" | "follow_up" | string;
  why_asked?: string;
  delta_refs?: string[];
  target_jd_evidence_refs?: InterviewFocusEvidenceRef[];
  comparator_evidence_refs?: InterviewFocusEvidenceRef[];
  candidate_evidence_refs?: InterviewFocusEvidenceRef[];
  conflict_evidence_refs?: string[];
  is_follow_up?: boolean;
  follow_up_reason?: string;
}

export interface AIInterviewEvaluation {
  content_score: number;
  score_band: string;
  dimensions: Record<string, {
    score: number;
    evidence: string[];
    missing_evidence: boolean;
    not_applicable: boolean;
    strength: string;
    improvement: string;
  }>;
  strengths: string[];
  improvements: string[];
  suggestion: string;
  aggregation: "weighted_mean";
  skill_id: string;
  skill_version: number;
}

export interface AIInterviewReport {
  overall_score: number;
  content_score: number;
  score_scope: "content_only";
  dimension_scores: Record<string, number>;
  summary: string;
  highlights: string[];
  areas_for_improvement: string[];
  recommendations: string[];
  delivery_feedback: Record<string, unknown>;
  combined_score: null;
  boundary: string;
  role_intelligence_debrief?: {
    schema: string;
    mode: string;
    benchmark_run_id?: string;
    target_job_id?: number;
    source: Record<string, unknown>;
    focuses: Array<{
      capability: string;
      role_importance: string;
      market_frequency: number;
      role_distinctiveness: number;
      evidence_strength: number;
      evidence_gap: number;
      training_priority: number;
      priority_percent: number;
      performance: {
        average_content_score: number | null;
        status: string;
      };
      why_this_focus: string;
      target_jd_evidence_refs: InterviewFocusEvidenceRef[];
      comparator_evidence_refs: InterviewFocusEvidenceRef[];
      candidate_evidence_refs: InterviewFocusEvidenceRef[];
      candidate_evidence_not_utilized: InterviewFocusEvidenceRef[];
      observed_answer_gaps: string[];
      responses: Array<{
        question_index: number;
        mode: string;
        question: string;
        why_asked: string;
        answer_excerpt: string;
        transcript_excerpt: string;
        answer_evidence: string[];
        content_score?: number;
        follow_up_reason?: string;
      }>;
      next_practice: string;
    }>;
    boundary: string;
  };
}

export interface AIInterviewSession {
  id: number;
  title: string;
  target_company: string;
  target_position: string;
  target_job_id?: number | null;
  profile_id?: number | null;
  interview_type: string;
  difficulty: string;
  questions: AIInterviewQuestion[];
  status: string;
  current_question_index: number;
  total_questions: number;
  scoring_skill: { skill_id: string; version: number };
  model_runtime: AIInterviewRuntime["runtime"];
  data_consent: Record<string, unknown>;
  behavior_summary: Record<string, unknown>;
  role_intelligence?: boolean;
  focus_plan?: InterviewFocusPlan | null;
  focus_plan_summary?: Partial<InterviewFocusPlan>;
  created_at: string;
}

export interface AIInterviewRuntime {
  runtime: {
    provider: string;
    model: string;
    tier: string;
    source: string;
    model_source: string;
    is_local: boolean;
    consent_policy: "local_runtime_notice" | "explicit_cloud_consent";
  };
  available_data_categories: string[];
  privacy: {
    raw_camera_data_sent_to_backend: false;
    derived_behavior_events_only: true;
    raw_audio_stored_by_default: false;
  };
  evaluation_boundary: {
    content_and_delivery_are_separate: true;
    combined_score: null;
    prohibited_inferences: string[];
  };
}

export interface AIInterviewBehaviorEvent {
  event_id: string;
  event_type: string;
  started_ms: number;
  ended_ms: number;
  occurrence_count: number;
  confidence: number;
  detector_id: string;
  detector_version: string;
  metadata: { question_index?: number };
}

export interface AIInterviewAnswerResult {
  success: boolean;
  evaluation: AIInterviewEvaluation;
  next_question?: AIInterviewQuestion;
  progress?: { current: number; total: number };
  completed?: boolean;
  report?: AIInterviewReport;
  adaptive_follow_up?: {
    required: boolean;
    reason: string;
    evidence_refs: string[];
  } | null;
}

export async function getAIInterviewRuntime(): Promise<AIInterviewRuntime> {
  const res = await showcaseFetch(`/api/interviews/runtime`, { cache: "no-store" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `读取面试模型配置失败 (${res.status})`));
  }
  return res.json();
}

export async function prepareRoleInterviewFocus(
  jobId: number,
  runId?: string,
  focusCount = 5,
  questionCount = 5,
): Promise<InterviewFocusPlan> {
  const params = new URLSearchParams({
    job_id: String(jobId),
    focus_count: String(focusCount),
    question_count: String(questionCount),
  });
  if (runId) params.set("run_id", runId);
  const res = await showcaseFetch(`/api/interviews/focus-plan?${params}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `读取专项面试计划失败 (${res.status})`));
  }
  return res.json();
}

export async function createAIInterview(body: {
  title: string;
  target_company: string;
  target_position: string;
  target_job_id?: number;
  resume_id?: number;
  profile_id?: number;
  role_benchmark_run_id?: string;
  questions?: string[];
  interview_type: "behavioral" | "technical" | "case" | "mixed";
  difficulty: "easy" | "medium" | "hard";
  question_count: number;
  scoring_skill_id?: string;
  scoring_skill_version?: number;
  model_provider: string;
  data_consent: boolean;
  consented_data_categories: string[];
}): Promise<AIInterviewSession> {
  let res: Response;
  try {
    res = await showcaseFetch(`/api/interviews/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(formatBackendNetworkError(error));
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `创建模拟面试失败 (${res.status})`));
  }
  return res.json();
}

export async function submitAIInterviewAnswer(
  interviewId: number,
  questionIndex: number,
  content: string,
  modelProvider: string,
): Promise<AIInterviewAnswerResult> {
  let res: Response;
  try {
    res = await showcaseFetch(`/api/interviews/${interviewId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question_index: questionIndex,
        content,
        model_provider: modelProvider,
      }),
    });
  } catch (error) {
    throw new Error(formatBackendNetworkError(error));
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `提交回答失败 (${res.status})`));
  }
  return res.json();
}

export async function ingestAIInterviewBehaviorEvents(
  interviewId: number,
  events: AIInterviewBehaviorEvent[],
): Promise<{ accepted: number; duplicates: number; summary: Record<string, unknown> }> {
  const res = await showcaseFetch(`/api/interviews/${interviewId}/behavior-events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ events }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(safeClientErrorMessage(err.detail, `上传派生表达行为事件失败 (${res.status})`));
  }
  return res.json();
}
