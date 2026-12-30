import { describe, expect, it } from "vitest";
import { docNextSteps, jobNextSteps, MAX_NEXT_STEPS } from "./agentNextSteps";

describe("agentNextSteps", () => {
  it("岗位卡：有分数给「解释这个分数」，没分数给「评估」，都带 jobId", () => {
    const scored = jobNextSteps({ id: 7, company: "米哈游", title: "Agent 策略运营", score: 77 });
    expect(scored.map((s) => s.label)).toEqual(["定制简历", "解释分数"]);
    expect(scored[1].prompt).toContain("77 分");
    expect(scored.every((s) => s.jobId === 7)).toBe(true);
    expect(jobNextSteps({ id: 8 }).map((s) => s.label)).toEqual(["定制简历", "评估岗位"]);
  });
  it("文档卡按类型给，最多 2 个；改写类重申不编", () => {
    const resume = docNextSteps({ id: 3, title: "米哈游版", kind: "resume", jobId: 7 });
    expect(resume).toHaveLength(2);
    expect(resume[0].prompt).toContain("出处");
    const evalSteps = docNextSteps({ id: 4, title: "评估", kind: "evaluation", jobId: 7 });
    expect(evalSteps[0].prompt).toContain("待补");
    for (const kind of ["resume", "evaluation", "research", "review", "note", "email"]) {
      expect(docNextSteps({ id: 1, title: "x", kind, jobId: 2 }).length).toBeLessThanOrEqual(MAX_NEXT_STEPS);
    }
  });
  it("没有岗位的简历不给面试题按钮；邮件、笔记不给下一步", () => {
    expect(docNextSteps({ id: 3, title: "母版", kind: "resume" }).map((s) => s.label)).toEqual(["核对出处"]);
    expect(docNextSteps({ id: 5, title: "x", kind: "email", jobId: 2 })).toEqual([]);
    expect(docNextSteps({ id: 6, title: "x", kind: "note" })).toEqual([]);
  });
  it("标签最多 4 个字（侧栏 300px 一行放得下）", () => {
    const all = [
      ...jobNextSteps({ id: 1, score: 80 }), ...jobNextSteps({ id: 1 }),
      ...["resume", "evaluation", "research", "review"].flatMap((kind) => docNextSteps({ id: 1, title: "x", kind, jobId: 2 })),
    ];
    for (const step of all) expect([...step.label].length).toBeLessThanOrEqual(4);
  });
});
