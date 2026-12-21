import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApprovalCardItem } from "@/lib/agentAsk";

import { MainResumeConfirmCard } from "./MainResumeConfirmCard";

afterEach(cleanup);

const ITEM: ApprovalCardItem = {
  tool_call_id: "call_resume_1",
  tool: "set_resume_media",
  args: { doc_id: 8, template: "notion", allow_original_edit: true },
  rule: "main_resume",
  action_label: "修改主简历：林晓 · 主简历（#8）",
  preview_lines: [
    "- 旧 模板：classic",
    "+ 新 模板：notion",
    "- 旧 证件照宽度（mm）：24",
    "+ 新 证件照宽度（mm）：28",
  ],
  record_updated_at: "2026-12-01T00:00:00Z",
  reason: "用户要求换模板并调整证件照宽度",
};

describe("MainResumeConfirmCard", () => {
  it("shows the red/green diff and counts field changes", () => {
    render(
      <MainResumeConfirmCard
        item={ITEM}
        onChooseCopy={() => {}}
        onChooseOverwrite={() => {}}
      />,
    );

    expect(screen.getByText("修改主简历")).toBeTruthy();
    expect(screen.getByText("用户要求换模板并调整证件照宽度")).toBeTruthy();
    expect(screen.getByText("共 2 处字段变更")).toBeTruthy();
    const diff = screen.getByRole("list", { name: "主简历变更对比" });
    expect(diff.querySelectorAll('[data-kind="remove"]').length).toBe(2);
    expect(diff.querySelectorAll('[data-kind="add"]').length).toBe(2);
    expect(screen.getByTestId("main-resume-copy").textContent).toContain("改为另存定制副本");
    expect(screen.getByTestId("main-resume-overwrite").textContent).toContain("确认覆盖原版");
  });

  it("routes the recommended copy action and the explicit overwrite action separately", () => {
    const onChooseCopy = vi.fn();
    const onChooseOverwrite = vi.fn();
    render(
      <MainResumeConfirmCard
        item={ITEM}
        onChooseCopy={onChooseCopy}
        onChooseOverwrite={onChooseOverwrite}
      />,
    );

    fireEvent.click(screen.getByTestId("main-resume-copy"));
    fireEvent.click(screen.getByTestId("main-resume-overwrite"));

    expect(onChooseCopy).toHaveBeenCalledTimes(1);
    expect(onChooseOverwrite).toHaveBeenCalledTimes(1);
  });

  it("locks both actions while the card or composer is submitting", () => {
    render(
      <MainResumeConfirmCard
        item={ITEM}
        busy
        onChooseCopy={() => {}}
        onChooseOverwrite={() => {}}
      />,
    );

    expect((screen.getByTestId("main-resume-copy") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("main-resume-overwrite") as HTMLButtonElement).disabled).toBe(true);
  });
});
