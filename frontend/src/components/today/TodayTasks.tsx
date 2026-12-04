"use client";

import Link from "next/link";
import { ArrowRight, Check, ExternalLink, RotateCw, X } from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { ActionHandoffCard } from "@/components/workbench/ActionHandoffCard";
import type { Overview } from "@/lib/core";
import { useTodayActions, type TodayAction } from "./useTodayActions";

const COUNT_WORD = ["", "一", "两", "三"];

function TaskRow({ action, primary, done, busy, onRun, onDismiss }: {
  action: TodayAction;
  primary: boolean;
  done: boolean;
  busy: boolean;
  onRun: () => void;
  onDismiss: () => void;
}) {
  return (
    <li className="ou-task" data-done={done || undefined} data-testid="today-task">
      <span className="ou-task-check" data-tone={action.tone} aria-hidden>{done && <Check size={14} strokeWidth={2.4} />}</span>
      <div className="ou-task-body">
        <p className="ou-task-title">{action.title}</p>
        <p className="ou-task-meta">
          <Pill tone={action.tone}>{action.tag}</Pill>
          <span className="ou-task-reason">{action.reason}</span>
        </p>
      </div>
      <div className="ou-task-actions">
        {action.externalUrl && (
          <a className="ou-icon-button" href={action.externalUrl} target="_blank" rel="noreferrer" aria-label="打开会议 / 测评链接">
            <ExternalLink size={15} aria-hidden />
          </a>
        )}
        {!done && (
          <Button variant={primary ? "primary" : "secondary"} size="sm" disabled={busy} onClick={onRun}>
            {action.primaryLabel}
          </Button>
        )}
        {action.href && (
          <Link className="ou-icon-button" href={action.href} aria-label={`查看「${action.title}」`}>
            <ArrowRight size={15} aria-hidden />
          </Link>
        )}
        <button type="button" className="ou-icon-button ou-task-dismiss" aria-label={`今天先不做「${action.title}」`} onClick={onDismiss}>
          <X size={14} aria-hidden />
        </button>
      </div>
    </li>
  );
}

/** 今天就做这三件：最多三件你能动手做的事，只有第一件用墨黑主按钮。 */
export function TodayTasks({ overview }: { overview: Overview }) {
  const { queue, run, dismiss, handoff, clearHandoff, doneIds, rethink, thinking } = useTodayActions(overview);
  const shown = queue.slice(0, 3);
  const running = handoff?.phase === "running";

  return (
    <section className="ou-today-sec" aria-labelledby="today-tasks-title" data-testid="today-tasks">
      <div className="ou-today-sec-head">
        <h2 id="today-tasks-title" className="ou-today-h2">
          {shown.length ? `今天就做这${COUNT_WORD[shown.length]}件` : "今天"}
        </h2>
        <button type="button" className="ou-today-link" disabled={thinking} onClick={() => void rethink()}>
          <RotateCw size={13} aria-hidden />
          {thinking ? "梳理中…" : "重新梳理"}
        </button>
      </div>
      {handoff && (
        <ActionHandoffCard state={handoff} onRetry={() => { const a = queue.find((x) => x.id === handoff.id); if (a) void run(a); }} onDismiss={clearHandoff} />
      )}
      {shown.length ? (
        <ul className="ou-task-list ou-spiral-card">
          <div className="ou-spiral-rings" aria-hidden><span className="ou-spiral-ring" /><span className="ou-spiral-ring" /><span className="ou-spiral-ring" /></div>
          {shown.map((action, index) => (
            <TaskRow
              key={action.id}
              action={action}
              primary={index === 0}
              done={Boolean(doneIds[action.id])}
              busy={running}
              onRun={() => void run(action)}
              onDismiss={() => void dismiss(action)}
            />
          ))}
        </ul>
      ) : (
        <ul className="ou-task-list ou-spiral-card">
          <div className="ou-spiral-rings" aria-hidden><span className="ou-spiral-ring" /><span className="ou-spiral-ring" /><span className="ou-spiral-ring" /></div>
          <li className="ou-task">
            <span className="ou-task-check" data-tone="gray" aria-hidden />
            <div className="ou-task-body">
              <p className="ou-task-title">{overview.next_step.title}</p>
              <p className="ou-task-meta"><span className="ou-task-reason">{overview.next_step.why}</span></p>
            </div>
            <div className="ou-task-actions">
              <Link className="ou-button ou-button-secondary ou-button-sm" href={overview.next_step.link}>去做</Link>
            </div>
          </li>
        </ul>
      )}
    </section>
  );
}
