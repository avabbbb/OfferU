"use client";

import { useState } from "react";
import Link from "next/link";
import useSWR, { mutate as globalMutate } from "swr";
import { BarChart3, CheckCircle2, Circle, Layers, RefreshCw, Sparkles, Trash2 } from "lucide-react";

import { Button, Input, Pill } from "@/components/ui";
import { careerOsApi, type EvaluatedDynamicPanel } from "@/lib/api";
import { write } from "@/lib/core";

const KIND_LABELS: Record<EvaluatedDynamicPanel["spec"]["kind"], string> = {
  competency_gap: "能力差距对比",
  pipeline_funnel: "投递转化漏斗",
  interview_weakness: "面试短板聚合",
  resume_impact: "简历版本效果",
  learning_tracker: "成长补强看板",
  record_table: "实时数据视图",
};

/**
 * Hark+ Generative / Dynamic Data-Bound Panels Section:
 * Users describe any career analytics / tracking panel in natural language -> Agent generates
 * a declarative PanelSpec saved in CoreStore -> rendered live against real records and
 * automatically updated whenever jobs, interview reviews, memories, or goals change.
 */
export function DynamicPanelsSection() {
  const [selectedTags, setSelectedTags] = useState<Record<number, string>>({});
  const activeTagKey = JSON.stringify(selectedTags);
  const { data, mutate } = useSWR<{ panels: EvaluatedDynamicPanel[] }>(
    ["career-os-panels", activeTagKey],
    async () => {
      const base = await careerOsApi.panels();
      // If user picked a tag filter on a specific panel, re-evaluate that panel live!
      const taggedIds = Object.entries(selectedTags).filter(([, tag]) => Boolean(tag));
      if (!taggedIds.length) return base;
      const updated = await Promise.all(
        base.panels.map(async (panel) => {
          const tag = selectedTags[panel.id];
          if (!tag) return panel;
          const res = await careerOsApi.panels(tag, panel.id);
          return res.panels.find((p) => p.id === panel.id) ?? panel;
        }),
      );
      return { panels: updated };
    },
    { refreshInterval: 8000, revalidateOnFocus: true },
  );

  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const panels = data?.panels ?? [];

  const generatePanel = async () => {
    const clean = prompt.trim();
    if (!clean) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const res = await careerOsApi.generatePanel(clean);
      setPrompt("");
      setStatus(`已由 ${res.reasoning.executor} 生成「${res.panel.title}」，后续记录变化将自动刷新。`);
      await mutate();
      await globalMutate((key) => Array.isArray(key) && key[0] === "career-os-panels");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "生成动态面板失败");
    } finally {
      setBusy(false);
    }
  };

  const createPresetCompetencyPanel = async () => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await careerOsApi.savePanel({
        title: "我的职业能力差距",
        spec: {
          version: 1,
          kind: "competency_gap",
          subtitle: "实时对比已确认经历证据与目标岗位需求，新增复盘或记忆自动更新",
          auto_refresh: true,
          pinned: true,
        },
      });
      setStatus("已创建绑定真实数据的能力差距面板。");
      await mutate();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "创建面板失败");
    } finally {
      setBusy(false);
    }
  };

  const deletePanel = async (id: number) => {
    setError("");
    await write("delete", { type: "doc", id });
    await mutate();
  };

  const toggleLearningItem = async (item: { source: string; goal_id?: number; event_id?: number; id: string; status: string }) => {
    const next = item.status === "done" ? "todo" : "done";
    if (item.source === "event" && item.event_id) {
      await write("save", { type: "event", id: item.event_id, data: { done: next === "done" } });
    } else if (item.goal_id) {
      const rawId = item.id.split(":").slice(2).join(":");
      const bucket = item.source === "goal_milestone" ? "milestones" : "learning_tasks";
      await careerOsApi.updateGoalItem(item.goal_id, bucket, rawId, next);
    }
    await mutate();
    await globalMutate("career-os-goals");
  };

  return (
    <section className="space-y-3" aria-label="动态业务面板" data-testid="dynamic-panels-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Layers size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
          <h2 className="text-xs font-semibold text-[var(--ou-text-secondary)]">动态业务面板 · 实时绑定真实数据</h2>
        </div>
        <div className="flex items-center gap-2">
          {panels.length === 0 && (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void createPresetCompetencyPanel()}>
              <BarChart3 size={13} aria-hidden />
              创建能力差距面板
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={() => void mutate()} aria-label="刷新动态面板">
            <RefreshCw size={13} aria-hidden />
            刷新
          </Button>
        </div>
      </div>

      {/* Natural-language Generative Panel bar */}
      <div className="ou-sheet flex flex-wrap items-center gap-2 p-3">
        <Sparkles size={14} aria-hidden className="shrink-0 text-[var(--ou-color-purple)]" />
        <Input
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void generatePanel(); }}
          placeholder="用自然语言生成新面板，例如：帮我做一个最近五次面试的能力短板统计面板，之后每次复盘自动更新"
          aria-label="自然语言生成动态面板"
          className="min-w-[240px] flex-1"
        />
        <Button variant="primary" size="sm" disabled={busy || !prompt.trim()} onClick={() => void generatePanel()}>
          {busy ? "生成中…" : "生成动态面板"}
        </Button>
      </div>

      {status && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{status}</p>}
      {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}

      {panels.length > 0 && (
        <div className="grid gap-4 lg:grid-cols-2">
          {panels.map((panel) => (
            <article key={panel.id} className="ou-sheet flex flex-col justify-between gap-3 p-4" data-testid={`dynamic-panel-${panel.id}`}>
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-sm font-semibold text-[var(--ou-text-primary)]">{panel.title}</h3>
                      <Pill tone="purple">{KIND_LABELS[panel.spec.kind]}</Pill>
                      <Pill tone="green">自动更新</Pill>
                    </div>
                    <p className="text-xs text-[var(--ou-text-secondary)]">{panel.headline_insight}</p>
                  </div>
                  <Button variant="ghost" size="sm" aria-label={`删除面板 ${panel.title}`} onClick={() => void deletePanel(panel.id)}>
                    <Trash2 size={13} aria-hidden />
                  </Button>
                </div>

                {/* Interactive Tag Filter Pills */}
                {panel.available_tags.length > 0 && (panel.spec.kind === "competency_gap" || panel.spec.kind === "pipeline_funnel") && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant={!selectedTags[panel.id] ? "primary" : "ghost"}
                      size="sm"
                      onClick={() => setSelectedTags((prev) => ({ ...prev, [panel.id]: "" }))}
                    >
                      全部岗位
                    </Button>
                    {panel.available_tags.map((tag) => (
                      <Button
                        key={tag}
                        variant={selectedTags[panel.id] === tag ? "primary" : "ghost"}
                        size="sm"
                        onClick={() => setSelectedTags((prev) => ({ ...prev, [panel.id]: tag }))}
                      >
                        {tag}
                      </Button>
                    ))}
                  </div>
                )}

                {/* Panel Body Renderers (100% live CoreStore data) */}
                {panel.data.kind === "competency_gap" && (
                  <div className="space-y-2.5">
                    {panel.data.rows.map((row) => (
                      <div key={row.dimension} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-[var(--ou-text-primary)]">{row.dimension}</span>
                          <span className="text-[var(--ou-text-secondary)]">
                            证据 {row.evidence_score} / 需求 {row.demand_score}
                            {row.gap > 15 ? " · 优先补强" : ""}
                          </span>
                        </div>
                        <div className="relative h-2 w-full overflow-hidden rounded-full bg-[var(--ou-bg-control)]">
                          <div
                            className="h-full rounded-full bg-[var(--ou-text-primary)] transition-all"
                            style={{ width: `${Math.min(100, row.evidence_score)}%` }}
                          />
                          <div
                            className="absolute top-0 h-full w-0.5 bg-[var(--ou-color-orange)]"
                            style={{ left: `${Math.min(99, row.demand_score)}%` }}
                            title={`岗位要求 ${row.demand_score}`}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {panel.data.kind === "pipeline_funnel" && (
                  <div className="space-y-2">
                    {panel.data.steps.map((step) => (
                      <div key={step.status} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-[var(--ou-text-primary)]">{step.label}</span>
                          <span className="text-[var(--ou-text-secondary)]">{step.count} 个（{step.ratio}%）</span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--ou-bg-control)]">
                          <div className="h-full rounded-full bg-[var(--ou-color-purple)]" style={{ width: `${Math.min(100, step.ratio)}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {panel.data.kind === "interview_weakness" && (
                  <ul className="space-y-2">
                    {panel.data.rows.length === 0 ? (
                      <li className="text-xs text-[var(--ou-text-tertiary)]">暂无复盘记录，完成面试复盘后自动汇总。</li>
                    ) : (
                      panel.data.rows.map((row) => (
                        <li key={row.topic} className="space-y-1 border-b border-[var(--ou-line-separator)] pb-2 last:border-b-0 last:pb-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[var(--ou-text-primary)]">{row.topic}</span>
                            <Pill tone={row.mentions >= 2 ? "orange" : "gray"}>提及 {row.mentions} 次</Pill>
                          </div>
                          {row.sample_reflection && <p className="text-xs text-[var(--ou-text-secondary)]">{row.sample_reflection}</p>}
                          <div className="flex flex-wrap gap-1.5">
                            {row.evidence_docs.map((d) => (
                              <Link key={d.id} href={d.job_id ? `/jobs/${d.job_id}` : "/interviews"} className="text-xs text-[var(--ou-text-secondary)] underline">
                                #{d.id} {d.title}
                              </Link>
                            ))}
                          </div>
                        </li>
                      ))
                    )}
                  </ul>
                )}

                {panel.data.kind === "resume_impact" && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-[var(--ou-line-separator)] text-[var(--ou-text-tertiary)]">
                          <th className="py-1.5 pr-2 font-medium">简历版本</th>
                          <th className="py-1.5 pr-2 font-medium">关联岗位</th>
                          <th className="py-1.5 pr-2 font-medium">状态</th>
                          <th className="py-1.5 font-medium">匹配分</th>
                        </tr>
                      </thead>
                      <tbody>
                        {panel.data.rows.slice(0, 6).map((row) => (
                          <tr key={row.doc_id} className="border-b border-[var(--ou-line-separator)] last:border-b-0">
                            <td className="py-1.5 pr-2"><Link href={`/resume/${row.doc_id}`} className="underline">{row.title}</Link></td>
                            <td className="py-1.5 pr-2 text-[var(--ou-text-secondary)]">{row.job_label}</td>
                            <td className="py-1.5 pr-2">{row.job_status}</td>
                            <td className="py-1.5">{row.score ?? "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {panel.data.kind === "learning_tracker" && (
                  <ul className="space-y-1.5">
                    {panel.data.items.slice(0, 8).map((item) => {
                      const done = item.status === "done";
                      return (
                        <li key={item.id} className="flex items-center justify-between gap-2 text-xs">
                          <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => void toggleLearningItem(item)}>
                            {done
                              ? <CheckCircle2 size={14} aria-hidden className="shrink-0 text-[var(--ou-tone-green-text)]" />
                              : <Circle size={14} aria-hidden className="shrink-0 text-[var(--ou-text-tertiary)]" />}
                            <span className={done ? "line-through text-[var(--ou-text-tertiary)]" : "text-[var(--ou-text-primary)]"}>{item.title}</span>
                          </button>
                          <span className="shrink-0 text-[var(--ou-text-tertiary)]">{item.detail}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {panel.data.kind === "record_table" && (() => {
                  const tableData = panel.data;
                  return (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-[var(--ou-line-separator)] text-[var(--ou-text-tertiary)]">
                            {tableData.columns.map((col) => <th key={col} className="py-1.5 pr-2 font-medium">{col}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          {tableData.rows.map((row, idx) => (
                            <tr key={String(row.id ?? idx)} className="border-b border-[var(--ou-line-separator)] last:border-b-0">
                              {tableData.columns.map((col) => <td key={col} className="py-1.5 pr-2 text-[var(--ou-text-secondary)]">{String(row[col] ?? "—")}</td>)}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                })()}
              </div>

              <footer className="flex items-center justify-between border-t border-[var(--ou-line-separator)] pt-2 text-xs text-[var(--ou-text-tertiary)]">
                <span>数据源：{panel.source_counts.jobs} 岗位 · {panel.source_counts.memories} 记忆 · {panel.source_counts.reviews} 复盘</span>
                <span>实时计算</span>
              </footer>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
