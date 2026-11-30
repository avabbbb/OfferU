"use client";

import { useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { AgentOrbIcon } from "./AgentWorkingOrb";

export type HandoffStepStatus = "pending" | "running" | "done" | "error";

export interface HandoffStep {
  id: string;
  label: string;
  detail?: string;
  status: HandoffStepStatus;
}

export interface HandoffExecutionState {
  id: string;
  title: string;
  subtitle?: string;
  phase: "running" | "awaiting_approval" | "completed" | "error";
  steps: HandoffStep[];
  summary?: string;
  evidence?: string[];
  resultHref?: string;
  resultLabel?: string;
  undoChangeId?: number | null;
  undoDone?: boolean;
  errorMessage?: string;
  startedAt: number;
  finishedAt?: number;
}

/**
 * Hark-style Visual Handoff & Action Outcome Card:
 * Turns an Action Button click into a transparent, interruptible, undoable execution flow:
 * running stages -> optional user approval -> concrete deliverable + 1-click Undo + progressive evidence disclosure.
 */
export function ActionHandoffCard({
  state,
  onUndo,
  onRetry,
  onApprove,
  onDismiss,
}: {
  state: HandoffExecutionState;
  onUndo?: () => Promise<void> | void;
  onRetry?: () => Promise<void> | void;
  onApprove?: () => Promise<void> | void;
  onDismiss?: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(state.phase === "running");
  const [undoing, setUndoing] = useState(false);

  const elapsedSec = Math.max(
    0,
    Math.round(((state.finishedAt ?? Date.now()) - state.startedAt) / 1000),
  );
  const reverted = Boolean(state.undoDone);
  const displayTitle = reverted
    ? `已撤销：${state.title.replace(/^已(?:确认|完成|更新)\s*/, "").replace(/生效$/, "")}`
    : state.title;

  const handleUndo = async () => {
    if (!onUndo || undoing) return;
    setUndoing(true);
    try {
      await onUndo();
    } finally {
      setUndoing(false);
    }
  };

  return (
    <section
      className="ou-sheet space-y-3 p-4"
      role="status"
      aria-live="polite"
      data-testid="action-handoff-card"
      data-phase={state.phase}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <div className="mt-0.5 shrink-0">
            {state.phase === "running" && <AgentOrbIcon state="working" />}
            {state.phase === "awaiting_approval" && (
              <ShieldCheck size={16} aria-hidden className="text-[var(--ou-color-orange)]" />
            )}
            {state.phase === "completed" && reverted && (
              <RotateCcw size={16} aria-hidden className="text-[var(--ou-text-secondary)]" />
            )}
            {state.phase === "completed" && !reverted && (
              <CheckCircle2 size={16} aria-hidden className="text-[var(--ou-tone-green-text)]" />
            )}
            {state.phase === "error" && (
              <AlertCircle size={16} aria-hidden className="text-[var(--ou-tone-red-text)]" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-semibold text-[var(--ou-text-primary)]">{displayTitle}</p>
              {state.phase === "running" && <Pill tone="purple">处理中</Pill>}
              {state.phase === "awaiting_approval" && <Pill tone="orange">等你确认</Pill>}
              {state.phase === "completed" && (
                <Pill tone={reverted ? "gray" : "green"}>{reverted ? "已撤销" : "已完成"}</Pill>
              )}
              {state.phase === "error" && <Pill tone="red">未能完成</Pill>}
            </div>
            {state.subtitle && !reverted && (
              <p className="text-xs text-[var(--ou-text-secondary)]">{state.subtitle}</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {elapsedSec > 0 && (
            <span className="text-xs tabular-nums text-[var(--ou-text-tertiary)]">
              {elapsedSec}s
            </span>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setDetailsOpen((v) => !v)}
            aria-expanded={detailsOpen}
          >
            {detailsOpen ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
            {detailsOpen ? "收起过程" : "查看过程"}
          </Button>
          {onDismiss && state.phase !== "running" && (
            <Button variant="ghost" size="sm" aria-label="关闭执行卡片" onClick={onDismiss}>
              <X size={13} aria-hidden />
            </Button>
          )}
        </div>
      </div>

      {state.summary && (
        <p className="text-xs leading-relaxed text-[var(--ou-text-primary)]">{state.summary}</p>
      )}
      {state.phase === "error" && state.errorMessage && (
        <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">
          {state.errorMessage}
        </p>
      )}

      {/* Visual real-time Handoff step timeline */}
      {(detailsOpen || state.phase === "running") && state.steps.length > 0 && (
        <ol className="space-y-1.5 border-t border-[var(--ou-line-separator)] pt-2.5" aria-label="执行步骤">
          {state.steps.map((step) => (
            <li key={step.id} className="flex items-start gap-2 text-xs">
              <span className="mt-0.5 shrink-0">
                {reverted ? (
                  <Circle size={12} aria-hidden className="text-[var(--ou-text-tertiary)]" />
                ) : step.status === "running" ? (
                  <AgentOrbIcon state="working" />
                ) : step.status === "done" ? (
                  <CheckCircle2 size={13} aria-hidden className="text-[var(--ou-tone-green-text)]" />
                ) : step.status === "error" ? (
                  <AlertCircle size={13} aria-hidden className="text-[var(--ou-tone-red-text)]" />
                ) : (
                  <Circle size={12} aria-hidden className="text-[var(--ou-text-tertiary)]" />
                )}
              </span>
              <span className={`min-w-0 flex-1 ${reverted ? "line-through text-[var(--ou-text-tertiary)]" : "text-[var(--ou-text-primary)]"}`}>
                {step.label}
                {step.detail && !reverted && (
                  <span className="ml-1.5 text-[var(--ou-text-secondary)]">· {step.detail}</span>
                )}
              </span>
            </li>
          ))}
          {reverted && (
            <li className="flex items-start gap-2 text-xs">
              <span className="mt-0.5 shrink-0">
                <RotateCcw size={12} aria-hidden className="text-[var(--ou-text-secondary)]" />
              </span>
              <span className="min-w-0 flex-1 font-medium text-[var(--ou-text-secondary)]">
                已恢复至操作前状态，原记录不受影响
              </span>
            </li>
          )}
        </ol>
      )}

      {detailsOpen && !reverted && (state.evidence?.length ?? 0) > 0 && (
        <div className="space-y-1 border-t border-[var(--ou-line-separator)] pt-2 text-xs text-[var(--ou-text-secondary)]">
          <p className="font-medium text-[var(--ou-text-primary)]">依据与核验</p>
          {state.evidence!.map((line, i) => (
            <p key={i}>• {line}</p>
          ))}
        </div>
      )}

      {/* Unified action footer: official .ou-button classes guarantee WCAG contrast */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {state.phase === "awaiting_approval" && onApprove && (
          <Button variant="primary" size="sm" onClick={() => void onApprove()}>
            确认执行
          </Button>
        )}
        {state.phase === "error" && onRetry && (
          <Button variant="secondary" size="sm" onClick={() => void onRetry()}>
            重试
          </Button>
        )}
        {state.phase === "completed" && !reverted && onUndo && (
          <Button variant="ghost" size="sm" disabled={undoing} onClick={() => void handleUndo()}>
            <RotateCcw size={13} aria-hidden />
            {undoing ? "撤销中…" : "撤销这项改动"}
          </Button>
        )}
        {state.phase === "completed" && !reverted && state.resultHref && (
          <Link href={state.resultHref} className="ou-button ou-button-primary ou-button-sm no-underline">
            <span>{state.resultLabel || "查看结果"}</span>
            <ArrowRight size={13} aria-hidden />
          </Link>
        )}
      </div>
    </section>
  );
}
