import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AcquisitionSource } from "@offeru/core";

const mocks = vi.hoisted(() => ({
  data: { current: null as unknown },
}));

vi.mock("@/lib/core", () => ({
  useTool: () => ({ data: mocks.data.current, error: null }),
}));

import type { ApprovalCardItem } from "@/lib/agentAsk";
import { AcquisitionConfirmCard } from "./AcquisitionConfirmCard";

const source = (id: string, label: string, extra: Partial<AcquisitionSource> = {}): AcquisitionSource => ({
  id: id as AcquisitionSource["id"],
  label,
  session_kind: "http",
  default_enabled: true,
  requires_login: false,
  capabilities: { hires: ["any"], coverage: "national", supports_keywords: true, supports_pagination: true, max_pages: 10, requests_per_minute: 60 },
  note: "",
  enabled: true,
  ready: true,
  ...extra,
});

const SOURCES = [
  source("shixiseng", "实习僧"),
  source("beisen", "北森"),
  source("feishu", "飞书招聘"),
  source("boss", "BOSS 直聘", { requires_login: true, enabled: false, default_enabled: false }),
  source("zhilian", "智联招聘", { requires_login: true, enabled: true, default_enabled: false }),
];

const item = (args: Record<string, unknown> = {}): ApprovalCardItem => ({
  tool_call_id: "call_acq_1",
  tool: "run_job_acquisition",
  args: { query: "AI 产品", location: "上海", hire_type: "intern", max_results: 20, source_ids: ["shixiseng", "beisen"], ...args },
  rule: "acquisition",
  action_label: "启动多来源岗位采集：AI 产品",
  preview_lines: [],
  record_updated_at: null,
});

beforeEach(() => {
  mocks.data.current = { sources: SOURCES, login_consent: false };
});
afterEach(cleanup);

describe("AcquisitionConfirmCard", () => {
  it("lets the user edit query/location/sources and submits edited args", async () => {
    const onSubmit = vi.fn();
    render(<AcquisitionConfirmCard item={item()} onSubmit={onSubmit} onCancel={() => {}} />);

    await waitFor(() => expect(screen.getByLabelText("实习僧")).toBeTruthy());
    expect((screen.getByLabelText("实习僧") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("飞书招聘") as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/已选 2 个来源/)).toBeTruthy();
    expect(screen.getByText(/未同意风险条款时后端会拒绝/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("采集关键词"), { target: { value: "AI 产品经理" } });
    fireEvent.change(screen.getByLabelText("采集城市"), { target: { value: "北京" } });
    fireEvent.click(screen.getByLabelText("飞书招聘"));
    fireEvent.click(screen.getByLabelText("北森"));
    fireEvent.click(screen.getByTestId("acquisition-submit"));

    expect(onSubmit).toHaveBeenCalledWith({
      query: "AI 产品经理",
      location: "北京",
      hire_type: "intern",
      max_results: 20,
      source_ids: ["shixiseng", "feishu"],
      include_login_sources: false,
    });
  });

  it("allows selecting a login source and sends it to the backend for the consent gate", async () => {
    const onSubmit = vi.fn();
    render(<AcquisitionConfirmCard item={item()} onSubmit={onSubmit} onCancel={() => {}} />);
    await screen.findByLabelText("智联招聘");

    fireEvent.click(screen.getByLabelText("智联招聘"));
    await waitFor(() => expect(screen.getByText(/所选登录态来源还需要先到/)).toBeTruthy());
    fireEvent.click(screen.getByTestId("acquisition-submit"));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      source_ids: ["shixiseng", "beisen", "zhilian"],
      include_login_sources: true,
    }));
  });

  it("serializes max_results edits, disables unavailable sources, and cancels via deny", async () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    render(<AcquisitionConfirmCard item={item()} onSubmit={onSubmit} onCancel={onCancel} />);
    await screen.findByLabelText("实习僧");
    expect((screen.getByLabelText("BOSS 直聘") as HTMLInputElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("每个来源最多抓取条数"), { target: { value: "50" } });
    fireEvent.click(screen.getByTestId("acquisition-submit"));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ max_results: 50 }));

    fireEvent.click(screen.getByTestId("acquisition-cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("skips preselected unavailable sources instead of locking them checked", async () => {
    const onSubmit = vi.fn();
    render(<AcquisitionConfirmCard item={item({ source_ids: ["boss", "feishu"] })} onSubmit={onSubmit} onCancel={() => {}} />);
    await screen.findByLabelText("飞书招聘");

    const boss = screen.getByLabelText("BOSS 直聘") as HTMLInputElement;
    expect(boss.checked).toBe(false);
    expect(boss.disabled).toBe(true);
    expect((screen.getByLabelText("飞书招聘") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/已跳过 1 个未开启/)).toBeTruthy();

    fireEvent.click(screen.getByTestId("acquisition-submit"));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      source_ids: ["feishu"],
      include_login_sources: false,
    }));
  });

  it("blocks submission when the query or source selection is empty", async () => {
    render(<AcquisitionConfirmCard item={item()} onSubmit={() => {}} onCancel={() => {}} />);
    await screen.findByLabelText("实习僧");
    fireEvent.change(screen.getByLabelText("采集关键词"), { target: { value: "   " } });
    expect((screen.getByTestId("acquisition-submit") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("采集关键词"), { target: { value: "AI" } });
    fireEvent.click(screen.getByLabelText("实习僧"));
    fireEvent.click(screen.getByLabelText("北森"));
    expect((screen.getByTestId("acquisition-submit") as HTMLButtonElement).disabled).toBe(true);
  });
});
