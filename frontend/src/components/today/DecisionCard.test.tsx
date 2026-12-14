import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SWRConfig } from "swr";

const api = vi.hoisted(() => ({
  backgroundTasks: vi.fn(),
  controlBackgroundTask: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ careerOsApi: api, extensionApprovalsApi: { list: async () => ({ items: [] }) } }));
vi.mock("@/lib/agentStatus", () => ({ useAgentStatus: () => ({ pending: [], asking: null }) }));
vi.mock("@/lib/core", () => ({ MEMORY_KIND: {}, useTool: () => ({ data: { items: [] } }), write: vi.fn() }));

import { DecisionCard } from "./DecisionCard";

afterEach(() => cleanup());

describe("等你决定：熔断暂停的后台任务", () => {
  it("带原因的暂停任务出现在这里，可以一键恢复；手动暂停的不出现", async () => {
    api.backgroundTasks.mockResolvedValue({ tasks: [
      { task_id: "t1", status: "paused", error: "模型服务不可用（API Key 无效），已暂停后台任务；去「设置 › 模型服务」修好后恢复" },
      { task_id: "t2", status: "paused", error: "" },
    ] });
    api.controlBackgroundTask.mockResolvedValue({});
    render(<MemoryRouter><SWRConfig value={{ provider: () => new Map() }}><DecisionCard /></SWRConfig></MemoryRouter>);
    expect(await screen.findByText("1 个后台任务因模型出错已暂停")).toBeTruthy();
    expect(screen.getByText(/API Key 无效/)).toBeTruthy();
    fireEvent.click(screen.getByText("已修好，恢复"));
    await waitFor(() => expect(api.controlBackgroundTask).toHaveBeenCalledWith("t1", "resume"));
    expect(api.controlBackgroundTask).toHaveBeenCalledTimes(1);
  });
});
