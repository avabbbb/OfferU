import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";

const api = vi.hoisted(() => ({
  inboxFeed: vi.fn(),
  confirmInboxItem: vi.fn(),
  syncInbox: vi.fn(),
  undoInboxItem: vi.fn(),
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("@/lib/api", () => ({ careerOsApi: api }));
vi.mock("@/lib/core", () => ({ JOB_STATUS: { rejected: "未通过", offer: "offer" }, refreshAll: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/local/extensionMail", () => ({
  getExtensionMail: () => null,
  stableEmailFingerprint: () => "fp",
  useExtensionMail: () => [{ status: "missing" }, vi.fn()],
}));

import { PerceptibleInboxCard } from "./PerceptibleInboxCard";

function pending(index: number, candidates = 2) {
  return {
    email_id: `m${index}`,
    email_key: `k${index}`,
    subject: `【DemoCo】面试邀请 ${index}`,
    from: "hr@democo.com",
    intent: "interview_invite",
    needs_confirmation: true,
    confirmation_kind: "multi_job_ambiguous",
    company: "DemoCo",
    role_title: "",
    job_label: "DemoCo",
    change_ids: [],
    candidate_jobs: Array.from({ length: candidates }, (_, i) => ({ id: i + 1, label: `DemoCo · 岗位${i + 1}`, status: "applied" })),
  };
}

beforeEach(() => {
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.scrollIntoView ??= () => {};
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const renderCard = () => render(
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    <PerceptibleInboxCard />
  </SWRConfig>,
);

describe("PerceptibleInboxCard · 待你确认", () => {
  it("counts every pending mail, not just the 20 rendered", async () => {
    api.inboxFeed.mockResolvedValue({ connected: false, account: null, items: [], pending_confirmations: Array.from({ length: 25 }, (_, i) => pending(i)) });
    renderCard();
    expect(await screen.findByText("待你确认 · 25")).toBeInTheDocument();
    expect(screen.getAllByTestId(/^inbox-pending-m/)).toHaveLength(20);
  });

  it("every candidate job is reachable: two buttons, the rest in 其他岗位", async () => {
    api.inboxFeed.mockResolvedValue({ connected: false, account: null, items: [], pending_confirmations: [pending(0, 3)] });
    api.confirmInboxItem.mockResolvedValue({});
    renderCard();
    const card = await screen.findByTestId("inbox-pending-m0");
    expect(within(card).getByRole("button", { name: "归属 DemoCo · 岗位1" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "归属 DemoCo · 岗位2" })).toBeInTheDocument();
    const other = within(card).getByRole("combobox", { name: "归属到其他岗位" });
    expect(other.textContent).toContain("其他岗位 · 1");
    fireEvent.click(other);
    fireEvent.keyDown(other, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "DemoCo · 岗位3" }));
    await waitFor(() => expect(api.confirmInboxItem).toHaveBeenCalledWith({ email_key: "k0", action: "attach_job", job_id: 3 }));
  });

  it("no 其他岗位 select when there are at most two candidates", async () => {
    api.inboxFeed.mockResolvedValue({ connected: false, account: null, items: [], pending_confirmations: [pending(0, 2)] });
    renderCard();
    const card = await screen.findByTestId("inbox-pending-m0");
    expect(within(card).queryByRole("combobox")).toBeNull();
  });
});

describe("PerceptibleInboxCard · 确认卡写明将写入什么（W1-4）", () => {
  it("shows the proposed change, and 新建岗位 submits the company / role the user confirmed", async () => {
    const item = { ...pending(0, 0), intent: "offer", confirmation_kind: "new_job", role_title: "的全部", proposed_status: "offer", proposed_change: "将新建岗位「DemoCo · 的全部」，状态设为「offer」" };
    api.inboxFeed.mockResolvedValue({ connected: false, account: null, items: [], pending_confirmations: [item] });
    api.confirmInboxItem.mockResolvedValue({});
    renderCard();
    const card = await screen.findByTestId("inbox-pending-m0");
    expect(within(card).getByTestId("inbox-proposal-m0").textContent).toContain("状态设为「offer」");
    fireEvent.click(within(card).getByRole("button", { name: "新建岗位" }));
    fireEvent.change(within(card).getByRole("textbox", { name: "岗位名" }), { target: { value: "游戏策划" } });
    fireEvent.click(within(card).getByRole("button", { name: "确认新建" }));
    await waitFor(() => expect(api.confirmInboxItem).toHaveBeenCalledWith(expect.objectContaining({ action: "create_job", company: "DemoCo", role_title: "游戏策划" })));
  });
});

describe("PerceptibleInboxCard · 待确认与已更新分开数（M-4）", () => {
  it("a pasted mail that waits is not 已归档, the title counts 0 updates, and the card shows intent → target", async () => {
    const item = { ...pending(0, 1), intent: "rejection", confirmation_kind: "terminal_status", proposed_status: "rejected" };
    api.inboxFeed.mockResolvedValue({ connected: false, account: null, items: [item], pending_confirmations: [item] });
    api.syncInbox.mockResolvedValue({ items: [item], updated_count: 0, summary: "" });
    renderCard();
    const card = await screen.findByTestId("inbox-pending-m0");
    expect(within(card).getByText("流程结束")).toBeInTheDocument();
    expect(within(card).getByTestId("inbox-pending-target-m0").textContent).toContain("未通过");
    expect(screen.queryByText(/OfferU 已自动更新/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /粘贴邀约自动归档/ }));
    fireEvent.change(await screen.findByLabelText("邮件正文"), { target: { value: "很遗憾，本次不予录用。" } });
    fireEvent.click(screen.getByRole("button", { name: "立即识别并更新看板" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("1 封待你确认");
    expect(status.textContent).not.toContain("已归档");
  });
});
