import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/lib/core", () => ({
  write: vi.fn(async () => ({})),
  refreshAll: vi.fn(async () => undefined),
}));

import { refreshAll, write } from "@/lib/core";
import { MailConfirm, type EmailDoc } from "./MailConfirm";

const doc = (extra: Partial<EmailDoc> = {}): EmailDoc => ({
  id: 23,
  kind: "email",
  title: "投递邮件",
  body: "您好，附上简历。",
  to: "hr@example.com",
  cc: [],
  subject: "张三-产品经理实习生",
  attachment: "/tmp/张三-简历.pdf",
  draft: { folder: "Drafts", message_id: "<d1@qq.com>" },
  sent_at: null,
  ...extra,
} as EmailDoc);

afterEach(() => {
  cleanup();
  vi.mocked(write).mockClear();
  vi.mocked(refreshAll).mockClear();
});

describe("MailConfirm", () => {
  it("shows recipient, sender and attachment, and sends nothing until the user clicks 确认发送", async () => {
    render(<MailConfirm doc={doc()} from="me@qq.com" compact autoScroll />);
    expect(screen.getByText("hr@example.com")).toBeTruthy();
    expect(screen.getByText("me@qq.com")).toBeTruthy();
    expect(screen.getByText("张三-简历.pdf")).toBeTruthy();
    // Rendering (even with autoScroll in the chat) must never send.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(write).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("mail-send"));
    await waitFor(() => expect(write).toHaveBeenCalledWith("mail", { action: "send", doc_id: 23 }));
    expect(await screen.findByTestId("mail-confirm-sent")).toBeTruthy();
  });

  it("saves an edited subject before the send call, in that order", async () => {
    render(<MailConfirm doc={doc()} from="me@qq.com" />);
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "新标题" } });
    fireEvent.click(screen.getByTestId("mail-send"));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(vi.mocked(write).mock.calls[0]).toEqual(["save", { type: "doc", id: 23, data: { subject: "新标题", body: "您好，附上简历。" } }]);
    expect(vi.mocked(write).mock.calls[1]).toEqual(["mail", { action: "send", doc_id: 23 }]);
  });

  it("an already-sent doc renders as sent with no send button", () => {
    render(<MailConfirm doc={doc({ sent_at: "2026-12-08T10:00:00+08:00" })} from="me@qq.com" />);
    expect(screen.getByTestId("mail-confirm-sent")).toBeTruthy();
    expect(screen.queryByTestId("mail-send")).toBeNull();
  });
});
