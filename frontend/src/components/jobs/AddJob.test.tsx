// 写入失败（如浏览器 IndexedDB 写盘失败）时，手动添加框要报错并保留输入，可以直接重试。
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    write: vi.fn(async () => {
      calls.n += 1;
      if (calls.n === 1) throw new Error("没存上：浏览器存储写入失败（QuotaExceededError）");
      return { record: { id: 1 } };
    }),
  };
});

import { AddJob } from "./AddJob";

describe("AddJob 手动添加：写入失败", () => {
  it("报错、保留输入；重试成功后才清空", async () => {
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
    expect(calls.n).toBe(2);
  });
});
