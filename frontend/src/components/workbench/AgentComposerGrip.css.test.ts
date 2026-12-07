// 回归：Agent 输入框左右的拖宽把手平时必须完全看不见。
// 之前「鼠标在输入框里」就让把手亮到 0.55，于是用户打字时输入框两侧一直挂着两条深色竖条（像滚动条/光标）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");

/** 找出选择器里包含 needle 的所有规则（选择器 → 声明块）。 */
function rulesFor(needle: string) {
  const out: { selector: string; body: string }[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    const selector = m[1].trim();
    if (selector.includes(needle)) out.push({ selector, body: m[2] });
  }
  return out;
}

describe("Agent 输入框拖宽把手", () => {
  it("鼠标停在输入框里时不显示把手", () => {
    const leaks = rulesFor(".agent-composer-grip").filter(({ selector, body }) =>
      /\.agent-composer:(hover|focus-within)\s+\.agent-composer-grip/.test(selector) && /opacity\s*:\s*(?!0\s*[;}]|0$)/.test(body),
    );
    expect(leaks.map((r) => r.selector)).toEqual([]);
  });

  it("把手默认透明，只有指到把手本身、键盘聚焦或正在拖时才出现", () => {
    const base = rulesFor(".offeru-agent-panel .agent-composer-grip").find(({ selector }) => selector === ".offeru-agent-panel .agent-composer-grip");
    expect(base?.body).toMatch(/opacity\s*:\s*0\s*;/);
    const shown = rulesFor(".agent-composer-grip:hover");
    expect(shown.some(({ selector }) => selector.includes(".agent-composer-grip:focus-visible") && selector.includes("[data-resizing]"))).toBe(true);
  });
});

describe("把手热区", () => {
  it("不伸进输入框里（不然会压住贴边的 + 号和发送键）", () => {
    const left = rulesFor('.agent-composer-grip[data-side="left"]::before')[0]?.body ?? "";
    const right = rulesFor('.agent-composer-grip[data-side="right"]::before')[0]?.body ?? "";
    // 把手本体在输入框外 0.125rem 处（宽 0.375rem、left:-0.5rem），朝里最多再扩 0.125rem 才不越过输入框边。
    expect(left).toMatch(/right\s*:\s*-0\.125rem/);
    expect(right).toMatch(/left\s*:\s*-0\.125rem/);
  });
});
