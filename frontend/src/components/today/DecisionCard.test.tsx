import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SWRConfig } from "swr";

const api = vi.hoisted(() => ({
  backgroundTasks: vi.fn(),
  controlBackgroundTask: vi.fn(),
  inboxFeed: vi.fn(),
  confirmInboxItem: vi.fn(),
  confirmMemory: vi.fn(async () => ({ record: { id: 3, confirmed: true }, change_id: 11 })),
}));
const core = vi.hoisted(() => ({
  jobs: [] as Array<Record<string, unknown>>,
  memories: [] as Array<Record<string, unknown>>,
  write: vi.fn(),
}));
const approvals = vi.hoisted(() => ({
  list: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  retry: vi.fn(),
  dismiss: vi.fn(),
}));
const board = vi.hoisted(() => ({
  list: vi.fn(),
  draft: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  careerOsApi: api,
  extensionApprovalsApi: approvals,
  boardFollowupApi: board,
}));
vi.mock("@/lib/agentStatus", () => ({ useAgentStatus: () => ({ pending: [], asking: null }) }));
vi.mock("@/lib/agentCompose", () => ({ openAgentRail: vi.fn() }));
vi.mock("@/lib/core", () => ({
  JOB_STATUS: { saved: "待投", ready: "待投", applied: "已投递", rejected: "未通过", offer: "offer", closed: "不投了" },
  MEMORY_KIND: { project: "项目", preference: "偏好" },
  useTool: (_name: string, args: Record<string, unknown>) => ({
    data: { items: args?.type === "job" ? core.jobs : core.memories },
    mutate: vi.fn(),
  }),
  write: core.write,
}));

import { DecisionCard } from "./DecisionCard";

const emptyFeed = {
  connected: false,
  account: null,
  cursor: null,
  last_synced_at: null,
  items: [],
  pending_confirmations: [],
};

beforeEach(() => {
  core.jobs = [];
  core.memories = [];
  core.write.mockReset();
  core.write.mockResolvedValue({});
  api.backgroundTasks.mockReset();
  api.backgroundTasks.mockResolvedValue({ tasks: [] });
  api.controlBackgroundTask.mockReset();
  api.controlBackgroundTask.mockResolvedValue({});
  api.inboxFeed.mockReset();
  api.inboxFeed.mockResolvedValue(emptyFeed);
  api.confirmInboxItem.mockReset();
  api.confirmInboxItem.mockResolvedValue({ item: {}, change_ids: [] });
  api.confirmMemory.mockClear();
  approvals.list.mockReset();
  approvals.list.mockResolvedValue({ items: [], expired: [] });
  approvals.approve.mockReset();
  approvals.approve.mockResolvedValue({});
  approvals.reject.mockReset();
  approvals.reject.mockResolvedValue({});
  approvals.retry.mockReset();
  approvals.retry.mockResolvedValue({});
  approvals.dismiss.mockReset();
  approvals.dismiss.mockResolvedValue({ ok: true, removed: true });
  board.list.mockReset();
  board.list.mockResolvedValue({ items: [], counts: { hr_replied: 0, stale_applied: 0, upcoming_interview: 0 }, generated_at: "" });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const renderCard = () => render(
  <MemoryRouter>
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <DecisionCard />
    </SWRConfig>
  </MemoryRouter>,
);

describe("等你决定：熔断暂停的后台任务", () => {
  it("带原因的暂停任务出现在这里，可以一键恢复；手动暂停的不出现", async () => {
    api.backgroundTasks.mockResolvedValue({ tasks: [
      { task_id: "t1", status: "paused", error: "模型服务不可用（API Key 无效），已暂停后台任务；去「设置 › 模型服务」修好后恢复" },
      { task_id: "t2", status: "paused", error: "" },
    ] });
    api.controlBackgroundTask.mockResolvedValue({});
    renderCard();
    expect(await screen.findByText("1 个后台任务因模型出错已暂停")).toBeTruthy();
    expect(screen.getByText(/API Key 无效/)).toBeTruthy();
    fireEvent.click(screen.getByText("已修好，恢复"));
    await waitFor(() => expect(api.controlBackgroundTask).toHaveBeenCalledWith("t1", "resume"));
    expect(api.controlBackgroundTask).toHaveBeenCalledTimes(1);
  });
});

describe("等你决定：插件 24 小时审批与过期重试", () => {
  it("loads expired approvals, shows the 24h copy, and approves pending requests", async () => {
    approvals.list.mockResolvedValue({
      items: [{
        id: "a1", method: "POST", path: "/api/tools/save", created_at: "", expires_at: "",
        status: "pending", action_label: "浏览器插件想要：保存岗位", preview_lines: ["岗位：DemoCo"],
      }],
      expired: [],
    });
    renderCard();
    const card = await screen.findByTestId("extension-approval");
    expect(approvals.list).toHaveBeenCalledWith({ includeExpired: true });
    expect(card.textContent).toContain("24 小时内有效，过期后可在此重试");
    expect(card.textContent).not.toContain("5 分钟");
    fireEvent.click(within(card).getByRole("button", { name: "允许这一次" }));
    await waitFor(() => expect(approvals.approve).toHaveBeenCalledWith("a1"));
  });

  it("renders expired / failed approvals with 重试执行 and 清除 actions", async () => {
    approvals.list.mockResolvedValue({
      items: [],
      expired: [
        { id: "e1", method: "POST", path: "/api/tools/save", created_at: "", expires_at: "", status: "expired", action_label: "浏览器插件想要：保存岗位", preview_lines: ["岗位：DemoCo"] },
        { id: "e2", method: "POST", path: "/api/tools/save", created_at: "", expires_at: "", status: "failed", action_label: "浏览器插件想要：保存岗位", preview_lines: ["岗位：Other"], error: "HTTP 500" },
      ],
    });
    renderCard();
    const cards = await screen.findAllByTestId("extension-approval-expired");
    expect(cards).toHaveLength(2);
    expect(cards[1].textContent).toContain("HTTP 500");
    fireEvent.click(within(cards[0]).getByRole("button", { name: "重试执行" }));
    await waitFor(() => expect(approvals.retry).toHaveBeenCalledWith("e1"));
    fireEvent.click(within(cards[1]).getByRole("button", { name: "清除" }));
    await waitFor(() => expect(approvals.dismiss).toHaveBeenCalledWith("e2"));
  });
});

describe("等你决定：邮箱终态确认与站内跟进", () => {
  it("resolves a terminal job proposal through the inbox confirmation and mutates the feed", async () => {
    core.jobs = [{
      id: 7, company: "DemoCo", title: "后端实习生", status: "applied",
      pending_confirmation: { kind: "job_status", to: "rejected", from: "applied", requested_by: "邮箱", requested_at: "2026-12-27T10:00:00" },
    }];
    api.inboxFeed.mockResolvedValue({
      ...emptyFeed,
      pending_confirmations: [{
        email_id: "m1", email_key: "k7", subject: "感谢投递", from: "hr@demo.com", date: null,
        intent: "rejection", company: "DemoCo", role_title: "后端实习生", job_id: 7, job_label: "DemoCo · 后端实习生",
        before_status: "applied", after_status: "applied", event_id: null, event_title: null, event_at: null, event_url: null,
        source_quote: "", change_ids: [], created_job: false, deduplicated: false, needs_confirmation: true,
        confirmation_kind: "terminal_status", candidate_job_ids: [7],
        candidate_jobs: [{ id: 7, label: "DemoCo · 后端实习生", status: "applied" }], proposed_status: "rejected",
      }],
    });
    renderCard();
    const card = await screen.findByTestId("job-status-proposal");
    fireEvent.click(within(card).getByRole("button", { name: "确认" }));
    await waitFor(() => expect(api.confirmInboxItem).toHaveBeenCalledWith({ email_key: "k7", action: "attach_job", job_id: 7 }));
    expect(core.write).not.toHaveBeenCalledWith("save", expect.objectContaining({ type: "job" }));
  });

  it("surfaces stale domestic board follow-ups cleanly", async () => {
    board.list.mockResolvedValue({
      items: [{
        id: "stale_applied:1", kind: "stale_applied", job_id: 1, company: "DemoCo", title: "后端实习生",
        status: "applied", platform: "boss", board_status: "viewed", reason: "投递已超过 3 天还没有进展", draft_kind: "followup",
      }],
      counts: { hr_replied: 0, stale_applied: 1, upcoming_interview: 0 },
      generated_at: "2026-12-27T10:00:00",
    });
    renderCard();
    const card = await screen.findByTestId("board-followups");
    expect(card.textContent).toContain("DemoCo · 后端实习生");
    expect(card.textContent).toContain("投递已超过 3 天还没有进展");
    expect(within(card).getByRole("link", { name: "去生成跟进话术" })).toHaveAttribute("href", "/jobs/1");
  });
});

describe("等你决定：记忆事实门控", () => {
  it("preference 等待确认项不作为可确认事实弹出（不会触发 403）", async () => {
    core.memories = [{ id: 8, type: "memory", kind: "preference", title: "偏好", body: "只投上海", confirmed: false }];
    const { container } = renderCard();
    await waitFor(() => expect(container.querySelector('[data-testid="decision-card"]')).toBeNull());
  });

  it("事实类待确认项通过 atomic confirmMemory 写进档案", async () => {
    core.memories = [{ id: 3, type: "memory", kind: "project", title: "项目", body: "做了项目", confirmed: false }];
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "写进档案" }));
    await waitFor(() => expect(api.confirmMemory).toHaveBeenCalledWith(3));
    expect(core.write).not.toHaveBeenCalledWith("save", expect.anything());
  });
});
