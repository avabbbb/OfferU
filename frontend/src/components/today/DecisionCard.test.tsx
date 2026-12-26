import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SWRConfig } from "swr";

const api = vi.hoisted(() => ({
  backgroundTasks: vi.fn(),
  controlBackgroundTask: vi.fn(),
  confirmMemory: vi.fn(async () => ({ record: { id: 3, confirmed: true }, change_id: 11 })),
}));
const core = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  write: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ careerOsApi: api, extensionApprovalsApi: { list: async () => ({ items: [] }) } }));
vi.mock("@/lib/agentStatus", () => ({ useAgentStatus: () => ({ pending: [], asking: null }) }));
vi.mock("@/lib/core", () => ({
  MEMORY_KIND: { project: "项目", preference: "偏好" },
  JOB_STATUS: {},
  useTool: () => ({ data: { items: core.items } }),
  write: core.write,
}));

import { DecisionCard } from "./DecisionCard";

const wrap = (node: React.ReactNode) => render(<MemoryRouter><SWRConfig value={{ provider: () => new Map() }}>{node}</SWRConfig></MemoryRouter>);

beforeEach(() => {
  core.items = [];
  core.write.mockReset();
  api.confirmMemory.mockClear();
});
afterEach(() => cleanup());

describe("等你决定：熔断暂停的后台任务", () => {
  it("带原因的暂停任务出现在这里，可以一键恢复；手动暂停的不出现", async () => {
    api.backgroundTasks.mockResolvedValue({ tasks: [
      { task_id: "t1", status: "paused", error: "模型服务不可用（API Key 无效），已暂停后台任务；去「设置 › 模型服务」修好后恢复" },
      { task_id: "t2", status: "paused", error: "" },
    ] });
    api.controlBackgroundTask.mockResolvedValue({});
    wrap(<DecisionCard />);
    expect(await screen.findByText("1 个后台任务因模型出错已暂停")).toBeTruthy();
    expect(screen.getByText(/API Key 无效/)).toBeTruthy();
    fireEvent.click(screen.getByText("已修好，恢复"));
    await waitFor(() => expect(api.controlBackgroundTask).toHaveBeenCalledWith("t1", "resume"));
    expect(api.controlBackgroundTask).toHaveBeenCalledTimes(1);
  });
});

describe("等你决定：记忆事实门控", () => {
  it("preference 等待确认项不作为可确认事实弹出（不会触发 403）", async () => {
    api.backgroundTasks.mockResolvedValue({ tasks: [] });
    core.items = [{ id: 8, type: "memory", kind: "preference", title: "偏好", body: "只投上海", confirmed: false }];
    const { container } = wrap(<DecisionCard />);
    await waitFor(() => expect(container.querySelector('[data-testid="decision-card"]')).toBeNull());
  });

  it("事实类待确认项通过 atomic confirmMemory 写进档案", async () => {
    api.backgroundTasks.mockResolvedValue({ tasks: [] });
    core.items = [{ id: 3, type: "memory", kind: "project", title: "项目", body: "做了项目", confirmed: false }];
    wrap(<DecisionCard />);
    fireEvent.click(await screen.findByRole("button", { name: "写进档案" }));
    await waitFor(() => expect(api.confirmMemory).toHaveBeenCalledWith(3));
    expect(core.write).not.toHaveBeenCalledWith("save", expect.anything());
  });
});
