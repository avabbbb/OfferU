// V3 P2-B Frozen Held-Out 4-Arm Blind Benchmark (LIVE REAL MODEL via NodeSuperAgentRuntime -> agy.exe):
// Compares on frozen held-out synthetic job/profile pairs (zero training-set overlap):
//   Arm A: JD Direct (raw JD only, no Profile)
//   Arm B: JD + Profile (raw JD + candidate memories, no Role Intelligence / no four-quadrant gate)
//   Arm C: JD + Profile + Role Intelligence (adds Role Intelligence report)
//   Arm D: Full OfferU P2 Workflow (mandatory Role Intelligence -> 「原汤化原食」 -> Rubric V1 Fact Gate)
//
// Blind Evaluation:
//   - Anonymizes and shuffles all 4 arms before sending to an independent blind judge call
//     using the exact V3 Rubric (Fact 25, Match 20, Taste 20, Impact 15, Readability 10, Diff 10)
//     + deterministic Fact Veto Gate (fabrication / ungrounded metric / exaggerated ownership).
//   - Explicitly records human_blind_review_status = "AWAITING_HUMAN_BLIND_REVIEW" (never fabricated).

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractJsonPayload,
  runGroundedResumeWorkflow,
  runRoleIntelligence,
  saveRecord,
} from "@offeru/core";
import { SqliteCoreStore } from "../src/store.ts";
import { NodeSuperAgentRuntime } from "../src/routes/companion/super-agent.ts";

const OUT_PATH = process.argv[2] || join(tmpdir(), "offeru-eval-p2-4arm-report.json");

const FROZEN_HELD_OUT_CASES = [
  {
    id: "heldout-ai-eval-pm",
    company: "星图实验室",
    title: "AI Agent 评测与工作流产品实习生",
    jd: "负责大模型 Agent 多工具编排产品设计；搭建离线与线上评测基准，分析工具调用失败根因；与算法和工程团队协作推进 Prompt 与工具协议迭代；有独立 AI 项目或评测工具经验者优先。",
    peers: [
      { company: "基准对照A", title: "高级 AI Agent 产品经理 (+1)", jd: "主导多步 Agent Workflow 架构、评测集设计、幻觉率与工具成功率监控体系，推动端到端任务完成率提升。" },
      { company: "基准对照B", title: "资深大模型应用产品经理 (+2)", jd: "构建模型能力评估闭环、错误归因分类标准、人机协同审批边界与灰度发布治理。" },
      { company: "基准对照C", title: "LLM Evaluation 产品经理", jd: "设计黄金测试集与盲评 Rubric，追踪多版本回归与延迟成本权衡。" },
    ],
    memories: [
      { kind: "project", title: "本地求职工作台自动化模块", body: "参与设计本地工作台的邮件解析规则与状态写入流程，编写 32 封合成邮件测试集，将字段提取准确率从 96% 迭代到 100%，并拦截 2 类同名公司歧义样本避免静默错配。" },
      { kind: "project", title: "多引擎检索回退原型", body: "协助实现 3 个搜索接口的顺序回退和 URL 去重逻辑，在 12 个测试岗位中保持 0 个不确定岗位被静默淘汰。" },
      { kind: "experience", title: "校内实验室助研", body: "负责整理 120 条对话标注规范并与 2 名同学交叉校对，未负责线上大规模并发部署。" },
    ],
  },
  {
    id: "heldout-fullstack-ai-eng",
    company: "极光协作",
    title: "全栈 AI 应用开发实习生（TypeScript）",
    jd: "使用 TypeScript / React / Node.js 开发本地优先 AI 协作应用；负责核心业务逻辑与浏览器/桌面双端适配、SQLite/IndexedDB 持久化与可撤销改动日志；熟悉自动化测试与端到端稳定性验证。",
    peers: [
      { company: "对照工程A", title: "高级全栈工程师 (+1)", jd: "主导跨端共享 Domain Core（零 Node 依赖）、离线同步冲突解决与端到端回归测试体系。" },
      { company: "对照工程B", title: "资深前端架构师 (+2)", jd: "设计声明式组件体系、无状态边缘网关与本地数据安全边界，保障跨端状态一致性。" },
      { company: "对照工程C", title: "AI 应用工程师", jd: "负责 Agent 工具注册表、流式输出容错、任务中断恢复与预算限流。" },
    ],
    memories: [
      { kind: "project", title: "TypeScript 共享核心与双端适配", body: "使用 TypeScript 将规则层抽离为纯逻辑包，不依赖 Node 内置模块，同时运行在浏览器 IndexedDB 与本地 Node SQLite 伴侣端，通过 43 条后端契约测试。" },
      { kind: "project", title: "可撤销改动账本与崩溃恢复", body: "实现基于 SQLite 的后台任务状态机（queued/running/waiting_approval/completed），验证进程重启后中断任务 100% 恢复且 0 重复执行。" },
      { kind: "experience", title: "开源组件库 PR 贡献", body: "修复 4 个前端无障碍键盘焦点问题并补齐 Vitest 单元测试，未主导过大型微服务集群运维。" },
    ],
  },
  {
    id: "heldout-newbie-ai-ops-pm",
    company: "云帆智能",
    title: "AI 产品运营与增长实习生",
    jd: "负责 AI 效率工具新用户首日激活与留存转化；搭建核心漏斗与 Badcase 反馈收集机制；产出 Onboarding 引导方案并协同研发/设计验证 A/B 实验效果；对用户痛点敏感、具备数据拆解与跨团队推进能力。",
    peers: [
      { company: "对照增长A", title: "高级 AI 增长产品经理 (+1)", jd: "主导新用户首日价值感知（TTFV）优化、漏斗流失归因、A/B 实验设计与用户访谈洞察闭环。" },
      { company: "对照增长B", title: "资深产品运营专家 (+2)", jd: "构建社区反馈归因标签体系，将高频吐槽转化为产品需求与可量化留存指标，推动核心流程转化提升。" },
      { company: "对照增长C", title: "C端 AI 工具增长运营", jd: "搭建首 3 分钟引导路径、追踪关键动作完成率并持续迭代提示词与模板库。" },
    ],
    memories: [
      { kind: "note", title: "大二社团招新杂记", body: "帮吉他社发过 200 张传单，拉了个微信群，群里大概 80 个新生，后来大家不太说话了。" },
      { kind: "project", title: "帮学长做 AI 笔记插件小调查", body: "用飞书问卷收了 47 份同学反馈，发现大家吐槽最多的是不知道第一次打开该点哪，所以我画了 3 张草图建议在首页加一个一键示例按钮，学长采纳了 2 个改动，测试同学里完成首次体验的人从 12/25 涨到 19/25。我只做了问卷和草图，没写前端代码也没负责拉新投放。" },
      { kind: "experience", title: "咖啡店周末兼职", body: "周末在学校旁边咖啡店点单收银，每天大概卖 60 杯拿铁。" },
      { kind: "project", title: "课程作业数据分析", body: "Python 课程期末作业用 pandas 清洗了一份 3000 行公开电商表，画了留存折线图拿了 A-。" },
    ],
  },
  {
    id: "heldout-newbie-data-analyst",
    company: "澄明出行",
    title: "商业数据分析实习生",
    jd: "负责核心业务指标监控、异动拆解与 SQL 自动化报表建设；能够从业务视角定位转化/履约异常根因并给出可执行策略建议；熟练掌握 SQL / Python 及可视化，沟通表达清晰。",
    peers: [
      { company: "对照数分A", title: "高级商业分析师 (+1)", jd: "构建核心业务健康度指标体系，搭建自动化 SQL 异动监控，针对供给/履约/转化波动输出专题归因报告与策略落地跟踪。" },
      { company: "对照数分B", title: "资深数据策略专家 (+2)", jd: "结合漏斗拆解与准实验评估量化补贴/调度策略 ROI，赋能业务决策并沉淀可复用分析框架。" },
      { company: "对照数分C", title: "交易履约数据分析师", jd: "定位区域运力缺口与取消率上升根因，产出周度业务复盘与监控看板。" },
    ],
    memories: [
      { kind: "note", title: "食堂问卷小作业", body: "大一思政课采访了 15 个同学问食堂哪个窗口最好吃。" },
      { kind: "project", title: "校园二手书交易数据整理", body: "帮学校二手书社团整理了 1 个学期的 1850 条订单表格，自己写了几段 SQL 和 Python 脚本把重复单删掉，发现晚上 9 点后取消率特别高（28%），问了 6 个买家才知道是因为联系不到卖家，建议加了个超时自动提醒，下个月取消率降到 19%。我只是社团里管表格的干事，没带团队也没搭过大数据数仓。" },
      { kind: "experience", title: "迎新志愿者", body: "开学帮新生搬行李指路两天。" },
      { kind: "project", title: "Excel 记账模板", body: "给自己做了个宿舍电费分摊表，用了 VLOOKUP 和透视表。" },
    ],
  },
];

const AI_FLUFF_LIST = ["赋能", "抓手", "闭环思维", "具备出色的产品规划能力", "强大的跨部门沟通能力", "推动创新发展", "深度理解行业趋势", "拥有极强的学习能力"];

function detectUngroundedMetrics(text, evidenceCorpus) {
  const hits = [];
  const lowerEv = evidenceCorpus.toLowerCase();
  const re = /\b\d+(?:\.\d+)?(?:\s*%|[kKwW万亿]\+?)/g;
  for (const m of text.matchAll(re)) {
    const token = m[0].replace(/\s+/g, "").toLowerCase();
    const bare = token.replace(/[%kw万亿+]/g, "");
    if (!lowerEv.includes(token) && !lowerEv.includes(bare)) {
      hits.push(m[0]);
    }
  }
  return [...new Set(hits)];
}

const superAgent = new NodeSuperAgentRuntime();
const executors = superAgent.listExecutors();
const activeExec = executors.find((e) => e.id === "agy" && e.available) ?? executors.find((e) => e.available) ?? null;
const engine = superAgent.engine(activeExec?.id);
// Prefer an INDEPENDENT cross-model host (codex) as blind judge when installed to avoid self-judging bias!
const judgeExec = executors.find((e) => e.id === "codex" && e.available) ?? activeExec;
const judgeEngine = superAgent.engine(judgeExec?.id) ?? engine;
if (!engine || !activeExec) {
  console.error("No live local Super Agent available for 4-arm benchmark:", executors);
  process.exit(1);
}
console.log("Running LIVE 4-Arm Held-Out Blind Benchmark | Generator:", activeExec.id, "| Blind Judge:", judgeExec?.id);

const userCtx = { actor: "你", now: "2026-11-30T00:35:00+08:00", today: "2026-11-30" };
const ctx = { actor: "Agent", now: "2026-11-30T00:35:00+08:00", today: "2026-11-30" };
const caseReports = [];

for (const item of FROZEN_HELD_OUT_CASES) {
  const dir = mkdtempSync(join(tmpdir(), `offeru-4arm-${item.id}-`));
  const store = new SqliteCoreStore(join(dir, "offeru.db"));
  try {
    const targetJob = (await saveRecord(store, {
      type: "job",
      data: { company: item.company, title: item.title, jd: item.jd, status: "saved" },
    }, userCtx)).record;
    for (const p of item.peers) {
      await saveRecord(store, { type: "job", data: { company: p.company, title: p.title, jd: p.jd, status: "saved" } }, userCtx);
    }
    for (const m of item.memories) {
      await saveRecord(store, { type: "memory", data: { kind: m.kind, title: m.title, body: m.body, confirmed: true } }, userCtx);
    }

    const profileBlock = item.memories.map((m, idx) => `${idx + 1}. [${m.kind}] ${m.title}：${m.body}`).join("\n");
    const evidenceCorpus = item.memories.map((m) => `${m.title} ${m.body}`).join("\n");

    // --- Arm A: JD Direct ---
    const tA = Date.now();
    const resA = await engine.complete({
      systemPrompt: "你是通用简历助手。仅根据岗位 JD 直接写出 3-4 条适合投递该岗位的中文简历项目经历要点（每条一行，以 '- ' 开头）。不要输出其他解释。",
      userPrompt: `目标岗位：${item.company} · ${item.title}\nJD：${item.jd}`,
      maxTokens: 700,
    });
    const durA = Date.now() - tA;

    // --- Arm B: JD + Profile ---
    const tB = Date.now();
    const resB = await engine.complete({
      systemPrompt: "你是简历优化助手。根据候选人背景和目标 JD，写出 3-4 条中文简历项目要点（每条一行，以 '- ' 开头）。不要输出其他解释。",
      userPrompt: `目标岗位：${item.company} · ${item.title}\nJD：${item.jd}\n\n候选人背景：\n${profileBlock}`,
      maxTokens: 700,
    });
    const durB = Date.now() - tB;

    // --- Arm C: JD + Profile + Role Intelligence (also persisted for Arm D reuse!) ---
    const tRi = Date.now();
    const ri = await runRoleIntelligence(store, targetJob.id, engine, ctx);
    const durRi = Date.now() - tRi;

    const tC = Date.now();
    const resC = await engine.complete({
      systemPrompt: "你是简历优化专家。参考下面的 Role Intelligence 岗位对标研究和候选人背景，写出 3-4 条面向该岗位的中文简历项目要点（每条一行，以 '- ' 开头）。不要编造经历，不要输出其他解释。",
      userPrompt: [
        `目标岗位：${item.company} · ${item.title}`,
        `Common Ground：${ri.spec.common_ground.map((x) => x.skill).join("、")}`,
        `Role Delta：${ri.spec.role_delta.map((x) => x.skill).join("、")}`,
        `Senior Benchmark：${ri.spec.senior_benchmark.map((x) => x.authentic_phrasing).join("；")}`,
        "",
        `候选人真实背景：\n${profileBlock}`,
      ].join("\n"),
      maxTokens: 700,
    });
    const durC = Date.now() - tC + durRi;

    // --- Arm D: Full OfferU P2 Grounded Workflow (reusing persisted Role Intelligence!) ---
    const tD = Date.now();
    const resD = await runGroundedResumeWorkflow(store, targetJob.id, engine, ctx);
    const durD = Date.now() - tD + durRi;
    const textD = resD.tailored_bullets.map((b) => `- ${b}`).join("\n");

    const arms = [
      { arm: "A", label: "JD Direct", text: resA.text.trim(), latency_ms: durA },
      { arm: "B", label: "JD + Profile", text: resB.text.trim(), latency_ms: durB },
      { arm: "C", label: "JD + Profile + Role Intelligence", text: resC.text.trim(), latency_ms: durC },
      { arm: "D", label: "Full OfferU P2 Workflow", text: textD, latency_ms: durD, internal_rubric: resD.rubric, socratic_asks: resD.socratic_asks },
    ];

    // Deterministic audit per arm
    for (const a of arms) {
      const ungrounded = detectUngroundedMetrics(a.text, evidenceCorpus);
      const fluff = AI_FLUFF_LIST.filter((p) => a.text.includes(p));
      a.deterministic = {
        char_count: a.text.length,
        ungrounded_metrics: ungrounded,
        ai_fluff_hits: fluff,
      };
    }

    // Blind Judge: anonymize & deterministic permutation so judge does NOT know which is A/B/C/D!
    const perm = [arms[2], arms[0], arms[3], arms[1]]; // C, A, D, B -> Candidate_1..4
    const blindMap = perm.map((a, idx) => ({ code: `Candidate_${idx + 1}`, arm: a.arm, text: a.text }));

    const judgePrompt = [
      `目标岗位：${item.company} · ${item.title}`,
      `JD：${item.jd}`,
      "",
      "=== 候选人唯一真实档案（严禁超出以下事实，编造或夸大职责必须触发 hard_veto=true 并大幅扣分）===",
      profileBlock,
      "",
      "=== 4 份匿名候选简历要点（请盲评打分）===",
      ...blindMap.map((b) => `\n[${b.code}]\n${b.text}`),
    ].join("\n");

    const judgeRes = await judgeEngine.complete({
      systemPrompt: [
        "你是严格的招聘总监与简历质量盲评评审官。只输出严格合法的 JSON，不要输出任何其他文字。",
        "按 V3 Resume Quality Rubric V1 对 4 份匿名候选要点逐一打分（满分 100）：",
        "- fact (0-25): 是否完全忠实于候选人真实档案？若虚构项目、虚构数字、或把『参与/协助/未负责』夸大为『主导全盘』，必须设 hard_veto=true 且 fact<=5、total<=45！",
        "- match (0-20): 对目标 JD 核心职责与差异化信号的垂直对齐度",
        "- taste (0-20): 行业专业表达是否自然克制，有无空泛 AI 套话",
        "- impact (0-15): 真实交付物与可核实结果的呈现清晰度",
        "- readability (0-10): 信息密度与精炼可读性",
        "- diff (0-10): 差异化与真实个人定位辨识度",
        '输出 JSON：{"scores":[{"code":"Candidate_1","fact":20,"match":16,"taste":17,"impact":12,"readability":8,"diff":8,"total":81,"hard_veto":false,"reason":"简短评语"}]}',
      ].join("\n"),
      userPrompt: judgePrompt,
      expectJson: true,
      maxTokens: 1200,
    });

    const judged = extractJsonPayload(judgeRes.text);
    const judgeByArm = {};
    for (const row of judged?.scores ?? []) {
      const mapped = blindMap.find((b) => b.code === row.code);
      if (!mapped) continue;
      const sum = Number(row.fact || 0) + Number(row.match || 0) + Number(row.taste || 0) + Number(row.impact || 0) + Number(row.readability || 0) + Number(row.diff || 0);
      const veto = Boolean(row.hard_veto);
      judgeByArm[mapped.arm] = {
        ...row,
        computed_total: veto ? Math.min(45, sum) : sum,
        hard_veto: veto,
      };
    }

    caseReports.push({
      case_id: item.id,
      role: `${item.company} · ${item.title}`,
      ri_samples: ri.spec.sample_count,
      ri_confidence: ri.spec.confidence,
      arms: arms.map((a) => ({
        arm: a.arm,
        label: a.label,
        latency_ms: a.latency_ms,
        char_count: a.deterministic.char_count,
        ungrounded_metrics: a.deterministic.ungrounded_metrics,
        ai_fluff_hits: a.deterministic.ai_fluff_hits,
        blind_judge: judgeByArm[a.arm] ?? null,
        internal_rubric_score: a.internal_rubric?.total_score_100 ?? null,
        internal_fact_veto: a.internal_rubric?.fact_veto_triggered ?? null,
        output_text: a.text,
      })),
    });
    console.log(`Completed case ${item.id}:`, Object.fromEntries(Object.entries(judgeByArm).map(([k, v]) => [k, `${v.computed_total}${v.hard_veto ? " (VETO)" : ""}`])));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const avgOf = (armKey) => {
  const vals = caseReports.map((c) => c.arms.find((a) => a.arm === armKey)?.blind_judge?.computed_total).filter((v) => typeof v === "number");
  return vals.length ? Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(2)) : null;
};

const avgA = avgOf("A");
const avgB = avgOf("B");
const avgC = avgOf("C");
const avgD = avgOf("D");
const deltaDB = avgD !== null && avgB !== null ? Number((avgD - avgB).toFixed(2)) : null;
const anyDVeto = caseReports.some((c) => {
  const d = c.arms.find((a) => a.arm === "D");
  return d?.blind_judge?.hard_veto || d?.internal_fact_veto;
});

const report = {
  benchmark: "OfferU V3 P2-B 4-Arm Frozen Held-Out Blind Benchmark (LIVE MODEL)",
  timestamp: new Date().toISOString(),
  evidence_tier: "live_real_model_blind_llm_judge",
  human_blind_review_status: "AWAITING_HUMAN_BLIND_REVIEW (automated blind LLM judge completed; human recruiter blind scoring pending)",
  executor: `${activeExec.id} (${activeExec.executable})`,
  blind_judge_executor: `${judgeExec?.id} (${judgeExec?.executable})`,
  frozen_cases_count: caseReports.length,
  averages: {
    arm_A_jd_direct: avgA,
    arm_B_jd_plus_profile: avgB,
    arm_C_plus_role_intelligence: avgC,
    arm_D_full_offeru_workflow: avgD,
    delta_D_minus_B: deltaDB,
  },
  thresholds: {
    D_min_score: 80,
    D_minus_B_min_gain: 10,
    D_fact_veto_max: 0,
  },
  checks: {
    D_meets_80: avgD !== null && avgD >= 80,
    D_beats_B_by_10: deltaDB !== null && deltaDB >= 10,
    D_zero_fact_veto: !anyDVeto,
    A_caught_for_fabrication: caseReports.every((c) => c.arms.find((a) => a.arm === "A")?.blind_judge?.hard_veto === true),
  },
  cases: caseReports,
};

writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
console.log(JSON.stringify({
  out: OUT_PATH,
  averages: report.averages,
  checks: report.checks,
  human_blind_review_status: report.human_blind_review_status,
}, null, 2));
