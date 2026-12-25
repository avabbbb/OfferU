import { afterEach, describe, expect, it } from "vitest";
import { buildGroundedResumeDiff, saveRecord, type CoreContext } from "@offeru/core";

import { SqliteCoreStore } from "../src/store";

const stores: SqliteCoreStore[] = [];
function makeStore(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const DAY = 86_400_000;

async function seed(store: SqliteCoreStore, ctx: CoreContext) {
  const job = (await saveRecord(store, {
    type: "job",
    data: { company: "字节跳动", title: "AI Agent 产品经理", status: "saved", jd: "负责多 Agent 编排、Eval 评测与工具链落地，熟悉 LLM 工作流与评测指标体系。" },
  }, ctx)).record;
  await saveRecord(store, {
    type: "memory",
    data: { kind: "project", title: "多 Agent 编排平台", body: "主导多 Agent 状态机与 32 题自动化 Eval 流水线落地，工具调用成功率提升 26%。", confirmed: true },
  }, ctx);
  const resume = {
    version: 1,
    basics: { name: "林同学", target: "AI 产品经理", contacts: [] },
    sections: [{
      id: "proj", type: "project", title: "项目经历", items: [{
        id: "p1", title: "多 Agent 编排平台", subtitle: "核心成员", date: "2025.03 – 2025.08",
        bullets: ["参与了多 Agent 平台的部分工作。"],
      }],
    }],
  };
  const master = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", resume } }, ctx)).record;
  return { job, master };
}

function riSpec(generatedAt: string) {
  return {
    version: 2,
    job_id: 1,
    target_role: "字节跳动 · AI Agent 产品经理",
    sample_count: 5,
    confidence: "high",
    sources: [],
    sample_quality: {
      valid_full_jd_count: 4, snippet_only_count: 1, excluded_sample_count: 0,
      peer_count: 2, plus1_count: 1, plus2_count: 1, web_search_used: true, backfill_rounds: 0,
      confidence_reasons: ["已校验 4 份有效完整 JD。"],
    },
    capability_matrix: [{
      capability: "Agent 工作流编排", peer_frequency: "2/2", senior_frequency: "2/2", tier_signal: "common_ground",
      citations: [{ sample_id: "S2", label: "同级样本 A", url: "https://jobs.example.com/a", quote: "负责多 Agent 编排" }, { sample_id: "S1", label: "目标岗位", quote: "负责多 Agent 编排", is_target_jd: true }],
    }],
    common_ground: [{ skill: "实证共性 · Agent 工作流编排", evidence_note: "S1/S2 均要求" }],
    role_delta: [{ skill: "实证差异化 · 评测门控", why_differentiating: "高阶强调", is_inference: true }],
    senior_benchmark: [
      { level: "+1", capability: "端到端评测基准", authentic_phrasing: "搭建自动化 Eval 评测体系" },
      { level: "+1", capability: "工具调用稳定性", authentic_phrasing: "建立工具调用可观测闭环" },
      { level: "+2", capability: "跨团队评测治理", authentic_phrasing: "主导集团级评测标准" },
      { level: "+2", capability: "平台化路线规划", authentic_phrasing: "负责智能体平台路线图" },
    ],
    evidence_gaps: [{ requirement: "线上指标", priority: "high", mining_question: "你的 Eval 通过率提升了多少？" }],
    senior_benchmark_mode: "grounded",
    peer_benchmark_mode: "grounded",
    generated_at: generatedAt,
    executor: "fake",
  };
}

describe("D06 14-day real Role Intelligence cache in buildGroundedResumeDiff", () => {
  it("fresh (<14d) RI doc drives verified_ri card with mapped fields and no hardcoded entries", async () => {
    const store = makeStore();
    const ctx: CoreContext = { actor: "你", now: new Date().toISOString(), today: new Date().toISOString().slice(0, 10) };
    const { job, master } = await seed(store, ctx);
    const riDoc = (await saveRecord(store, {
      type: "doc",
      data: { kind: "research", job_id: job.id, title: "岗位情报对标", body: "# RI", role_intelligence: { ...riSpec(new Date(Date.now() - DAY).toISOString()), job_id: job.id } },
    }, ctx)).record;
    const diff = await buildGroundedResumeDiff(store, { docId: master.id, jobId: job.id });
    const ri = diff.role_intelligence;
    expect(ri.source_mode).toBe("verified_ri");
    expect(ri.doc_id).toBe(riDoc.id);
    expect(ri.sample_count).toBe(5);
    expect(ri.valid_full_jd_count).toBe(4);
    expect(ri.confidence).toBe("high");
    expect(ri.senior_benchmark_mode).toBe("grounded");
    expect(ri.common_ground[0]).toEqual({ skill: "实证共性 · Agent 工作流编排", why: "S1/S2 均要求" });
    expect(ri.senior_plus_one).toHaveLength(4);
    expect(ri.senior_plus_one[0]).toEqual({ level: "+1", capability: "端到端评测基准", phrasing: "搭建自动化 Eval 评测体系" });
    expect(ri.evidence_gaps[0]).toEqual({ requirement: "线上指标", honest_question: "你的 Eval 通过率提升了多少？" });
    expect(ri.citations?.length).toBeGreaterThanOrEqual(2);
    expect(ri.role_delta?.[0]?.skill).toBe("实证差异化 · 评测门控");
    expect(ri.common_ground.some((item) => item.skill.includes("高并发服务端"))).toBe(false);
  });

  it("expired, missing, or NaN-date RI docs fall back cleanly to heuristic_fallback", async () => {
    const store = makeStore();
    const ctx: CoreContext = { actor: "你", now: "2020-01-01T00:00:00", today: "2020-01-01" };
    const { job, master } = await seed(store, ctx);

    // Missing RI doc.
    const missing = await buildGroundedResumeDiff(store, { docId: master.id, jobId: job.id });
    expect(missing.role_intelligence.source_mode).toBe("heuristic_fallback");
    expect(missing.role_intelligence.common_ground.length).toBeGreaterThanOrEqual(1);

    // Expired (>14d) RI doc.
    await saveRecord(store, {
      type: "doc",
      data: { kind: "research", job_id: job.id, title: "旧 RI", body: "# old", role_intelligence: { ...riSpec(new Date(Date.now() - 20 * DAY).toISOString()), job_id: job.id } },
    }, { actor: "你", now: new Date(Date.now() - 20 * DAY).toISOString(), today: new Date(Date.now() - 20 * DAY).toISOString().slice(0, 10) });
    const expired = await buildGroundedResumeDiff(store, { docId: master.id, jobId: job.id });
    expect(expired.role_intelligence.source_mode).toBe("heuristic_fallback");

    // NaN generated_at + old updated_at (ctx 2020): must not be forever-fresh.
    const nanStore = makeStore();
    const nanCtx: CoreContext = { actor: "你", now: new Date().toISOString(), today: new Date().toISOString().slice(0, 10) };
    const seeded = await seed(nanStore, nanCtx);
    await saveRecord(nanStore, {
      type: "doc",
      data: { kind: "research", job_id: seeded.job.id, title: "NaN RI", body: "# nan", role_intelligence: { ...riSpec("not-a-date"), job_id: seeded.job.id } },
    }, { actor: "你", now: "2020-01-01T00:00:00", today: "2020-01-01" });
    const nanOut = await buildGroundedResumeDiff(nanStore, { docId: seeded.master.id, jobId: seeded.job.id });
    expect(nanOut.role_intelligence.source_mode).toBe("heuristic_fallback");
  });
});
