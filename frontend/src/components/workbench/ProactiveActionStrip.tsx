"use client";

import { useState } from "react";
import Link from "next/link";
import useSWR, { mutate as globalMutate } from "swr";
import { ArrowRight, CheckCheck, SlidersHorizontal, Sparkles, X } from "lucide-react";

import { Button, Pill, type Tone } from "@/components/ui";
import { agentSupportApi, careerOsApi, type ProactiveAction, type ProactiveInsightView, type ProactiveSnapshot } from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { write } from "@/lib/core";
import { AutonomyControlDialog } from "./AutonomyControlDialog";

const PRIORITY_META: Record<ProactiveAction["priority"], { label: string; tone: Tone }> = {
  urgent: { label: "优先处理", tone: "orange" },
  high: { label: "建议先做", tone: "purple" },
  normal: { label: "推进下一步", tone: "gray" },
};

/**
 * Hark+ Hybrid Proactive Action Strip:
 * Combines real-model cross-job/cross-interview strategic Insights (with grounded evidence #ids
 * and adopt/dismiss tracking) with deterministic zero-token Action Buttons, plus quick triggers
 * for manual Proactive Reasoning and the Always-on Autonomy Control Dialog.
 */
export function ProactiveActionStrip({
  variant = "cards",
  maxItems = 3,
  onRunPrompt,
  initialActions,
}: {
  variant?: "cards" | "compact";
  maxItems?: number;
  /** Provided inside AgentPanel so clicks send immediately; omitted on TodayPage to open Agent via composeToAgent. */
  onRunPrompt?: (prompt: string, jobId?: number | null) => void;
  /** Optional injected actions (tests). */
  initialActions?: ProactiveAction[];
}) {
  const { data, mutate } = useSWR<ProactiveSnapshot>(
    initialActions ? null : "agent-proactive",
    () => agentSupportApi.proactive(),
    { refreshInterval: 8000, revalidateOnFocus: true },
  );
  const [busyId, setBusyId] = useState("");
  const [thinking, setThinking] = useState(false);
  const [autonomyOpen, setAutonomyOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");

  const insights = initialActions ? [] : (data?.insights ?? []);
  const insightActionIds = new Set(insights.map((item) => `insight:${item.id}`));
  const actions = (initialActions ?? data?.actions ?? [])
    .filter((action) => !insightActionIds.has(action.id))
    .slice(0, maxItems);

  const runProactiveThink = async () => {
    setThinking(true);
    setError("");
    setFeedback("");
    try {
      const res = await careerOsApi.proactiveThink(true);
      if (res.ran_reasoning) {
        setFeedback(
          res.created_insights.length
            ? `已由 ${res.executor} 生成 ${res.created_insights.length} 条跨岗位主动洞察（去重 ${res.deduplicated_count} 条）。`
            : `已完成跨岗位分析（${res.executor}），当前无新增重复洞察。`,
        );
      } else {
        setFeedback(res.skipped_reason || "本轮未执行模型推理。");
      }
      await mutate();
      await globalMutate("agent-proactive");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "主动思考失败，请检查模型或外部 Agent 状态。");
    } finally {
      setThinking(false);
    }
  };

  const handleInsightDecision = async (insight: ProactiveInsightView, decision: "adopted" | "dismissed", runNow = false) => {
    setBusyId(`insight:${insight.id}:${decision}`);
    setError("");
    try {
      await careerOsApi.setInsightStatus(insight.id, decision);
      if (runNow) {
        if (onRunPrompt) onRunPrompt(insight.spec.recommended_prompt, insight.spec.job_id);
        else composeToAgent({ message: insight.spec.recommended_prompt, jobId: insight.spec.job_id });
      }
      await mutate();
      await globalMutate("agent-proactive");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "更新洞察状态失败");
    } finally {
      setBusyId("");
    }
  };

  const execute = async (action: ProactiveAction) => {
    setError("");
    setFeedback("");
    if (action.direct_action === "confirm_memories" && action.record_ids?.length) {
      setBusyId(action.id);
      try {
        for (const id of action.record_ids) {
          await write("save", { type: "memory", id, data: { confirmed: true } });
        }
        setFeedback(`已确认 ${action.record_ids.length} 条记忆生效，可在「最近改动」撤销。`);
        await mutate();
        await globalMutate("agent-proactive");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "确认记忆失败，请稍后重试。");
      } finally {
        setBusyId("");
      }
      return;
    }

    if (onRunPrompt) {
      onRunPrompt(action.prompt, action.job_id);
      return;
    }
    composeToAgent({ message: action.prompt, jobId: action.job_id });
  };

  if (variant === "compact") {
    if (actions.length === 0 && insights.length === 0) return null;
    return (
      <div className="w-full space-y-2 text-left" data-testid="proactive-actions-compact">
        <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ou-text-secondary)]">
          <Sparkles size={13} aria-hidden className="text-[var(--ou-color-purple)]" />
          <span>为你准备好的下一步</span>
        </div>
        <div className="space-y-2">
          {insights.slice(0, 2).map((insight) => (
            <div key={`ins-${insight.id}`} className="ou-sheet flex flex-col gap-2 p-3" data-testid={`proactive-insight-${insight.id}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-xs font-semibold text-[var(--ou-text-primary)]">{insight.title}</p>
                  <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">{insight.spec.summary}</p>
                </div>
                <Pill tone="purple">AI 洞察</Pill>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                <Button variant="ghost" size="sm" onClick={() => void handleInsightDecision(insight, "dismissed", false)}>忽略</Button>
                <Button variant="primary" size="sm" onClick={() => void handleInsightDecision(insight, "adopted", true)}>
                  <ArrowRight size={13} aria-hidden />
                  {insight.spec.recommended_action_label}
                </Button>
              </div>
            </div>
          ))}
          {actions.map((action, index) => {
            const meta = PRIORITY_META[action.priority];
            const busy = busyId === action.id;
            return (
              <div key={action.id} className="ou-sheet flex flex-col gap-2 p-3" data-testid={`proactive-action-${action.kind}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-xs font-semibold text-[var(--ou-text-primary)]">{action.title}</p>
                    <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">{action.reason}</p>
                  </div>
                  <Pill tone={meta.tone}>{meta.label}</Pill>
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button
                    variant={index === 0 && insights.length === 0 ? "primary" : "secondary"}
                    size="sm"
                    disabled={Boolean(busyId)}
                    onClick={() => void execute(action)}
                  >
                    {action.direct_action === "confirm_memories" ? <CheckCheck size={13} aria-hidden /> : <ArrowRight size={13} aria-hidden />}
                    {busy ? "处理中…" : action.button_label}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
        {feedback && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{feedback}</p>}
        {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
      </div>
    );
  }

  return (
    <section className="space-y-3" aria-label="Agent 主动建议" data-testid="proactive-actions-strip">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
          <h2 className="text-xs font-semibold text-[var(--ou-text-secondary)]">主动洞察与建议动作</h2>
        </div>
        {!initialActions && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" disabled={thinking} onClick={() => void runProactiveThink()}>
              <Sparkles size={13} aria-hidden />
              {thinking ? "主动推理中…" : "主动思考一次"}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setAutonomyOpen(true)}>
              <SlidersHorizontal size={13} aria-hidden />
              后台与自主设置
            </Button>
          </div>
        )}
      </div>

      {/* Layer 2: Real-model cross-job / cross-interview Proactive Insights */}
      {insights.length > 0 && (
        <div className="grid gap-3 md:grid-cols-3" data-testid="proactive-insights-grid">
          {insights.slice(0, 3).map((insight, index) => (
            <article key={insight.id} className="ou-sheet flex flex-col justify-between gap-3 p-4" data-testid={`proactive-insight-${insight.id}`}>
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Pill tone="purple">{insight.spec.origin === "external_agent" ? `Super Agent · ${insight.spec.executor}` : "AI 主动洞察"}</Pill>
                    <Pill tone={PRIORITY_META[insight.spec.priority].tone}>{PRIORITY_META[insight.spec.priority].label}</Pill>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`忽略洞察 ${insight.title}`}
                    disabled={Boolean(busyId)}
                    onClick={() => void handleInsightDecision(insight, "dismissed", false)}
                  >
                    <X size={13} aria-hidden />
                  </Button>
                </div>
                <p className="text-sm font-semibold text-[var(--ou-text-primary)]">{insight.title}</p>
                <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">{insight.spec.summary}</p>
                {insight.spec.evidence_ids.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {insight.spec.evidence_ids.slice(0, 3).map((ev) => (
                      <Pill key={`${ev.type}-${ev.id}`} tone="gray">#{ev.id} {ev.label}</Pill>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button
                  variant={index === 0 ? "primary" : "secondary"}
                  size="sm"
                  disabled={Boolean(busyId)}
                  onClick={() => void handleInsightDecision(insight, "adopted", true)}
                >
                  <ArrowRight size={13} aria-hidden />
                  {insight.spec.recommended_action_label}
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}

      {/* Layer 1: Deterministic zero-token Action Buttons */}
      {actions.length > 0 && (
        <div className="grid gap-3 md:grid-cols-3">
          {actions.map((action, index) => {
            const meta = PRIORITY_META[action.priority];
            const busy = busyId === action.id;
            return (
              <div key={action.id} className="ou-sheet flex flex-col justify-between gap-3 p-4" data-testid={`proactive-action-${action.kind}`}>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Pill tone={meta.tone}>{meta.label}</Pill>
                    {action.route && action.route !== "/" && (
                      <Link href={action.route} className="text-xs text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)]">
                        查看
                      </Link>
                    )}
                  </div>
                  <p className="text-sm font-semibold text-[var(--ou-text-primary)]">{action.title}</p>
                  <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">{action.reason}</p>
                </div>
                <div className="flex items-center justify-end">
                  <Button
                    variant={index === 0 && insights.length === 0 ? "primary" : "secondary"}
                    size="sm"
                    disabled={Boolean(busyId)}
                    onClick={() => void execute(action)}
                  >
                    {action.direct_action === "confirm_memories" ? <CheckCheck size={13} aria-hidden /> : <ArrowRight size={13} aria-hidden />}
                    {busy ? "处理中…" : action.button_label}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {feedback && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{feedback}</p>}
      {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
      <AutonomyControlDialog open={autonomyOpen} onOpenChange={setAutonomyOpen} />
    </section>
  );
}
