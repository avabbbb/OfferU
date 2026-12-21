import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/lib/core", () => ({ refreshAll: vi.fn(async () => undefined) }));

import { agentActionsApi, type AgentActionRecord } from "@/lib/api";
import { AgentActionsInbox } from "./AgentActionsInbox";

const item = (id: string, status: AgentActionRecord["status"], summary: string): AgentActionRecord => ({
  id, run_id: "", operation: "save", args: {}, summary, status, undoable: status === "done",
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("AgentActionsInbox：Agent 的改动直接生效，不再有摆设的「确认执行」", () => {
  it("即使列表里混进 pending，也不显示「N 项等你确认」胶囊和「确认执行 / 不做」按钮，也不会调 confirm / reject", async () => {
    vi.spyOn(agentActionsApi, "list").mockResolvedValue({ items: [item("chg_1", "pending", "旧的待确认"), item("chg_2", "done", "岗位「字节」状态改为待投")] });
    const decide = vi.spyOn(agentActionsApi, "decide");
    render(<AgentActionsInbox />);
    await waitFor(() => expect(agentActionsApi.list).toHaveBeenCalled());
    expect(screen.queryByText(/等你确认/)).toBeNull();
    act(() => { window.dispatchEvent(new Event("offeru-open-agent-actions")); });
    expect(await screen.findByText("岗位「字节」状态改为待投")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "确认执行" })).toBeNull();
    expect(screen.queryByRole("button", { name: "不做" })).toBeNull();
    expect(screen.queryByText(/等你确认/)).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });
});
