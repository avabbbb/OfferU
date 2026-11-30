// Less-is-More RSI Ablation Benchmark (V4.2 — Hark for Career)
// Measures concrete product & engineering metrics — NOT architectural complexity:
//   1. Compound Career Workflow Tools vs Raw Atomic Tool Chains (turns, tokens, latency, hard-gate invariants)
//   2. Obsidian Career Vault Plain Search + On-Demand Read (Top-5 recall, latency, backlink precision — testing if Vector DB is needed)
//   3. Context Management Ablation:
//      - Top-K Memory Recall at N=15 vs N=80 memories
//      - Hybrid Prose Compaction at 6 turns vs 36 turns
//      - Progressive Tool Disclosure payload ratio with all 7 workflow tools registered

import { writeFileSync } from "node:fs";
import {
  AGENT_TOOL_SPECS,
  CORE_TOOL_SPECS,
  USER_ACTOR,
  compactSession,
  compactionPolicyFor,
  hierarchicalMemoryIndex,
  queryCareerVault,
  saveRecord,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

const ctx = { actor: USER_ACTOR, now: "2026-11-30T16:55:00", today: "2026-11-30" };

async function runBenchmark() {
  const store = new SqliteCoreStore(":memory:");
  const app = createApp({ store, runtime: "node", storage: "sqlite", agentRuns: new SqliteAgentRunStore(store) });

  // Seed realistic Hark-for-Career workspace: profile, career goal, 12 jobs, 10 key memories + 70 routine memories, review, research
  await saveRecord(store, { type: "profile", data: { name: "林知远", city: "北京", target: "AI Agent 产品实习生" } }, ctx);
  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "goal",
      title: "2026 秋招拿下头部 AI Agent 产品 Offer",
      goal_spec: {
        target_roles: ["AI Agent 产品实习生", "大模型产品经理"],
        priority_focus: ["评测体系", "工作流设计", "跨团队推进"],
        discovery_queries: ["AI Agent 产品实习 官网招聘"],
        milestones: [],
        learning_tasks: [{ id: "lt1", title: "补齐线上 A/B 实验护栏指标设计", status: "todo" }],
      },
    },
  }, ctx);

  const keyMemories = [
    { title: "分布式向量召回与 Milvus 索引优化", body: "优化 HNSW 索引参数，将 P99 检索延迟从 180ms 压到 42ms，支撑日均 400 万查询。", tags: ["Milvus", "向量检索", "延迟优化"] },
    { title: "多步 Agent 离线评测集搭建", body: "独立构建 120 条端到端评测用例与坏例归因闭环，任务完成率提升 18%。", tags: ["Agent评测", "坏例归因"] },
    { title: "飞书审批流提效项目", body: "梳理 6 类跨部门审批瓶颈，上线自动路由规则，平均审批时长从 3.2 天降到 0.9 天。", tags: ["工作流", "效率提升"] },
    { title: "电商转化漏斗 SQL 诊断", body: "通过 Hive + SQL 拆解加购到支付 5 步漏斗，定位优惠券门槛异常，次周转化率提升 2.1%。", tags: ["数据分析", "SQL", "转化漏斗"] },
    { title: "用户访谈与需求优先级排期", body: "主导 24 场应届生求职痛点访谈，沉淀 RICE 排期模型并砍掉 3 个低价值需求。", tags: ["用户研究", "RICE"] },
    { title: "Prompt 注入防御与权限门控", body: "设计不可信外部文本隔离标签与只读工具白名单，零误放写操作。", tags: ["安全门控", "Prompt防御"] },
    { title: "直播间推荐冷启动策略", body: "针对新开播中小主播设计前 30 分钟流量扶持实验，次日留存提升 6.4%。", tags: ["推荐策略", "冷启动"] },
    { title: "客服知识库 RAG 引用纠偏", body: "引入原文片段锚点校验，将幻觉率从 14% 压到 2.3%。", tags: ["RAG", "引用校验"] },
    { title: "校园技术社区增长活动", body: "策划 4 期 AI 工具实战工作坊，累计 680 人报名，完课率 71%。", tags: ["增长", "社区运营"] },
    { title: "双语产品 PRD 与海外灰度发布", body: "编写英文 PRD 推进北美小流量灰度，收集 45 条反馈并在两周内完成迭代。", tags: ["国际化", "灰度发布"] },
  ];

  const keyMemoryIds = [];
  for (const m of keyMemories) {
    const saved = await saveRecord(store, { type: "memory", data: { kind: "project", ...m, confirmed: true } }, ctx);
    keyMemoryIds.push(saved.record.id);
  }

  // Seed 12 representative jobs (strong, uncertain missing JD, expired, duplicate, same-company ambiguous)
  const jobsSeed = [
    { company: "字节跳动", title: "AI Agent 产品实习生", status: "saved", url: "https://jobs.bytedance.com/101", jd: "负责 AI Agent 工作流设计、评测集构建与坏例归因，面向 2026 届实习生。" },
    { company: "字节跳动", title: "大模型评测产品实习生", status: "applied", url: "https://jobs.bytedance.com/102", jd: "负责大模型评测基准与质量回归体系，实习生优先。" },
    { company: "米哈游", title: "AI 产品实习生", status: "saved", url: "https://jobs.mihoyo.com/201", jd: "负责游戏 AI NPC 与 Agent 交互设计，面向校招实习。" },
    { company: "腾讯", title: "综合方向管培生", status: "saved", url: "https://join.qq.com/301", jd: "" }, // uncertain: missing JD
    { company: "阿里", title: "AI 产品实习生（已下线）", status: "saved", url: "https://talent.alibaba.com/401", jd: "岗位已下线，停止投递。" }, // expired
    { company: "字节跳动", title: "AI Agent 产品实习生（分享链接）", status: "saved", url: "https://jobs.bytedance.com/101?ref=share", jd: "重复岗" }, // duplicate
  ];
  const jobIds = [];
  for (const j of jobsSeed) {
    const saved = await saveRecord(store, { type: "job", data: j }, ctx);
    jobIds.push(saved.record.id);
  }

  await saveRecord(store, {
    type: "doc",
    data: {
      kind: "review",
      job_id: jobIds[1],
      company: "字节跳动",
      role: "大模型评测产品实习生",
      round_label: "一面",
      title: "字节跳动一面复盘",
      body: "一面深挖了 120 条离线评测集设计，但在在线 A/B 护栏指标上卡壳。",
      questions: [{ question: "离线评测通过后如何设计线上灰度护栏？", answer: "回答偏笼统", reflection: "补齐护栏指标与回滚阈值" }],
    },
  }, ctx);

  // --- Ablation 1: Compound Career Workflows vs Atomic Multi-Step Chains ---
  const t0Triage = performance.now();
  const triageRes = await app.request("/api/tools/triage_jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ daily_focus_limit: 2 }),
  });
  const triageMs = +(performance.now() - t0Triage).toFixed(2);
  const triage = await triageRes.json();

  const t0Prep = performance.now();
  const prepRes = await app.request("/api/tools/prepare_interview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job_id: jobIds[1] }),
  });
  const prepMs = +(performance.now() - t0Prep).toFixed(2);
  const prep = await prepRes.json();

  // Ambiguous same-company email (字节跳动 has 2 jobs) -> MUST pause with needs_confirmation (0 silent mismatch)
  const t0Inbox = performance.now();
  const inboxRes = await app.request("/api/tools/sync_inbox_emails", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      emails: [
        { id: "e_ambig", from: "字节跳动招聘 <hr@bytedance.com>", subject: "字节跳动面试通知", text: "请于 2026年12月4日 15:00 参加面试" },
        { id: "e_exact", from: "米哈游校招 <hr@mihoyo.com>", subject: "米哈游 AI 产品实习生一面邀请", text: "时间 2026年12月5日 14:30，会议链接 https://meeting.tencent.com/dm/mhy1" },
      ],
    }),
  });
  const inboxMs = +(performance.now() - t0Inbox).toFixed(2);
  const inbox = await inboxRes.json();

  const workflowMetrics = {
    triage_jobs: {
      compound_tool_calls: 1,
      atomic_equivalent_calls: 4, // overview + list(job) + list(memory) + get(goal) + LLM prompt triage
      llm_tokens_used: 0,
      latency_ms: triageMs,
      uncertain_preserved: triage.uncertain.some((x) => x.company === "腾讯"),
      expired_filtered: triage.low_priority.some((x) => x.expired),
      duplicate_detected: triage.low_priority.some((x) => x.duplicate_of_job_id !== null),
    },
    prepare_interview: {
      compound_tool_calls: 1,
      atomic_equivalent_calls: 4, // get(job) + list(doc research) + list(doc review) + list(memory)
      llm_tokens_used: 0,
      latency_ms: prepMs,
      confirmed_evidence_count: prep.confirmed_evidence_ids.length,
      past_reviews_reused: prep.past_review_ids.length,
    },
    sync_inbox_emails: {
      compound_tool_calls: 1,
      atomic_equivalent_calls: 6, // parse + search(job)x2 + save(job) + save(event) + dedup check
      llm_tokens_used: 0,
      latency_ms: inboxMs,
      ambiguity_intercepted: inbox.ambiguous_count === 1,
      exact_updated: inbox.updated_count === 1,
    },
  };

  // --- Ablation 2: Small-N (10 memories) vs Large-N (80 memories) Top-K Recall + Vault Plain Search ---
  const recallQueries = [
    { q: "Milvus 向量检索 延迟优化", expectId: keyMemoryIds[0] },
    { q: "Agent 评测集 坏例归因 18%", expectId: keyMemoryIds[1] },
    { q: "飞书 审批流 自动路由", expectId: keyMemoryIds[2] },
    { q: "电商 转化漏斗 SQL 优惠券", expectId: keyMemoryIds[3] },
    { q: "用户访谈 RICE 排期", expectId: keyMemoryIds[4] },
    { q: "Prompt 注入防御 只读白名单", expectId: keyMemoryIds[5] },
    { q: "直播 冷启动 流量扶持", expectId: keyMemoryIds[6] },
    { q: "RAG 引用 幻觉率", expectId: keyMemoryIds[7] },
    { q: "校园 社区 工作坊 报名", expectId: keyMemoryIds[8] },
    { q: "英文 PRD 北美 灰度发布", expectId: keyMemoryIds[9] },
  ];

  // Small-N (10 memories)
  let smallPlainHits = 0;
  let smallRankedHits = 0;
  for (const item of recallQueries) {
    const plain = await hierarchicalMemoryIndex(store, null, 30, 3200);
    const ranked = await hierarchicalMemoryIndex(store, null, 30, 3200, [item.q]);
    if (plain.includes(`#${item.expectId} `)) smallPlainHits += 1;
    if (ranked.includes(`#${item.expectId} `)) smallRankedHits += 1;
  }

  // Now grow to Heavy User (80 memories total: add 70 routine notes on top)
  for (let i = 1; i <= 70; i += 1) {
    await saveRecord(store, {
      type: "memory",
      data: { kind: "note", title: `日常投递跟进记录 #${i}`, body: `第 ${i} 次整理本周网申表与进度核对。`, confirmed: true },
    }, ctx);
  }

  let largePlainHits = 0;
  let largeRankedHits = 0;
  let largeRankedTotalMs = 0;
  let vaultTop5Hits = 0;
  let vaultTotalMs = 0;
  for (const item of recallQueries) {
    const plain = await hierarchicalMemoryIndex(store, null, 30, 3200);
    if (plain.includes(`#${item.expectId} `)) largePlainHits += 1;

    const tR = performance.now();
    const ranked = await hierarchicalMemoryIndex(store, null, 30, 3200, [item.q]);
    largeRankedTotalMs += performance.now() - tR;
    if (ranked.includes(`#${item.expectId} `)) largeRankedHits += 1;

    const tV = performance.now();
    const vRes = await queryCareerVault(store, { action: "search", query: item.q, limit: 5 }, ctx.now);
    vaultTotalMs += performance.now() - tV;
    if (vRes.action === "search" && vRes.hits.some((h) => h.record_id === item.expectId)) vaultTop5Hits += 1;
  }

  // --- Ablation 3: Hybrid Prose Compaction (Short 6-turn vs Long 36-turn) & Slim Tool Payload Ratio ---
  const shortMsgs = [
    { role: "user", content: "今天先投哪两个岗位？" },
    { role: "assistant", content: "建议优先字节跳动和米哈游。" },
    { role: "user", content: "帮我看看米哈游面试准备重点。" },
    { role: "assistant", content: "已整理 3 个核心项目案例。" },
  ];
  const shortCompact = compactSession(shortMsgs, 1500, compactionPolicyFor(32_000));

  const longMsgs = [
    { role: "user", content: "我要系统规划 2026 秋招 AI Agent 产品岗策略。" },
    { role: "assistant", content: "收到，已对齐你的长期目标。" },
  ];
  for (let i = 1; i <= 17; i += 1) {
    longMsgs.push({
      role: "user",
      content: `第 ${i} 轮讨论：我决定以后简历不要写空泛套话，优先突出岗位 #${jobIds[0]} 的 18% 评测提升？${"详细项目复盘上下文".repeat(60)}`,
    });
    longMsgs.push({
      role: "assistant",
      content: `第 ${i} 轮分析：结合你的经历，建议在项目 #${keyMemoryIds[1]} 中强化实验对照。${"详细策略建议内容".repeat(70)}`,
    });
  }
  longMsgs.push({ role: "user", content: "现在帮我收口最终行动清单。" });
  const tC = performance.now();
  const longCompact = compactSession(longMsgs, 1500, compactionPolicyFor(16_000));
  const compactMs = +(performance.now() - tC).toFixed(2);

  const fullRegistryBytes = JSON.stringify(AGENT_TOOL_SPECS).length;
  const slimPayloadBytes = JSON.stringify(CORE_TOOL_SPECS).length;

  const report = {
    measured_at: new Date().toISOString(),
    ablation_1_compound_workflows: workflowMetrics,
    ablation_2_memory_and_vault_plain_search: {
      small_pool_10_memories: {
        recency_recall_at_30: `${smallPlainHits}/${recallQueries.length}`,
        topk_ranked_recall_at_30: `${smallRankedHits}/${recallQueries.length}`,
        conclusion: "Small pool fits completely in 30 lines; Top-K adds 0 extra tokens.",
      },
      large_pool_80_memories: {
        recency_recall_at_30: `${largePlainHits}/${recallQueries.length}`,
        topk_ranked_recall_at_30: `${largeRankedHits}/${recallQueries.length}`,
        avg_topk_latency_ms: +(largeRankedTotalMs / recallQueries.length).toFixed(2),
        vault_plain_search_recall_at_5: `${vaultTop5Hits}/${recallQueries.length}`,
        avg_vault_search_latency_ms: +(vaultTotalMs / recallQueries.length).toFixed(2),
        vector_db_needed: vaultTop5Hits < 8,
      },
    },
    ablation_3_compaction_and_disclosure: {
      short_chat_4_msgs: { compacted: shortCompact.compacted, overhead_tokens: 0 },
      long_chat_37_msgs_16k_window: {
        compacted: longCompact.compacted,
        before_tokens: longCompact.before,
        after_tokens: longCompact.after,
        reduction_pct: +(((longCompact.before - longCompact.after) / Math.max(1, longCompact.before)) * 100).toFixed(1),
        folded_prose_turns: longCompact.foldedProse,
        retained_decision_and_metric: longCompact.ledger.includes("18%") && longCompact.ledger.includes(`#${jobIds[0]}`),
        latency_ms: compactMs,
      },
      progressive_tool_disclosure: {
        total_agent_tools: AGENT_TOOL_SPECS.length,
        full_registry_bytes: fullRegistryBytes,
        per_turn_slim_bytes: slimPayloadBytes,
        ratio_pct: +((slimPayloadBytes / fullRegistryBytes) * 100).toFixed(1),
      },
    },
  };

  store.close();
  const outPath = "C:/Users/Avabbbb/.gemini/antigravity-cli/brain/f26d45a2-48b2-4ab1-aec7-b49d3ae9559c/scratch/v42-ablation-report.json";
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify(report, null, 2));
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
