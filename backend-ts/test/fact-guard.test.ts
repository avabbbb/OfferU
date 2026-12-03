// 共用事实门控：数字、拔高词、未确认记忆。回归来自 BYOA eval（2026-12-03，HEAD 604d4dca）：
// - 「参与→主导」「SQL（基础）→精通 SQL」通过了 grounded 定制的事实否决（只查数字）；
// - evaluate_jobs 的打招呼语「带动 GMV 提升 35%」原样写进 job.greeting；
// - Agent 写的未确认记忆（国家奖学金，confirmed=false）进了 evaluate_jobs 的 prompt。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateResumeRubricDeterministically, ungroundedClaims, type LlmClient, type LlmMessage } from "@offeru/core";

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
