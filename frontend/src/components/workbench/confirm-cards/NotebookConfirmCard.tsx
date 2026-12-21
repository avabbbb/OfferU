"use client";

// The shared hand-account shell every interactive confirmation card sits in.
// One paper card: type icon + title, optional real-state tape Pill, compact icon
// tools, body slot, dashed foot with exactly one ink-black primary action.
// Pending cards carry no status Pill; terminal cards hide edit tools.

import { createContext, useContext, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { Button, Pill, StatusLine, type ButtonProps, type IslandState, type Tone } from "@/components/ui";
import { cx } from "@/components/ui/cx";

export type NotebookConfirmCardVariant = "paper" | "note";

export interface NotebookConfirmCardStatus {
  tone: Tone;
  label: ReactNode;
  title?: string;
}

export interface NotebookConfirmCardProps {
  /** Type icon: Mail / Trash2 / Shield / FileText / Search. */
  icon: LucideIcon;
  title: ReactNode;
  /** Terminal cards can drop the type icon when the artboard leads with the Pill only. */
  hideIcon?: boolean;
  /** Real state only (已发送 / 已取消 / 待投递); omit for pending cards. */
  status?: NotebookConfirmCardStatus;
  /** Where the real-state Pill sits; the sent artboard leads with it. */
  statusPlacement?: "after-title" | "before-title";
  /** Compact icon tools (undo / redo / paperclip / copy). Hidden when terminal. */
  tools?: ReactNode;
  /** Terminal-only tools (e.g. copy on a sent email); takes the slot when `terminal`. */
  terminalTools?: ReactNode;
  children: ReactNode;
  /** Bottom action row inside the dashed foot. */
  footer?: ReactNode;
  /** The newest pending card in the thread owns the only ink-black primary button. */
  isPrimaryActive?: boolean;
  /** Terminal card: edit tools disappear, content is read-only. */
  terminal?: boolean;
  variant?: NotebookConfirmCardVariant;
  /** Embedded in JobDetail / a sheet: warm control paper, soft border, no shadow. */
  embedded?: boolean;
  /** One quiet result line under the actions. */
  statusLine?: ReactNode;
  className?: string;
  "data-testid"?: string;
}

const PrimaryActionContext = createContext(true);

/** Whether this card is the newest pending card (its main action stays ink-black). */
export function useConfirmCardPrimary(): boolean {
  return useContext(PrimaryActionContext);
}

export function NotebookConfirmCard({
  icon: Icon,
  title,
  hideIcon = false,
  status,
  statusPlacement = "after-title",
  tools,
  terminalTools,
  children,
  footer,
  isPrimaryActive = true,
  terminal = false,
  variant = "paper",
  embedded = false,
  statusLine,
  className,
  "data-testid": testId,
}: NotebookConfirmCardProps) {
  const statusPill = status ? <Pill tone={status.tone} title={status.title}>{status.label}</Pill> : null;
  return (
    <PrimaryActionContext.Provider value={isPrimaryActive}>
      <section
        className={cx("ou-confirm-card", className)}
        data-variant={variant}
        data-embedded={embedded ? "true" : undefined}
        data-terminal={terminal ? "true" : undefined}
        data-testid={testId}
        aria-label={typeof title === "string" ? title : undefined}
      >
        <header className="ou-confirm-card-head">
          {statusPlacement === "before-title" && statusPill}
          <div className="ou-confirm-card-title">
            {!hideIcon && <Icon size={16} strokeWidth={1.9} aria-hidden className="ou-confirm-card-icon" />}
            <span>{title}</span>
          </div>
          {statusPlacement === "after-title" && statusPill}
          {(terminal ? terminalTools : tools) && (
            <div className="ou-confirm-card-tools">{terminal ? terminalTools : tools}</div>
          )}
        </header>
        <div className="ou-confirm-card-body">{children}</div>
        {(footer || statusLine) && (
          <footer className="ou-nb-card-foot ou-confirm-card-foot">
            {footer && <div className="ou-confirm-card-actions">{footer}</div>}
            {statusLine && <div className="ou-confirm-card-status-row">{statusLine}</div>}
          </footer>
        )}
      </section>
    </PrimaryActionContext.Provider>
  );
}

/** The one main action; demoted to secondary when an older pending card owns the ink. */
export function ConfirmCardPrimaryButton({ isPrimaryActive, ...props }: Omit<ButtonProps, "variant" | "size"> & { isPrimaryActive?: boolean }) {
  const contextActive = useConfirmCardPrimary();
  const active = isPrimaryActive ?? contextActive;
  return <Button {...props} variant={active ? "primary" : "secondary"} size="sm" />;
}

export function ConfirmCardStatusLine({
  state = "busy",
  children,
  testId,
}: {
  state?: IslandState;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <StatusLine state={state} className="ou-confirm-card-status" testId={testId}>
      {children}
    </StatusLine>
  );
}
