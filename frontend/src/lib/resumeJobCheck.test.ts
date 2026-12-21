import { describe, expect, it } from "vitest";
import { checkResumeAgainstJob, keywordCoverage, evidenceDensity, resumeBullets } from "./resumeJobCheck";

const body = [
  "## 实习经历",
  "- 负责用户增长活动执行，累计拉新 1200 人",
  "- 每周做数据复盘并输出周报",
  "- 跨团队协作推进上线",
  "短行",
].join("\n");

describe("resumeJobCheck", () => {
  it("只把列表行当要点", () => {
    expect(resumeBullets(body)).toHaveLength(3);
  });
  it("关键词命中忽略大小写、空格和标点，去重", () => {
    const r = keywordCoverage(["用户增长", "数据 复盘", "SQL", "sql", "A/B 测试"], body);
    expect(r.total).toBe(4);
    expect(r.hit).toEqual(["用户增长", "数据 复盘"]);
    expect(r.missing).toEqual(["SQL", "A/B 测试"]);
  });
  it("证据密度只算有出处的证据卡行", () => {
    const d = evidenceDensity(body, [
      { bullet: "负责用户增长活动执行，累计拉新 1200 人", memory_ids: [3] },
      { bullet: "每周做数据复盘并输出周报", memory_ids: [] },
    ]);
    expect(d).toEqual({ bullets: 3, sourced: 1 });
  });
  it("覆盖低于 40% 判高风险，并说明原因", () => {
    const r = checkResumeAgainstJob({ keywords: ["SQL", "Python", "用户增长"], body });
    expect(r.keywords?.hit).toEqual(["用户增长"]);
    expect(r.risk).toBe("高");
    expect(r.riskWhy).toContain("33%");
    expect(r.evidence).toBeNull();
    expect(r.results).toEqual({ bullets: 3, withNumber: 1 });
  });
  it("没有关键词也没有证据卡时不给风险，不拿 0 分顶替", () => {
    const r = checkResumeAgainstJob({ keywords: [], body });
    expect(r.keywords).toBeNull();
    expect(r.risk).toBeNull();
  });
  it("全覆盖且全有出处为低风险", () => {
    const r = checkResumeAgainstJob({
      keywords: ["用户增长", "数据复盘"],
      body: "- 负责用户增长活动\n- 每周数据复盘",
      grounded: [{ bullet: "负责用户增长活动", memory_ids: [1] }, { bullet: "每周数据复盘", memory_titles: ["周报"] }],
    });
    expect(r.risk).toBe("低");
    expect(r.riskWhy).toBe("");
  });
});
