import { describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Mail, Undo2 } from "lucide-react";
import { ConfirmCardPrimaryButton, ConfirmCardStatusLine, NotebookConfirmCard } from "./NotebookConfirmCard";
import { InlineConfirmCards, cardOwnersByKey, managedCardIds, type ConfirmCardRendererMap } from "./InlineConfirmCards";
const tools = <button type="button" aria-label="撤销"><Undo2 size={14} /></button>;
describe("NotebookConfirmCard", () => {
  it("renders a pending paper card and demotes an older card's primary action", () => {
    const first = render(
      <NotebookConfirmCard icon={Mail} title="邮件草稿" tools={tools} footer={<ConfirmCardPrimaryButton>确认发送</ConfirmCardPrimaryButton>}>
        <p>正文</p>
      </NotebookConfirmCard>,
    );
    expect(screen.getByText("邮件草稿")).toBeTruthy();
    expect(screen.getByRole("button", { name: "撤销" })).toBeTruthy();
    expect(screen.queryByText("已发送")).toBeNull();
    expect(screen.getByRole("button", { name: "确认发送" }).className).toContain("ou-button-primary");
    expect(first.container.querySelector(".ou-confirm-card")).toHaveAttribute("data-variant", "paper");
    cleanup();
    render(
      <NotebookConfirmCard icon={Mail} title="邮件草稿" isPrimaryActive={false} footer={<ConfirmCardPrimaryButton>确认发送</ConfirmCardPrimaryButton>}>
        <p>正文</p>
      </NotebookConfirmCard>,
    );
    expect(screen.getByRole("button", { name: "确认发送" }).className).toContain("ou-button-secondary");
  });
  it("hides edit tools on a terminal card and shows the real-state pill", () => {
    render(
      <NotebookConfirmCard icon={Mail} title="邮件草稿" terminal status={{ tone: "green", label: "已发送" }} tools={tools} terminalTools={<button type="button" aria-label="复制">复制</button>}>
        <p>正文</p>
      </NotebookConfirmCard>,
    );
    expect(screen.getByText("已发送")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
  });
  it("supports the note variant, embedded degradation and a quiet status line", () => {
    const { container } = render(
      <NotebookConfirmCard icon={Mail} title="候选经历" variant="note" embedded statusLine={<ConfirmCardStatusLine state="done">已入档</ConfirmCardStatusLine>}>
        <p>正文</p>
      </NotebookConfirmCard>,
    );
    const card = container.querySelector(".ou-confirm-card") as HTMLElement;
    expect(card.dataset).toMatchObject({ variant: "note", embedded: "true" });
    expect(screen.getByText("已入档")).toBeTruthy();
  });
});
describe("InlineConfirmCards", () => {
  it("mounts a slot per card and gives the ink-black primary only to the newest card", () => {
    const seen: boolean[] = [];
    const renderers: ConfirmCardRendererMap = {
      email_draft: ({ card, isPrimaryActive }) => {
        seen.push(isPrimaryActive);
        return <p data-testid="email-card">{card.kind === "email_draft" ? `${card.doc_id}:${String(isPrimaryActive)}` : ""}</p>;
      },
      memory_confirm: ({ isPrimaryActive }) => { seen.push(isPrimaryActive); return null; },
    };
    const { container } = render(<InlineConfirmCards cards={[{ kind: "email_draft", doc_id: 7 }, { kind: "memory_confirm", memory_id: 3 }]} renderers={renderers} />);
    expect(screen.getByTestId("email-card").textContent).toBe("7:false");
    expect(container.querySelector('[data-card-kind="memory_confirm"]')).toHaveAttribute("data-card-id", "3");
    expect(seen).toEqual([false, true]);
  });
  it("skips unregistered kinds for the primary and renders no empty wrapper", () => {
    const seen: Array<[string, boolean]> = [];
    const renderers: ConfirmCardRendererMap = {
      email_draft: ({ isPrimaryActive }) => { seen.push(["email", isPrimaryActive]); return null; },
    };
    const { container } = render(<InlineConfirmCards cards={[{ kind: "email_draft", doc_id: 7 }, { kind: "memory_confirm", memory_id: 3 }]} renderers={renderers} />);
    expect(seen).toEqual([["email", true]]);
    expect(container.querySelector('[data-card-kind="memory_confirm"]')).toBeNull();
    cleanup();
    const empty = render(<InlineConfirmCards cards={[{ kind: "memory_confirm", memory_id: 3 }]} renderers={{}} />);
    expect(empty.container.firstChild).toBeNull();
  });
  it("dedupes only registered kinds by entity; the latest message owns the card", () => {
    const messages = [
      { id: "m1", cards: [{ kind: "email_draft" as const, doc_id: 7 }] },
      { id: "m2", cards: [{ kind: "email_draft" as const, doc_id: 7 }, { kind: "memory_confirm" as const, memory_id: 3 }] },
    ];
    expect(cardOwnersByKey(messages)).toEqual(new Map([["email_draft:7", "m2"], ["memory_confirm:3", "m2"]]));
    expect(managedCardIds(messages, {})).toEqual({ docIds: new Set(), memoryIds: new Set() });
    const managed = managedCardIds(messages);
    expect([[...managed.docIds], [...managed.memoryIds]]).toEqual([[7], [3]]);
  });
});
