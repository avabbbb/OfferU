import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  record: { current: null as Record<string, unknown> | null },
  error: { current: null as unknown },
  write: vi.fn(async () => ({})),
  refreshAll: vi.fn(async () => undefined),
  confirm: vi.fn(async () => ({ record: {}, change_id: 1 })),
}));

vi.mock("@/lib/core", () => ({
  useTool: () => ({ data: mocks.record.current ? { record: mocks.record.current } : undefined, error: mocks.error.current }),
  write: mocks.write,
  refreshAll: mocks.refreshAll,
  MEMORY_KIND: {
    experience: "实习 / 工作",
    project: "项目",
    education: "教育",
    skill: "技能",
    award: "奖项 / 证书",
    preference: "偏好",
    note: "其他",
  },
  MEMORY_MODE: { experience: ["全职", "实习", "兼职"], education: ["全日制", "非全日制"] },
}));

vi.mock("@/lib/api", () => ({
  agentSupportApi: { confirmMemoryFact: mocks.confirm },
}));

import { MemoryConfirmCard } from "./MemoryConfirmCard";

const memory = (extra: Record<string, unknown> = {}) => ({
  id: 3,
  kind: "experience",
  title: "电商运营实习生",
  body: "负责 3 次大促活动的执行与复盘，整理竞品资料 20+ 份。",
  mode: "实习",
  quote: "大促期间我主要负责活动执行和数据复盘",
  confirmed: false,
  job_id: null,
  created_at: "2026-12-13T00:00:00+08:00",
  updated_at: "2026-12-13T00:00:00+08:00",
  ...extra,
});

beforeEach(() => {
  mocks.record.current = memory();
  mocks.error.current = null;
  mocks.write.mockClear();
  mocks.refreshAll.mockClear();
  mocks.confirm.mockClear();
});
afterEach(cleanup);

describe("MemoryConfirmCard", () => {
  it("highlights numbers, supports undo, and saves edited fields before confirming", async () => {
    const { container } = render(<MemoryConfirmCard memoryId={3} />);
    await screen.findByDisplayValue("电商运营实习生");
    expect(container.querySelectorAll("mark").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/来自你的原话/)).toBeTruthy();

    const body = screen.getByLabelText("经历正文") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "负责 5 次大促活动的执行与复盘。" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "撤销" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect((screen.getByLabelText("经历正文") as HTMLTextAreaElement).value).toContain("3 次"));

    fireEvent.change(screen.getByLabelText("经历标题"), { target: { value: "电商运营实习生 · 某电商公司" } });
    fireEvent.change(screen.getByLabelText("经历正文"), { target: { value: "负责 5 次大促活动的执行与复盘。" } });
    fireEvent.click(screen.getByTestId("memory-confirm-submit"));

    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("save", {
      type: "memory",
      id: 3,
      data: {
        kind: "experience",
        title: "电商运营实习生 · 某电商公司",
        body: "负责 5 次大促活动的执行与复盘。",
        mode: "实习",
      },
    }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(3));
    expect(await screen.findByText("已入档")).toBeTruthy();
  });

  it("clears a stale mode when the edited kind has no mode enum", async () => {
    mocks.record.current = memory({ kind: "skill", mode: "全日制", title: "Go 与分布式存储", body: "熟悉 Go 与 Raft。" });
    render(<MemoryConfirmCard memoryId={3} />);
    await screen.findByDisplayValue("Go 与分布式存储");
    fireEvent.click(screen.getByTestId("memory-confirm-submit"));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("save", {
      type: "memory",
      id: 3,
      data: { kind: "skill", title: "Go 与分布式存储", body: "熟悉 Go 与 Raft。", mode: null },
    }));
  });

  it("shows a read-only green terminal state once confirmed", async () => {
    mocks.record.current = memory({ confirmed: true });
    const { container } = render(<MemoryConfirmCard memoryId={3} />);
    expect(await screen.findByText("已入档")).toBeTruthy();
    expect(screen.queryByLabelText("经历正文")).toBeNull();
    expect(screen.queryByTestId("memory-confirm-submit")).toBeNull();
    expect(container.querySelectorAll("mark").length).toBeGreaterThanOrEqual(2);
  });

  it("reports its terminal state so an older pending card can take the primary button", async () => {
    mocks.record.current = memory({ confirmed: true });
    const onTerminalChange = vi.fn();
    render(<MemoryConfirmCard memoryId={3} terminalKey="memory_confirm:3" onTerminalChange={onTerminalChange} />);
    await screen.findByText("已入档");
    await waitFor(() => expect(onTerminalChange).toHaveBeenCalledWith("memory_confirm:3", true));
  });

  it("renders the ignored terminal state when SWR keeps a stale record beside a 404 error", async () => {
    mocks.record.current = memory({ confirmed: false });
    mocks.error.current = { status: 404, message: "记忆不存在" };
    render(<MemoryConfirmCard memoryId={3} />);
    expect(await screen.findByText("已忽略")).toBeTruthy();
    expect(screen.queryByTestId("memory-confirm-submit")).toBeNull();
    expect(screen.getByText(/这条候选经历已被忽略/)).toBeTruthy();
  });

  it("ignores a candidate by deleting it and shows the gray terminal state", async () => {
    render(<MemoryConfirmCard memoryId={3} />);
    await screen.findByDisplayValue("电商运营实习生");
    fireEvent.click(screen.getByTestId("memory-ignore"));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("delete", { type: "memory", id: 3 }));
    expect(await screen.findByText("已忽略")).toBeTruthy();
    expect(screen.getByTestId("memory-confirm-status").getAttribute("data-state")).toBe("idle");
  });

  it("renders the ignored terminal state when the record is already gone", () => {
    mocks.record.current = null;
    mocks.error.current = { status: 404, message: "记忆不存在" };
    render(<MemoryConfirmCard memoryId={3} />);
    expect(screen.getByText("已忽略")).toBeTruthy();
  });
});
