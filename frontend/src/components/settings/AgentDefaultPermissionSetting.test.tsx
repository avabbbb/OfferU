import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AgentDefaultPermissionSetting } from "./AgentDefaultPermissionSetting";

beforeEach(() => {
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false;
  }
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openSelectAndPick(optionLabel: string) {
  const trigger = screen.getByRole("combobox", { name: "内置 Agent 默认权限" });
  fireEvent.click(trigger);
  fireEvent.keyDown(trigger, { key: "Enter" });
  const option = await screen.findByRole("option", { name: new RegExp(optionLabel) });
  fireEvent.click(option);
}

describe("AgentDefaultPermissionSetting", () => {
  it("explains new-conversation-only scope and saves read_only/edit directly without confirmation dialog", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<AgentDefaultPermissionSetting value="edit" onSave={onSave} />);

    expect(screen.getByText(/仅对新建对话生效，不影响已有历史对话/)).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "内置 Agent 默认权限" }).textContent).toContain("可修改");

    await openSelectAndPick("只读");
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("read_only"));
    await screen.findByText(/已保存/);
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(<AgentDefaultPermissionSetting value="read_only" onSave={onSave} />);
    await openSelectAndPick("可修改");
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("edit"));
    await screen.findByText(/已保存/);
  });

  it("requires manual risk consent checkbox when selecting full, and keeps saved value on cancel / Escape / overlay click", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<AgentDefaultPermissionSetting value="edit" onSave={onSave} />);

    // 1. 选择完全权限 -> 弹出确认框，未立即保存，原值保持「可修改」
    await openSelectAndPick("完全权限");
    await screen.findByRole("dialog");
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "内置 Agent 默认权限", hidden: true }).textContent).toContain("可修改");

    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    const confirmBtn = screen.getByRole("button", { name: "确认设为完全权限" }) as HTMLButtonElement;
    expect(checkbox.checked).toBe(false);
    expect(confirmBtn.disabled).toBe(true);

    // 2. 点击取消 -> 关闭弹窗，不保存，原值不变
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "内置 Agent 默认权限" }).textContent).toContain("可修改");

    // 3. 重新选择完全权限，勾选后又按 Escape -> 仍不保存
    await openSelectAndPick("完全权限");
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("checkbox"));
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    fireEvent.keyDown(dialog2, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onSave).not.toHaveBeenCalled();

    // 4. 重新打开时复选框必须重置为未勾选；点击遮罩（pointerDown outside）不保存
    await openSelectAndPick("完全权限");
    await screen.findByRole("dialog");
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("button", { name: "确认设为完全权限" }) as HTMLButtonElement).disabled).toBe(true);
    const scrim = document.querySelector(".ou-scrim");
    expect(scrim).toBeTruthy();
    fireEvent.pointerDown(scrim!);
    fireEvent.click(scrim!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onSave).not.toHaveBeenCalled();

    // 5. 勾选并点击确认 -> 调用 onSave("full")
    await openSelectAndPick("完全权限");
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("checkbox"));
    const finalConfirm = screen.getByRole("button", { name: "确认设为完全权限" }) as HTMLButtonElement;
    expect(finalConfirm.disabled).toBe(false);
    fireEvent.click(finalConfirm);

    await waitFor(() => expect(onSave).toHaveBeenCalledWith("full"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByText(/已保存/);
  });
});
