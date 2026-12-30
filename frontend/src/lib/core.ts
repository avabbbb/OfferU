"use client";

// 工作台和 Agent 调的是同一套工具（packages/core）：POST /api/tools/{name}。
import useSWR, { mutate as globalMutate } from "swr";
import {
  EVENT_KIND,
  JOB_STATUS,
  LEAD_STATUS,
  LEAD_VERIFICATION,
  LEAD_VERIFICATION_HINT,
  MEMORY_MODE,
  type EventKind,
  type LeadVerification,
  type JobStatus,
  type MemoryKind,
} from "@offeru/core";

import { request, type RoleIntelligenceSpecView } from "@/lib/api";
import { resolveApiBase } from "@/lib/apiBase";
import { bridgeActive, bridgeHeaders } from "@/lib/bridge";
import { DEMO_TOOL_NAMES, demoTool } from "@/lib/demo/tools";
import { SHOWCASE } from "@/lib/showcase";

export { EVENT_KIND, JOB_STATUS, LEAD_STATUS, LEAD_VERIFICATION, LEAD_VERIFICATION_HINT, MEMORY_MODE, type EventKind, type JobStatus, type LeadVerification, type MemoryKind };

type Base = { id: number; type: string; job_id: number | null; created_at: string; updated_at: string; label?: string };
export type Posting = {
  team?: string; hire_type?: string; years?: string; education?: string; salary?: string; job_code?: string; posted_at?: string;
  responsibilities?: string[]; hard_reqs?: string[]; soft_reqs?: string[]; keywords?: string[]; essence?: string;
  collaborators?: string[]; evidence?: Array<{ req: string; need: string }>;
};
export type BoardSyncRecord = {
  platform?: "boss" | "zhilian" | "job51" | "liepin" | string;
  board_status?: "greeted" | "delivered" | "viewed" | "replied" | "interview" | "rejected" | string;
  synced_at?: string;
  hr_name?: string;
  last_message?: string;
  interview_at?: string;
  history?: Array<{ at?: string; platform?: string; board_status?: string; hr_name?: string; last_message?: string; interview_at?: string; occurred_at?: string }>;
};
export type Job = Base & { company?: string; title?: string; status: JobStatus; url?: string; city?: string; jd?: string; notes?: string; applied_at?: string; applied_resume_id?: number | null; score?: number; reasons?: string[]; greeting?: string; posting?: Posting; tags?: string[]; auto_tags?: string[]; tags_muted?: string[]; source?: string; source_job_id?: string; canonical_key?: string; also_seen_on?: number[];
  /** 国内招聘站同步来的站内进度（HR 已读 / 已约面 / HR 回复等）。 */
  board_sync?: BoardSyncRecord;
  /** 扩展插件提交回执写入的证据（幂等键、来源 URL、发生时间）。 */
  submission_receipt?: Record<string, unknown>;
  /** 源站发布/刷新日期（YYYY-MM-DD）；kind=refreshed 表示源站只给了最近刷新日（如实习僧）。 */
  posted_at?: string; posted_at_kind?: "published" | "refreshed";
  /** 线索来源（演示闭环 M2）：发现时间、核验级别及其证据、演示种子标记、失效 / 待复核及证据、Agent 挂的待确认项。 */
  discovered_at?: string; verification?: LeadVerification; verification_evidence?: { url?: string; excerpt?: string; fetched_at?: string; source?: string };
  demo?: boolean; lead_status?: "stale" | "needs_review"; lead_evidence?: string[]; applied_reported?: string;
  /** 0-Token 初筛结果留在岗位上的独立字段；与深度评估 job.score 分开，互不污染。 */
  triage_score?: number | null; triage_bucket?: "focus_today" | "worth_eval" | "uncertain" | "low_priority";
  /** 人工否定 0-Token 硬筛 / 文本失效判断后写回；核心引擎据此救回。 */
  triage_override?: "rescue" | null;
  pending_confirmation?: { kind: "job_status"; to: JobStatus; from: JobStatus | null; requested_by: string; requested_at: string; reason?: string; user_said?: string } };
export type Event = Base & { title: string; kind?: EventKind; at?: string; done?: boolean; notes?: string; url?: string; job_label?: string };
export const MEMORY_KIND: Record<MemoryKind, string> = {
  education: "教育", experience: "实习 / 工作", project: "项目", award: "奖项", skill: "技能", preference: "偏好", note: "其他",
};
export type Profile = Partial<Record<"name" | "school" | "major" | "degree" | "grad_year" | "phone" | "email" | "city" | "target" | "about" | "photo", string>> & { id?: number };
// source / confirmed 和后端 tools._provenance 一致；老记录没有 confirmed 算确认过
export type Memory = Base & { kind: MemoryKind; title?: string; body?: string; start?: string; end?: string; mode?: string; quote?: string; said_at?: string; source?: "user" | "resume" | "agent"; confirmed?: boolean };
export type Doc = Base & { kind: string; title?: string; body?: string; resume?: unknown; template?: string; style?: import("@/lib/resumeStyle").StyleInput; role_intelligence?: RoleIntelligenceSpecView; source_resume_id?: number | null; origin?: string | null };
export type Change = { id: number; at: string; actor: string; summary: string; undone_at: string | null; type?: string; record_id?: number; created?: boolean; deleted?: boolean;
  /** 批次 id：同一次自动动作（一次邮件同步、一次 Agent 工具调用、删岗连带的事项）的改动，撤销时一起撤。 */
  batch?: string };
export type Overview = {
  today: string;
  stage: string;
  next_step: { title: string; why: string; link: string };
  todos: Record<"overdue" | "today" | "week" | "later" | "undated", Event[]>;
  jobs: Record<JobStatus, number>;
  recent_changes: Change[];
};

const APP_SWR_PREFIXES = ["career-os-", "agent-proactive", "offeru-byoa-", "agent-memory-", "autonomy-status"] as const;

/** Canonical SWR cache matcher across Core tools, Career OS / Proactive caches, and URL keys. */
export function isAppSwrKey(key: unknown, apiBase = resolveApiBase()): boolean {
  if (Array.isArray(key) && typeof key[0] === "string") {
    const head = key[0];
    return head === "tool" || APP_SWR_PREFIXES.some((prefix) => head.startsWith(prefix));
  }
  if (typeof key === "string") {
    if (APP_SWR_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
    if (key.startsWith("/api/")) return true;
    return apiBase ? key.startsWith(apiBase) : false;
  }
  return false;
}

export function tool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  if (SHOWCASE && !bridgeActive() && DEMO_TOOL_NAMES.has(name)) {
    return demoTool<T>(name, args);
  }
  return request<T>(`/api/tools/${name}`, { method: "POST", body: JSON.stringify(args), headers: timeZoneHeader() });
}

/** 浏览器时区（X-OfferU-TZ）：档案没设时区时，后端按它算「今天」，今天页、日历、提醒和改动时间用同一个钟。 */
export function timeZoneHeader(): Record<string, string> {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? { "X-OfferU-TZ": tz } : {};
  } catch {
    return {};
  }
}

export function useTool<T>(name: string, args: Record<string, unknown> = {}, refreshInterval = 0) {
  return useSWR<T>(["tool", name, JSON.stringify(args)], () => tool<T>(name, args), { refreshInterval });
}

/** 写完以后所有用到工具的地方一起刷新（Agent 的改动也靠轮询出现）。 */
export async function write<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await tool<T>(name, args);
  await globalMutate((key) => Array.isArray(key) && key[0] === "tool");
  return result;
}

// 全局刷新所有应用缓存键：工具 ["tool", ...]、Career OS / Proactive 键和 URL 字符串键。
export async function refreshAll(): Promise<void> {
  const base = resolveApiBase();
  await globalMutate((key) => isAppSwrKey(key, base));
}

export function when(at?: string): string {
  if (!at) return "";
  const [day, time] = at.split("T");
  const [, m, d] = day.split("-");
  return `${Number(m)}月${Number(d)}日${time ? ` ${time.slice(0, 5)}` : ""}`;
}

export const apiUrl = (path: string) => `${resolveApiBase()}${path}`;

export async function upload(file: File): Promise<{ name: string; original: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(apiUrl("/api/files"), {
    method: "POST",
    body: form,
    headers: bridgeHeaders(),
    redirect: "error",
  });
  if (!res.ok) throw new Error("上传失败");
  return res.json();
}
