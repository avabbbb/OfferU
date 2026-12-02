"use client";

import { useState } from "react";
import Link from "next/link";
import useSWR, { mutate as globalMutate } from "swr";
import {
  ArrowUp,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  History,
  Layers,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";

import { Button, Input, Menu, Pill, Popover } from "@/components/ui";
import { careerOsApi, type EvaluatedDynamicPanel } from "@/lib/api";
import { write } from "@/lib/core";

const KIND_LABELS: Record<EvaluatedDynamicPanel["spec"]["kind"], string> = {
  competency_gap: "能力差距",
  pipeline_funnel: "投递漏斗",
  interview_weakness: "面试短板",
  resume_impact: "简历效果",
  learning_tracker: "成长补强",
  record_table: "数据视图",
};

const PRESET_PANELS: Array<{
  title: string;
  label: string;
  kind: EvaluatedDynamicPanel["spec"]["kind"];
  subtitle: string;
}> = [
  { title: "我的职业能力差距", label: "能力差距对比", kind: "competency_gap", subtitle: "对照经历证据与目标岗位要求，随记录自动刷新" },
  { title: "投递转化漏斗", label: "投递转化漏斗", kind: "pipeline_funnel", subtitle: "实时统计各阶段转化率与跟进进展" },
  { title: "近期面试短板汇总", label: "面试短板聚合", kind: "interview_weakness", subtitle: "自动聚合近期面试复盘中的高频失分点" },
  { title: "成长与补强进度", label: "成长补强看板", kind: "learning_tracker", subtitle: "跟踪职业目标里程碑与近期学习任务" },
];

/**
 * Hark+ Generative Panels 2.0:
 * Declarative data-bound panels (zero arbitrary JS) with:
 * - Inline Hark-style Reply bar (ask grounded questions OR redesign panel in natural language)
 * - Version snapshots & 1-click restore
 * - Persistent layout controls (pin to Home, compact/wide size, reorder)
 * - Automatic live refresh whenever underlying jobs, interviews, memories, or goals change.
 */
export function DynamicPanelsSection({ homeMode = false }: { homeMode?: boolean }) {
  const [selectedTags, setSelectedTags] = useState<Record<number, string>>({});
  const activeTagKey = JSON.stringify(selectedTags);
  const { data, mutate } = useSWR<{ panels: EvaluatedDynamicPanel[] }>(
    ["career-os-panels", activeTagKey],
    async () => {
      const base = await careerOsApi.panels();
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
  const [composerOpen, setComposerOpen] = useState(!homeMode);
  const [showUnpinned, setShowUnpinned] = useState(false);
  const [replyDrafts, setReplyDrafts] = useState<Record<number, string>>({});
  const [replyBusyId, setReplyBusyId] = useState<number | null>(null);
  const [replyOpenHistory, setReplyOpenHistory] = useState<Record<number, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const allPanels = data?.panels ?? [];
  const pinnedPanels = allPanels.filter((p) => p.spec.pinned !== false);
  const unpinnedPanels = allPanels.filter((p) => p.spec.pinned === false);
  const visiblePanels = homeMode
    ? (showUnpinned ? allPanels : (pinnedPanels.length ? pinnedPanels : allPanels.slice(0, 2)))
    : allPanels;

  const refreshPanels = async () => {
    await mutate();
    await globalMutate((key) => Array.isArray(key) && key[0] === "career-os-panels");
  };

  const generatePanel = async () => {
    const clean = prompt.trim();
    if (!clean) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const res = await careerOsApi.generatePanel(clean);
      setPrompt("");
      if (homeMode) setComposerOpen(false);
      setStatus(`已生成「${res.panel.title}」，数据变化时会自动更新。`);
      await refreshPanels();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "生成面板失败");
    } finally {
      setBusy(false);
    }
  };

  const createPresetPanel = async (preset: (typeof PRESET_PANELS)[number]) => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await careerOsApi.savePanel({
        title: preset.title,
        spec: {
          version: 1,
          kind: preset.kind,
          subtitle: preset.subtitle,
          auto_refresh: true,
          pinned: true,
        },
      });
      if (homeMode) setComposerOpen(false);
      setStatus(`已添加「${preset.title}」并固定到首页。`);
      await refreshPanels();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "创建面板失败");
    } finally {
      setBusy(false);
    }
  };

  const sendPanelReply = async (panelId: number, overrideText?: string) => {
    const text = (overrideText ?? replyDrafts[panelId] ?? "").trim();
    if (!text) return;
    setReplyBusyId(panelId);
    setError("");
    setStatus("");
    try {
      await careerOsApi.replyPanel(panelId, text);
      setReplyDrafts((prev) => ({ ...prev, [panelId]: "" }));
      setReplyOpenHistory((prev) => ({ ...prev, [panelId]: true }));
      await refreshPanels();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "面板对话失败，请稍后重试");
    } finally {
      setReplyBusyId(null);
    }
  };

  const restoreVersion = async (panelId: number, versionId: string) => {
    setReplyBusyId(panelId);
    setError("");
    try {
      await careerOsApi.restorePanel(panelId, versionId);
      setStatus("已恢复到所选历史版本。");
      await refreshPanels();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "恢复版本失败");
    } finally {
      setReplyBusyId(null);
    }
  };

  const updateLayout = async (panelId: number, patch: { pinned?: boolean; size?: "compact" | "wide"; order?: number }) => {
    setError("");
    try {
      await careerOsApi.updatePanelLayout(panelId, patch);
      await refreshPanels();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "调整布局失败");
    }
  };

  const movePanel = async (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= visiblePanels.length) return;
    const reordered = [...visiblePanels];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);
    await Promise.all(
      reordered.map((p, idx) => careerOsApi.updatePanelLayout(p.id, { order: idx + 1 })),
    );
    await refreshPanels();
  };

  const deletePanel = async (id: number) => {
    setError("");
    await write("delete", { type: "doc", id });
    await refreshPanels();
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
    await refreshPanels();
    await globalMutate("career-os-goals");
  };

  if (homeMode && visiblePanels.length === 0 && !composerOpen && !status && !error) {
    return null;
  }

  return (
    <section className="space-y-3" aria-label="我关注的数据面板" data-testid="dynamic-panels-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Layers size={14} aria-hidden className="text-[var(--ou-color-purple)]" />
          <h2 className="text-xs font-semibold text-[var(--ou-text-secondary)]">
            {homeMode ? "长期关注的数据面板" : "动态业务面板 · 实时绑定真实数据"}
          </h2>
          {visiblePanels.length > 0 && (
            <span className="text-xs text-[var(--ou-text-tertiary)]">
              {visiblePanels.length} 个 · 自动更新
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {homeMode && unpinnedPanels.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setShowUnpinned((v) => !v)}>
              {showUnpinned ? "只看置顶" : `面板库 (+${unpinnedPanels.length})`}
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setComposerOpen((v) => !v)}
            aria-expanded={composerOpen}
            data-testid="toggle-new-panel-btn"
          >
            <Plus size={13} aria-hidden />
            {composerOpen ? "收起新建" : "新建面板"}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void mutate()} aria-label="刷新数据面板">
            <RefreshCw size={13} aria-hidden />
          </Button>
        </div>
      </div>

      {/* On-demand Natural-language & Preset Panel Creator */}
      {composerOpen && (
        <div className="ou-sheet space-y-2.5 p-3.5" data-testid="panel-creator-box">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles size={14} aria-hidden className="shrink-0 text-[var(--ou-color-purple)]" />
            <Input
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void generatePanel(); }}
              placeholder="描述你想持续追踪的面板，例如：最近五次面试的高频短板统计，每次复盘后自动更新"
              aria-label="自然语言生成动态面板"
              className="min-w-[220px] flex-1"
            />
            <Button variant="secondary" size="sm" disabled={busy || !prompt.trim()} onClick={() => void generatePanel()}>
              {busy ? "生成中…" : "生成动态面板"}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-[var(--ou-text-tertiary)]">快速添加：</span>
            {PRESET_PANELS.map((preset) => (
              <Button
                key={preset.kind}
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void createPresetPanel(preset)}
              >
                <BarChart3 size={12} aria-hidden />
                {preset.label}
              </Button>
            ))}
          </div>
        </div>
      )}

      {status && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{status}</p>}
      {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}

      {visiblePanels.length === 0 ? (
        <div className="ou-sheet flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-[var(--ou-text-primary)]">把你最关心的求职进展固定在这里</p>
            <p className="text-xs text-[var(--ou-text-secondary)]">每次更新岗位、简历或面试复盘，面板数据都会自动刷新，还能直接在面板里继续追问或改造。</p>
          </div>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void createPresetPanel(PRESET_PANELS[0])}>
            <BarChart3 size={13} aria-hidden />
            添加能力差距面板
          </Button>
        </div>
      ) : (
        <div className={visiblePanels.length === 1 ? "grid grid-cols-1 gap-4" : "grid gap-4 lg:grid-cols-2"}>
          {visiblePanels.map((panel, idx) => {
            const history = panel.spec.history ?? [];
            const replies = panel.spec.replies ?? [];
            const isWide = panel.spec.size === "wide";
            const isPinned = panel.spec.pinned !== false;
            const isReplying = replyBusyId === panel.id;
            const latestReplies = replyOpenHistory[panel.id] ? replies.slice(-4) : replies.slice(-2);

            return (
              <article
                key={panel.id}
                className={`ou-sheet flex flex-col justify-between gap-3 p-4 ${isWide ? "lg:col-span-2" : ""}`}
                data-testid={`dynamic-panel-${panel.id}`}
                data-panel-size={isWide ? "wide" : "compact"}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="text-sm font-semibold text-[var(--ou-text-primary)]">{panel.title}</h3>
                        <Pill tone="purple">{KIND_LABELS[panel.spec.kind]}</Pill>
                        {panel.spec.filter?.company && <Pill tone="blue">{panel.spec.filter.company}</Pill>}
                        {panel.spec.filter?.limit && <Pill tone="gray">前 {panel.spec.filter.limit} 条</Pill>}
                      </div>
                      <p className="text-xs text-[var(--ou-text-secondary)]">{panel.headline_insight}</p>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {history.length > 0 && (
                        <Popover
                          label={`面板 ${panel.title} 历史版本`}
                          trigger={
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={`查看 ${panel.title} 历史版本`}
                              data-testid={`panel-history-btn-${panel.id}`}
                            >
                              <History size={13} aria-hidden />
                              <span className="tabular-nums">{history.length}</span>
                            </Button>
                          }
                        >
                          <div className="w-64 space-y-2">
                            <p className="text-xs font-semibold text-[var(--ou-text-primary)]">历史版本（点击一键恢复）</p>
                            <ul className="space-y-1.5">
                              {[...history].reverse().map((snap) => (
                                <li key={snap.version_id} className="flex items-center justify-between gap-2 text-xs">
                                  <div className="min-w-0 flex-1">
                                    <p className="truncate font-medium text-[var(--ou-text-primary)]">{snap.note || snap.title}</p>
                                    <p className="text-[var(--ou-text-tertiary)]">{snap.saved_at.replace("T", " ").slice(5, 16)}</p>
                                  </div>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={isReplying}
                                    onClick={() => void restoreVersion(panel.id, snap.version_id)}
                                  >
                                    <RotateCcw size={12} aria-hidden />
                                    恢复
                                  </Button>
                                </li>
                              ))}
                            </ul>
                          </div>
                        </Popover>
                      )}

                      <Menu
                        label={`管理面板 ${panel.title}`}
                        trigger={
                          <Button variant="ghost" size="sm" aria-label={`更多操作 ${panel.title}`}>
                            <MoreHorizontal size={14} aria-hidden />
                          </Button>
                        }
                        items={[
                          {
                            label: isWide ? "切换为紧凑双列" : "切换为宽幅展示",
                            icon: isWide ? <Minimize2 size={14} /> : <Maximize2 size={14} />,
                            onSelect: () => void updateLayout(panel.id, { size: isWide ? "compact" : "wide" }),
                          },
                          {
                            label: isPinned ? "移出首页置顶" : "置顶到首页",
                            icon: isPinned ? <PinOff size={14} /> : <Pin size={14} />,
                            onSelect: () => void updateLayout(panel.id, { pinned: !isPinned }),
                          },
                          ...(idx > 0
                            ? [{ label: "向前移动", icon: <ChevronUp size={14} />, onSelect: () => void movePanel(idx, -1) }]
                            : []),
                          ...(idx < visiblePanels.length - 1
                            ? [{ label: "向后移动", icon: <ChevronDown size={14} />, onSelect: () => void movePanel(idx, 1) }]
                            : []),
                          "separator",
                          {
                            label: "删除面板",
                            icon: <Trash2 size={14} />,
                            danger: true,
                            onSelect: () => void deletePanel(panel.id),
                          },
                        ]}
                      />
                    </div>
                  </div>

                  {/* Interactive Tag Filter Pills */}
                  {panel.available_tags.length > 0 && (panel.spec.kind === "competency_gap" || panel.spec.kind === "pipeline_funnel") && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant={!selectedTags[panel.id] ? "secondary" : "ghost"}
                        size="sm"
                        onClick={() => setSelectedTags((prev) => ({ ...prev, [panel.id]: "" }))}
                      >
                        全部岗位
                      </Button>
                      {panel.available_tags.map((tag) => (
                        <Button
                          key={tag}
                          variant={selectedTags[panel.id] === tag ? "secondary" : "ghost"}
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
                      <p className="text-xs text-[var(--ou-text-tertiary)]">黑条：已有经历证据 · 橙线：目标岗位要求</p>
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
                                <Link key={d.id} href={d.job_id ? `/jobs/${d.job_id}` : "/interview/review"} className="text-xs text-[var(--ou-text-secondary)] underline">
                                  {d.title}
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
                            {tableData.rows.map((row, rIdx) => (
                              <tr key={String(row.id ?? rIdx)} className="border-b border-[var(--ou-line-separator)] last:border-b-0">
                                {tableData.columns.map((col) => <td key={col} className="py-1.5 pr-2 text-[var(--ou-text-secondary)]">{String(row[col] ?? "—")}</td>)}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  })()}
                </div>

                {/* Hark-style Inline Panel Reply Context & Natural-Language Redesign */}
                <div className="space-y-2 border-t border-[var(--ou-line-separator)] pt-3">
                  {latestReplies.length > 0 && (
                    <div className="space-y-1.5" data-testid={`panel-replies-${panel.id}`}>
                      {replies.length > 2 && (
                        <button
                          type="button"
                          className="text-xs text-[var(--ou-text-tertiary)] hover:text-[var(--ou-text-primary)]"
                          onClick={() => setReplyOpenHistory((prev) => ({ ...prev, [panel.id]: !prev[panel.id] }))}
                        >
                          {replyOpenHistory[panel.id] ? "收起较早对话" : `查看全部 ${replies.length} 条面板对话`}
                        </button>
                      )}
                      {latestReplies.map((msg) => (
                        <div
                          key={msg.id}
                          className={`rounded-[var(--ou-radius-control)] px-2.5 py-1.5 text-xs leading-relaxed ${
                            msg.role === "user"
                              ? "bg-[var(--ou-bg-control)] text-[var(--ou-text-primary)]"
                              : "bg-[var(--ou-tone-purple-bg)] text-[var(--ou-text-primary)]"
                          }`}
                        >
                          <span className={`font-medium ${msg.role === "assistant" ? "text-[var(--ou-tone-purple-text)]" : "text-[var(--ou-text-primary)]"}`}>
                            {msg.role === "user" ? "你：" : "OfferU："}
                          </span>
                          {msg.text}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex items-center gap-1.5">
                    <Input
                      value={replyDrafts[panel.id] ?? ""}
                      onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [panel.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) void sendPanelReply(panel.id);
                      }}
                      placeholder="询问或改造这个面板（如：只看最近 3 条、切换为宽幅、总结最急短板）"
                      aria-label={`向面板 ${panel.title} 提问或改造`}
                      data-testid={`panel-reply-input-${panel.id}`}
                      className="flex-1"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isReplying || !(replyDrafts[panel.id] ?? "").trim()}
                      onClick={() => void sendPanelReply(panel.id)}
                      aria-label={`发送面板回复 ${panel.title}`}
                      data-testid={`panel-reply-send-${panel.id}`}
                    >
                      <ArrowUp size={13} aria-hidden />
                      {isReplying ? "处理中" : "发送"}
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ou-text-tertiary)]">
                    <div className="flex flex-wrap items-center gap-1">
                      {panel.spec.filter?.limit !== 3 && (
                        <button
                          type="button"
                          className="rounded-[var(--ou-radius-pill)] bg-[var(--ou-bg-control)] px-2 py-0.5 text-xs text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)]"
                          disabled={isReplying}
                          onClick={() => void sendPanelReply(panel.id, "只看最近 3 条")}
                        >
                          只看最近 3 条
                        </button>
                      )}
                      <button
                        type="button"
                        className="rounded-[var(--ou-radius-pill)] bg-[var(--ou-bg-control)] px-2 py-0.5 text-xs text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)]"
                        disabled={isReplying}
                        onClick={() => void sendPanelReply(panel.id, "总结当前最需要补强的点")}
                      >
                        总结短板
                      </button>
                      {history.length > 0 && (
                        <button
                          type="button"
                          className="rounded-[var(--ou-radius-pill)] bg-[var(--ou-bg-control)] px-2 py-0.5 text-xs text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)]"
                          disabled={isReplying}
                          onClick={() => void sendPanelReply(panel.id, "恢复上一版")}
                        >
                          恢复上一版
                        </button>
                      )}
                    </div>
                    <span>{panel.source_counts.jobs} 岗位 · {panel.source_counts.memories} 经历 · {panel.source_counts.reviews} 复盘</span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
