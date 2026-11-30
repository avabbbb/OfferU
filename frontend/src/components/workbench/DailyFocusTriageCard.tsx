"use client";

import { useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { CheckCircle2, Filter, ShieldAlert, Sparkles } from "lucide-react";

import { Button, Dialog, Pill, type Tone } from "@/components/ui";
import { careerOsApi, type DailyTriageReportView, type GroundedTailoringResultView } from "@/lib/api";

const QUADRANT_META: Record<string, { label: string; tone: Tone }> = {
  full_match: { label: "完全匹配 · 复用专业表达", tone: "green" },
  partial_match: { label: "部分匹配 · 如实降级范围", tone: "blue" },
  gap_important: { label: "重要缺口 · 追问/补强", tone: "orange" },
  gap_minor: { label: "次要要求 · 降权不硬塞", tone: "gray" },
};

/**
 * P1 + P2 Card (MASTER GOAL V2):
 * - CareerOps Zero-Token Triage with Daily Focus Attention Budget (1 / 2 / 3 jobs)
 * - 1-click 「原汤化原食精修」 running mandatory Role Intelligence -> Four-Quadrant Mapping -> Resume Quality Rubric V1
 */
export function DailyFocusTriageCard() {
  const [limit, setLimit] = useState<1 | 2 | 3>(1);
  const { data } = useSWR<DailyTriageReportView>(
    ["career-os-triage", limit],
    () => careerOsApi.triage(limit),
    { refreshInterval: 10000, revalidateOnFocus: true },
  );

  const [workflowOpen, setWorkflowOpen] = useState(false);
  const [runningJobId, setRunningJobId] = useState<number | null>(null);
  const [result, setResult] = useState<GroundedTailoringResultView | null>(null);
  const [error, setError] = useState("");

  if (!data || data.total_saved_jobs === 0) return null;

  const runGroundedWorkflow = async (jobId: number) => {
    setRunningJobId(jobId);
    setWorkflowOpen(true);
    setResult(null);
    setError("");
    try {
      const res = await careerOsApi.tailorGrounded(jobId);
      setResult(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "原汤化原食定制工作流执行失败");
    } finally {
      setRunningJobId(null);
    }
  };

  return (
    <section className="ou-sheet space-y-3 p-4" aria-label="今日精修精力分配" data-testid="daily-focus-triage-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Filter size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
          <h2 className="text-sm font-semibold text-[var(--ou-text-primary)]">今日高价值精修聚焦（零 Token 初筛）</h2>
          {data.estimated_token_savings_pct > 0 && (
            <Pill tone="green">省去约 {data.estimated_token_savings_pct}% 深度评估消耗</Pill>
          )}
        </div>
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-[var(--ou-text-secondary)]">每日精修名额：</span>
          {([1, 2, 3] as const).map((n) => (
            <Button key={n} variant={limit === n ? "primary" : "ghost"} size="sm" onClick={() => setLimit(n)}>
              {n} 个
            </Button>
          ))}
        </div>
      </div>

      <p className="text-xs text-[var(--ou-text-secondary)]">{data.summary}</p>

      <div className="grid gap-3 md:grid-cols-3">
        {data.focus_today.map((item) => (
          <div key={item.job_id} className="ou-sheet flex flex-col justify-between gap-2.5 p-3" data-testid={`triage-focus-${item.job_id}`}>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Pill tone="purple">初筛 {item.triage_score} 分</Pill>
                {item.city && <span className="text-xs text-[var(--ou-text-tertiary)]">{item.city}</span>}
              </div>
              <Link href={`/jobs/${item.job_id}`} className="block text-xs font-semibold text-[var(--ou-text-primary)] hover:underline">
                {item.label}
              </Link>
              {item.matched_signals.length > 0 && (
                <p className="text-xs text-[var(--ou-text-secondary)]">{item.matched_signals.join(" · ")}</p>
              )}
              {item.risk_flags.length > 0 && (
                <p className="text-xs text-[var(--ou-tone-orange-text)]">{item.risk_flags.join(" · ")}</p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button variant="primary" size="sm" disabled={runningJobId !== null} onClick={() => void runGroundedWorkflow(item.job_id)}>
                <Sparkles size={13} aria-hidden />
                {runningJobId === item.job_id ? "调研与定制中…" : "原汤化原食精修"}
              </Button>
            </div>
          </div>
        ))}
      </div>

      {(data.uncertain?.length ?? 0) > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ou-text-secondary)]">
          <Pill tone="orange">不确定待确认 {data.uncertain!.length} 个（未静默淘汰）</Pill>
          {data.uncertain!.slice(0, 3).map((item) => (
            <Link key={item.job_id} href={`/jobs/${item.job_id}`} className="underline hover:text-[var(--ou-text-primary)]">
              {item.label}
            </Link>
          ))}
        </div>
      )}

      <Dialog
        open={workflowOpen}
        onOpenChange={setWorkflowOpen}
        title={result ? `原汤化原食精修 · ${result.job_label}` : "正在执行 Role Intelligence + 原汤化原食工作流"}
        description="强制先做同级/+1/+2 岗位对标研究，再按四象限与真实记忆约束改写，最后过 Resume Quality Rubric V1 事实门控。"
      >
        <div className="max-h-[70vh] space-y-4 overflow-y-auto pr-1" data-testid="grounded-tailor-dialog">
          {runningJobId !== null && (
            <p className="text-xs text-[var(--ou-text-secondary)]">
              步骤 1/3：执行 Role Intelligence 岗位对标研究 → 步骤 2/3：四象限证据映射与改写 → 步骤 3/3：Rubric V1 事实与 Taste 门控…
            </p>
          )}
          {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
          {result && (
            <>
              {/* Rubric V1 Quality Gate Summary */}
              <div className="ou-sheet space-y-2 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ou-text-primary)]">
                    {result.rubric.fact_veto_triggered
                      ? <ShieldAlert size={14} aria-hidden className="text-[var(--ou-tone-red-text)]" />
                      : <CheckCircle2 size={14} aria-hidden className="text-[var(--ou-tone-green-text)]" />}
                    <span>Resume Quality Rubric V1</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Pill tone={result.rubric.passed ? "green" : "orange"}>{result.rubric.total_score_100} / 100</Pill>
                    <Pill tone="gray">样本 {result.role_intelligence.sample_count} · 置信度 {result.role_intelligence.confidence}</Pill>
                  </div>
                </div>
                {result.rubric.fact_veto_reason && (
                  <p className="text-xs text-[var(--ou-tone-red-text)]">事实一票否决：{result.rubric.fact_veto_reason}</p>
                )}
                {result.is_draft_only && result.draft_notice && (
                  <p className="text-xs text-[var(--ou-tone-orange-text)]">草稿提示：{result.draft_notice}</p>
                )}
                {(result.conflicts_detected?.length ?? 0) > 0 && (
                  <ul className="space-y-1 text-xs text-[var(--ou-tone-orange-text)]">
                    {result.conflicts_detected!.map((c, idx) => <li key={idx}>证据冲突：{c}</li>)}
                  </ul>
                )}
                <div className="grid grid-cols-2 gap-1.5 text-xs text-[var(--ou-text-secondary)]">
                  {result.rubric.dimensions.map((d) => (
                    <div key={d.dimension} className="flex items-center justify-between">
                      <span>{d.dimension} ({d.weight}%)</span>
                      <span className="font-medium text-[var(--ou-text-primary)]">{d.score_5}/5</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Four-Quadrant Evidence Mapping */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-[var(--ou-text-primary)]">四象限能力映射（原汤化原食）</h3>
                <ul className="space-y-1.5">
                  {result.quadrant_mapping.map((m, idx) => {
                    const meta = QUADRANT_META[m.quadrant] ?? { label: m.quadrant, tone: "gray" as Tone };
                    return (
                      <li key={idx} className="ou-sheet space-y-1 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-semibold text-[var(--ou-text-primary)]">{m.requirement}</span>
                          <Pill tone={meta.tone}>{meta.label}</Pill>
                        </div>
                        {m.scoped_bullet && <p className="text-[var(--ou-text-primary)]">{m.scoped_bullet}</p>}
                        {m.follow_up_question && <p className="text-[var(--ou-tone-orange-text)]">经历挖掘追问：{m.follow_up_question}</p>}
                      </li>
                    );
                  })}
                </ul>
              </div>

              {/* Tailored Bullets */}
              {result.tailored_bullets.length > 0 && (
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-[var(--ou-text-primary)]">证据约束后的精修简历要点</h3>
                  <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--ou-text-primary)]">
                    {result.tailored_bullets.map((b, i) => <li key={i}>{b}</li>)}
                  </ul>
                </div>
              )}

              {/* Socratic Evidence-Mining Asks */}
              {result.socratic_asks.length > 0 && (
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-[var(--ou-tone-orange-text)]">待补充经历追问（补充确认后可进一步提升匹配度）</h3>
                  <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--ou-text-secondary)]">
                    {result.socratic_asks.map((ask, i) => <li key={i}>{ask}</li>)}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      </Dialog>
    </section>
  );
}
