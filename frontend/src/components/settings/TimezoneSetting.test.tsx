import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { TimezoneSettingView, isValidTimeZone } from "./TimezoneSetting";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TimezoneSettingView", () => {
  it("没设过：显示当前生效时区和来源，输入框预填浏览器时区，一键保存", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<TimezoneSettingView saved={null} effective="UTC" source="env" browserTimeZone="Asia/Hong_Kong" onSave={onSave} />);
    expect(screen.getByTestId("timezone-current").textContent).toMatch(/UTC/);
    expect(screen.getByTestId("timezone-current").textContent).toMatch(/环境变量/);
    const input = screen.getByLabelText("时区") as HTMLInputElement;
    expect(input.value).toBe("Asia/Hong_Kong");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("Asia/Hong_Kong"));
    await screen.findByText(/已保存/);
  });

  it("无效时区不提交，给中文提示", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<TimezoneSettingView saved={null} effective="UTC" source="default" browserTimeZone="Asia/Hong_Kong" onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("时区"), { target: { value: "Hong Kong" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText(/不是有效的时区/);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("已设过：显示档案设置，可以清除回到自动", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<TimezoneSettingView saved="America/Los_Angeles" effective="America/Los_Angeles" source="profile" browserTimeZone="Asia/Hong_Kong" onSave={onSave} />);
    expect(screen.getByTestId("timezone-current").textContent).toMatch(/你设置的/);
    expect((screen.getByLabelText("时区") as HTMLInputElement).value).toBe("America/Los_Angeles");
    fireEvent.click(screen.getByRole("button", { name: /清除/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(null));
  });

  it("后端拒绝时显示后端的中文错误", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("profile.timezone 不是有效的时区"));
    render(<TimezoneSettingView saved={null} effective="UTC" source="system" browserTimeZone="Asia/Shanghai" onSave={onSave} />);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText(/不是有效的时区|保存失败/);
  });

  it("isValidTimeZone 用 Intl 校验", () => {
    expect(isValidTimeZone("Asia/Hong_Kong")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});
