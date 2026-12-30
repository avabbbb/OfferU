import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Event, Job } from "@/lib/core";
import { fromDay, today } from "@/lib/jobGantt";
import { defaultView } from "@/lib/jobView";

const writeMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return { ...real, write: writeMock };
});

import { JobsGantt } from "./JobsGantt";

const base = { type: "job", job_id: null, created_at: "", updated_at: "" };

describe("JobsGantt 撤销失败恢复", () => {
  beforeEach(() => {
    writeMock.mockReset();
    if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = vi.fn();
    if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = vi.fn();
  });

  it("拖拽事项后撤销写入失败会提示错误并清掉卡住的撤销条", async () => {
    const day = today();
    const date = fromDay(day);
    const job: Job = { ...base, id: 1, company: "测试公司", title: "后端实习生", status: "saved", created_at: `${date}T09:00:00` };
    const event: Event = { ...base, type: "event", id: 2, job_id: 1, title: "一面", kind: "interview", at: `${date}T10:00:00`, done: false };
    writeMock.mockResolvedValueOnce({ change_id: 1 }).mockRejectedValueOnce(new Error("撤销失败：网络中断"));
    render(<JobsGantt jobs={[job]} events={[event]} view={defaultView("gantt")} openId={null} onOpen={() => undefined} />);
    const milestone = screen.getByTestId("gantt-milestone");
    fireEvent.pointerDown(milestone, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(milestone, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(milestone, { pointerId: 1 });
    await waitFor(() => expect(screen.getByRole("button", { name: "撤销" })).toBeTruthy());
    expect(writeMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("撤销失败"));
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
  });

  it("拖拽写入失败时显示错误且不出现撤销条；撤销期间按钮防重复点击", async () => {
    const date = fromDay(today());
    const job: Job = { ...base, id: 1, company: "测试公司", title: "后端实习生", status: "saved", created_at: `${date}T09:00:00` };
    const event: Event = { ...base, type: "event", id: 2, job_id: 1, title: "一面", kind: "interview", at: `${date}T10:00:00`, done: false };
    writeMock.mockRejectedValueOnce(new Error("改期失败：网络中断"));
    render(<JobsGantt jobs={[job]} events={[event]} view={defaultView("gantt")} openId={null} onOpen={() => undefined} />);
    const milestone = screen.getByTestId("gantt-milestone");
    fireEvent.pointerDown(milestone, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(milestone, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(milestone, { pointerId: 1 });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("改期失败"));
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();

    let releaseUndo!: () => void;
    writeMock.mockReset();
    writeMock.mockResolvedValueOnce({ change_id: 1 }).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { releaseUndo = resolve; });
      return { change_id: 2 };
    });
    fireEvent.pointerDown(milestone, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(milestone, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(milestone, { pointerId: 1 });
    const undo = await screen.findByRole("button", { name: "撤销" });
    // 撤销文字在 live region 中，按钮不在 live region 内。
    expect(undo.closest("[role='status']")).toBeNull();
    fireEvent.click(undo);
    fireEvent.click(undo);
    expect(writeMock).toHaveBeenCalledTimes(2);
    releaseUndo();
    await waitFor(() => expect(screen.queryByRole("button", { name: "撤销" })).toBeNull());
    expect(writeMock).toHaveBeenCalledTimes(2);
  });

  it("非 ISO 中文日期事项拖拽后撤销写回合法 ISO，tooltip 正确显示分钟", async () => {
    const date = fromDay(today());
    const [year, month, day] = date.split("-");
    const cnDate = `${year}年${month}月${day}日`;
    const job: Job = { ...base, id: 1, company: "测试公司", title: "后端实习生", status: "saved", created_at: `${date}T09:00:00` };
    const event: Event = { ...base, type: "event", id: 2, job_id: 1, title: "一面", kind: "interview", at: `${cnDate} 10:00`, done: false };
    writeMock.mockResolvedValue({ change_id: 1 });
    render(<JobsGantt jobs={[job]} events={[event]} view={defaultView("gantt")} openId={null} onOpen={() => undefined} />);
    expect(screen.getByTestId("gantt-milestone-card").textContent).toContain(`${date} 10:00`);
    const milestone = screen.getByTestId("gantt-milestone");
    fireEvent.pointerDown(milestone, { button: 0, clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(milestone, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(milestone, { pointerId: 1 });
    await waitFor(() => expect(screen.getByRole("button", { name: "撤销" })).toBeTruthy());
    expect((writeMock.mock.calls[0][1] as { data: { at: string } }).data.at).toMatch(/^\d{4}-\d{2}-\d{2}T10:00$/);
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(writeMock).toHaveBeenCalledTimes(2));
    expect((writeMock.mock.calls[1][1] as { data: { at: string } }).data.at).toBe(`${date}T10:00`);
  });
});
