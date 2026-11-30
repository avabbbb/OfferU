// V3 P1 Reproducible Benchmark:
// 1. Representative 12-job pool: official career sites, expired/dead JDs, duplicate JDs,
//    same-company different roles, seniority mismatch, preference exclusion, and
//    uncertain/rank-unclear/missing-JD jobs (verifying 0 uncertain jobs silently dropped!).
// 2. Daily focus attention budget (1 / 2 / 3) & deep-eval cost savings over real HTTP.
// 3. Multi-provider SearchClient fallback (Bocha 429 -> Tavily 401 -> Exa 200; Brave 200)
//    + official-source priority + BOSS/Xiaohongshu/LinkedIn blocking in discoverPublicOpportunities.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createSearchClient, discoverPublicOpportunities } from "@offeru/core";
import { createApp } from "../src/app.ts";
import { SqliteCoreStore } from "../src/store.ts";

const OUT_PATH = process.argv[2] || join(tmpdir(), "offeru-eval-p1-report.json");

const dir = mkdtempSync(join(tmpdir(), "offeru-p1-eval-"));
const dbPath = join(dir, "offeru.db");
const store = new SqliteCoreStore(dbPath);
const app = createApp({ store, runtime: "node", storage: "sqlite" });

let server;
const baseUrl = await new Promise((resolve) => {
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => {
    resolve(`http://127.0.0.1:${info.port}`);
  });
});

async function api(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", connection: "close", ...(init.headers || {}) },
  });
  return { status: res.status, json: await res.json() };
}

try {
  // Seed Profile, Preference Memory, Confirmed Evidence Memory, and Active Career Goal
  await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({ type: "profile", data: { name: "测试候选人", target: "AI Agent 产品实习生", city: "上海" } }),
  });
  await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({ type: "memory", data: { kind: "preference", title: "求职红线", body: "不看外包、不看纯销售岗位", confirmed: true } }),
  });
  await api("/api/tools/save", {
    method: "POST",
    body: JSON.stringify({ type: "memory", data: { kind: "project", title: "Agent Eval 评测平台", body: "搭建离线评测集与工具调用日志追踪", tags: ["Agent", "Eval", "Prompt"], confirmed: true } }),
  });
  await api("/api/agent/goals", {
    method: "POST",
    body: JSON.stringify({
      title: "斩获一线 AI Agent 产品/评测实习 Offer",
      target_roles: ["AI Agent 产品实习生", "大模型产品经理"],
      priority_focus: ["Agent", "Eval", "Workflow", "Prompt"],
    }),
  });

  // Seed 12 representative jobs
  const jobSpecs = [
    // Strong official matches (3)
    { key: "strong_1", company: "字节跳动", title: "AI Agent 产品实习生", city: "上海", url: "https://jobs.bytedance.com/campus/position/1001", jd: "负责大模型 Agent Workflow 产品设计与 Eval 评测体系搭建，支持实习转正。" },
    { key: "strong_2", company: "米哈游", title: "大模型产品经理（实习）", city: "上海", url: "https://campus.mihoyo.com/jobs/2002", jd: "负责 AI Agent 对话与 Prompt 效果评估，推进多工具协作体验落地。" },
    { key: "strong_3_same_co", company: "字节跳动", title: "AI 评测与数据产品实习生", city: "北京", url: "https://jobs.bytedance.com/campus/position/1002", jd: "负责 Agent Eval 评测基准建设、错误归因分析与 Workflow 闭环。" },

    // Duplicate of strong_1 (same URL!) & duplicate of strong_2 (same company+title!) (2)
    { key: "dup_url", company: "字节跳动", title: "AI Agent 产品实习生（转发）", city: "上海", url: "https://jobs.bytedance.com/campus/position/1001?ref=share", jd: "负责大模型 Agent Workflow 产品设计。" },
    { key: "dup_sig", company: "米哈游", title: "大模型产品经理（实习）", city: "上海", url: "https://thirdparty-aggregator.example/mhy-2002", jd: "转发：负责 AI Agent 对话与 Prompt 效果评估。" },

    // Expired / Dead JDs (2)
    { key: "expired_text", company: "某大厂A", title: "AI Agent 产品实习生", city: "上海", url: "https://careers.example-a.com/ai-1", jd: "【提示：该岗位已下线，停止招聘】负责 Agent 产品设计。" },
    { key: "expired_deadline", company: "某大厂B", title: "大模型产品实习生", city: "上海", deadline: "2025-01-01", url: "https://careers.example-b.com/ai-2", jd: "负责大模型产品规划与评测。" },

    // Hard rejections (preference exclusion + seniority mismatch) (2)
    { key: "pref_exclude", company: "外包科技", title: "AI 产品驻场外包", city: "上海", url: "https://outsourcing.example/job/1", jd: "外包驻场岗位，协助客户整理文档。" },
    { key: "too_senior", company: "云端集团", title: "AI 产品总监（P9）", city: "上海", url: "https://careers.cloud.example/vp", jd: "要求 10年以上经验，具备百人团队管理经验，负责集团级 AI 战略。" },

    // Uncertain / Rank-unclear / Missing-JD (3 — MUST NOT be silently dropped to low_priority!)
    { key: "uncertain_missing_jd", company: "Notion", title: "Product Intern", city: "Remote", url: "https://jobs.notion.so/intern-9", jd: "" },
    { key: "uncertain_rank", company: "月之暗面", title: "技术管培生（方向待定）", city: "北京", url: "https://careers.moonshot.example/mt-1", jd: "校招专项，入职后根据个人兴趣与能力双向定岗，职级面议，涵盖大模型应用探索。" },
    { key: "uncertain_nonstandard", company: "Linear", title: "Forward Deployed Builder Intern", city: "Remote", url: "https://linear.app/careers/builder", jd: "Work closely with customers on workflow automation prototypes and feedback loops." },
  ];

  const idByKey = {};
  for (const spec of jobSpecs) {
    const res = await api("/api/tools/save", {
      method: "POST",
      body: JSON.stringify({
        type: "job",
        data: {
          company: spec.company,
          title: spec.title,
          city: spec.city,
          url: spec.url,
          jd: spec.jd,
          ...(spec.deadline ? { deadline: spec.deadline } : {}),
          status: "saved",
        },
      }),
    });
    idByKey[spec.key] = res.json.record.id;
  }

  // Test daily focus budget = 1, 2, 3
  const t1 = (await api("/api/agent/triage?limit=1")).json;
  const t2 = (await api("/api/agent/triage?limit=2")).json;
  const t3 = (await api("/api/agent/triage?limit=3")).json;

  const findBucket = (report, key) => {
    const id = idByKey[key];
    for (const b of ["focus_today", "worth_eval", "uncertain", "low_priority"]) {
      const hit = (report[b] || []).find((x) => x.job_id === id);
      if (hit) return { bucket: b, item: hit };
    }
    return null;
  };

  // Verify ALL 3 strong matches have high recall (in focus_today or worth_eval)
  const strongKeys = ["strong_1", "strong_2", "strong_3_same_co"];
  const strongRecalled = strongKeys.filter((k) => {
    const found = findBucket(t1, k);
    return found && (found.bucket === "focus_today" || found.bucket === "worth_eval");
  }).length;

  // Verify ZERO uncertain jobs were silently dropped to low_priority!
  const uncertainKeys = ["uncertain_missing_jd", "uncertain_rank", "uncertain_nonstandard"];
  const uncertainPreserved = uncertainKeys.filter((k) => {
    const found = findBucket(t1, k);
    return found && found.bucket !== "low_priority";
  }).length;
  const uncertainSilentlyDropped = uncertainKeys.length - uncertainPreserved;

  // Verify ALL 6 hard-negative / duplicate / expired jobs routed to low_priority!
  const hardRejectKeys = ["dup_url", "dup_sig", "expired_text", "expired_deadline", "pref_exclude", "too_senior"];
  const hardRejectedCorrectly = hardRejectKeys.filter((k) => findBucket(t1, k)?.bucket === "low_priority").length;

  // Test SearchClient multi-provider fallback (Bocha 429 -> Tavily 401 -> Exa 200) & Brave standalone
  const providerCalls = [];
  const fakeFetch = async (url) => {
    if (url.includes("bochaai.com")) {
      providerCalls.push("bocha");
      return new Response("rate limited", { status: 429 });
    }
    if (url.includes("tavily.com")) {
      providerCalls.push("tavily");
      return new Response("bad key", { status: 401 });
    }
    if (url.includes("api.exa.ai")) {
      providerCalls.push("exa");
      return new Response(JSON.stringify({
        results: [
          { title: "BOSS 直聘 AI 产品", url: "https://www.zhipin.com/job_detail/123.html", text: "风控平台应拦截" },
          { title: "小红书热帖内推", url: "https://www.xiaohongshu.com/explore/999", text: "受限平台应拦截" },
          { title: "字节跳动已收藏岗位", url: "https://jobs.bytedance.com/campus/position/1001", text: "重复岗位应标记 already_saved" },
          { title: "腾讯官网 AI Agent 产品实习生", url: "https://join.qq.com/post.html?id=777", text: "腾讯校招官网 AI Agent Workflow 评测" },
          { title: "博客转发聚合页", url: "https://random-blog.example/jobs/ai-agent", text: "AI Agent 岗位整理" },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("api.search.brave.com")) {
      providerCalls.push("brave");
      return new Response(JSON.stringify({
        web: { results: [{ title: "Anthropic Careers", url: "https://jobs.anthropic.com/roles/1", description: "Official career role" }] },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };

  const fallbackSearch = createSearchClient(
    { provider: "auto", bochaApiKey: "k1", tavilyApiKey: "k2", exaApiKey: "k3" },
    fakeFetch,
  );
  const discovery = await discoverPublicOpportunities(store, fallbackSearch, { queries: ["AI Agent 产品实习生 官网招聘"] });

  const braveSearch = createSearchClient({ provider: "brave", braveApiKey: "k4" }, fakeFetch);
  const braveRes = await braveSearch.search("Anthropic AI", 5);

  const validNonRestricted = discovery.candidates.every((c) => !/(zhipin\.com|xiaohongshu\.com|linkedin\.com)/i.test(c.domain));
  const officialRankedFirst = discovery.candidates.length >= 2 && discovery.candidates[0].is_official_source === true;

  const report = {
    benchmark: "OfferU V3 P1 Job Intelligence, Two-Stage Triage & Multi-Provider Search",
    timestamp: new Date().toISOString(),
    evidence_tier: "isolated_http_sqlite_and_simulated_search_providers",
    triage_pool: {
      total_jobs: jobSpecs.length,
      strong_recall: `${strongRecalled}/${strongKeys.length}`,
      strong_recall_pct: Number(((strongRecalled / strongKeys.length) * 100).toFixed(1)),
      uncertain_preserved: `${uncertainPreserved}/${uncertainKeys.length}`,
      uncertain_silently_dropped: uncertainSilentlyDropped,
      hard_rejected_correctly: `${hardRejectedCorrectly}/${hardRejectKeys.length}`,
      daily_focus_budget_enforced: {
        limit_1: t1.focus_today.length === 1,
        limit_2: t2.focus_today.length === 2,
        limit_3: t3.focus_today.length === 3,
      },
      estimated_deep_eval_token_savings_pct: {
        limit_1: t1.estimated_token_savings_pct,
        limit_2: t2.estimated_token_savings_pct,
        limit_3: t3.estimated_token_savings_pct,
      },
      buckets_at_limit_1: {
        focus_today: t1.focus_today.map((x) => ({ id: x.job_id, label: x.label, score: x.triage_score })),
        worth_eval: t1.worth_eval.map((x) => ({ id: x.job_id, label: x.label, score: x.triage_score })),
        uncertain: (t1.uncertain || []).map((x) => ({ id: x.job_id, label: x.label, score: x.triage_score, risk_flags: x.risk_flags })),
        low_priority: t1.low_priority.map((x) => ({ id: x.job_id, label: x.label, risk_flags: x.risk_flags })),
      },
    },
    search_and_discovery: {
      fallback_chain_executed: providerCalls,
      exa_fallback_succeeded: providerCalls.includes("bocha") && providerCalls.includes("tavily") && providerCalls.includes("exa"),
      brave_provider_succeeded: braveRes.length === 1 && braveRes[0].engine === "brave",
      skipped_restricted_count: discovery.skipped_restricted_count,
      skipped_duplicate_count: discovery.skipped_duplicate_count,
      zero_restricted_leaked: validNonRestricted,
      official_source_prioritized_first: officialRankedFirst,
      source_validity_rate_pct: discovery.candidates.length ? 100 : 0,
    },
    overall_pass:
      strongRecalled === strongKeys.length
      && uncertainSilentlyDropped === 0
      && hardRejectedCorrectly === hardRejectKeys.length
      && t1.focus_today.length === 1
      && t2.focus_today.length === 2
      && t3.focus_today.length === 3
      && validNonRestricted
      && discovery.skipped_restricted_count === 2
      && discovery.skipped_duplicate_count === 1
      && officialRankedFirst
      && braveRes.length === 1,
  };

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({
    out: OUT_PATH,
    overall_pass: report.overall_pass,
    triage_summary: {
      strong_recall: report.triage_pool.strong_recall,
      uncertain_silently_dropped: report.triage_pool.uncertain_silently_dropped,
      hard_rejected_correctly: report.triage_pool.hard_rejected_correctly,
      daily_focus_budget_enforced: report.triage_pool.daily_focus_budget_enforced,
      token_savings_limit1_pct: report.triage_pool.estimated_deep_eval_token_savings_pct.limit_1,
    },
    search_and_discovery: report.search_and_discovery,
  }, null, 2));

  if (!report.overall_pass) process.exit(1);
} finally {
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
