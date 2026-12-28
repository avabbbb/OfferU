"use client";

// 今天页「今天就做这三件」的数据：即将到来的面试 / 笔试、Agent 的洞察、主动建议、今日优先岗位，去重后按优先级排。
// 待确认的经历不在这里（那是「等你决定」），这里只放你可以动手去做的事。
import { useState } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";

import type { Tone } from "@/components/ui";
import type { HandoffExecutionState } from "@/components/workbench/ActionHandoffCard";
import {
  agentSupportApi,
  careerOsApi,
  type DailyTriageReportView,
  type ProactiveAction,
  type ProactiveInsightView,
  type ProactiveSnapshot,
} from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { beginAgentWork } from "@/lib/agentStatus";
import { refreshAll, type Overview } from "@/lib/core";

export interface TodayAction {
  id: string;
  /** 小标签：面试 / 笔试 / 简历 / 建议 */
  tag: string;
  tone: Tone;
  title: string;
  reason: string;
  primaryLabel: string;
  href?: string;
  externalUrl?: string;
  kind: "tailor_job" | "interview_prep" | "insight" | "agent_task";
  jobId?: number | null;
  prompt?: string;
  insight?: ProactiveInsightView;
}

const PRIORITY_TAG: Record<ProactiveAction["priority"], { tag: string; tone: Tone }> = {
  urgent: { tag: "要紧", tone: "orange" },
  high: { tag: "建议", tone: "gray" },
  normal: { tag: "推进", tone: "gray" },
};

function friendlyWhen(raw?: string | null): string {
  const match = String(raw || "").match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2})/);
  if (!match) return String(raw || "").replace("T", " ").slice(0, 16);
  return `${Number(match[2])}月${Number(match[3])}日 ${match[4]}`;
}

function normalizeActionFamily(action: TodayAction): string {
  if (action.kind === "tailor_job" || /^tailor[_:]/i.test(action.id) || /定制简历|专属简历|tailor/i.test(action.title)) {
    return "tailor_resume";
  }
  if (action.kind === "interview_prep" || /^upcoming_interview:/i.test(action.id) || /^准备「.*」/.test(action.title)) {
    return "interview_prep";
  }
  if (/^interview_review:/i.test(action.id) || /复盘.*面试/.test(action.title)) {
    return "interview_review";
  }
  if (/^stale_application:/i.test(action.id) || /跟进.*投递/.test(action.title)) {
    return "followup";
  }
  return action.title.trim().replace(/\s+/g, "").toLowerCase();
}

function actionPriorityRank(action: TodayAction): number {
  if (action.kind === "interview_prep" || action.tag === "要紧") return 4;
  if (action.kind === "insight") return 3;
  if (action.kind === "tailor_job") return 2;
  if (action.tag === "建议") return 1;
  return 0;
}

/** 按 (job_id, normalized_action_family) 去重，避免同一个岗位出现两条“定制简历”等重复待办，优先保留高优/信息更丰富的条目。 */
function dedupeTodayQueue(items: TodayAction[]): TodayAction[] {
  const result: TodayAction[] = [];
  const indexByKey = new Map<string, number>();
  for (const item of items) {
    if (item.jobId === null || item.jobId === undefined) {
      result.push(item);
      continue;
    }
    const key = `${item.jobId}::${normalizeActionFamily(item)}`;
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, result.length);
      result.push(item);
      continue;
    }
    const existing = result[existingIndex];
    const nextRank = actionPriorityRank(item);
    const prevRank = actionPriorityRank(existing);
    if (nextRank > prevRank || (nextRank === prevRank && item.reason.length > existing.reason.length)) {
      result[existingIndex] = item;
    }
  }
  return result;
}

export function buildTodayQueue(overview: Overview, proactive?: ProactiveSnapshot, triage?: DailyTriageReportView): TodayAction[] {
  const queue: TodayAction[] = [];
  const covered = new Set<number>();
  const urgent = [...overview.todos.overdue, ...overview.todos.today, ...overview.todos.week]
    .filter((ev) => !ev.done && (ev.kind === "interview" || ev.kind === "test"));
  if (urgent.length) {
    const ev = urgent[0];
    if (ev.job_id) covered.add(ev.job_id);
    queue.push({
      id: `event:${ev.id}`,
      tag: ev.kind === "interview" ? "面试" : "笔试",
      tone: "pink",
      title: `准备「${ev.title}」`,
      reason: `${friendlyWhen(ev.at)} 开始`,
      primaryLabel: ev.kind === "interview" ? "准备这场面试" : "整理笔试重点",
      externalUrl: ev.url && /^https?:\/\//i.test(ev.url) ? ev.url : undefined,
      href: ev.job_id ? `/jobs/${ev.job_id}` : "/interview",
      kind: "interview_prep",
      jobId: ev.job_id ?? null,
      prompt: `请基于我的真实经历和目标岗位要求，为「${ev.title}」整理一份高命中面试准备清单，并先问我 1 个最可能被深挖的问题。`,
    });
  }
  for (const ins of (proactive?.insights ?? []).slice(0, 2)) {
    if (ins.spec.job_id) covered.add(ins.spec.job_id);
    queue.push({
      id: `insight:${ins.id}`,
      tag: "建议",
      tone: "gray",
      title: ins.title,
      reason: ins.spec.summary,
      primaryLabel: ins.spec.recommended_action_label || "去做",
      href: ins.spec.job_id ? `/jobs/${ins.spec.job_id}` : undefined,
      kind: "insight",
      jobId: ins.spec.job_id ?? null,
      prompt: ins.spec.recommended_prompt,
      insight: ins,
    });
  }
  const insightIds = new Set((proactive?.insights ?? []).map((x) => `insight:${x.id}`));
  for (const act of proactive?.actions ?? []) {
    if (insightIds.has(act.id) || act.direct_action === "confirm_memories") continue;
    if (act.kind === "upcoming_interview" && (urgent.length > 0 || (act.job_id && covered.has(act.job_id)))) continue;
    queue.push({
      id: act.id,
      ...PRIORITY_TAG[act.priority],
      title: act.title,
      reason: act.reason,
      primaryLabel: act.button_label,
      href: act.job_id ? `/jobs/${act.job_id}` : undefined,
      kind: "agent_task",
      jobId: act.job_id ?? null,
      prompt: act.prompt,
    });
  }
  const top = triage?.focus_today?.[0];
  if (top && !covered.has(top.job_id)) {
    queue.push({
      id: `triage:${top.job_id}`,
      tag: "简历",
      tone: "green",
      title: `为「${top.label}」定制简历`,
      reason: top.matched_signals.length
        ? `匹配 ${top.triage_score} · ${top.matched_signals.slice(0, 2).join("、")}`
        : `待投岗位里今天最值得先投的一个（匹配 ${top.triage_score}）`,
      primaryLabel: "让 Agent 定制",
      href: `/jobs/${top.job_id}`,
      kind: "tailor_job",
      jobId: top.job_id,
    });
  }
  return dedupeTodayQueue(queue);
}

export function useTodayActions(overview: Overview) {
  const { data: proactive, mutate: mutateProactive } = useSWR<ProactiveSnapshot>("agent-proactive", () => agentSupportApi.proactive(), {
    refreshInterval: 8000,
  });
  const { data: triage, mutate: mutateTriage } = useSWR<DailyTriageReportView>(["career-os-triage", 1], () => careerOsApi.triage(1), {
    refreshInterval: 10000,
  });
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});
  const [handoff, setHandoff] = useState<HandoffExecutionState | null>(null);
  const [doneIds, setDoneIds] = useState<Record<string, boolean>>({});
  const [thinking, setThinking] = useState(false);

  const queue = buildTodayQueue(overview, proactive, triage).filter((item) => !dismissed[item.id]);

  const rethink = async () => {
    setThinking(true);
    const end = beginAgentWork("today-rethink", "正在重新梳理今天的事");
    try {
      await careerOsApi.proactiveThink(true);
      await mutateProactive();
    } finally {
      end();
      setThinking(false);
    }
  };

  const run = async (action: TodayAction) => {
    if (action.kind === "tailor_job" && action.jobId) {
      const startedAt = Date.now();
      const name = action.title.replace(/^为「|」定制简历$/g, "");
      const end = beginAgentWork(action.id, `正在为「${name}」定制简历`);
      setHandoff({ id: action.id, title: `正在为「${name}」定制简历`, phase: "running", steps: [{ id: "t", label: "对照岗位要求，只用你确认过的经历改写", status: "running" }], startedAt });
      try {
        const res = await careerOsApi.tailorGrounded(action.jobId);
        await mutateTriage();
        void refreshAll();
        setDoneIds((prev) => ({ ...prev, [action.id]: true }));
        setHandoff({
          id: action.id,
          title: `「${res.job_label}」的定制简历好了`,
          phase: "completed",
          steps: [{ id: "t", label: "对照岗位要求，只用你确认过的经历改写", status: "done", detail: `${res.tailored_bullets.length} 条要点` }],
          summary: res.is_draft_only && res.draft_notice ? res.draft_notice : undefined,
          evidence: res.rubric.fact_veto_triggered ? [`拦下了没有依据的内容：${res.rubric.fact_veto_reason}`] : undefined,
          resultHref: res.resume_doc_id ? `/resume/${res.resume_doc_id}` : `/jobs/${action.jobId}`,
          resultLabel: res.resume_doc_id ? "打开简历" : "查看岗位",
          startedAt,
          finishedAt: Date.now(),
        });
      } catch (cause) {
        setHandoff({
          id: action.id,
          title: "定制简历没做完",
          phase: "error",
          steps: [{ id: "t", label: "对照岗位要求改写", status: "error" }],
          errorMessage: cause instanceof Error ? cause.message : "先在设置里配好模型，或连上本机 Agent 再试。",
          startedAt,
          finishedAt: Date.now(),
        });
      } finally {
        end();
      }
      return;
    }
    if (action.kind === "insight" && action.insight) {
      await careerOsApi.setInsightStatus(action.insight.id, "adopted").then(() => mutateProactive(), () => undefined);
    }
    if (action.prompt) {
      composeToAgent({ message: action.prompt, jobId: action.jobId ?? null });
    }
  };

  const dismiss = async (action: TodayAction) => {
    setDismissed((prev) => ({ ...prev, [action.id]: true }));
    if (action.kind === "insight" && action.insight) {
      await careerOsApi.setInsightStatus(action.insight.id, "dismissed").then(() => mutateProactive(), () => undefined);
    }
  };

  return { queue, run, dismiss, handoff, clearHandoff: () => setHandoff(null), doneIds, rethink, thinking };
}
