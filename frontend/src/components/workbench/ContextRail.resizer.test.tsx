// 右栏左缘拖宽把手（2026-12-13 用户反馈：拖动时光标是白的、浅色底上几乎看不见，悬停也看不出能拖）。
// 组件层：aria / 键盘调整 / 拖动时整页沿用把手自己的光标；样式层（读 CSS 源）：自定义深色光标、悬停/聚焦/拖动的可见竖线和握把。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchProvider } from "@/lib/workbench";
import { ContextRail } from "./ContextRail";

vi.mock("./AgentPanel", () => ({ AgentPanel: () => <div data-testid="agent-panel-stub" /> }));
vi.mock("./InspectorPanel", () => ({ InspectorPanel: () => <div /> }));

const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");
const tokens = readFileSync(resolve(__dirname, "../../styles/design-tokens.css"), "utf8");

/** 选择器里包含 needle 的规则（选择器 → 声明块）。 */
function rulesFor(source: string, needle: string) {
  const out: { selector: string; body: string }[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const selector = m[1].trim().replace(/^[\s\S]*\*\/\s*/, "");
    if (selector.includes(needle)) out.push({ selector, body: m[2] });
  }
  return out;
}

async function renderRail() {
  render(
    <WorkbenchProvider>
      <ContextRail />
    </WorkbenchProvider>,
  );
  await screen.findByTestId("agent-panel-stub"); // 等懒加载的面板落地，免得 Suspense 在断言之后才结束
  return screen.getByRole("separator", { name: "调整 OfferU 助手面板宽度" });
}

describe("右栏拖宽把手 · 组件", () => {
  beforeEach(() => {
    // 宽屏：WorkbenchProvider 默认展开右栏。
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
    vi.stubGlobal("innerWidth", 2000);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });

  it("是可聚焦的竖向 separator，带当前宽度和上下限", async () => {
    const handle = await renderRail();
    expect(handle).toHaveAttribute("aria-orientation", "vertical");
    expect(handle).toHaveAttribute("aria-valuenow", "380");
    expect(handle).toHaveAttribute("aria-valuemin", "300");
    expect(handle).toHaveAttribute("aria-valuemax", "760");
    expect(handle).toHaveAttribute("tabindex", "0");
    expect(handle).toHaveClass("context-rail-resizer");
    // 光标只由 .context-rail-resizer 给（自定义深色光标）；不再挂 Tailwind 的 cursor-col-resize 去和它抢。
    expect(handle.className).not.toMatch(/cursor-/);
  });

  it("键盘可调：← 变宽 16、Shift+← 变宽 64、→ 变窄、Home / End 到上下限", async () => {
    const handle = await renderRail();
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle).toHaveAttribute("aria-valuenow", "396");
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(handle).toHaveAttribute("aria-valuenow", "460");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle).toHaveAttribute("aria-valuenow", "444");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle).toHaveAttribute("aria-valuenow", "300");
    fireEvent.keyDown(handle, { key: "End" });
    expect(handle).toHaveAttribute("aria-valuenow", "760");
  });

  it("拖动时整页用把手自己的光标并标记 data-resizing，松手后还原", async () => {
    const handle = await renderRail();
    handle.setPointerCapture = vi.fn();
    handle.style.cursor = "var(--ou-cursor-col-resize)";
    act(() => { fireEvent.pointerDown(handle, { button: 0, clientX: 1600, pointerId: 1 }); });
    expect(document.body.style.cursor).toBe("var(--ou-cursor-col-resize)");
    expect(handle).toHaveAttribute("data-resizing");
    act(() => { fireEvent.pointerMove(handle, { clientX: 1500, pointerId: 1 }); });
    expect(handle).toHaveAttribute("aria-valuenow", "480");
    act(() => { fireEvent.pointerUp(handle, { pointerId: 1 }); });
    expect(document.body.style.cursor).toBe("");
    expect(handle).not.toHaveAttribute("data-resizing");
  });
});

describe("右栏拖宽把手 · 样式", () => {
  it("光标是深色笔画 + 白描边的自定义 col-resize，退回系统 col-resize", () => {
    const base = rulesFor(css, ".context-rail-resizer").find(({ selector }) => selector === ".context-rail-resizer");
    expect(base?.body).toMatch(/cursor\s*:\s*var\(--ou-cursor-col-resize\)/);
    const token = tokens.match(/--ou-cursor-col-resize\s*:\s*([^;]+);/)?.[1] ?? "";
    expect(token).toMatch(/^url\("data:image\/svg\+xml,/);
    expect(token).toMatch(/\) 12 12, col-resize$/);
    const svg = decodeURIComponent(token.slice(token.indexOf(",") + 1, token.lastIndexOf('")')));
    // 先画的一层是近白的粗描边，后画的一层是深色细笔画。
    const strokes = [...svg.matchAll(/stroke='#(\w+)' stroke-width='([\d.]+)'/g)].map(([, hex, width]) => {
      const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
      return { lum: 0.2126 * r + 0.7152 * g + 0.0722 * b, width: Number(width) };
    });
    expect(strokes).toHaveLength(2);
    expect(strokes[0].lum).toBeGreaterThan(240);
    expect(strokes[1].lum).toBeLessThan(40);
    expect(strokes[0].width).toBeGreaterThan(strokes[1].width);
  });

  it("竖线和握把平时透明，悬停 / 键盘聚焦 / 拖动时用深色线条色出现", () => {
    const pseudo = rulesFor(css, ".context-rail-resizer::after").find(({ selector }) => selector.includes("::before") && !selector.includes(":hover"));
    expect(pseudo?.body).toMatch(/background-color\s*:\s*transparent/);
    for (const part of ["::before", "::after"]) {
      const shown = rulesFor(css, `.context-rail-resizer:hover${part}`)[0];
      expect(shown?.selector).toContain(`.context-rail-resizer:focus-visible${part}`);
      expect(shown?.selector).toContain(`.context-rail-resizer[data-resizing]${part}`);
      expect(shown?.body).toMatch(/var\(--ou-line-strong\)/);
    }
  });

  it("只过渡颜色、240ms，不加阴影", () => {
    const pseudo = rulesFor(css, ".context-rail-resizer::after").find(({ body }) => /transition/.test(body));
    expect(pseudo?.body).toMatch(/transition\s*:\s*background-color var\(--ou-motion-hint\)/);
    expect(tokens).toMatch(/--ou-motion-hint\s*:\s*240ms/);
    const all = rulesFor(css, ".context-rail-resizer").map(({ body }) => body).join("\n");
    expect(all).not.toMatch(/box-shadow/);
  });

  it("不碰输入框两侧的拖宽握把（6a9d0e81 的修复）", () => {
    const grip = rulesFor(css, ".offeru-agent-panel .agent-composer-grip").find(({ selector }) => selector === ".offeru-agent-panel .agent-composer-grip");
    expect(grip?.body).toMatch(/opacity\s*:\s*0\s*;/);
  });
});

describe("Agent 栏光学对齐", () => {
  const rule = (selector: string) => rulesFor(css, selector).filter((r) => r.selector === selector).map((r) => r.body).join("\n");

  it("外框线 = space-3、内容线 = space-6，悬出量是两者之差", () => {
    const vars = rule(".offeru-agent-panel");
    expect(vars).toMatch(/--agent-frame-inset\s*:\s*var\(--ou-space-3\)/);
    expect(vars).toMatch(/--agent-text-inset\s*:\s*var\(--ou-space-6\)/);
    expect(vars).toMatch(/--agent-hang\s*:\s*calc\(var\(--agent-text-inset\) - var\(--agent-frame-inset\)\)/);
  });

  it("正文落在内容线，胶囊外框悬到外框线，输入框外框在外框线、里面的字在内容线", () => {
    expect(rule(".offeru-agent-panel .agent-thread")).toMatch(/padding-inline\s*:\s*var\(--agent-text-inset\)/);
    expect(rule(".offeru-agent-panel .agent-empty-chips")).toMatch(/margin-left\s*:\s*calc\(-1 \* var\(--agent-hang\)/);
    expect(rule(".offeru-agent-panel .agent-foot")).toMatch(/padding-inline\s*:\s*var\(--agent-frame-inset\)/);
    expect(rule(".offeru-agent-panel .agent-composer")).toMatch(/padding-inline\s*:\s*calc\(var\(--agent-hang\) - 1px\)/);
    expect(rule(".offeru-agent-panel .agent-head")).toMatch(/padding-left\s*:\s*var\(--agent-frame-inset\)/);
  });

  it("栏按 content-box 定宽，里层内容不再被边框裁掉右侧", () => {
    expect(rule(".context-rail.offeru-context-rail")).toMatch(/box-sizing\s*:\s*content-box/);
  });
});
