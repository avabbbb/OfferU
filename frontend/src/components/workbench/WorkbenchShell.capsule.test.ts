import { describe, expect, it } from "vitest";
import { capsuleVisibleAfterScroll } from "./WorkbenchShell";

const el = (scrollTop: number, scrollHeight = 3000, clientHeight = 800) => ({ scrollTop, scrollHeight, clientHeight });

describe("手机 Agent 胶囊随滚动收起", () => {
  it("顶部附近总是显示", () => {
    expect(capsuleVisibleAfterScroll({ top: 0, visible: false }, el(10))).toBe(true);
  });
  it("往下滚收起，往上滚出现", () => {
    expect(capsuleVisibleAfterScroll({ top: 100, visible: true }, el(200))).toBe(false);
    expect(capsuleVisibleAfterScroll({ top: 600, visible: false }, el(500))).toBe(true);
  });
  it("抖动 4px 以内保持原状", () => {
    expect(capsuleVisibleAfterScroll({ top: 300, visible: false }, el(302))).toBe(false);
    expect(capsuleVisibleAfterScroll({ top: 300, visible: true }, el(297))).toBe(true);
  });
  it("滚到底再出现（底部留白不挡最后一屏）", () => {
    expect(capsuleVisibleAfterScroll({ top: 2100, visible: false }, el(2196))).toBe(true);
  });
});
