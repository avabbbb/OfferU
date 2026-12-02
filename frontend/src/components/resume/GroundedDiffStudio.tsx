"use client";

import { useEffect, useState } from "react";
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Target,
  X,
  Zap,
} from "lucide-react";

import { Button, Pill, Select } from "@/components/ui";
import { careerOsApi, type ResumeDiffHunkView, type ResumeDiffPreviewView } from "@/lib/api";
import { type Job, refreshAll, write } from "@/lib/core";

interface Props {
  docId: number;
  jobId: number | null;
  jobs: Job[];
  disabled: boolean;
  onApplied: (nextResume: unknown) => Promise<void> | void;
}

type HunkDecision = "pending" | "accepted" | "rejected";

/**
 * Cursor-Style Grounded Resume Diff & Peer/+1/+2 Role Intelligence Studio:
 * - Zero API Key required for deterministic 0-Token provenance-cited Diff preview
 * - Bullet-by-bullet Red/Green Inline Diff (Accept / Keep Original) — ends binary "take-it-or-leave-it"
 * - Clickable Provenance Shield linking every quantitative metric back to the exact verified career memory
 * - Real persistence via `applyResumeDiff` + instant live 1-Click Undo rolling back the A4 resume!
 */
export function GroundedDiffStudio({ docId, jobId, jobs, disabled, onApplied }: Props) {
  const withJd = jobs.filter((j) => j.jd?.trim());
  const bestDefaultJob = jobId ?? withJd.slice().sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))[0]?.id ?? null;

  const [selectedJobId, setSelectedJobId] = useState<number | null>(bestDefaultJob);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ResumeDiffPreviewView | null>(null);
  const [decisions, setDecisions] = useState<Record<string, HunkDecision>>({});
  const [expandedCite, setExpandedCite] = useState<Record<string, boolean>>({});
  const [showIntel, setShowIntel] = useState(true);
  const [intelTab, setIntelTab] = useState<"peer" | "senior" | "gaps">("senior");
  const [undoStack, setUndoStack] = useState<number[]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (selectedJobId == null && bestDefaultJob != null) {
      setSelectedJobId(bestDefaultJob);
    }
  }, [bestDefaultJob, selectedJobId]);

  const targetJobId = jobId ?? selectedJobId ?? bestDefaultJob;

  const generateDiff = async (overrideJobId?: number) => {
    const jid = overrideJobId ?? targetJobId;
    if (!jid) return;
    setOpen(true);
    setLoading(true);
    setError("");
    setStatus("");
    try {
      const res = await careerOsApi.resumeDiffPreview(docId, jid);
      setPreview(res);
      setDecisions({});
      setExpandedCite({});
      if (res.hunks.length === 0) {
        setStatus("当前简历的经历条目已经高度对齐该岗位，无需再改。");
      } else {
        setStatus(`0 Token 扫描完成（${res.elapsed_ms}ms）：生成 ${res.hunks.length} 处逐句红绿 Diff，全部锚定本机已确认经历。`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "生成红绿 Diff 失败，请确认简历已包含项目或实习模块。");
    } finally {
      setLoading(false);
    }
  };

  const applyHunks = async (hunksToApply: ResumeDiffHunkView[], key: string) => {
    if (!hunksToApply.length) return;
    setApplyingId(key);
    setError("");
    try {
      const res = await careerOsApi.applyResumeDiff(
        docId,
        hunksToApply.map((h) => ({
          section_id: h.section_id,
          item_id: h.item_id,
          bullet_index: h.bullet_index,
          after_text: h.after_text,
        })),
      );
      setDecisions((prev) => {
        const next = { ...prev };
        for (const h of hunksToApply) next[h.id] = "accepted";
        return next;
      });
      if (res.change_id != null) {
        setUndoStack((prev) => [...prev, res.change_id!]);
      }
      await onApplied(res.resume);
      void refreshAll();
      setStatus(`已将 ${res.applied_count} 处原汤改写实时写入下方 A4 简历！不满意可随时点「一键撤销」。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "写入失败，简历未改动。");
    } finally {
      setApplyingId(null);
    }
  };

  const handleUndoLast = async () => {
    const lastId = undoStack[undoStack.length - 1];
    if (!lastId) return;
    setApplyingId("undo");
    setError("");
    try {
      await write("undo", { change_id: lastId });
      setUndoStack((prev) => prev.slice(0, -1));
      setDecisions({});
      await onApplied(null);
      void refreshAll();
      setStatus("↩ 已在毫秒内撤销刚刚的简历改写，A4 预览已恢复原状！");
      if (targetJobId) {
        const refreshed = await careerOsApi.resumeDiffPreview(docId, targetJobId);
        setPreview(refreshed);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "撤销失败，请到「最近改动」中手动回滚。");
    } finally {
      setApplyingId(null);
    }
  };

  const acceptedGain = (preview?.hunks ?? []).reduce(
    (sum, h) => sum + (decisions[h.id] === "accepted" ? h.score_gain : 0),
    0,
  );
  const currentScore = preview ? Math.min(98, preview.score_before + acceptedGain) : 0;
  const acceptedCount = (preview?.hunks ?? []).filter((h) => decisions[h.id] === "accepted").length;
  const pendingHunks = (preview?.hunks ?? []).filter((h) => (decisions[h.id] ?? "pending") === "pending");

  return (
    <section
      className="ou-sheet ou-spiral-card space-y-3 p-4"
      aria-label="原汤逐句红绿 Diff 与岗位情报工作台"
      data-testid="grounded-diff-studio"
    >
      <div className="ou-spiral-rings" aria-hidden>
        <span className="ou-spiral-ring" />
        <span className="ou-spiral-ring" />
        <span className="ou-spiral-ring" />
      </div>

      {/* Studio Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="ou-nb-tape ou-nb-tape-lavender">
            <Sparkles size={12} aria-hidden />
            原汤逐句红绿 Diff
          </span>
          <span className="ou-nb-tape ou-nb-tape-mint">
            <ShieldCheck size={12} aria-hidden />
            出处可点击核对 · 零编造门控
          </span>
          {preview && (
            <span className="text-xs font-bold tabular-nums text-[var(--ou-text-primary)]" data-testid="diff-score-live">
              匹配分 {preview.score_before} → {currentScore}
              {preview.score_after_all > currentScore ? `（全采纳可达 ${preview.score_after_all}）` : "（已拉满）"}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {jobId == null && withJd.length > 0 && (
            <Select
              aria-label="选择对标岗位"
              size="sm"
              disabled={loading || applyingId !== null}
              value={targetJobId != null ? String(targetJobId) : undefined}
              onValueChange={(v) => {
                const nextId = Number(v);
                setSelectedJobId(nextId);
                if (open) void generateDiff(nextId);
              }}
              options={withJd.map((j) => ({
                value: String(j.id),
                label: j.label ?? [j.company, j.title].filter(Boolean).join(" · "),
              }))}
            />
          )}
          <Button
            variant={open ? "secondary" : "primary"}
            size="sm"
            disabled={disabled || loading || !targetJobId}
            onClick={() => void generateDiff()}
            data-testid="open-diff-studio-btn"
          >
            <Zap size={13} aria-hidden />
            {loading ? "正在对标生成…" : open ? "重新生成 Diff" : "0-Token 逐句红绿 Diff"}
          </Button>
          {open && (
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)} aria-label="收起红绿 Diff 工作台">
              <ChevronUp size={13} aria-hidden />
              收起
            </Button>
          )}
        </div>
      </div>

      {!open && (
        <p className="text-xs text-[var(--ou-text-secondary)]">
          无需配置 API Key 即可体验：自动对照目标岗位的「同级共性 / +1 资深标尺」，把简历里泛泛的句子逐条标成红绿 Diff，并给每个量化指标附上可点击的本机档案出处。
        </p>
      )}

      {open && preview && (
        <div className="space-y-3" data-testid="diff-studio-body">
          {/* Dynamic Match Score Meter + Bulk Actions + Real Undo */}
          <div className="ou-canvas-well space-y-2.5 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <strong className="text-[var(--ou-text-primary)]">{preview.company} · {preview.role_title}</strong>
                <Pill tone="green">事实忠实度 100%</Pill>
                {preview.factuality_summary.ai_fluff_cleaned > 0 && (
                  <Pill tone="yellow">清理 {preview.factuality_summary.ai_fluff_cleaned} 处空泛套话</Pill>
                )}
                <span className="tabular-nums text-[var(--ou-text-tertiary)]">
                  已采纳 {acceptedCount} / {preview.hunks.length} 条
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {undoStack.length > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={applyingId !== null}
                    onClick={() => void handleUndoLast()}
                    data-testid="diff-undo-btn"
                  >
                    <RotateCcw size={12} aria-hidden />
                    {applyingId === "undo" ? "撤销中…" : "一键撤销刚刚的写入"}
                  </Button>
                )}
                {pendingHunks.length > 0 && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={applyingId !== null}
                    onClick={() => void applyHunks(pendingHunks, "all")}
                    data-testid="diff-accept-all-btn"
                  >
                    <CheckCheck size={13} aria-hidden />
                    {applyingId === "all" ? "写入中…" : `全部采纳 (${pendingHunks.length})`}
                  </Button>
                )}
              </div>
            </div>

            <div className="ou-diff-meter-track" aria-label={`当前匹配分 ${currentScore} 分`}>
              <div className="ou-diff-meter-fill" style={{ width: `${currentScore}%` }} />
            </div>

            {status && (
              <p role="status" className="text-xs font-medium text-[var(--ou-tone-green-text)]" data-testid="diff-status-msg">
                {status}
              </p>
            )}
            {error && (
              <p role="alert" className="text-xs font-medium text-[var(--ou-tone-red-text)]">
                {error}
              </p>
            )}
          </div>

          {/* Peer / +1 / +2 Role Intelligence Strip */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowIntel((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-[var(--ou-color-purple)] hover:underline"
              data-testid="diff-toggle-intel"
            >
              <Target size={13} aria-hidden />
              <span>同级共性 / +1 资深标尺 / 诚实证据缺口（先看面试官标尺，再决定改哪句）</span>
              {showIntel ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
            </button>

            {showIntel && (
              <div className="ou-canvas-well space-y-2.5 p-3" data-testid="diff-role-intel-grid">
                <div className="ou-diff-intel-tabs" role="tablist" aria-label="岗位情报三维标尺">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={intelTab === "peer"}
                    className="ou-diff-intel-tab"
                    data-active={intelTab === "peer" ? "true" : undefined}
                    onClick={() => setIntelTab("peer")}
                    data-testid="diff-intel-tab-peer"
                  >
                    ① 同级共性
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={intelTab === "senior"}
                    className="ou-diff-intel-tab"
                    data-active={intelTab === "senior" ? "true" : undefined}
                    onClick={() => setIntelTab("senior")}
                    data-testid="diff-intel-tab-senior"
                  >
                    ② +1/+2 资深标尺
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={intelTab === "gaps"}
                    className="ou-diff-intel-tab"
                    data-active={intelTab === "gaps" ? "true" : undefined}
                    onClick={() => setIntelTab("gaps")}
                    data-testid="diff-intel-tab-gaps"
                  >
                    ③ 诚实证据缺口
                  </button>
                </div>

                {intelTab === "peer" && (
                  <div className="space-y-1.5" role="tabpanel">
                    <span className="ou-nb-tape ou-nb-tape-sky">同级共性 · 过筛基本盘</span>
                    {preview.role_intelligence.common_ground.slice(0, 2).map((cg) => (
                      <div key={cg.skill} className="text-xs leading-relaxed">
                        <p className="font-semibold text-[var(--ou-text-primary)]">{cg.skill}</p>
                        <p className="text-[var(--ou-text-secondary)]">{cg.why}</p>
                      </div>
                    ))}
                  </div>
                )}

                {intelTab === "senior" && (
                  <div className="space-y-1.5" role="tabpanel">
                    <span className="ou-nb-tape ou-nb-tape-butter">+1 / +2 资深标尺 · 面试官加分点</span>
                    {preview.role_intelligence.senior_plus_one.slice(0, 2).map((sp) => (
                      <div key={sp.capability} className="text-xs leading-relaxed">
                        <p className="font-semibold text-[var(--ou-text-primary)]">{sp.level} · {sp.capability}</p>
                        <p className="text-[var(--ou-text-secondary)]">推荐表达：{sp.phrasing}</p>
                      </div>
                    ))}
                  </div>
                )}

                {intelTab === "gaps" && (
                  <div className="space-y-1.5" role="tabpanel">
                    <span className="ou-nb-tape ou-nb-tape-coral">诚实证据缺口 · 绝不胡编</span>
                    {preview.role_intelligence.evidence_gaps.slice(0, 2).map((gap) => (
                      <div key={gap.requirement} className="text-xs leading-relaxed">
                        <p className="font-semibold text-[var(--ou-text-primary)]">{gap.requirement}</p>
                        <p className="text-[var(--ou-text-secondary)]">{gap.honest_question}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Cursor-Style Bullet-by-Bullet Red/Green Inline Diff Cards */}
          <div className="space-y-2.5" data-testid="diff-hunk-list">
            {preview.hunks.map((hunk, idx) => {
              const state = decisions[hunk.id] ?? "pending";
              const citeOpen = Boolean(expandedCite[hunk.id]);
              const isBusy = applyingId === hunk.id || applyingId === "all";

              return (
                <article
                  key={hunk.id}
                  className="ou-diff-hunk"
                  data-state={state}
                  data-testid={`diff-hunk-${idx}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Pill tone={hunk.quadrant === "full_match" ? "green" : hunk.quadrant === "partial_match" ? "blue" : "orange"}>
                        {hunk.quadrant_label}
                      </Pill>
                      <span className="font-semibold text-[var(--ou-text-primary)]">
                        {hunk.section_title} · {hunk.item_title}
                      </span>
                      <span className="ou-nb-tape ou-nb-tape-butter tabular-nums">+{hunk.score_gain} 分</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {state === "accepted" ? (
                        <Pill tone="green">✓ 已采纳并写入下方 A4 简历</Pill>
                      ) : state === "rejected" ? (
                        <>
                          <Pill tone="gray">已保留原句</Pill>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setDecisions((p) => ({ ...p, [hunk.id]: "pending" }))}
                          >
                            重新考虑
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => setDecisions((p) => ({ ...p, [hunk.id]: "rejected" }))}
                            data-testid={`diff-reject-${idx}`}
                          >
                            <X size={12} aria-hidden />
                            保留原句
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void applyHunks([hunk], hunk.id)}
                            data-testid={`diff-accept-${idx}`}
                          >
                            <Check size={12} aria-hidden />
                            {isBusy ? "写入中…" : "采纳写入简历"}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Red Delete / Green Add Inline Diff */}
                  <div className="space-y-1">
                    <div className="ou-diff-del">- {hunk.before_text}</div>
                    <div className="ou-diff-add">+ {hunk.after_text}</div>
                  </div>

                  {/* Plain-Chinese First-Principles Why + Clickable Verified Provenance Shield */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <p className="min-w-0 flex-1 text-[var(--ou-text-secondary)]">
                      <strong className="text-[var(--ou-text-primary)]">为什么改：</strong>
                      {hunk.why_changed}
                    </p>
                    {hunk.citations.length > 0 && (
                      <button
                        type="button"
                        className="ou-cite-chip shrink-0"
                        onClick={() => setExpandedCite((p) => ({ ...p, [hunk.id]: !p[hunk.id] }))}
                        data-testid={`diff-cite-btn-${idx}`}
                      >
                        <ShieldCheck size={12} aria-hidden />
                        <span>出处：档案记忆 #{hunk.citations[0].memory_id} · 核对原话</span>
                        {citeOpen ? <ChevronUp size={11} aria-hidden /> : <ChevronDown size={11} aria-hidden />}
                      </button>
                    )}
                  </div>

                  {/* Expanded Verbatim Verified Source Quote (Our Signature Moat!) */}
                  {citeOpen && hunk.citations.length > 0 && (
                    <div className="ou-cite-quote space-y-1" data-testid={`diff-cite-quote-${idx}`}>
                      {hunk.citations.map((c) => (
                        <div key={c.memory_id}>
                          <p className="font-bold text-[var(--ou-text-primary)]">
                            🛡️ 已核验档案证据 #{c.memory_id} · {c.title}
                          </p>
                          <p>「{c.quote}」</p>
                        </div>
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
