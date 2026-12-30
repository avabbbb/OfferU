"use client";

// Mount point for inline confirmation cards under an assistant message.
// Part 2 registers no business cards yet; Part 3 (email) and Part 6A (memory)
// fill CARD_RENDERERS. Each card is rendered once per entity: a pause message
// and its continuation may both reference the same draft, so the latest owner wins.

import type { ReactNode } from "react";

import type { ConversationCardRef } from "@/lib/api";
import { cx } from "@/components/ui/cx";
import { EmailConfirmCard } from "./EmailConfirmCard";
import { MemoryConfirmCard } from "./MemoryConfirmCard";

export interface ConfirmCardRenderProps {
  card: ConversationCardRef;
  /** This card is the newest pending card in the thread. */
  isPrimaryActive: boolean;
  /** Stable entity key, reported back when the card reaches a terminal state. */
  terminalKey: string;
  onTerminalChange?: (key: string, terminal: boolean) => void;
}

export type ConfirmCardRenderer = (props: ConfirmCardRenderProps) => ReactNode;
export type ConfirmCardRendererMap = Partial<Record<ConversationCardRef["kind"], ConfirmCardRenderer>>;

export const cardKey = (card: ConversationCardRef): string =>
  card.kind === "email_draft" ? `email_draft:${card.doc_id}` : `memory_confirm:${card.memory_id}`;

const cardId = (card: ConversationCardRef): number => (card.kind === "email_draft" ? card.doc_id : card.memory_id);

/** Registered by the business cards; email is Part 3, memory is Part 6A. */
export const CONFIRM_CARD_RENDERERS: ConfirmCardRendererMap = {
  email_draft: ({ card, isPrimaryActive, terminalKey, onTerminalChange }) => (
    card.kind === "email_draft"
      ? <EmailConfirmCard docId={card.doc_id} jobId={card.job_id} isPrimaryActive={isPrimaryActive} terminalKey={terminalKey} onTerminalChange={onTerminalChange} />
      : null
  ),
  memory_confirm: ({ card, isPrimaryActive, terminalKey, onTerminalChange }) => (
    card.kind === "memory_confirm"
      ? <MemoryConfirmCard memoryId={card.memory_id} isPrimaryActive={isPrimaryActive} terminalKey={terminalKey} onTerminalChange={onTerminalChange} />
      : null
  ),
};

export function InlineConfirmCards({
  cards,
  isPrimaryActive = true,
  activeCardKey,
  onTerminalChange,
  renderers = CONFIRM_CARD_RENDERERS,
  className,
}: {
  cards: ConversationCardRef[];
  isPrimaryActive?: boolean;
  /** The one key that owns the thread's ink-black primary button; `null` means none (e.g. approval card pending). */
  activeCardKey?: string | null;
  onTerminalChange?: (key: string, terminal: boolean) => void;
  /** Test / future extension seam. */
  renderers?: ConfirmCardRendererMap;
  className?: string;
}) {
  const visible = cards.filter((card) => Boolean(renderers[card.kind]));
  if (!visible.length) return null;
  // One ink-black primary per thread: the newest still-pending card keeps it.
  const activeKey = activeCardKey !== undefined
    ? activeCardKey
    : (isPrimaryActive ? cardKey(visible[visible.length - 1]) : null);
  return (
    <div className={cx("space-y-2", className)}>
      {visible.map((card) => {
        const render = renderers[card.kind]!;
        const key = cardKey(card);
        return (
          <div key={key} data-card-kind={card.kind} data-card-id={cardId(card)}>
            {render({ card, isPrimaryActive: key === activeKey, terminalKey: key, onTerminalChange })}
          </div>
        );
      })}
    </div>
  );
}

/** Latest message that references each card entity; a card renders only under its latest owner. */
export function cardOwnersByKey(messages: ReadonlyArray<{ id: string; cards?: ConversationCardRef[] }>): Map<string, string> {
  const owners = new Map<string, string>();
  for (const message of messages) {
    for (const card of message.cards ?? []) owners.set(cardKey(card), message.id);
  }
  return owners;
}

/** Entity ids already rendered by inline cards, so AgentOutputPanels can drop its duplicate rows. */
export function managedCardIds(
  messages: ReadonlyArray<{ cards?: ConversationCardRef[] }>,
  renderers: ConfirmCardRendererMap = CONFIRM_CARD_RENDERERS,
): { docIds: Set<number>; memoryIds: Set<number> } {
  const docIds = new Set<number>();
  const memoryIds = new Set<number>();
  for (const message of messages) {
    for (const card of message.cards ?? []) {
      if (!renderers[card.kind]) continue;
      if (card.kind === "email_draft") docIds.add(card.doc_id);
      else memoryIds.add(card.memory_id);
    }
  }
  return { docIds, memoryIds };
}
