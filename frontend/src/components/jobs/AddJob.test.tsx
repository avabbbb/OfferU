// 写入失败（如浏览器 IndexedDB 写盘失败）时，手动添加框要报错并保留输入，可以直接重试。
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const calls = vi.hoisted(() => ({
  failNextWrite: false,
  writes: [] as Array<[string, Record<string, unknown>]>,
}));
vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    write: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.writes.push([name, args]);
      if (calls.failNextWrite) {
        calls.failNextWrite = false;
        throw new Error("没存上：浏览器存储写入失败（QuotaExceededError）");
      }
      return { record: { id: 1 } };
    }),
  };
});

import { AddJob } from "./AddJob";

describe("AddJob 手动添加：写入失败", () => {
  it("报错、保留输入；重试成功后才清空", async () => {
    calls.failNextWrite = true;
    render(<AddJob />);
    fireEvent.click(screen.getByText("手动填"));
    fireEvent.change(screen.getByLabelText("公司"), { target: { value: "示例科技" } });
    fireEvent.change(screen.getByLabelText("岗位"), { target: { value: "后端实习生" } });
    const submit = () => fireEvent.submit(screen.getByLabelText("公司").closest("form")!);
    submit();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("没存上"));
    expect((screen.getByLabelText("公司") as HTMLInputElement).value).toBe("示例科技");
    expect((screen.getByLabelText("岗位") as HTMLInputElement).value).toBe("后端实习生");
    submit();
    await waitFor(() => expect((screen.getByLabelText("公司") as HTMLInputElement).value).toBe(""));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(2);
  });

  it("粘贴 JD 折叠提交时 add_job 载荷精确且不含未填线索字段，并继续触发评估", async () => {
    calls.failNextWrite = false;
    calls.writes = [];
    render(<AddJob />);
    expect(screen.queryByLabelText("来源链接")).toBeNull();
    fireEvent.change(screen.getByLabelText("岗位链接或 JD"), { target: { value: "某公司 后端实习生\n负责 Go 服务开发" } });
    fireEvent.submit(screen.getByLabelText("岗位链接或 JD").closest("form")!);
    await waitFor(() => expect(calls.writes.some(([name]) => name === "add_job")).toBe(true));
    await waitFor(() => expect(calls.writes.some(([name]) => name === "evaluate_jobs")).toBe(true));
    expect(screen.queryByRole("alert")).toBeNull();
    const addCall = calls.writes.find(([name]) => name === "add_job")!;
    expect(addCall[1]).toEqual({
      text: "某公司 后端实习生\n负责 Go 服务开发",
      discovered_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
      verification: "unverified",
    });
    expect(addCall[1]).not.toHaveProperty("source_url");
    expect(addCall[1]).not.toHaveProperty("demo");
    expect(calls.writes.find(([name]) => name === "evaluate_jobs")?.[1]).toEqual({ ids: [1] });
  });

  it("来源与核验折叠按钮只在展开时指向已挂载的 aria-controls 节点，装饰箭头对读屏隐藏", () => {
    render(<AddJob />);
    const toggle = screen.getByTestId("jobs-add-lead-toggle");
    expect(toggle.getAttribute("aria-controls")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-controls")).toBe("jobs-add-lead-options");
    expect(document.getElementById("jobs-add-lead-options")).toBeTruthy();
    expect(toggle.querySelector("[aria-hidden='true']")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-controls")).toBeNull();
  });

  it("展开但不修改线索字段时提交载荷与折叠时一致", async () => {
    calls.failNextWrite = false;
    calls.writes = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T10:00:00"));
    try {
      const first = render(<AddJob />);
      fireEvent.change(screen.getByLabelText("岗位链接或 JD"), { target: { value: "某公司 后端实习生" } });
      fireEvent.submit(screen.getByLabelText("岗位链接或 JD").closest("form")!);
      await waitFor(() => expect(calls.writes.some(([name]) => name === "add_job")).toBe(true));
      const collapsed = calls.writes.find(([name]) => name === "add_job")![1];
      first.unmount();
      calls.writes = [];

      render(<AddJob />);
      fireEvent.change(screen.getByLabelText("岗位链接或 JD"), { target: { value: "某公司 后端实习生" } });
      fireEvent.click(screen.getByTestId("jobs-add-lead-toggle"));
      fireEvent.submit(screen.getByLabelText("岗位链接或 JD").closest("form")!);
      await waitFor(() => expect(calls.writes.some(([name]) => name === "add_job")).toBe(true));
      const expanded = calls.writes.find(([name]) => name === "add_job")![1];
      expect(expanded).toEqual(collapsed);
    } finally {
      vi.useRealTimers();
    }
  });
});
