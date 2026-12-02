"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import useSWR, { mutate as globalMutate } from "swr";
import {
  ArrowRight,
  Calendar,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";

import { Button, Pill, type Tone } from "@/components/ui";
import {
  agentSupportApi,
  careerOsApi,
  type DailyTriageReportView,
  type ProactiveAction,
  type ProactiveInsightView,
  type ProactiveSnapshot,
} from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { refreshAll, write, type Overview } from "@/lib/core";
import { ActionHandoffCard, type HandoffExecutionState } from "./ActionHandoffCard";
import { AutonomyControlDialog } from "./AutonomyControlDialog";

interface UnifiedHomeAction {
  id: string;
  verb: string;
  tone: Tone;
  title: string;
  reason: string;
  primaryLabel: string;
  secondaryHref?: string;
  secondaryLabel?: string;
  secondaryExternalUrl?: string;
  kind: "confirm_memories" | "tailor_job" | "interview_prep" | "insight" | "agent_task";
  jobId?: number | null;
  recordIds?: number[];
  prompt?: string;
  insight?: ProactiveInsightView;
}

const PRIORITY_TONE: Record<ProactiveAction["priority"], { verb: string; tone: Tone }> = {
  urgent: { verb: "优先", tone: "orange" },
  high: { verb: "建议", tone: "gray" },
  normal: { verb: "推进", tone: "gray" },
};

/**
 * Hark-style Unified Action-first Deck (Home Zone 2):
 * Merges upcoming interview prep, pending career memory confirmation, top daily focus job,
 * and cross-job AI insights into ONE deduplicated, collapsible stack of 1-3 concrete actions.
 * Enforces HIG: at most ONE ink-black primary button on the #1 highest-priority action,
 * and executes directly in place with ActionHandoffCard (never just dumping users on another page).
 */
function formatFriendlyWhen(raw?: string | null): string {
  if (!raw) return "即将开始";
  const match = String(raw).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2})/);
  if (!match) return String(raw).replace("T", " ").slice(0, 16);
  const [, , mm, dd, hm] = match;
  return `${Number(mm)}月${Number(dd)}日 ${hm}`;
}

export function HomeActionDeck({ overview }: { overview: Overview }) {
  const router = useRouter();
  const { data: proactive, mutate: mutateProactive } = useSWR<ProactiveSnapshot>(
    "agent-proactive",
    () => agentSupportApi.proactive(),
    { refreshInterval: 8000, revalidateOnFocus: true },
  );
  const { data: triage, mutate: mutateTriage } = useSWR<DailyTriageReportView>(
    ["career-os-triage", 1],
    () => careerOsApi.triage(1),
    { refreshInterval: 10000, revalidateOnFocus: true },
  );

  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [autonomyOpen, setAutonomyOpen] = useState(false);
  const [handoff, setHandoff] = useState<HandoffExecutionState | null>(null);
  const [lastAction, setLastAction] = useState<UnifiedHomeAction | null>(null);
  const [undoMemoryIds, setUndoMemoryIds] = useState<number[]>([]);

  // Build ONE deduplicated priority queue (no duplicate interview cards or competing sections)
  const queue: UnifiedHomeAction[] = [];
  const coveredJobIds = new Set<number>();

  // 1) Immediate upcoming interview / test events (overdue + today + next 7 days)
  const urgentEvents = [
    ...overview.todos.overdue,
    ...overview.todos.today,
    ...overview.todos.week,
  ].filter((ev) => !ev.done && (ev.kind === "interview" || ev.kind === "test"));

  if (urgentEvents.length > 0) {
    const ev = urgentEvents[0];
    if (ev.job_id) coveredJobIds.add(ev.job_id);
    const when = formatFriendlyWhen(ev.at);
    queue.push({
      id: `event:${ev.id}`,
      verb: ev.kind === "interview" ? "面试" : "笔试",
      tone: "orange",
      title: `准备「${ev.title}」`,
      reason: `${when} 开始，岗位描述、简历要点与历史复盘已就绪，可直接开始针对性演练。`,
      primaryLabel: ev.kind === "interview" ? "准备这场面试" : "整理笔试重点",
      secondaryExternalUrl: ev.url && /^https?:\/\//i.test(ev.url) ? ev.url : undefined,
      secondaryHref: ev.job_id ? `/jobs/${ev.job_id}` : "/interview",
      secondaryLabel: ev.url ? "打开会议/测评" : "查看详情",
      kind: "interview_prep",
      jobId: ev.job_id ?? null,
      prompt: `请基于我的真实经历和目标岗位要求，为「${ev.title}」整理一份高命中面试准备清单，并先问我 1 个最可能被深挖的问题。`,
    });
  }

  // 2) Cross-job AI insights (highest priority first)
  for (const ins of (proactive?.insights ?? []).slice(0, 2)) {
    if (ins.spec.job_id) coveredJobIds.add(ins.spec.job_id);
    queue.push({
      id: `insight:${ins.id}`,
      verb: "洞察",
      tone: "gray",
      title: ins.title,
      reason: ins.spec.summary,
      primaryLabel: ins.spec.recommended_action_label || "立即执行",
      secondaryHref: ins.spec.job_id ? `/jobs/${ins.spec.job_id}` : undefined,
      secondaryLabel: ins.spec.job_id ? "查看岗位" : undefined,
      kind: "insight",
      jobId: ins.spec.job_id ?? null,
      prompt: ins.spec.recommended_prompt,
      insight: ins,
    });
  }

  // 3) Deterministic proactive actions (memory confirmation, resume, etc.), deduplicated
  const insightActionIds = new Set((proactive?.insights ?? []).map((x) => `insight:${x.id}`));
  for (const act of proactive?.actions ?? []) {
    if (insightActionIds.has(act.id)) continue;
    if (act.job_id && coveredJobIds.has(act.job_id) && act.kind === "upcoming_interview") continue;
    if (act.kind === "upcoming_interview" && urgentEvents.length > 0) continue;
    const meta = PRIORITY_TONE[act.priority];
    queue.push({
      id: act.id,
      verb: act.direct_action === "confirm_memories" ? "待确认" : meta.verb,
      tone: act.direct_action === "confirm_memories" ? "yellow" : meta.tone,
      title: act.title,
      reason: act.reason,
      primaryLabel: act.button_label,
      secondaryHref: act.job_id ? `/jobs/${act.job_id}` : undefined,
      secondaryLabel: act.job_id ? "查看岗位" : undefined,
      kind: act.direct_action === "confirm_memories" ? "confirm_memories" : "agent_task",
      jobId: act.job_id ?? null,
      recordIds: act.record_ids,
      prompt: act.prompt,
    });
  }

  // 4) Top daily focus saved job -> 1-click grounded tailoring right in place
  const topFocus = triage?.focus_today?.[0];
  if (topFocus && !coveredJobIds.has(topFocus.job_id)) {
    queue.push({
      id: `triage:${topFocus.job_id}`,
      verb: "精修",
      tone: "gray",
      title: `为「${topFocus.label}」定制简历`,
      reason: topFocus.matched_signals.length
        ? `初筛高匹配（${topFocus.triage_score} 分）：${topFocus.matched_signals.slice(0, 2).join(" · ")}。`
        : `从待投岗位中挑出的今日优先机会（初筛 ${topFocus.triage_score} 分），自动先做同级岗位对标再改写。`,
      primaryLabel: "一键对标并定制",
      secondaryHref: `/jobs/${topFocus.job_id}`,
      secondaryLabel: "查看岗位",
      kind: "tailor_job",
      jobId: topFocus.job_id,
    });
  }

  const activeQueue = queue.filter((item) => !dismissedIds[item.id]);
  const visibleQueue = expanded ? activeQueue : activeQueue.slice(0, 3);

  const runProactiveThink = async () => {
    setThinking(true);
    const startedAt = Date.now();
    setHandoff({
      id: `think-${startedAt}`,
      title: "正在汇总你的近期求职进展与机会",
      subtitle: "结合你的岗位、简历和面试复盘找出最值得先做的事",
      phase: "running",
      steps: [
        { id: "s1", label: "读取岗位进度、职业档案与近期复盘", status: "done" },
        { id: "s2", label: "交叉分析高价值机会与薄弱环节", status: "running" },
      ],
      startedAt,
    });
    try {
      const res = await careerOsApi.proactiveThink(true);
      await mutateProactive();
      setHandoff({
        id: `think-${startedAt}`,
        title: "已为你更新今日行动建议",
        phase: "completed",
        steps: [
          { id: "s1", label: "读取岗位进度、职业档案与近期复盘", status: "done" },
          { id: "s2", label: "交叉分析高价值机会与薄弱环节", status: "done" },
        ],
        summary: res.ran_reasoning
          ? (res.created_insights.length
            ? `新发现 ${res.created_insights.length} 条可执行建议，已按优先级排入下方卡片。`
            : "当前已有建议均为最新，没有重复提醒。")
          : (res.skipped_reason || "当前未配置推理模型，已为你展示基于本地记录的实时优先行动。"),
        startedAt,
        finishedAt: Date.now(),
      });
    } catch (cause) {
      setHandoff({
        id: `think-${startedAt}`,
        title: "暂时未能完成深度梳理",
        phase: "error",
        steps: [
          { id: "s1", label: "读取本地求职记录", status: "done" },
          { id: "s2", label: "连接助手模型", status: "error", detail: "请检查模型或连接设置" },
        ],
        errorMessage: cause instanceof Error ? cause.message : "请先在「设置 › 数据连接」配置模型或连接本机助手。",
        startedAt,
        finishedAt: Date.now(),
      });
    } finally {
      setThinking(false);
    }
  };

  const executeAction = async (action: UnifiedHomeAction) => {
    setLastAction(action);
    const startedAt = Date.now();

    if (action.kind === "confirm_memories" && action.recordIds?.length) {
      setHandoff({
        id: action.id,
        title: `正在确认 ${action.recordIds.length} 条经历进入你的职业档案`,
        phase: "running",
        steps: [
          { id: "m1", label: "校验待确认经历条目", status: "done" },
          { id: "m2", label: "写入长期职业档案（支持随时撤销）", status: "running" },
        ],
        startedAt,
      });
      try {
        for (const id of action.recordIds) {
          await write("save", { type: "memory", id, data: { confirmed: true } });
        }
        setUndoMemoryIds(action.recordIds);
        await mutateProactive();
        void refreshAll();
        setHandoff({
          id: action.id,
          title: `已确认 ${action.recordIds.length} 条职业经历生效`,
          phase: "completed",
          steps: [
            { id: "m1", label: "校验待确认经历条目", status: "done" },
            { id: "m2", label: "已写入你的正式职业档案", status: "done", detail: "后续简历定制与模拟面试将自动引用" },
          ],
          summary: "这些真实经历现在已可用于定制简历和面试准备，如不需要可一键撤销。",
          resultHref: "/profile",
          resultLabel: "查看档案",
          startedAt,
          finishedAt: Date.now(),
        });
      } catch (cause) {
        setHandoff({
          id: action.id,
          title: "确认经历失败",
          phase: "error",
          steps: [{ id: "m1", label: "写入职业档案", status: "error" }],
          errorMessage: cause instanceof Error ? cause.message : "保存失败，请重试",
          startedAt,
          finishedAt: Date.now(),
        });
      }
      return;
    }

    if (action.kind === "tailor_job" && action.jobId) {
      setHandoff({
        id: action.id,
        title: `正在为「${action.title.replace(/^为「|」定制简历$/g, "")}」调研对标并定制简历`,
        subtitle: "先对标同类岗位要求，再严格按你的真实经历改写并做事实核验",
        phase: "running",
        steps: [
          { id: "t1", label: "分析目标岗位要求与同级 / 高阶岗位参考", status: "running" },
          { id: "t2", label: "按你的已确认经历做匹配映射（绝不编造）", status: "pending" },
          { id: "t3", label: "生成定制简历草稿并完成事实核验", status: "pending" },
        ],
        startedAt,
      });
      try {
        const res = await careerOsApi.tailorGrounded(action.jobId);
        await mutateTriage();
        void refreshAll();
        const evidence: string[] = [
          `已参考 ${res.role_intelligence.sample_count} 份岗位样本完成能力对标`,
          res.rubric.fact_veto_triggered
            ? `发现未证实内容，已自动拦截：${res.rubric.fact_veto_reason}`
            : `事实核验通过（匹配评估 ${res.rubric.total_score_100} / 100）`,
        ];
        if (res.socratic_asks.length > 0) {
          evidence.push(`有 ${res.socratic_asks.length} 个关键经历缺口可在简历编辑器中补充`);
        }
        setHandoff({
          id: action.id,
          title: `已完成「${res.job_label}」的岗位对标与简历定制`,
          phase: "completed",
          steps: [
            { id: "t1", label: "完成同类与高阶岗位能力对标", status: "done", detail: `参考 ${res.role_intelligence.sample_count} 份样本` },
            { id: "t2", label: "完成真实经历证据映射", status: "done", detail: `${res.tailored_bullets.length} 条定制要点` },
            { id: "t3", label: "写入正式简历文档并通过事实核验", status: "done" },
          ],
          summary: res.is_draft_only && res.draft_notice
            ? res.draft_notice
            : `已为你生成面向「${res.job_label}」的定制简历版本，可直接打开编辑器审阅、补充追问并导出 PDF。`,
          evidence,
          resultHref: res.resume_doc_id ? `/resume/${res.resume_doc_id}` : `/jobs/${action.jobId}`,
          resultLabel: res.resume_doc_id ? "打开定制简历" : "查看岗位",
          startedAt,
          finishedAt: Date.now(),
        });
      } catch (cause) {
        setHandoff({
          id: action.id,
          title: "定制简历未能完成",
          phase: "error",
          steps: [
            { id: "t1", label: "执行岗位对标与改写", status: "error" },
          ],
          errorMessage: cause instanceof Error ? cause.message : "请先配置可用模型或连接本机助手后重试。",
          startedAt,
          finishedAt: Date.now(),
        });
      }
      return;
    }

    if (action.kind === "insight" && action.insight) {
      try {
        await careerOsApi.setInsightStatus(action.insight.id, "adopted");
        await mutateProactive();
      } catch {
        // non-blocking
      }
    }

    if (action.prompt) {
      composeToAgent({ message: action.prompt, jobId: action.jobId ?? null });
      router.push(action.jobId ? `/chat?job=${action.jobId}` : "/chat");
    }
  };

  const handleUndoHandoff = async () => {
    if (handoff?.id && undoMemoryIds.length > 0 && lastAction?.kind === "confirm_memories") {
      for (const id of undoMemoryIds) {
        await write("save", { type: "memory", id, data: { confirmed: false } });
      }
      setUndoMemoryIds([]);
      setHandoff((prev) => (prev ? { ...prev, undoDone: true, summary: "已撤销刚才的经历确认。" } : null));
      await mutateProactive();
      void refreshAll();
    }
  };

  const dismissAction = async (action: UnifiedHomeAction) => {
    setDismissedIds((prev) => ({ ...prev, [action.id]: true }));
    if (action.kind === "insight" && action.insight) {
      try {
        await careerOsApi.setInsightStatus(action.insight.id, "dismissed");
        await mutateProactive();
      } catch {
        // ignore
      }
    }
  };

  return (
    <section className="space-y-3" aria-label="现在最值得做的事" data-testid="home-action-deck">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
          <h2 className="text-xs font-semibold text-[var(--ou-text-secondary)]">现在最值得做的事</h2>
          {activeQueue.length > 0 && (
            <span className="text-xs text-[var(--ou-text-tertiary)]">
              已按优先级筛选出 {Math.min(3, activeQueue.length)} 项
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {activeQueue.length > 3 && (
            <Button variant="ghost" size="sm" onClick={() => setExpanded((v) => !v)}>
              {expanded ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
              {expanded ? "折叠卡片" : `显示全部 ${activeQueue.length} 项`}
            </Button>
          )}
          <Button variant="ghost" size="sm" disabled={thinking} onClick={() => void runProactiveThink()}>
            <Sparkles size={13} aria-hidden />
            {thinking ? "梳理中…" : "重新梳理"}
          </Button>
          <Button variant="ghost" size="sm" aria-label="后台节奏与自主设置" onClick={() => setAutonomyOpen(true)}>
            <SlidersHorizontal size={13} aria-hidden />
          </Button>
        </div>
      </div>

      {/* Live Visual Handoff Card when user triggers an Action Button */}
      {handoff && (
        <ActionHandoffCard
          state={handoff}
          onUndo={undoMemoryIds.length > 0 && lastAction?.kind === "confirm_memories" ? handleUndoHandoff : undefined}
          onRetry={lastAction ? () => executeAction(lastAction) : undefined}
          onDismiss={() => setHandoff(null)}
        />
      )}

      {visibleQueue.length === 0 ? (
        <div className="ou-sheet flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-[var(--ou-text-primary)]">{overview.next_step.title}</p>
            <p className="text-xs text-[var(--ou-text-secondary)]">{overview.next_step.why}</p>
          </div>
          <Link
            href={overview.next_step.link}
            className="ou-button ou-button-primary ou-button-sm no-underline"
          >
            <span>开始处理</span>
            <ArrowRight size={13} aria-hidden />
          </Link>
        </div>
      ) : (
        <div
          className={
            visibleQueue.length === 1
              ? "grid grid-cols-1 gap-3"
              : visibleQueue.length === 2
                ? "grid grid-cols-1 gap-3 xl:grid-cols-2"
                : "grid grid-cols-1 gap-3 xl:grid-cols-3"
          }
          data-testid="home-action-cards"
        >
          {visibleQueue.map((action, index) => (
            <article
              key={action.id}
              className="group ou-sheet ou-spiral-card flex flex-col justify-between gap-4 p-5"
              data-testid={`home-action-card-${index}`}
            >
              <div className="ou-spiral-rings" aria-hidden>
                <span className="ou-spiral-ring" />
                <span className="ou-spiral-ring" />
                <span className="ou-spiral-ring" />
              </div>
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <Pill tone={action.tone}>{action.verb}</Pill>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`暂不处理 ${action.title}`}
                    onClick={() => void dismissAction(action)}
                    className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <X size={13} aria-hidden />
                  </Button>
                </div>
                <div className="flex items-start gap-2.5">
                  <span className="ou-check-circle" data-tone={action.tone} aria-hidden />
                  <p className="text-sm font-bold leading-snug tracking-[var(--ou-tracking-tight)] text-[var(--ou-text-primary)]">{action.title}</p>
                </div>
                <p className="pl-7 text-xs leading-relaxed text-[var(--ou-text-secondary)]">{action.reason}</p>
              </div>

              <div className="ou-nb-card-foot flex flex-wrap items-center justify-between gap-2">
                {action.secondaryExternalUrl ? (
                  <a
                    href={action.secondaryExternalUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)]"
                  >
                    <Calendar size={12} aria-hidden />
                    <span>{action.secondaryLabel || "打开链接"}</span>
                    <ExternalLink size={11} aria-hidden />
                  </a>
                ) : action.secondaryHref ? (
                  <Link
                    href={action.secondaryHref}
                    className="text-xs text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)] hover:underline"
                  >
                    {action.secondaryLabel || "查看详情"}
                  </Link>
                ) : (
                  <span />
                )}

                {/* HIG rule: ONLY the #1 top action gets the ink-black primary pill; #2/#3 use calm secondary pills */}
                <Button
                  variant={index === 0 ? "primary" : "secondary"}
                  size="sm"
                  disabled={handoff?.phase === "running"}
                  onClick={() => void executeAction(action)}
                  data-testid={`home-action-cta-${index}`}
                >
                  {action.kind === "confirm_memories" ? <CheckCheck size={13} aria-hidden /> : <ArrowRight size={13} aria-hidden />}
                  {action.primaryLabel}
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}

      <AutonomyControlDialog open={autonomyOpen} onOpenChange={setAutonomyOpen} />
    </section>
  );
}
