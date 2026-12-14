import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

import { drainWebJobs } from "./local/webJobQueue";
import { useFieldDraft } from "./saveGuard";

afterEach(() => cleanup());

describe("失焦保存的字段", () => {
  it("正在输入时外面轮询来的新值不覆盖；保存失败留住输入、显示原因、重试成功后清掉", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error("本机服务断开")).mockResolvedValue({});
    const { result, rerender } = renderHook(({ value }) => useFieldDraft(value, onSave), { initialProps: { value: "旧标题" } });
    act(() => { result.current.onFocus(); result.current.setDraft("我正在写"); });
    rerender({ value: "Agent 改的标题" });
    expect(result.current.draft).toBe("我正在写");

    await act(async () => { result.current.onBlur(); });
    expect(result.current.error).toBe("没存上：本机服务断开");
    expect(result.current.draft).toBe("我正在写");
    const beforeunload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeunload);
    expect(beforeunload.defaultPrevented).toBe(true);

    await act(async () => { result.current.retry(); });
    expect(onSave).toHaveBeenLastCalledWith("我正在写");
    expect(result.current.error).toBeNull();
  });
});

describe("插件网页回退的待存队列", () => {
  it("存成功才出队；没存上的留在队列里、下次再存", async () => {
    const box = new Map<string, string>();
    const storage = { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v) };
    const job = (title: string) => ({ data: { company: "美团", title }, queued_at: 1 });
    const save = vi.fn(async (item: { data: Record<string, unknown> }) => { if (item.data.title === "坏的") throw new Error("title 不合法"); });

    const first = await drainWebJobs([job("后端"), job("坏的")], save, storage);
    expect(first).toEqual({ saved: 1, failed: [{ title: "美团 · 坏的", error: "title 不合法" }] });

    save.mockImplementation(async () => undefined);
    const second = await drainWebJobs([], save, storage);
    expect(second).toEqual({ saved: 1, failed: [] });
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ data: { company: "美团", title: "坏的" } }));
    expect(await drainWebJobs([], save, storage)).toEqual({ saved: 0, failed: [] });
  });
});
