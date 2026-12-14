// 岗位评估 / 调研卡：系统写在结论前的提示行（分数与结论不一致、硬门槛封顶）要单独显示，
// 不能被后面的「> 风险：」覆盖，也不能把真正的风险行吞掉（2026-12-14 录屏：56 分写「可以投」的提示在界面上看不到）。
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const doc = vi.hoisted(() => ({ body: "" }));
vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return { ...real, useTool: vi.fn(() => ({ data: { record: { id: 5, title: "岗位评估", body: doc.body, updated_at: "2026-12-14" } }, error: null, mutate: vi.fn() })) };
});

import { ResearchCard, parseResearch } from "./ResearchCard";

const MISMATCH = "> 分数与结论不一致：总分 56（按评分口径是「不建议投」），结论写的是「可以投」。分数由系统按分项相加，结论是模型的判断；投前对照「逐条匹配」再决定。";
const CAP = "> 硬门槛按规则封顶 10 分：JD 要求 3 年以上工作经验，档案里的全职工作经历合计约 0 年（不含教育和实习），明确不满足；总分 90 → 85。";
const EVAL = [
  CAP, "", MISMATCH, "", "# 结论",
  "AI Agent 产品实习，可以投：Prompt 调试经历对口。 [inference S2]",
  "> 风险：大模型相关只有课程项目。 [inference]",
  "- 关键观察一 [inference]",
  "## 岗位摘要", "做 Agent 产品。 [official S1]",
].join("\n");

describe("parseResearch 系统提示行", () => {
  it("结论前的提示行单独收进 notices，风险行仍是风险", () => {
    const r = parseResearch(EVAL);
    expect(r.notices.map((p) => p.text)).toEqual([CAP.slice(2), MISMATCH.slice(2)]);
    expect(r.risk.text).toBe("大模型相关只有课程项目。");
    expect(r.verdict.text).toContain("可以投");
  });

  it("没有提示行的老文档不变：结论后不带「风险：」前缀的引用行仍当风险", () => {
    const r = parseResearch("# 结论\n可以投。\n> 薪资未公开 [gap]\n- 观察 [inference]");
    expect(r.notices).toEqual([]);
    expect(r.risk.text).toBe("薪资未公开");
    expect(r.risk.label).toBe("gap");
  });

  it("界面上提示行和风险行都看得见", () => {
    doc.body = EVAL;
    render(<ResearchCard docId={5} />);
    expect(screen.getByText(/分数与结论不一致：总分 56/)).toBeTruthy();
    expect(screen.getByText(/硬门槛按规则封顶 10 分/)).toBeTruthy();
    expect(screen.getByText(/风险：大模型相关只有课程项目/)).toBeTruthy();
  });
});
