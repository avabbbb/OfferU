import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ApplyFlags } from "./JobDetail";

describe("ApplyFlags", () => {
  it("shows every unbacked number and inflated claim before the answer is pasted", () => {
    render(<ApplyFlags checks={{
      block: [{ kind: "number", detail: "档案和原简历里找不到：5" }, { kind: "number", detail: "档案里没有这个数和单位：3 倍" }],
      warn: [{ kind: "verb", detail: "来源里没有这个说法：带领（来源写的是参与/协助一类）" }],
    }} />);
    const list = screen.getByRole("list", { name: "网申回答核对" });
    expect(list.textContent).toContain("找不到：5");
    expect(list.textContent).toContain("3 倍");
    expect(list.textContent).toContain("留意：来源里没有这个说法：带领");
  });
});
