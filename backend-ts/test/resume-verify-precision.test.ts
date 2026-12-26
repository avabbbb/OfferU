// 简历事实核对精度（Module E Wave 1 / E-1）：
// - 同分句混有有据 / 无据指标时只删无据子句，保留「满意度 4.6/5.0」；
// - 已核验的双语缩写括号「点击率（CTR）」不被当成无出处括号标签删掉；
// - 约数只按「数值 + 单位」且限定在同记忆 / 同主题子句，不跨记忆误报；
// - debrief 元数据（#33 / 记忆 #33）不触发 retainedFacts 漏事实误报。
import { describe, expect, it } from "vitest";
import { checkResumeFacts, gateResumeClaims, retainedFacts, ungroundedClaims } from "@offeru/core";

describe("claim gate precision", () => {
  const sources = "负责校园活动，场均观看 460 人，满意度 4.6/5.0";

  it("keeps a backed line with 场均观看 + 满意度 rating untouched", () => {
    const out = gateResumeClaims("- 场均观看 460 人，满意度 4.6/5.0", { sources });
    expect(out.items).toEqual([]);
    expect(out.removed).toEqual([]);
    expect(out.text).toBe("- 场均观看 460 人，满意度 4.6/5.0");
  });

  it.each(["、", "且", "并且", "并", "与"])("removes only the unsourced subclause joined by %s", (delim) => {
    const out = gateResumeClaims(`- 场均观看 999 人${delim}满意度 4.6/5.0`, { sources });
    expect(out.text).toContain("满意度 4.6/5.0");
    expect(out.text).not.toContain("999");
    expect(out.removed.join("")).toContain("999 人");
  });

  it("does not split conjunctions inside words like 参与", () => {
    const out = gateResumeClaims("- 参与活动，场均观看 999 人且满意度 4.6/5.0", { sources });
    expect(out.text).toBe("- 参与活动，满意度 4.6/5.0");
  });

  it("preserves a verified bilingual abbreviation parenthesis", () => {
    const line = "- 参与投放，点击率（CTR）提升 20%";
    expect(gateResumeClaims(line, { sources: "参与投放，点击率提升 20%", keywords: ["CTR"] }).text).toBe(line);
    expect(gateResumeClaims(line, { sources: "参与投放，CTR 提升 20%", keywords: ["点击率"] }).text).toBe(line);
  });

  it("still removes an invented metric like 提升 80%", () => {
    const out = gateResumeClaims("- 参与投放，点击率（CTR）提升 80%，满意度 4.6/5.0", {
      sources: "参与投放，点击率提升 20%，满意度 4.6/5.0",
      keywords: ["CTR"],
    });
    expect(out.text).not.toContain("80%");
    expect(out.text).toContain("满意度 4.6/5.0");
    expect(ungroundedClaims("点击率（CTR）提升 80%", "点击率提升 20%").metrics).toEqual(["80%"]);
  });
});

describe("hedged numbers stay scoped", () => {
  it("does not let 约 5 万 in memory A flag 5 名学长姐 in memory B", () => {
    const sources = "[实习] 某公司\n公众号粉丝约 5 万\n\n[校园] 某社团\n走访 5 名学长姐";
    expect(checkResumeFacts("- 走访 5 名学长姐", sources).warn).toEqual([]);
  });

  it("still warns when the same topic drops the hedge", () => {
    const { warn } = checkResumeFacts("- 公众号粉丝 5 万", "[实习] 某公司\n公众号粉丝约 5 万");
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatchObject({ kind: "hedge" });
    expect(warn[0].detail).toContain("5 万");
  });

  it("does not apply a hedged value from one memory to another memory with the same value", () => {
    const sources = "[实习] 公众号粉丝约 5 万\n\n[校园] 服务 5 万用户";
    expect(checkResumeFacts("- 服务 5 万用户", sources).warn).toEqual([]);
  });
});

describe("retainedFacts ignores debrief metadata", () => {
  const memory = {
    id: 33,
    kind: "experience",
    title: "某公司 · 运营实习",
    body: "负责公众号运营，完成 2 次复盘（源自面试复盘 #33，待本人核实确认）",
    confirmed: true,
  };
  const body = "## 实习\n### 某公司 · 运营实习\n- 负责公众号运营，完成 2 次复盘";

  it("strips #33 / 记忆 #33 before comparing numbers", () => {
    expect(retainedFacts(body, [memory])).toEqual([]);
    expect(retainedFacts(body, [{ ...memory, quote: "复盘记录 记忆 #33" }])).toEqual([]);
  });
});
