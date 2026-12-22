"use client";

import { useState } from "react";
import Link from "next/link";
import { Briefcase, Calendar, Check, ExternalLink, FileText, Pin, RotateCcw } from "lucide-react";

import { Button, Pill, type Tone } from "@/components/ui";
import { agentSupportApi, careerOsApi } from "@/lib/api";
import { EVENT_KIND, JOB_STATUS, write, type EventKind, type JobStatus } from "@/lib/core";
import type { ToolExecutionState } from "@/lib/embeddedAgentStream";
import { extractOutputPanels } from "@/lib/agentToolPresentation";
import { docNextSteps, jobNextSteps } from "@/lib/agentNextSteps";

const DOC_KIND_LABEL: Record<string, string> = {
  resume: "简历",
  evaluation: "岗位评估",
  research: "公司调研",
  apply_chat: "网申问答",
  email: "邮件草稿",
  review: "面试复盘",
  note: "笔记",
};

function scoreTone(score: number): Tone {
  if (score >= 80) return "green";
  if (score >= 65) return "blue";
  return "orange";
}

/**
 * Hark-style interactive output panels: turns real tool writes / evaluations in an Agent turn
 * into clickable mini-cards (Job, Event, Doc, Memory confirm, Undo strip) directly in the stream.
 */
export function AgentOutputPanels({
  executions,
  onPrompt,
  managedEntityIds,
}: {
  executions: Record<string, ToolExecutionState>;
  onPrompt?: (prompt: string, jobId?: number | null) => void;
  /** Entity ids already rendered by inline confirmation cards; those panel rows are dropped. */
  managedEntityIds?: { docIds?: ReadonlySet<number>; memoryIds?: ReadonlySet<number> };
}) {
  const model = extractOutputPanels(Object.values(executions));
  const docs = model.docs.filter((doc) => !managedEntityIds?.docIds?.has(doc.id));
  const pendingMemories = model.pendingMemories.filter((memory) => !managedEntityIds?.memoryIds?.has(memory.id));
  const [doneEvents, setDoneEvents] = useState<Record<number, boolean>>({});
  const [confirmedMemories, setConfirmedMemories] = useState<Record<number, boolean>>({});
  const [undoneChanges, setUndoneChanges] = useState<Record<number, boolean>>({});
  const [pinnedPanelTitle, setPinnedPanelTitle] = useState("");
  const [busyKey, setBusyKey] = useState("");
  const [error, setError] = useState("");

  const canPinToHome = model.jobs.length > 0 || model.events.length > 0;

  const pinToHomePanel = async () => {
    setBusyKey("pin-home");
    setError("");
    try {
      const isJobs = model.jobs.length > 0;
      const title = isJobs ? "对话关注的岗位投递漏斗" : "临近笔面试与待办追踪";
      const spec = isJobs
        ? { view_type: "funnel_progress", subtitle: "从对话一键固定 · 实时同步本地岗位库", pinned: true, size: "wide" }
        : { view_type: "upcoming_timeline", subtitle: "从对话一键固定 · 实时同步本地日程", pinned: true, size: "compact" };
      await careerOsApi.savePanel({ title, spec });
      setPinnedPanelTitle(title);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "固定到首页面板失败");
    } finally {
      setBusyKey("");
    }
  };

  const hasContent = model.jobs.length > 0
    || model.events.length > 0
    || docs.length > 0
    || pendingMemories.length > 0
    || model.changes.length > 0;
  if (!hasContent) return null;

  const markEventDone = async (id: number) => {
    setBusyKey(`event:${id}`);
    setError("");
    try {
      await write("save", { type: "event", id, data: { done: true } });
      setDoneEvents((prev) => ({ ...prev, [id]: true }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "标记完成失败");
    } finally {
      setBusyKey("");
    }
  };

  const confirmMemory = async (id: number) => {
    setBusyKey(`memory:${id}`);
    setError("");
    try {
      await agentSupportApi.confirmMemoryFact(id);
      setConfirmedMemories((prev) => ({ ...prev, [id]: true }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "确认记忆失败");
    } finally {
      setBusyKey("");
    }
  };

  const undo = async (changeId: number) => {
    setBusyKey(`undo:${changeId}`);
    setError("");
    try {
      await write("undo", { change_id: changeId });
      setUndoneChanges((prev) => ({ ...prev, [changeId]: true }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "撤销失败");
    } finally {
      setBusyKey("");
    }
  };

  return (
    <div className="space-y-2" data-testid="agent-output-panels">
      {model.jobs.map((job) => (
        <div key={`job-${job.id}`} className="ou-sheet space-y-2 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Briefcase size={14} aria-hidden className="shrink-0 text-[var(--ou-text-secondary)]" />
              <span className="truncate text-xs font-semibold text-[var(--ou-text-primary)]">
                {[job.company, job.title].filter(Boolean).join(" · ")}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {typeof job.score === "number" && <Pill tone={scoreTone(job.score)}>{job.score} 分</Pill>}
              {job.status && <Pill tone="gray">{JOB_STATUS[job.status as JobStatus] ?? job.status}</Pill>}
            </div>
          </div>
          {job.reason && (
            <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">{job.reason}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/jobs/${job.id}`} className="ou-button ou-button-secondary ou-button-sm">
              查看岗位
            </Link>
            {onPrompt && jobNextSteps(job).map((step) => (
              <Button key={step.label} variant="ghost" size="sm" onClick={() => onPrompt(step.prompt, step.jobId)} data-testid="agent-next-step">
                {step.label}
              </Button>
            ))}
          </div>
        </div>
      ))}

      {model.events.map((event) => {
        const isDone = Boolean(event.done || doneEvents[event.id]);
        return (
          <div key={`event-${event.id}`} className="ou-sheet space-y-2 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Calendar size={14} aria-hidden className="shrink-0 text-[var(--ou-text-secondary)]" />
                <span className="truncate text-xs font-semibold text-[var(--ou-text-primary)]">{event.title}</span>
              </div>
              {event.kind && <Pill tone="orange">{EVENT_KIND[event.kind as EventKind] ?? event.kind}</Pill>}
            </div>
            {event.at && (
              <p className="text-xs text-[var(--ou-text-secondary)]">{event.at.replace("T", " ")}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {!isDone ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busyKey === `event:${event.id}`}
                  onClick={() => void markEventDone(event.id)}
                >
                  <Check size={13} aria-hidden />
                  标记完成
                </Button>
              ) : (
                <Pill tone="green">已完成</Pill>
              )}
              {event.url && (
                <a
                  href={event.url}
                  target="_blank"
                  rel="noreferrer"
                  className="ou-button ou-button-ghost ou-button-sm"
                >
                  <ExternalLink size={13} aria-hidden />
                  打开链接
                </a>
              )}
            </div>
          </div>
        );
      })}

      {docs.map((doc) => {
        const target = doc.kind === "resume" ? `/resume/${doc.id}` : doc.jobId ? `/jobs/${doc.jobId}` : "/resume";
        return (
          <div key={`doc-${doc.id}`} className="ou-sheet space-y-2 p-3">
            <div className="flex min-w-0 items-center gap-1.5">
              <FileText size={14} aria-hidden className="shrink-0 text-[var(--ou-text-secondary)]" />
              <span className="truncate text-xs font-semibold text-[var(--ou-text-primary)]">{doc.title}</span>
              <span className="shrink-0"><Pill tone="purple">{DOC_KIND_LABEL[doc.kind] ?? doc.kind}</Pill></span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link href={target} className="ou-button ou-button-secondary ou-button-sm">
                打开文档
              </Link>
              {onPrompt && docNextSteps(doc).map((step) => (
                <Button key={step.label} variant="ghost" size="sm" onClick={() => onPrompt(step.prompt, step.jobId)} data-testid="agent-next-step">
                  {step.label}
                </Button>
              ))}
            </div>
          </div>
        );
      })}

      {pendingMemories.length > 0 && (
        <div className="ou-sheet space-y-2 p-3">
          <p className="text-xs font-medium text-[var(--ou-text-secondary)]">新记录的待确认记忆</p>
          <div className="space-y-1.5">
            {pendingMemories.map((memory) => {
              const confirmed = Boolean(confirmedMemories[memory.id]);
              return (
                <div key={`mem-${memory.id}`} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate text-xs text-[var(--ou-text-primary)]">{memory.title}</span>
                  {confirmed ? (
                    <Pill tone="green">已确认</Pill>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busyKey === `memory:${memory.id}`}
                      onClick={() => void confirmMemory(memory.id)}
                    >
                      <Check size={13} aria-hidden />
                      确认生效
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {model.changes.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ou-text-secondary)]">
          {model.changes.map((change) => (
            <span key={`chg-${change.changeId}`} className="inline-flex items-center gap-1">
              <span>已写入 {change.summary}</span>
              {undoneChanges[change.changeId] ? (
                <Pill tone="gray">已撤销</Pill>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busyKey === `undo:${change.changeId}`}
                  onClick={() => void undo(change.changeId)}
                >
                  <RotateCcw size={12} aria-hidden />
                  撤销
                </Button>
              )}
            </span>
          ))}
        </div>
      )}

      {canPinToHome && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          {pinnedPanelTitle ? (
            <Pill tone="green">已固定「{pinnedPanelTitle}」到首页数据面板（实时自动更新）</Pill>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={busyKey === "pin-home"}
              onClick={() => void pinToHomePanel()}
              data-testid="pin-chat-output-panel"
            >
              <Pin size={12} aria-hidden />
              {busyKey === "pin-home" ? "正在固定…" : "固定到首页数据面板"}
            </Button>
          )}
        </div>
      )}

      {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
    </div>
  );
}
