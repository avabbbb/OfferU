import { afterEach, describe, expect, it, vi } from "vitest";
import { createDraftHistory } from "./draftHistory";
afterEach(() => vi.useRealTimers());
describe("createDraftHistory", () => {
  it("coalesces one typing burst into a single undo step", () => {
    vi.useFakeTimers();
    const draft = createDraftHistory("你好", { debounceMs: 400 });
    draft.set("你好，");
    draft.set("你好，我是张三");
    expect(draft.getSnapshot()).toMatchObject({ value: "你好，我是张三", canUndo: true, canRedo: false });
    vi.advanceTimersByTime(400);
    draft.undo();
    expect(draft.getSnapshot()).toMatchObject({ value: "你好", canUndo: false, canRedo: true });
    draft.redo();
    expect(draft.getSnapshot()).toMatchObject({ value: "你好，我是张三", canUndo: true, canRedo: false });
    const reverted = createDraftHistory("A", { debounceMs: 100 });
    reverted.set("AB"); reverted.set("A");
    expect(reverted.getSnapshot()).toMatchObject({ value: "A", canUndo: false });
    vi.advanceTimersByTime(100);
    expect(reverted.getSnapshot()).toMatchObject({ value: "A", canUndo: false });
  });
  it("keeps an explicit AI rewrite as its own undoable step", () => {
    const draft = createDraftHistory("原稿");
    draft.set("原稿改一版");
    draft.replace("AI 重写稿");
    draft.undo();
    expect(draft.getSnapshot().value).toBe("原稿改一版");
    draft.undo();
    expect(draft.getSnapshot()).toMatchObject({ value: "原稿", canUndo: false });
    draft.redo();
    expect(draft.getSnapshot().value).toBe("原稿改一版");
  });
  it("clears redo when the user edits after undoing (no forked history)", () => {
    vi.useFakeTimers();
    const draft = createDraftHistory("A", { debounceMs: 300 });
    draft.set("B");
    vi.advanceTimersByTime(300);
    draft.undo();
    expect(draft.getSnapshot()).toMatchObject({ value: "A", canRedo: true });
    draft.set("C");
    expect(draft.getSnapshot()).toMatchObject({ value: "C", canRedo: false });
    draft.flush();
    draft.undo();
    expect(draft.getSnapshot().value).toBe("A");
  });
  it("reset drops both stacks and the pending burst; subscribers fire only on real changes", () => {
    vi.useFakeTimers();
    const draft = createDraftHistory("A", { debounceMs: 300 });
    const listener = vi.fn();
    const off = draft.subscribe(listener);
    draft.set("A");
    expect(listener).not.toHaveBeenCalled();
    draft.set("B");
    expect(listener).toHaveBeenCalledTimes(1);
    draft.flush();
    draft.undo();
    draft.reset("新记录");
    expect(draft.getSnapshot()).toEqual({ value: "新记录", canUndo: false, canRedo: false });
    off();
    draft.set("C");
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it("caps the undo stack so a long editing session stays bounded", () => {
    vi.useFakeTimers();
    const draft = createDraftHistory("0", { debounceMs: 10, limit: 3 });
    for (let i = 1; i <= 6; i += 1) {
      draft.set(String(i));
      vi.advanceTimersByTime(10);
    }
    for (let i = 0; i < 5; i += 1) draft.undo();
    expect(draft.getSnapshot().value).toBe("3");
  });
});
