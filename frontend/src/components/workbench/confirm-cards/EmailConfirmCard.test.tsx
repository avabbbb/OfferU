import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  doc: { current: null as Record<string, unknown> | null },
  error: { current: null as unknown },
  resumes: { current: [] as Array<{ id: number; kind: string; title?: string }> },
  ext: { current: { status: "ready", caps: { provider: "gmail" } } as { status: string; caps?: { provider: string } } },
  write: vi.fn(async (..._args: unknown[]) => ({})),
  refreshAll: vi.fn(async () => undefined),
  status: vi.fn(),
  rewrite: vi.fn(),
  compose: vi.fn(async () => undefined),
  choose: vi.fn(async () => undefined),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => <a href={href} {...props}>{children}</a>,
}));
vi.mock("@/lib/core", () => ({
  useTool: (name: string) => name === "get"
    ? { data: mocks.doc.current ? { record: mocks.doc.current } : undefined, error: mocks.error.current }
    : { data: { items: mocks.resumes.current }, error: null },
  write: mocks.write,
  refreshAll: mocks.refreshAll,
  when: (iso: string) => iso.slice(0, 10),
}));
vi.mock("@/lib/mailClient", () => ({
  mailApi: { status: mocks.status, rewrite: mocks.rewrite },
  rewriteMailDraft: mocks.rewrite,
  isMailUnsupported: () => true,
}));
vi.mock("@/lib/local/extensionMail", () => ({
  useExtensionMail: () => [mocks.ext.current, mocks.choose],
  getExtensionMail: () => ({ compose: mocks.compose }),
  fileToAttachment: async () => null,
  MAX_ATTACHMENT_BYTES: 5 * 1024 * 1024,
  WEBMAIL_LABEL: { gmail: "Gmail", qq: "QQ 邮箱", "163": "网易 163 邮箱" },
  WEBMAIL_OPTIONS: [{ value: "gmail", label: "Gmail" }, { value: "qq", label: "QQ 邮箱" }],
}));
vi.mock("@/components/workbench/AgentMessageActions", () => ({ copyToClipboard: async () => true }));

import { EmailConfirmCard } from "./EmailConfirmCard";

const doc = (extra: Record<string, unknown> = {}) => ({
  id: 23,
  kind: "email",
  title: "投递邮件",
  job_id: 5,
  body: "您好，附上简历。",
  to: "hr@example.com",
  cc: [],
  bcc: [],
  subject: "张三-产品经理实习生",
  attachment: "/tmp/张三-简历.pdf",
  sent_at: null,
  updated_at: "2026-12-13T00:00:00+08:00",
  ...extra,
});

beforeEach(() => {
  mocks.doc.current = doc();
  mocks.error.current = null;
  mocks.resumes.current = [];
  mocks.ext.current = { status: "ready", caps: { provider: "gmail" } };
  mocks.status.mockResolvedValue({ account: { address: "me@qq.com" } });
  mocks.rewrite.mockResolvedValue({ subject: "新主题", body: "新正文" });
  mocks.write.mockClear();
  mocks.compose.mockClear();
  mocks.refreshAll.mockClear();
});
afterEach(() => cleanup());

describe("EmailConfirmCard", () => {
  it("edits the draft, undoes typing, and sends the latest fields through the mail tool", async () => {
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    const body = screen.getByLabelText("邮件正文") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "您好，附上简历。改一句" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "撤销" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect((screen.getByLabelText("邮件正文") as HTMLTextAreaElement).value).toBe("您好，附上简历。"));
    fireEvent.click(screen.getByRole("button", { name: "确认发送" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("mail", expect.objectContaining({ action: "send", doc_id: 23, to: "hr@example.com", subject: "张三-产品经理实习生", cc: "", bcc: "" })));
  });

  it("re-syncs the form when the same doc is re-drafted (updated_at changes)", async () => {
    const { rerender } = render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    mocks.doc.current = doc({ subject: "新主题", body: "新正文", updated_at: "2026-12-13T01:00:00+08:00" });
    rerender(<EmailConfirmCard docId={23} jobId={5} />);
    await waitFor(() => expect(screen.getByDisplayValue("新主题")).toBeTruthy());
    expect((screen.getByLabelText("邮件正文") as HTMLTextAreaElement).value).toBe("新正文");
  });

  it("rewrites inline with a preset and can undo it", async () => {
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    fireEvent.click(screen.getByRole("button", { name: /帮我写/ }));
    fireEvent.click(screen.getByRole("button", { name: "更简短" }));
    await waitFor(() => expect(mocks.rewrite).toHaveBeenCalledWith(expect.objectContaining({ preset: "concise", doc_id: 23 })));
    expect((screen.getByLabelText("邮件正文") as HTMLTextAreaElement).value).toBe("新正文");
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect((screen.getByLabelText("邮件正文") as HTMLTextAreaElement).value).toBe("您好，附上简历。"));
  });

  it("renders a read-only sent stamp with copy and the job link", async () => {
    mocks.doc.current = doc({ sent_at: "2026-12-13T10:00:00+08:00" });
    render(<EmailConfirmCard docId={23} jobId={5} />);
    expect(await screen.findByText("已发送")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认发送" })).toBeNull();
    expect(screen.getByRole("button", { name: "复制邮件" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看岗位" })).toHaveAttribute("href", "/jobs/5");
    expect(screen.getByRole("link", { name: "查看岗位" }).className).toContain("ou-button-secondary");
    expect(screen.getByText(/已通过邮箱发出/)).toHaveAttribute("data-tone", "green");
  });

  it("marks undo as dirty and persists it before sending", async () => {
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    fireEvent.change(screen.getByLabelText("邮件正文"), { target: { value: "您好，附上简历。改一句" } });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    mocks.write.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    fireEvent.click(screen.getByRole("button", { name: "确认发送" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("mail", expect.objectContaining({ action: "send" })));
    const calls = mocks.write.mock.calls.map((call) => call[0]);
    expect(calls.indexOf("save")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("save")).toBeLessThan(calls.indexOf("mail"));
    expect(mocks.write).toHaveBeenCalledWith("save", expect.objectContaining({
      id: 23,
      data: expect.objectContaining({ body: "您好，附上简历。" }),
    }));
  });

  it("shows the newly picked PDF instead of the previous attachment and rejects files over 5 MB", async () => {
    mocks.status.mockRejectedValue(Object.assign(new Error("只在桌面版"), { status: 501, code: "unsupported" }));
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(input, { target: { files: [new File(["pdf"], "新版简历.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(screen.getByText("新版简历.pdf")).toBeTruthy());
    expect(screen.queryByText("张三-简历.pdf")).toBeNull();

    fireEvent.change(input, { target: { files: [new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.pdf", { type: "application/pdf" })] } });
    await waitFor(() => expect(screen.getByText(/PDF 超过 5 MB/)).toBeTruthy());
  });

  it("focuses this card's resume select from the desktop paperclip and disables it without resumes", async () => {
    const { unmount } = render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    expect(screen.getByRole("button", { name: "存回草稿箱" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "附件" }) as HTMLButtonElement).disabled).toBe(true);
    unmount();

    mocks.resumes.current = [{ id: 8, kind: "resume", title: "主简历" }];
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    const clip = screen.getByRole("button", { name: "附件" });
    expect((clip as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(clip);
    expect(screen.getByRole("combobox", { name: "替换简历附件" })).toHaveFocus();
  });

  it("disables the web inline PDF picker when the browser extension is not ready", async () => {
    mocks.status.mockRejectedValue(Object.assign(new Error("只在桌面版"), { status: 501, code: "unsupported" }));
    mocks.ext.current = { status: "missing" };
    mocks.doc.current = doc({ attachment: null });
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    expect((screen.getByRole("button", { name: "附件" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "选择 PDF" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("does not claim a job was advanced when sending a reply without a job", async () => {
    mocks.doc.current = doc({ job_id: null });
    render(<EmailConfirmCard docId={23} jobId={null} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    fireEvent.click(screen.getByRole("button", { name: "确认发送" }));
    await waitFor(() => expect(screen.getByText("已发送")).toBeTruthy());
    expect(screen.queryByText(/推进至已投递/)).toBeNull();
  });

  it("renders the deleted terminal state when SWR keeps a stale doc beside a 404 error", async () => {
    mocks.doc.current = doc();
    mocks.error.current = { status: 404, message: "文档不存在" };
    render(<EmailConfirmCard docId={23} jobId={5} />);
    expect(await screen.findByText(/这封邮件草稿已被删除/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "确认发送" })).toBeNull();
  });

  it("resets local deleted state when re-pointed at a new draft", async () => {
    mocks.doc.current = doc({ cancelled_at: "2026-12-13T10:00:00+08:00" });
    const { rerender } = render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByText("已取消");
    fireEvent.click(screen.getByRole("button", { name: "删除草稿" }));
    await screen.findByText(/这封邮件草稿已被删除/);
    expect(mocks.refreshAll).toHaveBeenCalled();

    mocks.doc.current = doc({ id: 24, subject: "新草稿主题", cancelled_at: null, updated_at: "2026-12-13T11:00:00+08:00" });
    rerender(<EmailConfirmCard docId={24} jobId={5} />);
    expect(await screen.findByDisplayValue("新草稿主题")).toBeTruthy();
  });

  it("cancels a draft and can reopen a cancelled one", async () => {
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    fireEvent.click(screen.getByRole("button", { name: "取消草稿" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("save", expect.objectContaining({ id: 23, data: expect.objectContaining({ cancelled_at: expect.any(String) }) })));
    cleanup();
    mocks.doc.current = doc({ cancelled_at: "2026-12-13T10:00:00+08:00" });
    render(<EmailConfirmCard docId={23} jobId={5} />);
    expect(await screen.findByText("已取消")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新编辑" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("save", expect.objectContaining({ id: 23, data: { cancelled_at: null } })));
  });

  it("opens the webmail draft from the primary split button when the desktop mailbox is absent", async () => {
    mocks.status.mockRejectedValue(Object.assign(new Error("只在桌面版"), { status: 501, code: "unsupported" }));
    mocks.doc.current = doc({ bcc: ["audit@example.com"] });
    render(<EmailConfirmCard docId={23} jobId={5} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    fireEvent.click(screen.getByRole("button", { name: /在 Gmail 中打开草稿/ }));
    await waitFor(() => expect(mocks.compose).toHaveBeenCalledWith(expect.objectContaining({ provider: "gmail", bcc: ["audit@example.com"], to: "hr@example.com" })));
    expect(mocks.write).toHaveBeenCalledWith("save", expect.objectContaining({ id: 23, data: expect.objectContaining({ cc: [], bcc: ["audit@example.com"] }) }));
    cleanup();
    render(<EmailConfirmCard docId={23} jobId={5} isPrimaryActive={false} />);
    await screen.findByDisplayValue("张三-产品经理实习生");
    expect(screen.getByRole("button", { name: /在 Gmail 中打开草稿/ }).className).toContain("ou-button-secondary");
  });
});
