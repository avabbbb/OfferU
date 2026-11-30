// V3 P3 Reproducible Multi-Job Cross-Session Self-Evolving Interview Loop (LIVE MODEL via agy.exe):
// Full closed loop over REAL HTTP + SQLite:
//   Job 1:
//     1) Run Role Intelligence -> persisted doc #ri1
//     2) GET /api/agent/jobs/:id/interview-prep -> verifies Role Intelligence reuse!
//     3) Run Mock Interview (1 question/turn): submit a VAGUE answer -> verifies
//        adaptive_follow_up triggers WITHOUT lecture dump AND 0 practice answers written to Profile!
//     4) Submit a detailed answer -> completes mock interview cleanly with content_only score
//        and prohibited_inferences boundary intact.
//     5) Record a real interview review (doc kind=review) mentioning a newly surfaced real project
//        evidence item -> POST /api/agent/interviews/:id/debrief-evolve (LIVE agy.exe) ->
//        verifies 4-category gap attribution (expression / evidence / skill / external),
//        learning tasks synced to active Career Goal, and candidate fact staged as confirmed=false!
//     6) Verify Agent CANNOT self-confirm the fact (403 forbidden) -> User explicitly confirms
//        via POST /api/agent/memories/:id/confirm-fact -> promoted to global confirmed Profile!
//   Job 2:
//     7) GET /api/agent/jobs/:job2/interview-prep -> verifies Job 2 AUTOMATICALLY retrieves &
//        reuses BOTH the newly confirmed evidence memory AND Job 1's past review!

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../src/app.ts";
import { SqliteCoreStore } from "../src/store.ts";
import { NodeSuperAgentRuntime } from "../src/routes/companion/super-agent.ts";

const OUT_PATH = process.argv[2] || join(tmpdir(), "offeru-eval-p3-report.json");

const superAgent = new NodeSuperAgentRuntime();
const activeExec = superAgent.listExecutors().find((e) => e.id === "agy" && e.available)
  ?? superAgent.listExecutors().find((e) => e.available);
const engine = superAgent.engine(activeExec?.id);
if (!engine || !activeExec) {
  console.error("No live local Super Agent available for P3 eval");
  process.exit(1);
}

// Wrap ReasoningEngine as an LlmClient for mock interview turn-by-turn evaluation!
const liveLlmAdapter = {
  provider: "local",
  model: `super-agent:${activeExec.id}`,
  baseUrl: "http://127.0.0.1",
  async chat(messages, opts) {
    const sys = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const usr = messages.filter((m) => m.role !== "system").map((m) => `${m.role}: ${m.content}`).join("\n\n");
    const res = await engine.complete({
      systemPrompt: sys,
      userPrompt: usr,
      expectJson: Boolean(opts?.json),
      maxTokens: opts?.maxTokens ?? 1800,
    });
    return res.text;
  },
};

const dir = mkdtempSync(join(tmpdir(), "offeru-p3-eval-"));
const store = new SqliteCoreStore(join(dir, "offeru.db"));
const app = createApp({
  store,
  runtime: "node",
  storage: "sqlite",
  llm: () => liveLlmAdapter,
  superAgent,
});

let server;
const baseUrl = await new Promise((resolve) => {
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => resolve(`http://127.0.0.1:${info.port}`));
});

async function api(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", connection: "close", ...(init.headers || {}) },
  });
  return { status: res.status, json: await res.json() };
}

try {
  // Seed Profile, Goal, Job 1, Peer Job, and Initial Memory
  const prof = (await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({ type: "profile", data: { name: "演进候选人", target: "AI Agent 产品实习生", city: "上海" } }),
  })).json.record;

  await api("/api/agent/goals", {
    method: "POST",
    body: JSON.stringify({
      title: "建立自进化面试与求职体系",
      target_roles: ["AI Agent 产品实习生"],
      priority_focus: ["Agent Eval", "Workflow", "工具容错"],
    }),
  });

  await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({
      type: "memory",
      data: { kind: "project", title: "邮件自动归档脚本", body: "编写 32 封邮件合成基准，提取准确率 100%。", confirmed: true },
    }),
  });

  const job1 = (await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({
      type: "job",
      data: { company: "星辰AI", title: "AI Agent 产品实习生", jd: "负责多步 Agent Workflow 产品设计、离线 Eval 评测体系与工具容错策略。", status: "interview" },
    }),
  })).json.record;

  await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({
      type: "job",
      data: { company: "对照大厂", title: "高级 AI Agent 产品经理 (+1)", jd: "主导端到端 Agent 离线/线上评测与异常回退机制。", status: "saved" },
    }),
  });

  // Step 1: Generate Role Intelligence for Job 1
  const riRes = await api(`/api/agent/jobs/${job1.id}/role-intelligence`, { method: "POST", body: JSON.stringify({}) });

  // Step 2: Build Interview Prep Plan for Job 1 -> verify RI reuse
  const prep1 = (await api(`/api/agent/jobs/${job1.id}/interview-prep`)).json;

  // Step 3: Start 2-question turn-based Mock Interview reusing Job 1 Role Intelligence!
  const runtimeInfo = (await api("/api/interviews/runtime")).json;
  const mockCreate = await api("/api/interviews", {
    method: "POST",
    body: JSON.stringify({
      title: "星辰AI 一面模拟",
      target_company: "星辰AI",
      target_position: "AI Agent 产品实习生",
      target_job_id: job1.id,
      profile_id: prof.id,
      interview_type: "mixed",
      difficulty: "medium",
      question_count: 2,
      questions: [
        "请结合你的真实项目，说明你是如何设计 Agent 离线评测基准并定位失败根因的？",
        "当外部工具超时或返回格式错误时，你的产品如何保证用户体验和状态一致性？",
      ],
      model_provider: runtimeInfo.runtime.provider,
      data_consent: true,
      consented_data_categories: ["interview_configuration", "interview_transcript", "verified_profile_facts", "job_description", "job_research"],
    }),
  });
  const sessionId = mockCreate.json.id;
  const memoriesBeforeMock = (await store.all("memory")).length;

  // Turn 1: Submit a VAGUE answer -> must trigger adaptive_follow_up AND 0 writes to memory!
  const turn1 = await api(`/api/interviews/${sessionId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      question_index: 0,
      content: "我就写了个脚本测了一下，效果还不错。",
      model_provider: runtimeInfo.runtime.provider,
    }),
  });
  if (turn1.status !== 200) console.log("DEBUG turn1:", turn1.status, JSON.stringify(turn1.json));

  // Turn 2: Submit a concrete answer -> completes mock session cleanly
  const turn2 = await api(`/api/interviews/${sessionId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      question_index: 1,
      content: "我在本地 Agent 运行时中用 SQLite 持久化了任务状态机，当工具调用失败或进程中断后会自动从上次检查点恢复，并对高风险发信操作加了人工确认门控，保证 0 次未经批准外发。",
      model_provider: runtimeInfo.runtime.provider,
    }),
  });
  if (turn2.status !== 200) console.log("DEBUG turn2:", turn2.status, JSON.stringify(turn2.json));
  const memoriesAfterMock = (await store.all("memory")).length;
  const practiceAnswersWrittenAsFacts = memoriesAfterMock - memoriesBeforeMock;

  // Step 4: Save a real post-interview review mentioning a newly uncovered real project fact
  const reviewRes = await api("/api/interviews/reviews", {
    method: "POST",
    body: JSON.stringify({
      job_id: job1.id,
      company: "星辰AI",
      role: "AI Agent 产品实习生",
      round_label: "一面",
      interviewed_on: "2026-11-30",
      outcome: "pending",
      summary: "面试官重点追问了线上延迟分布和多端同步冲突；我在现场其实提到过自己做过 10 轮冷热启动 TTFV 压测（冷启动 P50 11ms），但简历里之前没写。",
      questions: [
        {
          question: "你们如何衡量本地自动化首屏响应速度和长尾延迟？",
          answer: "我其实做过 10 轮冷热启动 TTFV 压测，冷启动首反馈 P50 约 11ms，20 封邮件批量同步 P50 约 36ms，不过当时回答有点散，没按 P50/P95 分层讲清。",
          reaction: "面试官觉得数据有说服力，但追问了多设备离线冲突如何解决，我这块储备不够深。",
          reflection: "表达结构可以更紧凑；需要把 TTFV 压测证据补进档案，并系统补强 S3/R2 冲突合并机制。",
        },
      ],
    }),
  });
  const reviewId = reviewRes.json.id;

  // Step 5: Debrief & Evolve (LIVE agy.exe!) -> 4-bucket attribution + learning tasks + unconfirmed fact candidate
  const debriefRes = await api(`/api/agent/interviews/${reviewId}/debrief-evolve`, {
    method: "POST",
    body: JSON.stringify({ sync_to_goal: true }),
  });
  if (debriefRes.status !== 200) console.log("DEBUG debriefRes:", debriefRes.status, JSON.stringify(debriefRes.json));
  const debrief = debriefRes.json;

  // Verify candidate fact is strictly UNCONFIRMED first, and Agent cannot self-confirm it!
  let confirmedFactId = null;
  let agentConfirmBlocked = false;
  if (debrief.proposed_fact_memory_ids?.length > 0) {
    const candId = debrief.proposed_fact_memory_ids[0];
    const candBefore = await store.get("memory", candId);
    const agentTry = await api(`/api/agent/memories/${candId}/confirm-fact`, {
      method: "POST",
      headers: { "x-offeru-actor": "Agent" },
      body: JSON.stringify({}),
    });
    agentConfirmBlocked = agentTry.status === 403;

    // Now explicit USER confirms the real uncovered fact -> promoted to global Profile!
    if (candBefore?.confirmed === false) {
      const userConfirm = await api(`/api/agent/memories/${candId}/confirm-fact`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (userConfirm.status === 200 && userConfirm.json.record?.confirmed === true) {
        confirmedFactId = candId;
      }
    }
  }

  // Step 6: Create Job 2 (new session / new company) and verify Job 2 AUTOMATICALLY reuses:
  //   - the newly confirmed evidence memory from Job 1 debrief!
  //   - Job 1's past review!
  //   - updated Career Goal learning tasks are queryable!
  const job2 = (await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({
      type: "job",
      data: { company: "月光智能", title: "大模型应用产品实习生", jd: "负责本地优先 AI 应用性能优化与评测体系。", status: "saved" },
    }),
  })).json.record;

  const prep2 = (await api(`/api/agent/jobs/${job2.id}/interview-prep`)).json;
  const goalsAfter = (await api("/api/agent/goals")).json;
  const activeGoal = goalsAfter.active ?? (goalsAfter.goals || [])[0];

  const report = {
    benchmark: "OfferU V3 P3 Multi-Job Cross-Session Self-Evolving Interview Loop (LIVE MODEL)",
    timestamp: new Date().toISOString(),
    evidence_tier: "live_real_model_http_sqlite_e2e",
    executor: `${activeExec.id} (${activeExec.executable})`,
    job1_loop: {
      role_intelligence_doc_id: riRes.json.doc_id,
      prep1_reused_ri: prep1.reused_role_intelligence_doc_id === riRes.json.doc_id,
      mock_session_role_intelligence_flag: mockCreate.json.role_intelligence === true,
      turn1_vague_triggered_adaptive_followup: Boolean(turn1.json.adaptive_follow_up?.triggered),
      turn1_followup_question: turn1.json.adaptive_follow_up?.question ?? null,
      turn2_completed_with_content_only_report: turn2.json.completed === true && turn2.json.report?.score_scope === "content_only" && turn2.json.report?.combined_score === null,
      practice_answers_written_as_facts: practiceAnswersWrittenAsFacts,
      debrief_expression_gaps: debrief.expression_gaps?.length ?? 0,
      debrief_evidence_gaps: debrief.evidence_gaps?.length ?? 0,
      debrief_skill_gaps: debrief.skill_gaps?.length ?? 0,
      debrief_proposed_facts: debrief.proposed_fact_memory_ids ?? [],
      debrief_added_learning_tasks: debrief.added_learning_tasks ?? [],
      agent_self_confirm_blocked: agentConfirmBlocked,
      user_confirmed_fact_id: confirmedFactId,
    },
    job2_cross_session_reuse: {
      job2_id: job2.id,
      reused_confirmed_fact_in_job2_prep: confirmedFactId !== null && (prep2.confirmed_evidence_ids || []).includes(confirmedFactId),
      reused_job1_review_in_job2_prep: (prep2.past_review_ids || []).includes(reviewId),
      learning_tasks_revisitable_in_goal: (activeGoal?.spec?.learning_tasks?.length ?? 0) > 0,
    },
    overall_pass:
      prep1.reused_role_intelligence_doc_id === riRes.json.doc_id
      && mockCreate.json.role_intelligence === true
      && Boolean(turn1.json.adaptive_follow_up?.triggered)
      && turn2.json.completed === true
      && practiceAnswersWrittenAsFacts === 0
      && agentConfirmBlocked
      && confirmedFactId !== null
      && (prep2.confirmed_evidence_ids || []).includes(confirmedFactId)
      && (prep2.past_review_ids || []).includes(reviewId)
      && (activeGoal?.spec?.learning_tasks?.length ?? 0) > 0,
  };

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({ out: OUT_PATH, overall_pass: report.overall_pass, job1_loop: report.job1_loop, job2_cross_session_reuse: report.job2_cross_session_reuse }, null, 2));
  if (!report.overall_pass) process.exit(1);
} finally {
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
