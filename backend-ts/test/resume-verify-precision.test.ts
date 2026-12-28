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

  it.each([
    "参与直播 999 人",
    "给与奖励 999 元",
    "赋与权限 999 次",
    "授与证书 999 份",
    "并行处理 999 次请求",
    "并发处理 999 QPS",
    "合并报表 999 份",
  ])("keeps the %s compound intact inside a mixed clause", (unsupported) => {
    const out = gateResumeClaims(`- ${unsupported}、满意度 4.6/5.0`, { sources: "满意度 4.6/5.0" });
    expect(out.text).toBe("- 满意度 4.6/5.0");
    expect(out.removed).toEqual([unsupported]);
  });

  it.each(["参与 999 次活动", "并发处理 999 QPS", "并行处理 999 次请求"])(
    "drops the whole clause instead of leaving a damaged fragment for %s",
    (line) => {
      const out = gateResumeClaims(`- ${line}`, { sources: "协助活动运营" });
      expect(out.text).toBe("");
      expect(out.removed).toEqual([line]);
    },
  );

  it("still splits a real conjunction before verbs like 发布", () => {
    const out = gateResumeClaims("- 负责投放并发布 999 条内容、满意度 4.6/5.0", { sources: "负责投放，满意度 4.6/5.0" });
    expect(out.text).toBe("- 负责投放、满意度 4.6/5.0");
    expect(out.removed).toEqual(["发布 999 条内容"]);
  });

  it("treats 并且 as one delimiter at clause start or after whitespace", () => {
    expect(gateResumeClaims("- 负责活动运营，并且新增用户 999 人、满意度 4.6/5.0", { sources: "负责活动运营，满意度 4.6/5.0" }).text)
      .toBe("- 负责活动运营，满意度 4.6/5.0");
    expect(gateResumeClaims("- 负责活动运营 并且新增用户 999 人，满意度 4.6/5.0", { sources: "负责活动运营，满意度 4.6/5.0" }).text)
      .toBe("- 负责活动运营，满意度 4.6/5.0");
    expect(gateResumeClaims("- 并且新增用户 999 人、满意度 4.6/5.0", { sources: "满意度 4.6/5.0" }).text)
      .toBe("- 满意度 4.6/5.0");
  });

  it("keeps short technical terms in mixed 、 lists while pruning only the ungrounded item", () => {
    expect(gateResumeClaims("- Go、Redis、新增用户 999 人、满意度 4.6/5.0", { sources: "Go、Redis，满意度 4.6/5.0" }).text)
      .toBe("- Go、Redis、满意度 4.6/5.0");
    expect(gateResumeClaims("- SQL、Go、新增用户 999 人、满意度 4.6/5.0", { sources: "SQL、Go，满意度 4.6/5.0" }).text)
      .toBe("- SQL、Go、满意度 4.6/5.0");
  });

  it("preserves the clause punctuation when the dropped sub-phrase is last", () => {
    expect(gateResumeClaims("- 服务社群、新增用户 999 人，满意度 4.6/5.0", { sources: "服务社群，满意度 4.6/5.0" }).text)
      .toBe("- 服务社群，满意度 4.6/5.0");
    expect(gateResumeClaims("- 服务社群、新增用户 999 人，复购率提升 20%", { sources: "服务社群，复购率提升 20%" }).text)
      .toBe("- 服务社群，复购率提升 20%");
    expect(gateResumeClaims("- 服务 460 人、造假 999 人。满意度 4.6/5.0。", { sources: "服务 460 人，满意度 4.6/5.0" }).text)
      .toBe("- 服务 460 人。满意度 4.6/5.0。");
    expect(gateResumeClaims("- 服务社群、造假 999 人；满意度 4.6/5.0", { sources: "服务社群；满意度 4.6/5.0" }).text)
      .toBe("- 服务社群；满意度 4.6/5.0");
    expect(gateResumeClaims("- 服务社群、造假 1 人、造假 2 人，满意度 4.6/5.0", { sources: "服务社群，满意度 4.6/5.0" }).text)
      .toBe("- 服务社群，满意度 4.6/5.0");
  });

  it.each([
    "协助并购 3 个新能源项目",
    "参与光伏并网项目 2 个",
    "参与兼并收购 2 家公司",
    "赠与礼品 999 份",
    "暂且在 999 个活动中",
    "参与并办 999 项活动",
  ])("drops the whole mixed clause instead of cutting inside %s", (bad) => {
    const out = gateResumeClaims(`- ${bad}，满意度 4.6/5.0`, { sources: "负责校园活动运营，满意度 4.6/5.0" });
    expect(out.text).toBe("- 满意度 4.6/5.0");
    expect(out.removed).toEqual([`${bad}，`]);
  });

  it.each([
    "协助并购 999 个项目",
    "赠与礼品 999 份",
    "暂且在 999 个活动中",
    "参与兼并收购 999 家公司",
    "参与并办 999 项活动",
  ])("drops a fully ungrounded line without leaving a fragment: %s", (line) => {
    const out = gateResumeClaims(`- ${line}`, { sources: "协助活动运营" });
    expect(out.text).toBe("");
    expect(out.removed).toEqual([line]);
  });

  it.each(["并购", "兼并", "并网", "并存", "并重", "并排", "并举", "并称", "并非", "并不", "并未", "并无", "暂且", "况且", "尚且", "赠与", "与会", "与其", "与时俱进", "与日俱增", "图文并茂", "兼容并包", "兼收并蓄", "无与伦比", "得过且过"])(
    "does not split inside the lexical compound %s",
    (word) => {
      const out = gateResumeClaims(`- 协助${word} 999 项，满意度 4.6/5.0`, { sources: "负责校园活动运营，满意度 4.6/5.0" });
      expect(out.text).toBe("- 满意度 4.6/5.0");
      expect(out.removed).toEqual([`协助${word} 999 项，`]);
    },
  );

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
