"use client";

import { useState } from "react";
import { Check, CheckCheck, ChevronDown, ChevronUp, MoonStar, RotateCcw, X } from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { careerOsApi, type ProductDreamActionView, type ProductDreamPreviewView } from "@/lib/api";
import { refreshAll, write } from "@/lib/core";

const OP_TONE: Record<ProductDreamActionView["op"], "gray" | "orange" | "green"> = {
  MERGE: "gray",
  CORRECT: "orange",
  PROMOTE: "green",
};

const OP_SHORT: Record<ProductDreamActionView["op"], string> = {
  MERGE: "合并重复",
  CORRECT: "时间纠偏",
  PROMOTE: "收入档案",
};

/**
 * Local-First Product Dreaming Card on /profile — 3-Layer Progressive Disclosure:
 * - Layer 0 (default): quiet 1-line hand-drawn strip ("档案巡检") — zero rainbow tech pills.
 * - Layer 1 (expanded): concise action list with plain-Chinese reason + confirm/skip + 1-click undo.
 * - Layer 2 (on demand): click "核对原话对比" per item to inspect verbatim before/after text.
 */
export function ProductDreamingCard() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<ProductDreamPreviewView | null>(null);
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [expandedDiff, setExpandedDiff] = useState<Record<string, boolean>>({});
  const [undoBatches, setUndoBatches] = useState<number[][]>([]);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const runScan = async () => {
    setOpen(true);
    setLoading(true);
    setError("");
    setStatus("");
    try {
      const res = await careerOsApi.profileDreamPreview();
      setPreview(res);
      setSkipped({});
      setExpandedDiff({});
      setStatus(res.headline);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "档案巡检失败，请稍后重试。");
    } finally {
      setLoading(false);
    }
  };

  const applySelected = async (actionIds: string[], key: string) => {
    if (!actionIds.length) return;
    setBusyKey(key);
    setError("");
    try {
      const res = await careerOsApi.profileDreamApply(actionIds);
      if (res.change_ids.length > 0) {
        setUndoBatches((prev) => [...prev, res.change_ids]);
      }
      await refreshAll();
      const nextPreview = await careerOsApi.profileDreamPreview();
      setPreview(nextPreview);
      setStatus(
        nextPreview.status === "NOOP"
          ? `已完成 ${res.applied_count} 条整理，档案现在很干净；随时可一键撤销。`
          : `已完成 ${res.applied_count} 条整理并更新下方档案，剩余 ${nextPreview.actions.length} 条待你决定。`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "应用整理建议失败，档案未被修改。");
    } finally {
      setBusyKey(null);
    }
  };

  const handleUndo = async () => {
    const lastBatch = undoBatches[undoBatches.length - 1];
    if (!lastBatch?.length) return;
    setBusyKey("undo");
    setError("");
    try {
      // The backend applies one atomic batch op; one undo restores the whole consolidation.
      await write("undo", { change_id: lastBatch[0] });
      setUndoBatches((prev) => prev.slice(0, -1));
      await refreshAll();
      const refreshed = await careerOsApi.profileDreamPreview();
      setPreview(refreshed);
      setSkipped({});
      setStatus("↩ 已撤销刚刚的档案整理，所有经历恢复原状。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "撤销失败，可到「最近改动」手动回滚。");
    } finally {
      setBusyKey(null);
    }
  };

  const visibleActions = (preview?.actions ?? []).filter((a) => !skipped[a.id]);

  return (
    <section
      className="ou-sheet space-y-3 px-4 py-3"
      aria-label="档案巡检（Product Dreaming）"
      data-testid="product-dreaming-card"
    >
      {/* Layer 0: Quiet single-row hand-drawn entry strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <MoonStar size={14} aria-hidden className="shrink-0 text-[var(--ou-text-secondary)]" />
          <strong className="text-sm font-semibold text-[var(--ou-text-primary)]">档案巡检</strong>
          <span className="text-[var(--ou-text-secondary)]">
            {preview
              ? preview.status === "NOOP"
                ? "档案很干净，暂无重复或过时条目"
                : `发现 ${visibleActions.length} 处可整理（仅在本机处理）`
              : "按需检查重复草稿、过时面试备忘与待确认成果"}
          </span>
          {preview && (
            <Pill tone={preview.status === "NOOP" ? "green" : "yellow"} data-testid="dream-status-pill">
              {preview.status === "NOOP" ? "档案整洁" : `${visibleActions.length} 条建议`}
            </Pill>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {undoBatches.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busyKey !== null}
              onClick={() => void handleUndo()}
              data-testid="dream-undo-btn"
            >
              <RotateCcw size={12} aria-hidden />
              {busyKey === "undo" ? "撤销中…" : "撤销刚刚整理"}
            </Button>
          )}
          <Button
            variant={open ? "ghost" : "secondary"}
            size="sm"
            disabled={loading || busyKey !== null}
            onClick={() => void runScan()}
            data-testid="dream-scan-btn"
          >
            {loading ? "正在巡检…" : open ? "重新巡检" : "检查档案"}
          </Button>
          {open && (
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)} aria-label="收起档案巡检">
              <ChevronUp size={13} aria-hidden />
              收起
            </Button>
          )}
        </div>
      </div>

      {/* Layer 1: Expanded concise checklist */}
      {open && preview && (
        <div className="space-y-3 border-t border-[var(--ou-line-separator)] pt-3" data-testid="dream-preview-body">
          <div className="ou-canvas-well flex flex-wrap items-center justify-between gap-2 p-3">
            <div className="space-y-0.5 text-xs">
              <p className="font-semibold text-[var(--ou-text-primary)]" data-testid="dream-headline">
                {status || preview.headline}
              </p>
              <p className="tabular-nums text-[var(--ou-text-tertiary)]">
                本机扫描 {preview.stats.total_memories} 条经历（已确认 {preview.stats.confirmed_memories} · 待确认 {preview.stats.pending_memories}）· 仅存本机，绝不上传云端，随时可撤销
              </p>
            </div>
            {visibleActions.length > 0 && (
              <Button
                variant="primary"
                size="sm"
                disabled={busyKey !== null}
                onClick={() => void applySelected(visibleActions.map((a) => a.id), "all")}
                data-testid="dream-apply-all-btn"
              >
                <CheckCheck size={13} aria-hidden />
                {busyKey === "all" ? "整理中…" : `一键全部整理 (${visibleActions.length})`}
              </Button>
            )}
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-[var(--ou-tone-red-text)]">
              {error}
            </p>
          )}

          {visibleActions.length === 0 ? (
            <div className="ou-canvas-well space-y-1 p-3 text-xs" data-testid="dream-noop-box">
              <p className="font-semibold text-[var(--ou-tone-green-text)]">
                ✓ 档案已整洁（0 改动）：没有发现重复草稿、过期备忘或未确认的量化数据。
              </p>
              <p className="text-[var(--ou-text-secondary)]">
                现在去「简历」页对照目标岗位改写时，系统会直接引用已确认的真实经历。
              </p>
            </div>
          ) : (
            <div className="space-y-2.5" data-testid="dream-action-list">
              {visibleActions.map((act, idx) => {
                const isBusy = busyKey === act.id || busyKey === "all";
                const diffOpen = Boolean(expandedDiff[act.id]);
                return (
                  <article key={act.id} className="ou-diff-hunk" data-testid={`dream-action-${idx}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                        <Pill tone={OP_TONE[act.op]}>{OP_SHORT[act.op]}</Pill>
                        <strong className="text-[var(--ou-text-primary)]">{act.title}</strong>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => setSkipped((prev) => ({ ...prev, [act.id]: true }))}
                          data-testid={`dream-skip-${idx}`}
                        >
                          <X size={12} aria-hidden />
                          跳过
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void applySelected([act.id], act.id)}
                          data-testid={`dream-apply-${idx}`}
                        >
                          <Check size={12} aria-hidden />
                          {isBusy ? "整理中…" : "确认整理"}
                        </Button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ou-text-secondary)]">
                      <span>{act.why}</span>
                      <button
                        type="button"
                        onClick={() => setExpandedDiff((prev) => ({ ...prev, [act.id]: !prev[act.id] }))}
                        className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--ou-text-tertiary)] hover:text-[var(--ou-text-primary)] hover:underline"
                        data-testid={`dream-toggle-diff-${idx}`}
                      >
                        {diffOpen ? "收起原话对比" : "核对原话对比"}
                        {diffOpen ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
                      </button>
                    </div>

                    {/* Layer 2: On-demand verbatim before/after comparison */}
                    {diffOpen && (
                      <div className="space-y-1 pt-1" data-testid={`dream-diff-detail-${idx}`}>
                        <div className="ou-diff-del">- {act.before_preview}</div>
                        <div className="ou-diff-add">+ {act.after_preview}</div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
