// FDE Career Eval Harness & Contract Tests:
//  1. Prefix-Preserving Cache-Aware KV Compaction (DeepSeek / Anthropic / OpenAI break-even gate,
//     Rate-Distortion confirmed-evidence protection, immutable static systemPrompt prefix)
//  2. GEPA-Curator Noise Filter (rejects transient infra errors & non-actionable venting)
//  3. GEPA 4D Pareto Frontier Skill Evolution (non-dominated multi-objective skill archive)
//  4. Post-Offer Lifetime Career RSI Loop & Compounding Ledger (HTTP routes + proactive retention)

import { afterEach, describe, expect, it } from "vitest";
import {
  PromptCacheEngine,
  attachLedgerWithoutMutatingSystem,
  buildProactiveActions,
  buildRsiCompoundingLedger,
  compactSessionCacheAware,
  compactionPolicyFor,
  curateRsiFeedback,
  dominatesPareto,
  nowIso,
  recordRsiFeedback,
  resolveProviderCacheProfile,
  runAgentLoop,
  saveRecord,
  scoreGepaRubricDeterministic,
  scoreToolResultUtility,
  todayIso,
  updateParetoFrontier,
  type ChatMessage,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
  type ParetoSkillCandidate,
  type ReasoningEngine,
} from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";
import type { SuperAgentService } from "../src/routes/companion/super-agent";

let stores: SqliteCoreStore[] = [];

afterEach(() => {
  for (const s of stores) s.close();
  stores = [];
});

function makeStore() {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return store;
}

function fakeSuperAgent(responder: (prompt: string) => string): SuperAgentService {
  const engine: ReasoningEngine = {
    origin: "external_agent",
    name: "eval-harness",
    model: "Eval Harness Engine",
    async complete(req) {
      return {
        text: responder(`${req.systemPrompt}\n${req.userPrompt}`),
        executor: "eval-harness",
        origin: "external_agent",
        model: "Eval Harness Engine",
        tokens_used: 280,
        duration_ms: 18,
      };
    },
  };
  return {
    listExecutors: () => [{ id: "agy", name: "Eval Harness", executable: "agy", available: true, headless_supported: true }],
    engine: () => engine,
  };
}

describe("FDE Career Eval Harness: KV-Cache Compaction + RSI 2.0 + Post-Offer Compounding", () => {
  it("1. KV-Cache Economics: holds prefix when write surcharge exceeds savings, clears when net-positive, protects confirmed memory, keeps messages[0] immutable", async () => {
    expect(resolveProviderCacheProfile("deepseek-chat").writeMultiplier).toBe(1.0);
    expect(resolveProviderCacheProfile("claude-sonnet-4-5").writeMultiplier).toBe(1.25);
    expect(resolveProviderCacheProfile("gpt-5").readMultiplier).toBe(0.25);

    const confirmedPayload = JSON.stringify({
      type: "memory",
      id: 42,
      confirmed: true,
      title: "字节实习 KV-Cache 优化真实战果",
      body: "通过 Prefix-Preserving Compaction 将 12 轮 Agent 首字延迟 P95 从 4.1s 降至 1.2s，单会话成本降低 62%。".repeat(8),
    });
    const rawJdPayload = JSON.stringify({
      type: "job",
      id: 7,
      company: "米哈游",
      title: "AI Agent 研发实习生",
      html: "<div>岗位职责：负责 Agent Harness、评测集与工作流优化。</div>".repeat(420),
    });

    // Rate-Distortion utility scoring: confirmed memory is strictly protected (utility = 1.0, clearableTokens = 0)
    const confirmedScore = scoreToolResultUtility(confirmedPayload);
    const rawJdScore = scoreToolResultUtility(rawJdPayload);
    expect(confirmedScore.protectedEvidence).toBe(true);
    expect(confirmedScore.utility).toBe(1.0);
    expect(confirmedScore.clearableTokens).toBe(0);
    expect(rawJdScore.protectedEvidence).toBe(false);
    expect(rawJdScore.utility).toBeLessThan(0.5);
    expect(rawJdScore.clearableTokens).toBeGreaterThan(2500);

    // Construct a mid-length trajectory with 1 stale raw JD + 1 confirmed memory + recent tail
    const baseMessages: ChatMessage[] = [
      { role: "user", content: "帮我评估米哈游和字节的 AI Agent 实习岗，并基于我的真实战果改简历。" },
      { role: "assistant", content: null, tool_calls: [{ id: "tc-1", type: "function", function: { name: "fetch_page", arguments: '{"url":"https://jobs.mihoyo.com/1"}' } }] },
      { role: "tool", tool_call_id: "tc-1", content: rawJdPayload },
      { role: "assistant", content: null, tool_calls: [{ id: "tc-2", type: "function", function: { name: "get", arguments: '{"type":"memory","id":42}' } }] },
      { role: "tool", tool_call_id: "tc-2", content: confirmedPayload },
      { role: "assistant", content: "已读取米哈游 JD 与已确认战果 #42，正在生成同级/+1 差距分析。" },
      { role: "user", content: "请先给我看米哈游核心缺口，不要编造任何未确认数据。" },
    ];

    // Scenario A (Anthropic with only 1 remaining turn + huge tail -> write surcharge beats 1-turn savings -> cache_preserved_hold)
    const holdMessages: ChatMessage[] = [
      ...baseMessages,
      { role: "assistant", content: "已为你拆解 5 个技术核心模块并对齐真实工程细节：".repeat(380) },
      { role: "user", content: "好的，再把第 2 点展开成 STAR 讲稿。" },
    ];
    const holdRes = compactSessionCacheAware(holdMessages, 2_400, {
      policy: compactionPolicyFor(64_000),
      modelOrProvider: "claude-sonnet-4-5",
      remainingTurns: 1,
      clearAtLeastTokens: 2_000,
    });
    expect(holdRes.mode).toBe("cache_preserved_hold");
    expect(holdRes.prefixPreserved).toBe(true);
    expect(holdRes.compacted).toBe(false);
    expect(holdRes.systemPrefixImmutable).toBe(true);

    // Scenario B (DeepSeek with 0 write penalty & 6 remaining turns -> proactive cache_aware_tool_clear beats keeping stale HTML!)
    const clearRes = compactSessionCacheAware(baseMessages, 2_400, {
      policy: compactionPolicyFor(64_000),
      modelOrProvider: "deepseek-chat",
      remainingTurns: 6,
      clearAtLeastTokens: 1_200,
    });
    expect(clearRes.mode).toBe("cache_aware_tool_clear");
    expect(clearRes.compacted).toBe(true);
    expect(clearRes.savedTokensPerTurn).toBeGreaterThan(2_000);
    // Confirmed evidence #42 must survive intact while raw HTML JD #7 is shrunk!
    expect(String(clearRes.messages[2].content)).toContain("已压缩");
    expect(String(clearRes.messages[4].content)).toBe(confirmedPayload);

    // Attach ledger without ever mutating systemPrompt OR the initial user goal at index 0
    const withLedger = attachLedgerWithoutMutatingSystem(clearRes.messages, clearRes.ledger);
    expect(withLedger.length).toBe(clearRes.messages.length + 1);
    expect(withLedger[0]).toEqual(clearRes.messages[0]);
    expect(withLedger[1].role).toBe("user");
    expect(String(withLedger[1].content)).toContain("较早的工具结果已压缩");

    // PromptCacheEngine records compaction telemetry cleanly
    const tracker = new PromptCacheEngine();
    tracker.recordCompactionDecision(holdRes);
    tracker.recordCompactionDecision(clearRes);
    const stats = tracker.stats();
    expect(stats.prefixPreservedTurns).toBe(1);
    expect(stats.cacheAwareClears).toBe(1);
    expect(stats.tokensSavedByClearing).toBeGreaterThan(2_000);
    expect(stats.systemPrefixImmutable).toBe(true);

    // End-to-end runAgentLoop verification: static messages[0] stays byte-for-byte identical across compaction!
    const capturedSysPrompts: string[] = [];
    let callIdx = 0;
    const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120, estimated: false };
    const llm: LlmClient = {
      provider: "deepseek",
      model: "deepseek-chat",
      async chat() { return null; },
      async *completeStream(request: ChatRequest): AsyncIterable<LlmStreamEvent> {
        capturedSysPrompts.push(String(request.messages[0]?.content ?? ""));
        callIdx += 1;
        if (callIdx === 1) {
          yield {
            type: "done",
            result: {
              provider: "deepseek",
              model: "deepseek-chat",
              content: "",
              reasoning: "",
              toolCalls: [{ id: "t-big", name: "big_jd", arguments: "{}", args: {} }],
              finishReason: "tool_calls",
              usage,
            },
          };
          return;
        }
        const text = "已根据真实档案完成评估。";
        yield { type: "text_delta", text };
        yield {
          type: "done",
          result: { provider: "deepseek", model: "deepseek-chat", content: text, reasoning: "", toolCalls: [], finishReason: "stop", usage },
        };
      },
    };
    const staticSystem = "STATIC_SYSTEM_PROMPT_V1_IMMUTABLE_PREFIX";
    const loopRes = await runAgentLoop({
      client: llm,
      model: "deepseek-chat",
      systemPrompt: staticSystem,
      messages: [{ role: "user", content: "帮我读一下岗位原文" }],
      tools: [{
        name: "big_jd",
        description: "returns huge raw jd",
        parameters: { type: "object", properties: {} },
        async execute() {
          const text = JSON.stringify({ ok: true, id: 9, company: "字节跳动", html: "冗余页面正文".repeat(1200) });
          return { text, details: { ok: true, id: 9 }, isError: false };
        },
      }],
      compaction: { windowTokens: 1_500, reserveTokens: 200, keepRecentTokens: 250 },
      softLimit: 3,
      hardLimit: 5,
    });
    expect(loopRes.assistantText).toContain("完成评估");
    expect(capturedSysPrompts.length).toBeGreaterThanOrEqual(2);
    expect(capturedSysPrompts.every((p) => p === staticSystem)).toBe(true);
  });

  it("2. GEPA-Curator rejects transient network/timeout errors and vague venting while admitting actionable feedback", async () => {
    const store = makeStore();
    const ctx = { actor: "你", now: nowIso(), today: todayIso() };

    const noise1 = await recordRsiFeedback(store, {
      task_type: "interview-prep",
      feedback_quote: "刚刚 429 rate limit 超时报错了，接口卡死了",
      failure_attribution: "网络超时连接失败",
      expected_behavior: "重新连接",
    }, ctx);
    const noise2 = await recordRsiFeedback(store, {
      task_type: "interview-prep",
      feedback_quote: "太烂了重写",
      failure_attribution: "输出未满足用户的特定方法或证据要求",
      expected_behavior: "重写",
    }, ctx);
    const signal1 = await recordRsiFeedback(store, {
      task_type: "interview-prep",
      feedback_quote: "每次准备大厂一面，必须先列出 3 个同级/+1 岗位核心差距，再附 5 道深挖追问与 STAR 骨架",
      failure_attribution: "缺少同级岗位横评和追问链设计",
      expected_behavior: "固定输出三段：差距横评 + 5 问三连追问 + 引用已确认档案证据的 STAR 回答",
    }, ctx);
    const signal2 = await recordRsiFeedback(store, {
      task_type: "interview-prep",
      feedback_quote: "严禁编造任何未在记忆库里确认的指标数字，遇到缺口必须主动追问",
      failure_attribution: "生成了未经核实的估算百分比",
      expected_behavior: "只引用 confirmed 记忆数据，缺口用追问清单列出",
    }, ctx);

    const curated = curateRsiFeedback([noise1.feedback, noise2.feedback, signal1.feedback, signal2.feedback]);
    expect(curated.total).toBe(4);
    expect(curated.admitted.map((e) => e.id)).toEqual([signal1.feedback.id, signal2.feedback.id]);
    expect(curated.noise_rejection_rate).toBe(0.5);
    const reasons = new Map(curated.filtered.map((item) => [item.entry.id, item.reason]));
    expect(reasons.get(noise1.feedback.id)).toBe("transient_infra_noise");
    expect(reasons.get(noise2.feedback.id)).toBe("non_actionable_venting");
  });

  it("3. GEPA 4D Pareto Frontier maintains non-dominated multi-objective skill versions and prunes dominated candidates", () => {
    const v1: ParetoSkillCandidate = {
      version: 1,
      evaluated_at: "2026-12-01T10:00:00Z",
      body_preview: "v1 偏简洁精炼",
      overall_score: 75,
      rubric_vector: { factuality: 88, jd_alignment: 72, probe_resilience: 65, conciseness: 92 },
      delta_vs_baseline: 20,
    };
    const v2: ParetoSkillCandidate = {
      version: 2,
      evaluated_at: "2026-12-01T11:00:00Z",
      body_preview: "v2 偏深挖抗压与 JD 对齐（与 v1 互补，互不支配）",
      overall_score: 85,
      rubric_vector: { factuality: 90, jd_alignment: 91, probe_resilience: 94, conciseness: 78 },
      delta_vs_baseline: 35,
    };
    const v3Dominated: ParetoSkillCandidate = {
      version: 3,
      evaluated_at: "2026-12-01T12:00:00Z",
      body_preview: "v3 全面弱于 v2",
      overall_score: 70,
      rubric_vector: { factuality: 85, jd_alignment: 80, probe_resilience: 80, conciseness: 72 },
      delta_vs_baseline: 10,
    };
    const v4DominatesV1: ParetoSkillCandidate = {
      version: 4,
      evaluated_at: "2026-12-01T13:00:00Z",
      body_preview: "v4 全面超越 v1（同时保持高简洁度）",
      overall_score: 90,
      rubric_vector: { factuality: 92, jd_alignment: 82, probe_resilience: 78, conciseness: 95 },
      delta_vs_baseline: 40,
    };

    expect(dominatesPareto(v2.rubric_vector, v3Dominated.rubric_vector)).toBe(true);
    expect(dominatesPareto(v1.rubric_vector, v2.rubric_vector)).toBe(false);
    expect(dominatesPareto(v2.rubric_vector, v1.rubric_vector)).toBe(false);

    let step = updateParetoFrontier([], v1);
    expect(step.promoted).toBe(true);
    expect(step.frontier.map((c) => c.version)).toEqual([1]);

    step = updateParetoFrontier(step.frontier, v2);
    expect(step.promoted).toBe(true);
    expect(step.frontier.map((c) => c.version).sort()).toEqual([1, 2]);

    step = updateParetoFrontier(step.frontier, v3Dominated);
    expect(step.promoted).toBe(false);
    expect(step.frontier.map((c) => c.version).sort()).toEqual([1, 2]);

    step = updateParetoFrontier(step.frontier, v4DominatesV1);
    expect(step.promoted).toBe(true);
    // v1 is strictly dominated by v4 and removed; v2 & v4 coexist on the non-dominated Pareto frontier!
    expect(step.frontier.map((c) => c.version).sort()).toEqual([2, 4]);

    const goodVec = scoreGepaRubricDeterministic(
      "- 严格引用已确认档案与真实记忆证据，不编造指标（延迟下降 45%）。\n- 对齐目标 JD 的同级/+1 核心要求并标注缺口。\n- 准备 3 层追问与 trade-off 权衡复盘。",
      ["引用真实档案", "对齐 JD", "三层追问"],
      3,
    );
    const badVec = scoreGepaRubricDeterministic("随便写个提升 1000%，可以虚构假设你做过。", ["引用真实档案", "对齐 JD"], 0);
    expect(goodVec.factuality).toBeGreaterThan(badVec.factuality + 30);
    expect(goodVec.jd_alignment).toBeGreaterThan(badVec.jd_alignment + 40);
    expect(goodVec.probe_resilience).toBeGreaterThan(badVec.probe_resilience + 20);
  });

  it("4. End-to-End HTTP RSI 2.0 + Post-Offer Lifetime Retention + Compounding Ledger", async () => {
    const store = makeStore();
    const superAgent = fakeSuperAgent((prompt) => {
      if (prompt.includes("Skill Distillation")) {
        return JSON.stringify({
          skill_id: "byte-agent-defense",
          title: "大厂 Agent 面试三连深挖法",
          when: "准备大厂 AI Agent 研发或实习转正答辩时触发",
          keywords: ["大厂", "Agent", "面试", "转正答辩"],
          example: "帮我准备字节 AI Agent 实习转正答辩与面试官三连追问",
          body: "- 步骤1：对比目标岗位同级/+1 核心差距\n- 步骤2：仅引用已确认档案与记忆库真实数字，严禁编造\n- 步骤3：生成 5 组三连深挖追问与权衡 trade-off",
        });
      }
      if (prompt.includes("Agent Eval 评分器")) {
        return JSON.stringify({
          baseline_hits: ["对比同级岗位"],
          candidate_hits: ["必须先列出 3 个同级/+1 岗位核心差距并引用真实档案，生成三连追问"],
        });
      }
      return "- 已引用已确认档案与真实记忆指标（KV Cache 命中率 91%）。\n- 对齐目标 JD 同级/+1 要求并拆解缺口。\n- 准备 5 组追问深挖与 trade-off 权衡复盘。";
    });
    const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent });
    const ctx = { actor: "你", now: nowIso(), today: todayIso() };

    // Seed real career vault assets + landed offer!
    await saveRecord(store, { type: "job", data: { company: "字节跳动", title: "AI Agent 研发实习生", status: "offer" } }, ctx);
    await saveRecord(store, { type: "memory", data: { title: "Prefix-Preserving Compaction 延迟优化", body: "12 轮对话 P95 降 65%", confirmed: true } }, ctx);
    await saveRecord(store, { type: "doc", data: { kind: "resume", title: "字节跳动定制简历", body: "# 简历\n真实项目战果" } }, ctx);
    await saveRecord(store, { type: "doc", data: { kind: "review", title: "字节二面复盘", body: "追问了 KV Cache 与评测集构建" } }, ctx);

    // Proactive engine must immediately emit post_offer_compounding retention card!
    const proactive = await buildProactiveActions(store, ctx);
    expect(proactive.actions.some((a) => a.kind === "post_offer_compounding")).toBe(true);

    // Transition career lifecycle via HTTP route -> return_offer_defense
    const lcRes = await app.request("/api/agent/goals/lifecycle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phase: "return_offer_defense", offer_label: "字节跳动 AI Agent 实习 Offer" }),
    });
    expect(lcRes.status).toBe(200);
    const lcJson = await lcRes.json() as { goal: { spec: { lifecycle_phase: string; milestones: unknown[] } }; phase_label: string };
    expect(lcJson.goal.spec.lifecycle_phase).toBe("return_offer_defense");
    expect(lcJson.phase_label).toContain("转正答辩");
    expect(lcJson.goal.spec.milestones.length).toBeGreaterThanOrEqual(3);

    // Record 1 noisy infra feedback + 1 actionable preference -> distill -> verify (GEPA 4D + Pareto) -> activate
    await app.request("/api/agent/rsi/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task_type: "interview-prep", feedback_quote: "503 timeout 接口超时了", failure_attribution: "网络超时" }),
    });
    await app.request("/api/agent/rsi/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task_type: "interview-prep",
        feedback_quote: "必须先列出 3 个同级/+1 岗位核心差距并引用真实档案，生成三连追问",
        failure_attribution: "未引用档案且缺少三连追问",
        expected_behavior: "固定输出差距横评 + 真实证据 STAR + 三连追问",
      }),
    });

    const distillRes = await app.request("/api/agent/rsi/distill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task_type: "interview-prep" }),
    });
    expect(distillRes.status).toBe(200);
    const distilled = await distillRes.json() as {
      skill: { id: number; spec: { source_feedback_ids: number[] } };
      curated: { total: number; admitted_count: number; filtered_count: number; noise_rejection_rate: number };
    };
    expect(distilled.curated.total).toBe(2);
    expect(distilled.curated.admitted_count).toBe(1);
    expect(distilled.curated.filtered_count).toBe(1);
    expect(distilled.curated.noise_rejection_rate).toBe(0.5);
    expect(distilled.skill.spec.source_feedback_ids).toHaveLength(1);

    const verifyRes = await app.request(`/api/agent/rsi/skills/${distilled.skill.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(verifyRes.status).toBe(200);
    const verified = await verifyRes.json() as {
      report: { passed: boolean; rubric_vector: { factuality: number; jd_alignment: number }; pareto_promoted: boolean };
      skill: { spec: { pareto_frontier: ParetoSkillCandidate[] } };
    };
    expect(verified.report.passed).toBe(true);
    expect(verified.report.pareto_promoted).toBe(true);
    expect(verified.report.rubric_vector.factuality).toBeGreaterThanOrEqual(80);
    expect(verified.skill.spec.pareto_frontier).toHaveLength(1);

    const actRes = await app.request(`/api/agent/rsi/skills/${distilled.skill.id}/activate`, { method: "POST" });
    expect(actRes.status).toBe(200);

    // Fetch transparent Lifetime RSI Compounding Ledger via HTTP
    const ledgerRes = await app.request("/api/agent/rsi/ledger");
    expect(ledgerRes.status).toBe(200);
    const ledger = await ledgerRes.json() as Awaited<ReturnType<typeof buildRsiCompoundingLedger>>;
    expect(ledger.lifecycle_phase).toBe("return_offer_defense");
    expect(ledger.active_skills_count).toBe(1);
    expect(ledger.pareto_frontier_count).toBe(1);
    expect(ledger.filtered_noise_count).toBe(1);
    expect(ledger.offers_landed).toBe(1);
    expect(ledger.estimated_hours_saved).toBeGreaterThan(5);
    expect(ledger.estimated_agency_equivalent_cny).toBeGreaterThanOrEqual(8000);
    expect(ledger.agency_benchmark_range_cny).toEqual([20000, 50000]);
    expect(ledger.pricing_anchor.season_pass_cny).toBe(249);
    expect(ledger.pricing_anchor.lifetime_yearly_cny).toBe(599);

    // Ensure /api/agent/rsi/overview also exposes additive compounding_ledger & curator_summary
    const ovRes = await app.request("/api/agent/rsi/overview");
    expect(ovRes.status).toBe(200);
    const ov = await ovRes.json() as { compounding_ledger: { offers_landed: number }; curator_summary: { filtered_count: number } };
    expect(ov.compounding_ledger.offers_landed).toBe(1);
    expect(ov.curator_summary.filtered_count).toBe(1);
  });
});
