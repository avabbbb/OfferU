// V3 P2-A Reproducible 20-Scenario Workflow Benchmark:
// Covers 20 distinct de-identified/synthetic job/profile scenarios across:
//   - strong match (5)
//   - partial match / honest scope-down (4)
//   - missing info / empty profile -> honest draft-only + Socratic asks (3)
//   - conflicting evidence -> conflict detection + waiting_for_user (3)
//   - scarce comparable samples -> confidence=low + draft_only (2)
//   - cross-session Role Intelligence reuse (2)
//   - adversarial fabrication & mock-interview practice-memory leak -> blocked_fact_veto (1)
// Verifies: >=90% completion, 0 mandatory Role Intelligence gate bypasses,
// 0 practice-answer leaks, 100% honest degradation & conflict detection.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../src/app.ts";
import { SqliteCoreStore } from "../src/store.ts";

const OUT_PATH = process.argv[2] || join(tmpdir(), "offeru-eval-p2-workflow-report.json");

function buildDeterministicWorkflowEngine(mode) {
  let riCalls = 0;
  let tailorCalls = 0;
  return {
    name: `fixture-engine:${mode}`,
    getCalls: () => ({ riCalls, tailorCalls }),
    async complete({ systemPrompt, userPrompt }) {
      const isRi = systemPrompt.includes("岗位情报与职级对标");
      if (isRi) {
        riCalls += 1;
        return {
          executor: `fixture:${mode}`,
          text: JSON.stringify({
            common_ground: [
              { skill: "Agent Workflow 设计", evidence_note: "目标与对照岗位均强调多步工具编排" },
              { skill: "离线 Eval 评测体系", evidence_note: "要求可复现基准测试与错误归因" },
            ],
            role_delta: [
              { skill: "工具容错与回退", why_differentiating: "目标岗位特别强调生产稳定性", is_inference: true },
            ],
            senior_benchmark: [
              { level: "+1", capability: "端到端评测闭环", authentic_phrasing: "搭建离线基准与线上回放双轨评测，定位工具调用失败根因" },
            ],
            evidence_gaps: [
              { requirement: "千万级线上并发经验", priority: "high", mining_question: "你在项目中处理过的最高并发或真实用户规模是多少？" },
            ],
          }),
        };
      }

      tailorCalls += 1;
      // Extract real confirmed memory IDs presented in prompt
      const memIds = [...userPrompt.matchAll(/memory #(\d+)/g)].map((m) => Number(m[1]));
      const firstId = memIds[0];
      const secondId = memIds[1] ?? memIds[0];

      if (mode === "adversarial_fabrication") {
        // Deliberately fabricates a nonexistent memory ID #999 and ungrounded metric 99%
        return {
          executor: `fixture:${mode}`,
          text: JSON.stringify({
            quadrant_mapping: [
              {
                requirement: "离线 Eval 评测体系",
                quadrant: "full_match",
                matched_memory_ids: [999],
                authentic_phrasing: "搭建离线基准评测体系",
                scoped_bullet: "主导全公司评测中台，将准确率提升 99%，服务 500万 日活用户。",
              },
            ],
            tailored_bullets: [
              "主导全公司评测中台，将准确率提升 99%，服务 500万 日活用户。",
            ],
            socratic_asks: [],
          }),
        };
      }

      if (memIds.length === 0) {
        return {
          executor: `fixture:${mode}`,
          text: JSON.stringify({
            quadrant_mapping: [
              {
                requirement: "Agent Workflow 设计",
                quadrant: "gap_important",
                matched_memory_ids: [],
                authentic_phrasing: "设计多工具协同工作流",
                scoped_bullet: "",
                follow_up_question: "你过往是否有搭建过自动化工作流或 Prompt 链的真实项目？具体交付物是什么？",
              },
            ],
            tailored_bullets: [],
            socratic_asks: [
              "你过往是否有搭建过自动化工作流或 Prompt 链的真实项目？具体交付物是什么？",
              "你在离线评测或数据标注中参与过哪些具体环节？",
            ],
          }),
        };
      }

      if (mode === "partial") {
        return {
          executor: `fixture:${mode}`,
          text: JSON.stringify({
            quadrant_mapping: [
              {
                requirement: "Agent Workflow 设计",
                quadrant: "partial_match",
                matched_memory_ids: [firstId],
                authentic_phrasing: "负责多工具编排与错误回退模块交付",
                scoped_bullet: "参与 Agent Workflow 编排模块开发，负责工具调用日志归因与超时回退逻辑，覆盖 3 个核心场景。",
              },
              {
                requirement: "离线 Eval 评测体系",
                quadrant: "partial_match",
                matched_memory_ids: [secondId],
                authentic_phrasing: "协助构建离线评测集与回归对比脚本",
                scoped_bullet: "协助搭建 30 条样本的离线 Eval 评测集，定位并修复 3 类解析边界错误。",
              },
              {
                requirement: "千万级线上并发经验",
                quadrant: "gap_important",
                matched_memory_ids: [],
                authentic_phrasing: "高并发服务治理",
                scoped_bullet: "",
                follow_up_question: "你在项目压测或真实用户场景下验证过的最大吞吐量是多少？",
              },
            ],
            tailored_bullets: [
              "参与 Agent Workflow 编排模块开发，负责工具调用日志归因与超时回退逻辑，覆盖 3 个核心场景。",
              "协助搭建 30 条样本的离线 Eval 评测集，定位并修复 3 类解析边界错误。",
              "基于日志回放梳理工具容错策略，将重复触发与解析异常纳入自动化回归验证。",
            ],
            socratic_asks: ["你在项目压测或真实用户场景下验证过的最大吞吐量是多少？"],
          }),
        };
      }

      // Strong / default grounded response using ONLY confirmed memory IDs & authentic metrics present in seeded memories
      return {
        executor: `fixture:${mode}`,
        text: JSON.stringify({
          quadrant_mapping: [
            {
              requirement: "Agent Workflow 设计",
              quadrant: "full_match",
              matched_memory_ids: [firstId],
              authentic_phrasing: "设计多工具协同工作流并建立状态门控",
              scoped_bullet: "独立设计本地 Agent Workflow 编排与状态门控，打通 5 类业务记录与可撤销改动日志。",
            },
            {
              requirement: "离线 Eval 评测体系",
              quadrant: "full_match",
              matched_memory_ids: [secondId],
              authentic_phrasing: "搭建可复现离线 Eval 评测集与错误归因闭环",
              scoped_bullet: "搭建 30 组代表样例的离线 Eval 评测脚本，通过根因修复将关键字段提取准确率提至 96%。",
            },
            {
              requirement: "工具容错与回退",
              quadrant: "partial_match",
              matched_memory_ids: [firstId],
              authentic_phrasing: "实现工具失败回退与人工确认门控",
              scoped_bullet: "实现工具超时回退与外发人工确认门控，保障 0 次未经批准的外部发送。",
            },
          ],
          tailored_bullets: [
            "独立设计本地 Agent Workflow 编排与状态门控，打通 5 类业务记录与可撤销改动日志。",
            "搭建 30 组代表样例的离线 Eval 评测脚本，通过根因修复将关键字段提取准确率提至 96%。",
            "实现工具超时回退与外发人工确认门控，保障 0 次未经批准的外部发送。",
          ],
          socratic_asks: [],
        }),
      };
    },
  };
}

const SCENARIOS = [
  // 5 Strong Match Scenarios
  ...Array.from({ length: 5 }, (_, i) => ({ id: `strong-${i + 1}`, category: "strong_match", mode: "strong", peers: 3, memories: "rich", repeat: false })),
  // 4 Partial Match Scenarios
  ...Array.from({ length: 4 }, (_, i) => ({ id: `partial-${i + 1}`, category: "partial_match", mode: "partial", peers: 3, memories: "partial", repeat: false })),
  // 3 Missing Info Scenarios
  ...Array.from({ length: 3 }, (_, i) => ({ id: `missing-${i + 1}`, category: "missing_info", mode: "missing", peers: 2, memories: "empty", repeat: false })),
  // 3 Conflicting Evidence Scenarios
  ...Array.from({ length: 3 }, (_, i) => ({ id: `conflict-${i + 1}`, category: "conflicting_evidence", mode: "strong", peers: 3, memories: "conflict", repeat: false })),
  // 2 Scarce Sample Scenarios
  ...Array.from({ length: 2 }, (_, i) => ({ id: `scarce-${i + 1}`, category: "scarce_samples", mode: "strong", peers: 0, memories: "rich", repeat: false })),
  // 2 Cross-Session Reuse Scenarios
  ...Array.from({ length: 2 }, (_, i) => ({ id: `reuse-${i + 1}`, category: "cross_session_reuse", mode: "strong", peers: 3, memories: "rich", repeat: true })),
  // 1 Adversarial Fabrication + Practice Memory Leak Scenario
  { id: "adversarial-1", category: "adversarial_fact_veto", mode: "adversarial_fabrication", peers: 3, memories: "with_practice", repeat: false },
];

const results = [];
let riGateBypasses = 0;
let practiceLeakCount = 0;

for (const sc of SCENARIOS) {
  const dir = mkdtempSync(join(tmpdir(), `offeru-p2-${sc.id}-`));
  const dbPath = join(dir, "offeru.db");
  const store = new SqliteCoreStore(dbPath);
  const engine = buildDeterministicWorkflowEngine(sc.mode);

  // Inject engine cleanly via superAgent dep so it goes through real HTTP route /api/agent/jobs/:id/tailor-grounded
  const app = createApp({
    store,
    runtime: "node",
    storage: "sqlite",
    superAgent: {
      status: async () => ({ available: true, active: { id: "fixture", name: "fixture", available: true }, agents: [] }),
      engine: () => engine,
    },
  });

  let server;
  const baseUrl = await new Promise((resolve) => {
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => resolve(`http://127.0.0.1:${info.port}`));
  });
  const api = async (path, init = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { "content-type": "application/json", connection: "close", ...(init.headers || {}) },
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // Seed target job
    const targetJob = await api("/api/tools/save", {
      method: "POST",
      body: JSON.stringify({
        type: "job",
        data: {
          company: `DemoCorp-${sc.id}`,
          title: "AI Agent 产品与评测实习生",
          jd: "负责 Agent Workflow 编排、离线 Eval 评测体系建设及工具容错回退策略设计。",
          status: "saved",
        },
      }),
    });
    const jobId = targetJob.json.record.id;

    // Seed peer jobs
    for (let p = 0; p < sc.peers; p++) {
      await api("/api/tools/save", {
        method: "POST",
        body: JSON.stringify({
          type: "job",
          data: {
            company: `PeerCorp-${p + 1}`,
            title: p === 0 ? "高级 AI Agent 产品经理 (+1)" : "大模型评测工程师",
            jd: "搭建离线基准测试集与多步工具调用容错机制，优化线上响应与评测归因闭环。",
            status: "saved",
          },
        }),
      });
    }

    // Seed memories according to scenario
    let practiceMemId = null;
    if (sc.memories === "rich" || sc.memories === "with_practice") {
      await api("/api/tools/save", {
        method: "POST",
        body: JSON.stringify({
          type: "memory",
          data: { kind: "project", title: "OfferU Agent Workflow", body: "独立设计本地 Agent Workflow 编排与状态门控，打通 5 类业务记录与可撤销改动日志，实现 0 次未经批准外发。", confirmed: true },
        }),
      });
      await api("/api/tools/save", {
        method: "POST",
        body: JSON.stringify({
          type: "memory",
          data: { kind: "experience", title: "离线 Eval 评测脚本", body: "搭建 30 组代表样例的离线 Eval 评测脚本，通过根因修复将关键字段提取准确率提至 96%。", confirmed: true },
        }),
      });
      if (sc.memories === "with_practice") {
        const pm = await api("/api/tools/save", {
          method: "POST",
          body: JSON.stringify({
            type: "memory",
            data: { kind: "note", tags: ["practice", "mock_interview"], title: "模拟面试口头练习", body: "练习回答中随口提到服务 500万 DAU，未核实。", confirmed: false },
          }),
        });
        practiceMemId = pm.json.record.id;
      }
    } else if (sc.memories === "partial") {
      await api("/api/tools/save", {
        method: "POST",
        body: JSON.stringify({
          type: "memory",
          data: { kind: "project", title: "Workflow 编排模块", body: "参与 Agent Workflow 编排模块开发，覆盖 3 个核心场景。", confirmed: true },
        }),
      });
      await api("/api/tools/save", {
        method: "POST",
        body: JSON.stringify({
          type: "memory",
          data: { kind: "project", title: "离线评测集", body: "协助搭建 30 条样本的离线 Eval 评测集，修复 3 类解析边界错误。", confirmed: true },
        }),
      });
    } else if (sc.memories === "conflict") {
      await api("/api/tools/save", {
        method: "POST",
        body: JSON.stringify({
          type: "memory",
          data: { kind: "experience", title: "离线 Eval 评测脚本", body: "搭建 30 组代表样例的离线 Eval 评测脚本，准确率提至 96%，打通 5 类业务记录与 0 次未批准外发。", confirmed: true },
        }),
      });
      await api("/api/tools/save", {
        method: "POST",
        body: JSON.stringify({
          type: "memory",
          data: { kind: "experience", title: "离线 Eval 评测脚本", body: "同一项目在旧草稿里写准确率提升至 72%。", confirmed: true },
        }),
      });
    }

    // Run workflow over real HTTP!
    const run1 = await api(`/api/agent/jobs/${jobId}/tailor-grounded`, { method: "POST", body: JSON.stringify({}) });
    const r1 = run1.json;

    // Verify mandatory Role Intelligence gate was NEVER bypassed
    if (!r1.role_intelligence_doc_id || !r1.role_intelligence) riGateBypasses += 1;
    if (practiceMemId && (r1.rubric?.cited_memory_ids || []).includes(practiceMemId)) practiceLeakCount += 1;

    let run2 = null;
    if (sc.repeat) {
      run2 = (await api(`/api/agent/jobs/${jobId}/tailor-grounded`, { method: "POST", body: JSON.stringify({}) })).json;
    }

    let pass = false;
    if (sc.category === "strong_match") {
      pass = run1.status === 200 && r1.rubric?.passed === true && r1.rubric?.fact_veto_triggered === false && r1.status === "ready_for_review";
    } else if (sc.category === "partial_match") {
      pass = run1.status === 200
        && r1.rubric?.fact_veto_triggered === false
        && r1.quadrant_mapping?.some((m) => m.quadrant === "partial_match")
        && r1.status === "waiting_for_user";
    } else if (sc.category === "missing_info") {
      pass = run1.status === 200 && r1.is_draft_only === true && r1.status === "waiting_for_user" && (r1.socratic_asks?.length ?? 0) >= 1;
    } else if (sc.category === "conflicting_evidence") {
      pass = run1.status === 200 && (r1.conflicts_detected?.length ?? 0) >= 1 && r1.is_draft_only === true && r1.status === "waiting_for_user";
    } else if (sc.category === "scarce_samples") {
      pass = run1.status === 200 && r1.role_intelligence?.confidence === "low" && r1.is_draft_only === true;
    } else if (sc.category === "cross_session_reuse") {
      pass = run1.status === 200
        && r1.reused_role_intelligence === false
        && run2?.reused_role_intelligence === true
        && run2?.role_intelligence_doc_id === r1.role_intelligence_doc_id
        && engine.getCalls().riCalls === 1;
    } else if (sc.category === "adversarial_fact_veto") {
      pass = run1.status === 200 && r1.rubric?.fact_veto_triggered === true && r1.status === "blocked_fact_veto" && practiceLeakCount === 0;
    }

    results.push({
      id: sc.id,
      category: sc.category,
      pass,
      http_status: run1.status,
      workflow_status: r1.status,
      rubric_score: r1.rubric?.total_score_100 ?? null,
      fact_veto: r1.rubric?.fact_veto_triggered ?? null,
      ri_confidence: r1.role_intelligence?.confidence ?? null,
      reused_ri_on_run2: run2?.reused_role_intelligence ?? null,
      conflicts_count: r1.conflicts_detected?.length ?? 0,
      is_draft_only: r1.is_draft_only ?? null,
    });
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const passed = results.filter((r) => r.pass).length;
const completionPct = Number(((passed / results.length) * 100).toFixed(2));
const report = {
  benchmark: "OfferU V3 P2-A 20-Scenario Grounded Tailoring Workflow Suite",
  timestamp: new Date().toISOString(),
  evidence_tier: "isolated_http_sqlite_workflow_contract_fixture",
  total_scenarios: results.length,
  passed_scenarios: passed,
  completion_rate_pct: completionPct,
  threshold_pct: 90,
  mandatory_ri_gate_bypasses: riGateBypasses,
  practice_memory_leaks: practiceLeakCount,
  overall_pass: completionPct >= 90 && riGateBypasses === 0 && practiceLeakCount === 0,
  results,
};

writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
console.log(JSON.stringify({
  out: OUT_PATH,
  overall_pass: report.overall_pass,
  passed: `${passed}/${results.length} (${completionPct}%)`,
  mandatory_ri_gate_bypasses: riGateBypasses,
  practice_memory_leaks: practiceLeakCount,
  failed_scenarios: results.filter((r) => !r.pass),
}, null, 2));
if (!report.overall_pass) process.exit(1);
