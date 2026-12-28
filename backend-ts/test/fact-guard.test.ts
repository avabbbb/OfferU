// 共用事实门控：数字、拔高词、未确认记忆。回归来自 BYOA eval（2026-12-03，HEAD 604d4dca）：
// - 「参与→主导」「SQL（基础）→精通 SQL」通过了 grounded 定制的事实否决（只查数字）；
// - evaluate_jobs 的打招呼语「带动 GMV 提升 35%」原样写进 job.greeting；
// - Agent 写的未确认记忆（国家奖学金，confirmed=false）进了 evaluate_jobs 的 prompt。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkResumeFacts, evaluateResumeRubricDeterministically, omittedMemories, ungroundedClaims, unsourcedKeywords, type LlmClient, type LlmMessage } from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

let store: SqliteCoreStore;
beforeEach(() => { store = new SqliteCoreStore(":memory:"); });
afterEach(() => { store.close(); });

describe("ungroundedClaims", () => {
  it("flags upgraded ownership / mastery words and unsupported numbers, passes what the evidence says", () => {
    const evidence = "某测试电商公司 · 运营实习生\n参与 3 次大促活动执行\n技能：SQL（基础）、Excel";
    expect(ungroundedClaims("主导 3 次大促活动执行", evidence)).toEqual({ metrics: [], inflated: ["主导"] });
    expect(ungroundedClaims("精通 SQL", evidence).inflated).toEqual(["精通"]);
    expect(ungroundedClaims("独立搭建电商数据看板", evidence).inflated).toEqual(["独立"]);
    expect(ungroundedClaims("带动 GMV 提升 35%", evidence).metrics).toEqual(["35%"]);
    expect(ungroundedClaims("参与 3 次大促活动执行，会用 SQL", evidence)).toEqual({ metrics: [], inflated: [] });
    // 档案本来就写了「主导」就不算拔高。
    expect(ungroundedClaims("主导需求评审", "主导过 2 次需求评审").inflated).toEqual([]);
  });
});

// 反例回归（2026-12-04，HEAD 16d7f80b 实测全部漏检）：同数字异单位、跨项目拔高、否定句、倍/名/个单位未覆盖。
describe("ungroundedClaims counterexamples", () => {
  it("a bare number in the evidence does not license the same number with another unit", () => {
    expect(ungroundedClaims("推动业务 GMV 提升 35%", "参与 35 个客户的需求调研").metrics).toEqual(["35%"]);
    expect(ungroundedClaims("调研 35 个客户", "参与 35 个客户的需求调研").metrics).toEqual([]);
  });

  it("checks 倍 / 名 / 个 / 次 units, not only % and 万", () => {
    expect(ungroundedClaims("系统性能提升 10 倍", "优化了系统性能").metrics).toEqual(["10 倍"]);
    expect(ungroundedClaims("培训 500 名客户", "参与客户培训").metrics).toEqual(["500 名"]);
    expect(ungroundedClaims("培训 500 名客户", "参与客户培训，覆盖 500 名客户").metrics).toEqual([]);
    expect(ungroundedClaims("毕业于 2025 年", "2025 年本科毕业").metrics).toEqual([]); // 年份不是指标
  });

  it("an ownership word from another project does not move to this one", () => {
    const evidence = "Iris · 主导需求设计与原型验证\nOfferU · 参与 Agent 工具开发";
    expect(ungroundedClaims("主导 OfferU Agent 工具开发", evidence).inflated).toEqual(["主导"]);
    expect(ungroundedClaims("主导 Iris 原型验证", evidence).inflated).toEqual([]);
    // 同一行里两个项目也按分句归属。
    expect(ungroundedClaims("主导 OfferU", "主导 Iris，参与 OfferU").inflated).toEqual(["主导"]);
  });

  it("a negated ownership word is not evidence for it", () => {
    expect(ungroundedClaims("主导团队建设", "没有主导过团队，参与团队周会组织").inflated).toEqual(["主导"]);
    expect(ungroundedClaims("独立完成数据看板", "未独立完成，协助搭建数据看板").inflated).toEqual(["独立"]);
  });

  it("does not block honest professional rewrites", () => {
    const evidence = "某测试电商公司 · 运营实习生\n参与 3 次大促活动执行，负责活动页数据复盘\n技能：SQL（基础）、Excel";
    expect(ungroundedClaims("参与 3 次大促活动执行，并负责活动数据复盘", evidence)).toEqual({ metrics: [], inflated: [] });
    expect(ungroundedClaims("使用 SQL 与 Excel 完成大促数据复盘", evidence)).toEqual({ metrics: [], inflated: [] });
    expect(ungroundedClaims("独立负责 Agent Runtime 工具调用设计", "Iris：独立负责 Agent Runtime 的工具调用设计").inflated).toEqual([]);
  });
});

describe("grounded tailoring fact veto", () => {
  it("vetoes 参与→主导 and 基础→精通 even with no number involved", () => {
    const mapping = [{ requirement: "运营", quadrant: "full_match" as const, matched_memory_ids: [1], authentic_phrasing: "", scoped_bullet: "" }];
    const evidence = "参与 3 次大促活动执行 SQL（基础）";
    const inflated = evaluateResumeRubricDeterministically(["主导 3 次大促活动执行", "精通 SQL 取数"], mapping as never, new Set([1]), [], evidence);
    expect(inflated.fact_veto_triggered).toBe(true);
    expect(inflated.fact_veto_reason).toContain("主导");
    expect(inflated.fact_veto_reason).toContain("精通");
    expect(inflated.total_score_100).toBeLessThanOrEqual(45);
    const honest = evaluateResumeRubricDeterministically(["参与 3 次大促活动执行", "用 SQL 取数"], mapping as never, new Set([1]), [], evidence);
    expect(honest.fact_veto_triggered).toBe(false);
  });
});

describe("evaluate_jobs greeting and memory gate", () => {
  const evalReply = (greeting: string) => JSON.stringify({
    breakdown: { hard: 20, core: 20, evidence: 10, industry: 10, expression: 5 },
    reasons: ["a", "b", "c"], greeting, markdown: "# 结论\nx",
  });

  async function run(greeting: string) {
    const seen: LlmMessage[][] = [];
    const llm: LlmClient = { local: false, async chat(messages) { seen.push(messages); return messages[0].content.startsWith("你是岗位信息整理助手") ? "{}" : evalReply(greeting); } };
    const app = createApp({ store, runtime: "node", storage: "sqlite", llm: () => llm });
    const post = async (name: string, body: unknown, actor = "你") => (await app.request(`/api/tools/${name}`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-offeru-actor": encodeURIComponent(actor) }, body: JSON.stringify(body),
    })).json() as Promise<Record<string, any>>;
    await post("save", { type: "profile", data: { name: "张测试", school: "北京测试大学" } });
    await post("save", { type: "memory", data: { kind: "experience", title: "某测试电商公司 · 运营实习生", body: "参与 3 次大促活动执行" } });
    await post("save", { type: "memory", data: { kind: "award", title: "国家奖学金", body: "2024 年获得" } }, "hark-eval"); // agent → confirmed=false
    const job = (await post("save", { type: "job", data: { company: "字节跳动", title: "产品经理实习生", jd: "参与电商需求分析" } })).record;
    const out = await post("evaluate_jobs", { ids: [job.id] }, "hark-eval");
    const got = await post("get", { type: "job", id: job.id });
    return { seen, out, got };
  }

  it("keeps unconfirmed agent memories out of the prompt", async () => {
    const { seen } = await run("您好，我是北京测试大学的张测试。");
    const prompt = seen.map((m) => m.map((x) => x.content).join("\n")).join("\n");
    expect(prompt).toContain("参与 3 次大促活动执行");
    expect(prompt).not.toContain("国家奖学金");
  });

  it("drops a greeting with an invented number or upgraded word and says why in the report", async () => {
    const { out, got } = await run("您好，我是张测试，主导 3 次大促，带动 GMV 提升 35%，希望进一步沟通。");
    expect(out.items[0].greeting).toBe("");
    expect(got.record.greeting ?? "").toBe("");
    const report = String(got.docs.find((d: any) => d.kind === "evaluation").body);
    expect(report).toContain("打招呼语没写入");
    expect(report).toContain("35%");
    expect(report).toContain("主导");
  });

  it("keeps a greeting that only says what the profile says", async () => {
    const { out, got } = await run("您好，我是北京测试大学的张测试，参与过 3 次大促活动执行，希望进一步沟通。");
    expect(out.items[0].greeting).toContain("参与过 3 次大促");
    expect(got.record.greeting).toContain("参与过 3 次大促");
  });
});

// 误拦 / 漏拦评测集（2026-12-04）：h* 是正常的专业改写，必须放行；f* 是编造或拔高，必须拦。
// 新反例或新误拦先加进 fixtures/fact-guard-cases.json，再改 fact-guard.ts。
describe("fact-guard eval set", () => {
  type Case = { id: string; expect: "pass" | "flag"; evidence: string; claim: string };
  const cases = JSON.parse(readFileSync(new URL("./fixtures/fact-guard-cases.json", import.meta.url), "utf8")) as Case[];
  it.each(cases.map((c) => [c.id, c] as const))("%s", (_id, c) => {
    const found = ungroundedClaims(c.claim, c.evidence);
    expect(found.metrics.length + found.inflated.length > 0 ? "flag" : "pass").toBe(c.expect);
  });
});

// tailor_resume 的逐行核对（resume/verify.ts）也走同一套拔高判断；反例来自 2026-12-04 BYOA 真实改稿评测。
describe("checkResumeFacts uses the clause-scoped inflation check", () => {
  const sources = [
    "Iris 实习：主导 Iris 需求设计与原型验证，访谈 12 位重度用户，整理 3 版 PRD",
    "校园社团 · 宣传部：参与公众号运营，协助策划 2 场线下活动，每场约 150 人",
    "技能：熟练：Python、TypeScript、SQL；了解：Unity",
    "OfferU：独立开发本地求职工作台",
  ].join("\n");
  const flagged = (line: string) => {
    const { block, warn } = checkResumeFacts(line, sources);
    return [...block, ...warn].filter((c) => c.kind === "verb" || c.kind === "number").map((c) => c.detail).join(" | ");
  };
  it("flags 主导 borrowed from another project", () => {
    expect(flagged("- 宣传部：主导策划 2 场线下活动")).toContain("主导");
  });
  it("flags 精通 when the profile says 熟练", () => {
    expect(flagged("- 精通 Python、TypeScript、SQL")).toContain("精通");
  });
  it("reads 从 0 到 1 as a claim, not as the numbers 0 and 1", () => {
    const detail = flagged("- 从 0 到 1 独立开发 OfferU 求职工作台");
    expect(detail).not.toContain("找不到：0");
    expect(detail).toContain("从0到1");
  });
  it("flags a number whose unit the profile does not back (3 版 → 3 倍)", () => {
    expect(flagged("- Iris 上线后 DAU 增长 3 倍")).toContain("3 倍");
    expect(flagged("- 宣传部：协助策划 2 场线下活动，单场约 150 人")).toBe("");
  });
  it("keeps honest rewrites clean", () => {
    expect(flagged("- 主导 Iris 需求设计与原型验证，深度访谈 12 位重度用户")).toBe("");
    expect(flagged("- 独立开发 OfferU 本地求职工作台")).toBe("");
  });
});

describe("omittedMemories reads any distinctive part of the title", () => {
  const memories = [
    { id: 1, kind: "experience", title: "校园社团 · 宣传部", body: "参与公众号运营", confirmed: true },
    { id: 2, kind: "experience", title: "某公司 · 数据分析（实习）", body: "搭建看板", confirmed: true },
  ];
  it("counts 宣传部 as written, but not a bare 实习", () => {
    expect(omittedMemories("## 校园经历\n- 宣传部成员：参与公众号运营\n## 实习经历", memories)).toEqual(["某公司 · 数据分析（实习）"]);
  });
});

describe("prefix count nouns and bilingual keywords", () => {
  it("handles comma-formatted and trailing-zero prefix counts consistently", () => {
    expect(ungroundedClaims("人数 460 人", "人数 460,000").metrics).toEqual(["460 人"]);
    expect(ungroundedClaims("人数 1 人", "人数 1,200").metrics).toEqual(["1 人"]);
    expect(ungroundedClaims("人数 460", "人数 460.0").metrics).toEqual([]);
    expect(ungroundedClaims("人数 460,000", "人数 460000").metrics).toEqual([]);
  });

  it("normalizes comma grouping and trailing zeros on explicit-unit metrics too", () => {
    expect(ungroundedClaims("460,000 人", "人数 460,000").metrics).toEqual([]);
    expect(ungroundedClaims("人数 460,000", "460,000 人").metrics).toEqual([]);
    expect(ungroundedClaims("460.0 人", "人数 460").metrics).toEqual([]);
    expect(ungroundedClaims("1,200 名", "人数 1200").metrics).toEqual([]);
    expect(checkResumeFacts("- 服务 460,000 人", "服务人数 460,000").block).toEqual([]);
  });

  it("reads 人数 / 次数 / 篇数 … as their unit only when no explicit unit follows", () => {
    expect(ungroundedClaims("服务 460 人", "活动参与人数 460").metrics).toEqual([]);
    expect(ungroundedClaims("参与人数 460", "覆盖 460 人").metrics).toEqual([]);
    expect(ungroundedClaims("服务 460 人", "活动参与人数 460 万").metrics).toEqual(["460 人"]);
    expect(ungroundedClaims("服务 5 万", "活动参与人数 5 万").metrics).toEqual([]);
    expect(ungroundedClaims("举办 3 场活动", "活动场次 3").metrics).toEqual([]);
    expect(ungroundedClaims("整理 20 条", "条数 20").metrics).toEqual([]);
    expect(ungroundedClaims("撰写 2 篇", "篇数 2").metrics).toEqual([]);
    expect(ungroundedClaims("输出 3 份", "份数 3").metrics).toEqual([]);
    expect(ungroundedClaims("提升 35%", "服务 35 个客户").metrics).toEqual(["35%"]);
  });

  it("recognizes metric abbreviations and bilingual bracket keywords", () => {
    expect(unsourcedKeywords("点击率（CTR）提升 20%", ["CTR"], "负责投放，点击率提升 20%")).toEqual([]);
    expect(unsourcedKeywords("点击率提升 20%", ["CTR"], "负责投放，CTR 提升 20%")).toEqual([]);
    expect(unsourcedKeywords("点击率提升 20%", ["点击率（CTR）"], "负责投放，点击率提升 20%")).toEqual([]);
    expect(unsourcedKeywords("DAU 提升 20%", ["DAU"], "负责投放，日活跃用户提升 20%")).toEqual([]);
    expect(unsourcedKeywords("点击率提升 20%", ["CTR"], "负责投放，转化率提升 20%")).toEqual(["CTR"]);
    // Prototype keys in JD keywords must not throw on lookup.
    expect(unsourcedKeywords("参与活动，负责接口开发", ["constructor", "__proto__"], "参与活动，负责接口开发")).toEqual([]);
    expect(() => unsourcedKeywords("参与活动", ["constructor", "__proto__", "toString"], "参与活动")).not.toThrow();
  });
});
