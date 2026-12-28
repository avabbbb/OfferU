import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";

const api = vi.hoisted(() => ({
  inboxFeed: vi.fn(),
  confirmInboxItem: vi.fn(),
  syncInbox: vi.fn(),
  undoInboxItem: vi.fn(),
}));
const ext = vi.hoisted(() => ({ current: null as null | Record<string, any> }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("@/lib/api", () => ({ careerOsApi: api }));
vi.mock("@/lib/core", () => ({ JOB_STATUS: { rejected: "未通过", offer: "offer" }, refreshAll: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/local/extensionMail", () => ({
  getExtensionMail: () => ext.current,
  stableEmailFingerprint: () => "fp",
  useExtensionMail: () => (ext.current
    ? [{ status: "ready", caps: ext.current.caps }, vi.fn(), vi.fn()]
    : [{ status: "missing" }, vi.fn(), vi.fn()]),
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
  ext.current = null;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  ext.current = null;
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

  it("renders a clickable confirm button for terminal_status and resolves the pending mail item", async () => {
    const item = { ...pending(0, 1), intent: "rejection", confirmation_kind: "terminal_status", proposed_status: "rejected" };
    api.inboxFeed.mockResolvedValue({ connected: false, account: null, items: [], pending_confirmations: [item] });
    api.confirmInboxItem.mockResolvedValue({});
    renderCard();
    const card = await screen.findByTestId("inbox-pending-m0");
    fireEvent.click(within(card).getByRole("button", { name: "确认改为「未通过」" }));
    await waitFor(() => expect(api.confirmInboxItem).toHaveBeenCalledWith({ email_key: "k0", action: "attach_job", job_id: 1 }));
  });
});

describe("PerceptibleInboxCard · 默认不抢焦点扫描（F07）", () => {
  it("auto sync defaults off, scanning defaults to snippet-only, and deep body read is explicit opt-in", async () => {
    const reminders = {
      enabled: true, tracked_count: 1, next_alarm_at: null, inbox_nudge_minutes: 180, last_synced_at: null,
      auto_sync_enabled: false, auto_sync_interval_minutes: 15, auto_sync_providers: ["outlook"],
      queued_emails_count: 0, processed_count: 0, last_auto_sync_at: null, recent_runs: [],
    };
    const syncReminders = vi.fn(async (payload: { auto_sync_enabled?: boolean }) => ({ ...reminders, auto_sync_enabled: payload.auto_sync_enabled ?? false }));
    const scanInbox = vi.fn(async () => ({
      ok: true, scanned_tabs: 1, stage2_fetched: 0,
      messages: [{
        provider: "outlook", from: "HR <hr@demo.com>", subject: "一面邀请", date: "今天", text: "列表摘要",
        links: [], url: "https://outlook.live.com/", messageId: "<msg-1@demo.com>",
      }],
    }));
    ext.current = {
      caps: { protocol: 1, version: "0.2.0", providers: [{ id: "outlook", label: "Outlook" }], provider: "outlook", scanInbox: true, reminders: true, autoInboxSync: true },
      remindersStatus: vi.fn(async () => reminders),
      syncReminders,
      scanInbox,
    };
    api.inboxFeed.mockResolvedValue({ connected: false, account: null, items: [], pending_confirmations: [] });
    api.syncInbox.mockResolvedValue({ items: [], summary: "已检查 1 封邮件", scanned_count: 1, job_related_count: 1, updated_count: 0, deduplicated_count: 0 });
    renderCard();
    const toggle = await screen.findByRole("button", { name: "后台自动同步：关" });
    fireEvent.click(toggle);
    await waitFor(() => expect(syncReminders).toHaveBeenCalledWith({ events: [], auto_sync_enabled: true }));

    fireEvent.click(screen.getByRole("button", { name: /立即扫描邮箱/ }));
    await waitFor(() => expect(scanInbox).toHaveBeenCalledTimes(1));
    expect(scanInbox).toHaveBeenLastCalledWith(expect.objectContaining({ fetchFullBody: false, openProvider: "outlook" }));
    await waitFor(() => expect(api.syncInbox).toHaveBeenCalledWith({
      account: "ext:outlook",
      emails: [expect.objectContaining({ message_id: "<msg-1@demo.com>", account: "ext:outlook" })],
    }));

    fireEvent.click(screen.getByRole("switch", { name: "深度读取邮件正文" }));
    fireEvent.click(screen.getByRole("button", { name: /立即扫描邮箱/ }));
    await waitFor(() => expect(scanInbox).toHaveBeenLastCalledWith(expect.objectContaining({ fetchFullBody: true })));
  });
});
