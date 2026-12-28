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

import { Button, Dialog, Pill, Select } from "@/components/ui";
import { careerOsApi, type ResumeDiffHunkView, type ResumeDiffPreviewView } from "@/lib/api";
import { type Job, refreshAll, write } from "@/lib/core";

interface Props {
  docId: number;
  jobId: number | null;
  jobs: Job[];
  disabled: boolean;
  onApplied: (nextResume: unknown, targetDocId?: number) => Promise<void> | void;
  /** 原版主简历是否处于只读锁定（默认：未挂岗位即锁定）。锁定后采纳只会另存岗位定制副本，绝不原地覆盖原版。 */
  isOriginalLocked?: boolean;
}

type HunkDecision = "pending" | "accepted" | "rejected";

/** 事实核对的真实结果：候选改写里过了 checkResumeFacts 的占比；被拦下的条数照实写，不写死 100%。 */
function factPill(summary: ResumeDiffPreviewView["factuality_summary"]) {
  const score = summary.factuality_score;
  if (score === undefined || score === null) return <Pill tone="gray">事实核对：没有可核对的改写</Pill>;
  const blocked = summary.blocked_hallucinations;
  return (
    <Pill tone={blocked > 0 ? "yellow" : "green"}>
      事实核对通过 {score}%{blocked > 0 ? `（拦下 ${blocked} 条找不到出处的改写）` : ""}
    </Pill>
  );
}

/**
 * Cursor-Style Grounded Resume Diff & Peer/+1/+2 Role Intelligence Studio:
 * - Zero API Key required for deterministic 0-Token provenance-cited Diff preview
 * - Bullet-by-bullet Red/Green Inline Diff (Accept / Keep Original) — ends binary "take-it-or-leave-it"
 * - Clickable Provenance Shield linking every quantitative metric back to the exact verified career memory
 * - Real persistence via `applyResumeDiff` + instant live 1-Click Undo rolling back the A4 resume!
 */
export function GroundedDiffStudio({ docId, jobId, jobs, disabled, onApplied, isOriginalLocked }: Props) {
  const withJd = jobs.filter((j) => j.jd?.trim());
  const bestDefaultJob = jobId ?? withJd.slice().sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))[0]?.id ?? null;
  const lockedOriginal = isOriginalLocked ?? jobId == null;

  const [selectedJobId, setSelectedJobId] = useState<number | null>(bestDefaultJob);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ResumeDiffPreviewView | null>(null);
  const [decisions, setDecisions] = useState<Record<string, HunkDecision>>({});
  const [expandedCite, setExpandedCite] = useState<Record<string, boolean>>({});
  const [showIntel, setShowIntel] = useState(false);
  const [intelTab, setIntelTab] = useState<"peer" | "senior" | "gaps">("senior");
  const [undoStack, setUndoStack] = useState<number[]>([]);
  const [pendingConfirm, setPendingConfirm] = useState<{ hunks: ResumeDiffHunkView[]; key: string } | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (selectedJobId == null && bestDefaultJob != null) {
      setSelectedJobId(bestDefaultJob);
    }
  }, [bestDefaultJob, selectedJobId]);

  const targetJobId = jobId ?? selectedJobId ?? bestDefaultJob;
  const blockInPlaceOverwrite = lockedOriginal && targetJobId == null;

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

  const requestApplyHunks = (hunksToApply: ResumeDiffHunkView[], key: string) => {
    if (!hunksToApply.length) return;
    if (blockInPlaceOverwrite) {
      setError("原版主简历已锁定：先选一个有 JD 的目标岗位，采纳后会另存定制副本，原版不动。");
      return;
    }
    setPendingConfirm({ hunks: hunksToApply, key });
  };

  const applyHunks = async (hunksToApply: ResumeDiffHunkView[], key: string) => {
    if (!hunksToApply.length) return;
    if (blockInPlaceOverwrite) {
      setPendingConfirm(null);
      setError("原版主简历已锁定：先选一个有 JD 的目标岗位，采纳后会另存定制副本，原版不动。");
      return;
    }
    setPendingConfirm(null);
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
          // 后端按原句定位：预览之后插删过要点也不会改到另一句上
          before_text: h.before_text,
        })),
        { jobId: targetJobId, preserveOriginal: lockedOriginal },
      );
      setDecisions((prev) => {
        const next = { ...prev };
        for (const h of hunksToApply) next[h.id] = "accepted";
        return next;
      });
      if (res.change_id != null) {
        setUndoStack((prev) => [...prev, res.change_id!]);
      }
      await onApplied(res.resume, res.doc_id);
      void refreshAll();
      const skipped = res.skipped_count ? `；另有 ${res.skipped_count} 处原句已经变了，没有写` : "";
      setStatus(
        (res.cloned
          ? `原版主简历没动，已把 ${res.applied_count} 处改写写进「${preview?.company ?? "目标岗位"}」定制版`
          : `已将 ${res.applied_count} 处改写写入下方 A4 简历，不满意可点「一键撤销」`) + skipped + "。",
      );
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

  const totalGain = (preview?.hunks ?? []).reduce((sum, h) => sum + h.score_gain, 0);
  const acceptedGain = (preview?.hunks ?? []).reduce(
    (sum, h) => sum + (decisions[h.id] === "accepted" ? h.score_gain : 0),
    0,
  );
  const currentScore = preview
    ? totalGain > 0
      ? Math.round(preview.score_before + (preview.score_after_all - preview.score_before) * (acceptedGain / totalGain))
      : preview.score_before
    : 0;
  const acceptedCount = (preview?.hunks ?? []).filter((h) => decisions[h.id] === "accepted").length;
  const pendingHunks = (preview?.hunks ?? []).filter((h) => (decisions[h.id] ?? "pending") === "pending");

  return (
    <section
      className="ou-sheet space-y-3 px-4 py-3"
      aria-label="对照岗位逐句改写工作台"
      data-testid="grounded-diff-studio"
    >
      {/* Layer 0: Slim hand-drawn bar so the A4 resume paper stays front and center */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <Sparkles size={14} aria-hidden className="shrink-0 text-[var(--ou-text-secondary)]" />
          <strong className="text-sm font-semibold text-[var(--ou-text-primary)]">逐句对照改写</strong>
          {preview && (
            <Pill
              tone={preview.role_intelligence.source_mode === "verified_ri" ? "green" : "gray"}
              data-testid="diff-ri-source-badge"
              title={preview.role_intelligence.source_mode === "verified_ri"
                ? `来自 14 天内真实岗位三维标尺（${preview.role_intelligence.sample_count ?? 0} 份样本 · 置信度 ${preview.role_intelligence.confidence ?? "—"}）`
                : "快速预估：未接入 14 天内真实岗位三维标尺，仅按目标 JD 关键词估算"}
            >
              {preview.role_intelligence.source_mode === "verified_ri"
                ? `已接入实证三维标尺${preview.role_intelligence.valid_full_jd_count != null ? ` · ${preview.role_intelligence.valid_full_jd_count} 份完整 JD` : ""}${preview.role_intelligence.confidence ? ` · 置信度 ${preview.role_intelligence.confidence}` : ""}`
                : "快速预估 · 未联网对标"}
            </Pill>
          )}
          {preview ? (
            <span className="font-semibold tabular-nums text-[var(--ou-text-secondary)]" data-testid="diff-score-live">
              简历关键词覆盖分 {preview.score_before} → {currentScore}
              {preview.score_after_all > currentScore ? `（全采纳可达 ${preview.score_after_all}）` : "（已对齐）"}
            </span>
          ) : (
            <span className="text-[var(--ou-text-secondary)]">按目标岗位逐句对照本机档案，零编造、随时可撤销</span>
          )}
          {lockedOriginal && (
            <span className="text-[var(--ou-text-secondary)]" data-testid="diff-lock-hint">
              采纳后将另存定制副本，原版不动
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
            variant={open ? "ghost" : "secondary"}
            size="sm"
            disabled={disabled || loading || !targetJobId}
            onClick={() => void generateDiff()}
            data-testid="open-diff-studio-btn"
          >
            <Zap size={13} aria-hidden />
            {loading ? "正在对照…" : open ? "重新对照" : "开始逐句体检"}
          </Button>
          {open && (
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)} aria-label="收起逐句对照改写">
              <ChevronUp size={13} aria-hidden />
              收起
            </Button>
          )}
        </div>
      </div>

      {open && preview && (
        <div className="space-y-3 border-t border-[var(--ou-line-separator)] pt-3" data-testid="diff-studio-body">
          {/* Dynamic Match Score Meter + Bulk Actions + Real Undo */}
          <div className="ou-canvas-well space-y-2.5 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <strong className="text-[var(--ou-text-primary)]">{preview.company} · {preview.role_title}</strong>
                {factPill(preview.factuality_summary)}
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
                    disabled={applyingId !== null || disabled || blockInPlaceOverwrite}
                    title={blockInPlaceOverwrite ? "原版主简历已锁定：先选一个有 JD 的目标岗位，才能另存定制副本"
                      : disabled ? "等当前修改存好再采纳" : undefined}
                    onClick={() => requestApplyHunks(pendingHunks, "all")}
                    data-testid="diff-accept-all-btn"
                  >
                    <CheckCheck size={13} aria-hidden />
                    {applyingId === "all" ? "写入中…" : `全部采纳 (${pendingHunks.length})`}
                  </Button>
                )}
              </div>
            </div>

            <div className="ou-diff-meter-track" aria-label={`当前简历关键词覆盖分 ${currentScore} 分`}>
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

          {/* Layer 2: Peer / +1 / +2 Role Intelligence Strip (collapsed by default) */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowIntel((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--ou-text-secondary)] hover:text-[var(--ou-text-primary)] hover:underline"
              data-testid="diff-toggle-intel"
            >
              <Target size={13} aria-hidden />
              <span>参考岗位三维标尺（同级共性 / +1 资深标准 / 证据缺口）</span>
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
                    {preview.role_intelligence.common_ground.slice(0, 5).map((cg, idx) => (
                      <div key={`${cg.skill}-${idx}`} className="text-xs leading-relaxed" data-testid={`diff-peer-item-${idx}`}>
                        <p className="font-semibold text-[var(--ou-text-primary)]">{cg.skill}</p>
                        <p className="text-[var(--ou-text-secondary)]">{cg.why}</p>
                      </div>
                    ))}
                  </div>
                )}

                {intelTab === "senior" && (
                  <div className="space-y-1.5" role="tabpanel">
                    <span className="ou-nb-tape ou-nb-tape-butter">
                      {preview.role_intelligence.senior_benchmark_mode === "grounded"
                        ? "+1 / +2 实证资深标尺 · 面试官加分点"
                        : preview.role_intelligence.senior_benchmark_mode === "snippet_only"
                          ? "+1 / +2 资深标尺 · 仅有摘要参考（推断）"
                          : "+1 / +2 资深标尺 · 行业常规推断"}
                    </span>
                    {(preview.role_intelligence.senior_benchmark_mode === "inferred_without_samples"
                      || preview.role_intelligence.senior_plus_one.some((sp) => sp.inferred_without_samples)) && (
                      <div className="ou-canvas-well space-y-1 p-2 text-xs" role="note" data-testid="diff-senior-inferred-banner">
                        <span className="ou-nb-tape ou-nb-tape-coral">无实证高阶样本 · 行业常规推断</span>
                        <p className="text-[var(--ou-text-secondary)]">当前没有可用的 +1/+2 完整 JD 或搜索摘要，以下高阶能力仅作行业常规参考，不代表真实高阶岗位原文要求。</p>
                      </div>
                    )}
                    {preview.role_intelligence.senior_plus_one.slice(0, 5).map((sp, idx) => (
                      <div key={`${sp.capability}-${idx}`} className="text-xs leading-relaxed" data-testid={`diff-senior-item-${idx}`}>
                        <p className="font-semibold text-[var(--ou-text-primary)]">
                          {sp.level} · {sp.capability}
                          {sp.inferred_without_samples ? <span className="ou-tag ml-1">推断</span> : null}
                        </p>
                        <p className="text-[var(--ou-text-secondary)]">
                          {preview.role_intelligence.source_mode === "verified_ri" ? "推荐表达" : "参考表达"}：{sp.phrasing}
                        </p>
                      </div>
                    ))}
                  </div>
                )}

                {intelTab === "gaps" && (
                  <div className="space-y-1.5" role="tabpanel">
                    <span className="ou-nb-tape ou-nb-tape-coral">诚实证据缺口 · 绝不胡编</span>
                    {preview.role_intelligence.evidence_gaps.slice(0, 5).map((gap, idx) => (
                      <div key={`${gap.requirement}-${idx}`} className="text-xs leading-relaxed" data-testid={`diff-gap-item-${idx}`}>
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
                      <Pill tone={hunk.quadrant === "full_match" ? "green" : hunk.quadrant === "partial_match" ? "gray" : "orange"}>
                        {hunk.quadrant_label}
                      </Pill>
                      <span className="font-semibold text-[var(--ou-text-primary)]">
                        {hunk.section_title} · {hunk.item_title}
                      </span>
                      <Pill tone="yellow">+{hunk.score_gain} 分</Pill>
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
                            disabled={isBusy || disabled || blockInPlaceOverwrite}
                            title={blockInPlaceOverwrite ? "原版主简历已锁定：先选一个有 JD 的目标岗位，才能另存定制副本"
                              : disabled ? "等当前修改存好再采纳" : undefined}
                            onClick={() => requestApplyHunks([hunk], hunk.id)}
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

      <Dialog
        open={pendingConfirm !== null}
        onOpenChange={(next) => { if (!next) setPendingConfirm(null); }}
        title={lockedOriginal ? "写进岗位定制版，原版不动" : `确认写入 ${pendingConfirm?.hunks.length ?? 0} 处逐句改写`}
        description={
          lockedOriginal
            ? `当前打开的是你的「原版主简历」，采纳后将另存定制副本，原版不动。以下 ${pendingConfirm?.hunks.length ?? 0} 处改写会写进「${preview?.company ?? "目标岗位"} · ${preview?.role_title ?? ""}」的定制版：已有定制版就只替换这几句原话（定制版里你手改过的内容不动，找不到原话的不写），还没有就另存一份新的。`
            : `即将把已选的 ${pendingConfirm?.hunks.length ?? 0} 处原汤改写写入这份岗位定制简历（原版主简历不受影响，写入后随时可一键撤销）。`
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingConfirm(null)} data-testid="diff-confirm-cancel">
              取消，先不改
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (pendingConfirm) void applyHunks(pendingConfirm.hunks, pendingConfirm.key);
              }}
              data-testid="diff-confirm-apply"
            >
              {lockedOriginal ? "确认写进定制版" : "确认写入"}
            </Button>
          </>
        }
      >
        {pendingConfirm && (
          <div className="space-y-2 py-2 text-xs text-[var(--ou-text-secondary)]">
            {pendingConfirm.hunks.slice(0, 3).map((h) => (
              <div key={h.id} className="ou-canvas-well space-y-1 p-2.5">
                <p className="font-semibold text-[var(--ou-text-primary)]">{h.section_title} · {h.item_title}</p>
                <p className="line-through opacity-75">{h.before_text}</p>
                <p className="text-[var(--ou-text-primary)]">→ {h.after_text}</p>
              </div>
            ))}
            {pendingConfirm.hunks.length > 3 && (
              <p className="text-[var(--ou-text-tertiary)]">……及其他 {pendingConfirm.hunks.length - 3} 处改写</p>
            )}
          </div>
        )}
      </Dialog>
    </section>
  );
}
