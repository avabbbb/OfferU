// 三个 P0，回归来自真实 BYOA CLI trace（2026-12-03，HEAD 3720c65f）：
// P0-1 add_job 按链接去重时丢了 hash：米哈游 https://jobs.mihoyo.com/#/position/7783 和 #/position/9030 被当成同一个岗位，
//      返回 existed:true 和另一个岗位，且不报错。
// P0-2 handoff 每轮重跑都把前几轮已答完的岗位再写一遍（9 个岗位 5 轮 → 58 条改动，应为 18 条）。
// P0-3 评估提示词说「硬门槛有一条明确不满足最多给 10」，但模型给 hard=25 时代码照单全收，年限明确不满足仍是 100 分。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { USER_ACTOR, jobUrlKey, requiredYears, fullTimeYears, saveRecord } from "@offeru/core";

import { HandoffLlm } from "../src/handoff";
import { callTool } from "../src/tools";
import { SqliteCoreStore } from "../src/store";

let store: SqliteCoreStore;
beforeEach(() => { store = new SqliteCoreStore(":memory:"); });
afterEach(() => { store.close(); });

const ctx = { actor: USER_ACTOR, now: "2026-12-03T10:00:00Z", today: "2026-12-03" };
type AddOut = { record: { id: number; company?: string; title?: string; url?: string }; existed: boolean; warning?: string };

describe("P0-1 add_job: hash-routed job URLs are different jobs", () => {
  it("jobUrlKey keeps #/ and #!/ routes, drops plain anchors", () => {
    expect(jobUrlKey("https://jobs.mihoyo.com/#/position/7783")).not.toBe(jobUrlKey("https://jobs.mihoyo.com/#/position/9030"));
    expect(jobUrlKey("https://jobs.mihoyo.com/#/position/7783")).toBe("jobs.mihoyo.com#/position/7783");
    expect(jobUrlKey("https://a.com/x#!/job/1")).toBe("a.com/x#!/job/1");
    expect(jobUrlKey("https://a.com/job/1#apply")).toBe(jobUrlKey("https://a.com/job/1"));
    expect(jobUrlKey("https://a.com/job/1#")).toBe("a.com/job/1");
  });

  it("three different 米哈游 positions become three jobs, not existed:true with the wrong one", async () => {
    const add = (id: string, title: string) => callTool("add_job", {
      text: `米哈游 ${title}（上海）\n岗位职责：负责 AI 应用的需求分析与落地，跟进模型效果评测。\n任职要求：本科及以上。`,
      source_url: `https://jobs.mihoyo.com/#/position/${id}`,
    }, { store }) as Promise<AddOut>;
    const a = await add("9030", "AI应用产品经理");
    const b = await add("7783", "AIGC策划");
    const c = await add("9912", "游戏AI算法工程师");
    expect(b.existed).toBe(false);
    expect(c.existed).toBe(false);
    expect(new Set([a.record.id, b.record.id, c.record.id]).size).toBe(3);
    expect(b.record.url).toBe("https://jobs.mihoyo.com/#/position/7783");
    // 同一个链接再贴一次仍然认出是同一个岗位
    const again = await add("7783", "AIGC策划");
    expect(again.existed).toBe(true);
    expect(again.record.id).toBe(b.record.id);
  });

  it("same URL but clearly different company/title: not merged into the other job", async () => {
    const url = "https://careers.example.com/job";
    const first = await saveRecord(store, { type: "job", data: { company: "腾讯", title: "AI产品经理", url, jd: "做 AI 产品" } }, ctx);
    const out = await callTool("add_job", {
      text: "米哈游 游戏AI算法工程师（上海）\n岗位职责：负责游戏 NPC 行为模型。\n任职要求：硕士。",
      source_url: url,
    }, { store }) as AddOut;
    expect(out.existed).toBe(false);
    expect(out.record.id).not.toBe(first.record.id);
    expect(out.record.company).toBe("米哈游");
    expect(out.warning).toContain(`#${first.record.id}`);
    // 原来那条一个字没动
    expect((await store.get("job", first.record.id))!.title).toBe("AI产品经理");
  });
});

const EVAL = (hard: number, note = "年限明确满足") => JSON.stringify({
  breakdown: { hard, core: 30, evidence: 20, industry: 15, expression: 10 },
  reasons: ["对口", "风险小", "城市相符"],
  greeting: "",
  markdown: `# 结论\n可以投。[inference]\n> 风险：${note} [inference]\n- 观察 [inference]\n## 岗位摘要\n摘要 [official S1]`,
});

describe("P0-2 handoff reruns do not re-persist answered jobs", () => {
  it("9 jobs over 5 rounds → 18 change records (doc + score per job), not one per job per round", async () => {
    const ids: number[] = [];
    for (let index = 0; index < 9; index += 1) {
      // posting 已拆过，不触发 enrich 的模型调用
      const saved = await saveRecord(store, {
        type: "job",
        data: { company: `公司${index}`, title: `岗位${index}`, jd: `岗位职责 ${index}：负责产品规划。`, posting: { responsibilities: [`职责${index}`] } },
      }, ctx);
      ids.push(saved.record.id);
    }
    const before = (await store.changes(10_000)).length;
    const answers: Record<string, string> = {};
    let rounds = 0;
    let final: { count?: number; handoff?: unknown } = {};
    for (;;) {
      rounds += 1;
      expect(rounds).toBeLessThan(10);
      const handoff = new HandoffLlm({ ...answers });
      try {
        final = await callTool("evaluate_jobs", { ids, limit: 9 }, { store, llm: () => handoff }, "hark") as typeof final;
      } catch (cause) {
        if (!handoff.pending.length) throw cause;
      }
      if (!handoff.pending.length) break;
      for (const prompt of handoff.pending) answers[prompt.id] = EVAL(20);
    }
    expect(rounds).toBe(6); // 5 轮交出题目（每轮 2 个），第 6 轮全部回放后正常返回
    expect(final.count).toBe(9);
    expect((await store.changes(10_000)).length - before).toBe(18);
  });

  it("re-running a finished evaluation with the same answers writes nothing", async () => {
    const job = await saveRecord(store, { type: "job", data: { company: "甲", title: "乙", jd: "做产品", posting: { responsibilities: ["x"] } } }, ctx);
    const answers: Record<string, string> = {};
    const first = new HandoffLlm(answers);
    await callTool("evaluate_jobs", { ids: [job.record.id] }, { store, llm: () => first }, "hark").catch(() => null);
    answers[first.pending[0].id] = EVAL(20);
    const done = await callTool("evaluate_jobs", { ids: [job.record.id] }, { store, llm: () => new HandoffLlm(answers) }, "hark") as { change_ids: number[] };
    expect(done.change_ids).toHaveLength(2);
    const count = (await store.changes(10_000)).length;
    const again = await callTool("evaluate_jobs", { ids: [job.record.id] }, { store, llm: () => new HandoffLlm(answers) }, "hark") as { change_ids: number[]; count: number };
    expect(again.count).toBe(1);
    expect(again.change_ids).toEqual([]);
    expect((await store.changes(10_000)).length).toBe(count);
  });
});

describe("P0-3 hard gate: required years clearly unmet caps hard at 10", () => {
  it("parses required years from JD text conservatively", () => {
    expect(requiredYears("任职要求：3年以上产品经验")).toBe(3);
    expect(requiredYears("三年以上互联网产品工作经验")).toBe(3);
    expect(requiredYears("两年以上相关工作经历")).toBe(2);
    expect(requiredYears("1年以上 AI 产品经验")).toBe(1);
    expect(requiredYears("3-5年工作经验")).toBe(3);
    expect(requiredYears("有 5 年以上大模型经验者优先")).toBeNull();
    expect(requiredYears("公司成立 10 年以上，团队氛围好")).toBeNull();
    expect(requiredYears("本科及以上学历")).toBeNull();
  });

  it("full-time years: education and internships excluded, 至今 = today, overlaps merged", () => {
    const memories = [
      { kind: "education", title: "本科", start: "2021-09", end: "2025-07", mode: "全日制" },
      { kind: "experience", title: "实习", start: "2024-06", end: "2024-12", mode: "实习" },
      { kind: "experience", title: "央企 AI 研发中心", start: "2025-07", end: "至今" },
    ];
    expect(fullTimeYears(memories, "2026-12-03")).toBeCloseTo(17 / 12, 2);
    // 有工作经历但没写起止：没法算，不卡
    expect(fullTimeYears([{ kind: "experience", title: "某公司", body: "做产品" }], "2026-12-03")).toBeNull();
    // 一条经历都没有：不当成 0 年，不卡
    expect(fullTimeYears([{ kind: "education", start: "2021-09", end: "2025-07" }], "2026-12-03")).toBeNull();
  });

  it("model gives hard=25 while JD needs 3 years and the candidate has ~1.4: score is capped, report says why", async () => {
    await saveRecord(store, { type: "memory", data: { kind: "education", title: "华南师范大学 · 软件工程 · 本科", start: "2021-09", end: "2025-07", mode: "全日制" } }, ctx);
    await saveRecord(store, { type: "memory", data: { kind: "experience", title: "AI 研发中心 · 产品负责人", body: "Agent 研发", start: "2025-07", end: "2026-12" } }, ctx);
    const job = await saveRecord(store, {
      type: "job",
      data: { company: "米哈游", title: "AI应用产品经理", jd: "岗位职责：AI 应用产品规划。\n任职要求：3年以上产品经理工作经验。", posting: { responsibilities: ["规划"] } },
    }, ctx);
    const answers: Record<string, string> = {};
    const first = new HandoffLlm(answers);
    await callTool("evaluate_jobs", { ids: [job.record.id] }, { store, llm: () => first }, "hark").catch(() => null);
    // P1-2：候选人材料里带上经历的起止和性质
    const user = String(first.pending[0].messages.at(-1)!.content);
    expect(user).toContain("2025-07 – 2026-12");
    answers[first.pending[0].id] = EVAL(25, "年限明确不满足");
    const out = await callTool("evaluate_jobs", { ids: [job.record.id] }, { store, llm: () => new HandoffLlm(answers) }, "hark") as { items: Array<{ score: number; doc_id: number }> };
    expect(out.items[0].score).toBe(85);
    const doc = await store.get("doc", out.items[0].doc_id);
    expect(String(doc!.body)).toMatch(/^> 硬门槛按规则封顶 10 分/);
    expect(String(doc!.body)).toContain("硬门槛 10/25");
    expect((await store.get("job", job.record.id))!.score).toBe(85);
  });

  it("no cap when the years are met or cannot be parsed", async () => {
    await saveRecord(store, { type: "memory", data: { kind: "experience", title: "某公司", body: "产品", start: "2020-01", end: "2026-12", mode: "全职" } }, ctx);
    const job = await saveRecord(store, {
      type: "job",
      data: { company: "米哈游", title: "PM", jd: "任职要求：3年以上产品经验。", posting: { responsibilities: ["规划"] } },
    }, ctx);
    const answers: Record<string, string> = {};
    const first = new HandoffLlm(answers);
    await callTool("evaluate_jobs", { ids: [job.record.id] }, { store, llm: () => first }, "hark").catch(() => null);
    answers[first.pending[0].id] = EVAL(25);
    const out = await callTool("evaluate_jobs", { ids: [job.record.id] }, { store, llm: () => new HandoffLlm(answers) }, "hark") as { items: Array<{ score: number }> };
    expect(out.items[0].score).toBe(100);
  });
});
