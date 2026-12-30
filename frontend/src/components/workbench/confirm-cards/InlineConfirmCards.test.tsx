// Inline cards own the thread's single primary button; terminal cards must hand it back.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConversationCardRef } from "@/lib/api";
import { InlineConfirmCards, cardKey } from "./InlineConfirmCards";

const CARDS: ConversationCardRef[] = [
  { kind: "email_draft", doc_id: 11, job_id: null },
  { kind: "email_draft", doc_id: 12, job_id: null },
];

const renderers = {
  email_draft: ({ card, isPrimaryActive, terminalKey, onTerminalChange }: {
    card: ConversationCardRef;
    isPrimaryActive: boolean;
    terminalKey: string;
    onTerminalChange?: (key: string, terminal: boolean) => void;
  }) => (
    <button type="button" data-primary={isPrimaryActive} onClick={() => onTerminalChange?.(terminalKey, true)}>
      {card.kind === "email_draft" ? `card-${card.doc_id}` : "card"}
    </button>
  ),
};

afterEach(cleanup);

describe("InlineConfirmCards", () => {
  it("gives the primary button to the newest card only when no active key is supplied", () => {
    render(<InlineConfirmCards cards={CARDS} renderers={renderers} />);
    expect(screen.getByText("card-11").getAttribute("data-primary")).toBe("false");
    expect(screen.getByText("card-12").getAttribute("data-primary")).toBe("true");
  });

  it("lets the thread move the primary button back to an older pending card", () => {
    render(<InlineConfirmCards cards={CARDS} activeCardKey="email_draft:11" renderers={renderers} />);
    expect(screen.getByText("card-11").getAttribute("data-primary")).toBe("true");
    expect(screen.getByText("card-12").getAttribute("data-primary")).toBe("false");
  });

  it("marks no card primary when activeCardKey is explicitly null (approval card holds it)", () => {
    render(<InlineConfirmCards cards={CARDS} activeCardKey={null} renderers={renderers} />);
    expect(screen.getByText("card-11").getAttribute("data-primary")).toBe("false");
    expect(screen.getByText("card-12").getAttribute("data-primary")).toBe("false");
  });

  it("reports terminal state with the stable entity key", () => {
    const onTerminalChange = vi.fn();
    render(<InlineConfirmCards cards={CARDS} renderers={renderers} onTerminalChange={onTerminalChange} />);
    fireEvent.click(screen.getByText("card-11"));
    expect(onTerminalChange).toHaveBeenCalledWith(cardKey(CARDS[0]), true);
  });
});
