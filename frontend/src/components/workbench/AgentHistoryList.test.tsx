import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { AgentConversationSummary } from "@/lib/api";
import { AgentHistoryList } from "./AgentHistoryList";

const conv = (id: string, title: string): AgentConversationSummary => ({
  id, title, created_at: "", updated_at: "", message_count: 2, last_message: "好",
} as AgentConversationSummary);

function renderList(props: Partial<Parameters<typeof AgentHistoryList>[0]> = {}) {
  const onDelete = vi.fn();
  render(
    <AgentHistoryList
      conversations={[conv("c1", "整理邀约"), conv("c2", "改简历")]}
      currentId={null}
      onOpen={vi.fn()}
      onDelete={onDelete}
      onNew={vi.fn()}
      onClose={vi.fn()}
      {...props}
    />,
  );
  return { onDelete };
}

afterEach(cleanup);

describe("AgentHistoryList 删除前确认", () => {
  it("点垃圾桶不直接删，先在这一行问「确认删除？」，点「删除」才删", () => {
    const { onDelete } = renderList();
    fireEvent.click(screen.getAllByLabelText("删除历史对话")[0]);
    expect(onDelete).not.toHaveBeenCalled();
    const confirm = screen.getByTestId("agent-history-confirm-delete");
    expect(confirm.textContent).toContain("确认删除");
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByTestId("agent-history-confirm-delete")).toBeNull();

    fireEvent.click(screen.getAllByLabelText("删除历史对话")[0]);
    fireEvent.click(within(screen.getByTestId("agent-history-confirm-delete")).getByRole("button", { name: "删除" }));
    expect(onDelete).toHaveBeenCalledWith("c1");
  });

  it("键盘 Del 也先确认；再按 Enter 确认删除", () => {
    const { onDelete } = renderList();
    const search = screen.getByLabelText("搜索历史对话");
    fireEvent.keyDown(search, { key: "Delete" });
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByTestId("agent-history-confirm-delete")).toBeTruthy();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("运行中的对话：确认文案说明会先停止再删除", () => {
    renderList({ runningIds: new Set(["c2"]) });
    fireEvent.click(screen.getAllByLabelText("删除历史对话")[1]);
    expect(screen.getByTestId("agent-history-confirm-delete").textContent).toContain("正在运行，会先停止再删除");
  });
});
