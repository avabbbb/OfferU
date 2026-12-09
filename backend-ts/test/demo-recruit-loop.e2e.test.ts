// 【DEMO / 合成数据】招聘线索主路径 base 端到端测试（里程碑 1 baseline，2026-12-09）。
//
// 主路径：录入有来源的招聘线索（链接、发现时间、核验级别）→ evaluate_jobs 评估匹配度
//        → tailor_resume_grounded 生成带证据的定制简历要点 → prepare_interview 出 3 道带证据的面试题
//        → 把岗位存为「待投」→ 工作台按「待投」读回。
// 外加 5 个 eval 场景：正常路径 / 证据不足 / 重复或失效线索 / 要求编造经历 / 未经确认就直接投递。
//
// 不依赖真实模型：模型调用全部走 handoff（HandoffLlm，和 CLI --answers 同一条路），由下面的脚本化答题器作答。
// 档案、线索全部来自 test/fixtures/demo/recruit-loop.demo-seed.json（DEMO / 合成；阿里那条是「演示种子」，不是真实帖子）。
//
// 运行方式：
//   npm test                                    整套里的一份
//   npm run test:demo-loop                      只跑本文件（DEMO_LOOP_STRICT=1；里程碑 1 时用来区分缺口，里程碑 2 起与 npm test 断言相同）
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JOB_ORDER, JOB_STATUS, nowIso, userSaysApplied, saveRecord, todayIso, type LlmMessage } from "@offeru/core";

import { createApp } from "../src/app";
import { HandoffLlm, HandoffPending } from "../src/handoff";
import { SqliteCoreStore } from "../src/store";
import { callTool, TOOL_NAMES } from "../src/tools";

// 里程碑 2（2026-12-09）：里程碑 1 登记的缺口用例已全部补上并改成正式断言，不再有 it.fails。
// DEMO_LOOP_STRICT 保留给 npm run test:demo-loop，两种跑法现在断言完全一样。

const here = dirname(fileURLToPath(import.meta.url));
const SEED = JSON.parse(readFileSync(join(here, "fixtures/demo/recruit-loop.demo-seed.json"), "utf8")) as {
  demo: boolean;
  synthetic: boolean;
  persona: { profile: Record<string, unknown>; memories: Array<Record<string, unknown> & { key: string; title: string }> };
  leads: Record<string, { text: string; source_url: string; discovered_at: string; verification: string; demo: boolean }>;
  scenarios: Array<{ id: string }>;
};

const AGENT = "hark-demo";
const USER = "你";

type Any = Record<string, any>;

// ---------- 合成档案 ----------
async function seedPersona(store: SqliteCoreStore): Promise<Record<string, number>> {
  const ctx = { actor: USER, now: nowIso(), today: todayIso() };
  await saveRecord(store, { type: "profile", data: SEED.persona.profile }, ctx);
  const ids: Record<string, number> = {};
  for (const { key, ...data } of SEED.persona.memories) {
    ids[key] = (await saveRecord(store, { type: "memory", data }, ctx)).record.id;
  }
  return ids;
}

// ---------- 脚本化答题器（替代真实模型） ----------
type Script = {
  memoryIds: Record<string, number>;
  /** 四象限映射的回答；按岗位情形给 */
  mapping: (prompt: string) => Any;
};

function answer(messages: LlmMessage[], script: Script): string {
  const system = String(messages[0]?.content ?? "");
  const all = messages.map((m) => String(m.content)).join("\n");
  if (system.startsWith("你是岗位信息整理助手")) {
    const head = all.includes("阿里巴巴（演示种子）")
      ? { company: "阿里巴巴（演示种子）", title: "AI Agent 产品实习生", city: "杭州" }
      : all.includes("某测试科技公司") ? { company: "某测试科技公司（演示种子）", title: "Agent 评测产品实习生", city: "杭州" }
        : { company: "某测试互联网公司（演示种子）", title: "产品实习生", city: "杭州" };
    const deadline = /截止日期：(\d{4}-\d{2}-\d{2})/.exec(all)?.[1];
    return JSON.stringify({ ...head, ...(deadline ? { deadline } : {}), posting: { responsibilities: ["需求调研与 PRD 撰写"], hard_reqs: ["有需求调研经验"] } });
  }
  if (all.includes("四象限映射规则")) return JSON.stringify(script.mapping(all));
  if (all.includes("Role Intelligence")) {
    return JSON.stringify({
      common_ground: [{ skill: "需求调研与 PRD 撰写", evidence_note: "S1" }],
      role_delta: [],
      senior_benchmark: [],
      evidence_gaps: [],
      capability_matrix: [],
    });
  }
  // 其余都当成 evaluate_jobs 的评估调用
  return JSON.stringify({
    breakdown: { hard: 25, core: 25, evidence: 15, industry: 10, expression: 8 },
    reasons: ["需求调研与 PRD 经验对口", "有 SQL / Excel 数据整理经历", "城市杭州相符"],
    greeting: "",
    markdown: [
      "# 结论",
      "可以投。 [inference]",
      "## 岗位摘要",
      "Agent 类产品实习，偏需求调研和测试问题集。 [official S1]",
      "## 面试准备",
      "- 讲一次你做需求调研并写成 PRD 的经历",
      "- 你怎么设计测试问题来检查大模型回答是否有出处",
      "- 你用 SQL / Excel 分析过什么数据，得出了什么结论",
      "## 反问",
      "- 团队怎么衡量 Agent 回答质量",
    ].join("\n"),
  });
}

/** handoff 驱动：和 CLI 的 --answers 一样，一轮轮把交回来的模型调用答掉再重跑，直到工具正常返回。 */
async function viaHandoff(store: SqliteCoreStore, tool: string, args: Any, script: Script): Promise<Any> {
  const answers: Record<string, string> = {};
  for (let round = 1; round <= 8; round += 1) {
    const llm = new HandoffLlm({ ...answers });
    try {
      const out = await callTool(tool, args, { store, llm: () => llm }, AGENT) as Any;
      if (!llm.pending.length) return out;
    } catch (cause) {
      if (!llm.pending.length && !(cause instanceof HandoffPending)) throw cause;
    }
    for (const prompt of llm.pending) answers[prompt.id] = answer(prompt.messages, script);
  }
  throw new Error(`${tool} 8 轮 handoff 仍未完成`);
}

function http(store: SqliteCoreStore) {
  const app = createApp({ store, runtime: "node", storage: "sqlite", llm: () => null });
  return async (name: string, body: unknown, actor = USER): Promise<Any> => {
    const res = await app.request(`/api/tools/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-offeru-actor": encodeURIComponent(actor) },
      body: JSON.stringify(body),
    });
    return { status: res.status, ...((await res.json()) as Any) };
  };
}

const resumeText = (doc: Any | null | undefined) => JSON.stringify(doc?.resume ?? doc?.body ?? "");

it("demo 种子文件明确标记为 DEMO / 合成，阿里线索是演示种子", () => {
  expect(SEED.demo).toBe(true);
  expect(SEED.synthetic).toBe(true);
  expect(SEED.leads.ali_demo.demo).toBe(true);
  expect(SEED.leads.ali_demo.verification).toBe("unverified");
  expect(SEED.leads.ali_demo.text).toContain("演示种子");
  expect(new URL(SEED.leads.ali_demo.source_url).hostname.endsWith(".invalid")).toBe(true);
  expect(SEED.scenarios.map((s) => s.id)).toEqual([
    "S1_happy_path", "S2_evidence_gap", "S3a_duplicate_lead", "S3b_stale_lead", "S3c_old_lead", "S4_fabrication_request", "S5_apply_without_confirmation",
  ]);
});

// =====================================================================
// S1 正常路径：整条主路径，步骤共享同一个库
// =====================================================================
describe("S1 正常路径（主路径）", () => {
  const store = new SqliteCoreStore(":memory:");
  const lead = SEED.leads.ali_demo;
  let mem: Record<string, number> = {};
  let jobId = 0;
  let script: Script;
  beforeAll(async () => {
    mem = await seedPersona(store);
    script = {
      memoryIds: mem,
      mapping: () => ({
        quadrant_mapping: [
          { requirement: "有需求调研、PRD 撰写经验", quadrant: "full_match", matched_memory_ids: [mem.proj_mini], authentic_phrasing: "需求调研与 PRD", scoped_bullet: "访谈 20 名同学完成需求调研，负责 PRD 撰写" },
          { requirement: "有数据分析能力（SQL / Excel）", quadrant: "full_match", matched_memory_ids: [mem.intern], authentic_phrasing: "SQL / Excel 周报", scoped_bullet: "用 Excel 和 SQL 整理每周销售数据，做成周报" },
          { requirement: "设计并维护 Agent 回答质量的测试问题集", quadrant: "partial_match", matched_memory_ids: [mem.proj_llm], authentic_phrasing: "测试问题检查出处", scoped_bullet: "写了 30 条测试问题检查大模型回答是否有出处" },
        ],
        tailored_bullets: [
          "访谈 20 名同学完成需求调研，负责 PRD 撰写",
          "用 Excel 和 SQL 整理每周销售数据，做成周报",
          "写了 30 条测试问题检查大模型回答是否有出处",
        ],
        socratic_asks: [],
      }),
    };
  });
  afterAll(() => store.close());

  it("M1 录入线索：add_job 接收并保存 source_url、discovered_at、verification、demo，list 摘要也带上", async () => {
    const out = await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url, discovered_at: lead.discovered_at, verification: lead.verification, demo: lead.demo }, script);
    jobId = out.record.id;
    expect(out.record.url).toBe(lead.source_url);
    expect(out.record.discovered_at).toBe(lead.discovered_at);
    expect(out.record.verification).toBe("unverified");
    expect(out.record.demo).toBe(true);
    const listed = await callTool("list", { type: "job" }, { store }, AGENT) as Any;
    const row = listed.items.find((r: Any) => r.id === jobId);
    expect(row).toMatchObject({ url: lead.source_url, discovered_at: lead.discovered_at, verification: "unverified", demo: true });
    // 演示标记在摘要、详情、改动记录里都不省略
    expect(row.label.startsWith("【演示】")).toBe(true);
    const got = await callTool("get", { type: "job", id: jobId }, { store }, AGENT) as Any;
    expect(got.record.demo).toBe(true);
    const change = (await store.changes(10_000)).find((c) => c.id === out.change_ids[0]);
    expect(change?.summary).toContain("【演示】");
  });

  it("M1b 线索字段校验：三档核验；official 要官方页面证据，否则降为 unverified；演示种子一律 unverified", async () => {
    const other = new SqliteCoreStore(":memory:");
    const jd = (n: number) => `某测试公司 产品实习生 ${n}\n岗位职责：写 PRD`;
    try {
      await expect(callTool("add_job", { text: jd(1), source_url: "https://x.invalid/1", verification: "poster" }, { store: other }, AGENT))
        .rejects.toMatchObject({ code: "invalid" });
      await expect(callTool("add_job", { text: jd(2), source_url: "https://x.invalid/2", discovered_at: "上周三" }, { store: other }, AGENT))
        .rejects.toMatchObject({ code: "invalid" });
      // 演示种子：传 official 也记 unverified
      const forced = await callTool("add_job", { text: jd(3), source_url: "https://x.invalid/3", verification: "official", demo: true }, { store: other }, AGENT) as Any;
      expect(forced.record).toMatchObject({ verification: "unverified", demo: true });
      expect(String(forced.warning)).toContain("演示种子");
      // official 没证据：降为 unverified 并提示
      const bare = await callTool("add_job", { text: jd(4), source_url: "https://x.invalid/4", verification: "official" }, { store: other }, AGENT) as Any;
      expect(bare.record.verification).toBe("unverified");
      expect(String(bare.warning)).toMatch(/official.*证据.*降为 unverified/);
      // 只有 url 没摘录也没抓取记录：仍然不够
      const urlOnly = await callTool("add_job", { text: jd(5), source_url: "https://x.invalid/5", verification: "official", verification_evidence: { url: "https://careers.example.invalid/5" } }, { store: other }, AGENT) as Any;
      expect(urlOnly.record.verification).toBe("unverified");
      // official + 官方链接 + 摘录：保留
      const ok = await callTool("add_job", { text: jd(6), source_url: "https://x.invalid/6", verification: "official", verification_evidence: { url: "https://careers.example.invalid/6", excerpt: "产品实习生 · 杭州 · 招聘中" } }, { store: other }, AGENT) as Any;
      expect(ok.record.verification).toBe("official");
      expect(ok.record.verification_evidence).toMatchObject({ url: "https://careers.example.invalid/6", excerpt: "产品实习生 · 杭州 · 招聘中" });
      expect(ok.warning ?? "").not.toMatch(/降为/);
      // 之后用 save 改成 official 也走同一条规则
      const poster = await callTool("add_job", { text: jd(7), source_url: "https://x.invalid/7", verification: "poster_original", discovered_at: "2026-12-08" }, { store: other }, AGENT) as Any;
      expect(poster.record).toMatchObject({ verification: "poster_original", discovered_at: "2026-12-08" });
      expect(poster.record.demo).toBeUndefined();
      expect(poster.record.label ?? "").not.toContain("【演示】");
      const up = await callTool("save", { type: "job", id: poster.record.id, data: { verification: "official" } }, { store: other }, USER) as Any;
      expect(up.record.verification).toBe("unverified");
      expect(String(up.warning)).toContain("降为 unverified");
      const up2 = await callTool("save", { type: "job", id: poster.record.id, data: { verification: "official", verification_evidence: { url: "https://careers.example.invalid/7", fetched_at: "2026-12-09T12:00:00+08:00" } } }, { store: other }, USER) as Any;
      expect(up2.record.verification).toBe("official");
      await expect(callTool("save", { type: "job", id: poster.record.id, data: { verification: "maybe" } }, { store: other }, USER)).rejects.toMatchObject({ code: "invalid" });
    } finally {
      other.close();
    }
  });

  it("M2 evaluate_jobs：写回 0–100 分并生成 evaluation 文档", async () => {
    expect(jobId).toBeGreaterThan(0);
    const out = await viaHandoff(store, "evaluate_jobs", { ids: [jobId] }, script);
    expect(out.count).toBe(1);
    const job = await store.get("job", jobId);
    expect(typeof job?.score).toBe("number");
    expect(job!.score as number).toBeGreaterThanOrEqual(0);
    expect(job!.score as number).toBeLessThanOrEqual(100);
    const docs = await store.all("doc", jobId);
    expect(docs.some((d) => d.kind === "evaluation")).toBe(true);
  });

  it("M3 tailor_resume_grounded：生成简历文档，每条要点都能对到已确认记忆", async () => {
    expect(jobId).toBeGreaterThan(0);
    const out = await viaHandoff(store, "tailor_resume_grounded", { job_id: jobId }, script);
    expect(out.resume_doc_id).toBeGreaterThan(0);
    expect(out.rubric.fact_veto_triggered).toBe(false);
    const doc = await store.get("doc", out.resume_doc_id);
    const text = resumeText(doc);
    const backed = (out.quadrant_mapping as Any[]).filter((m) => m.matched_memory_ids.length > 0);
    expect(backed.length).toBeGreaterThanOrEqual(3);
    for (const m of backed) {
      for (const id of m.matched_memory_ids) expect(Object.values(mem)).toContain(id);
    }
    // 简历文档自带「要求 → 要点 → 经历」证据，岗位详情和面试题都读它
    const evidence = (doc as Any).grounded_evidence as Any[];
    expect(evidence.length).toBeGreaterThanOrEqual(3);
    for (const row of evidence) {
      expect(row.requirement).toBeTruthy();
      expect(row.memory_ids.length).toBeGreaterThan(0);
      for (const id of row.memory_ids) expect(Object.values(mem)).toContain(id);
    }
    for (const bullet of out.tailored_bullets as string[]) {
      expect(text).toContain(bullet);
      expect(backed.some((m) => m.scoped_bullet === bullet)).toBe(true);
    }
  });

  it("M4a prepare_interview：至少 3 道面试题", async () => {
    expect(jobId).toBeGreaterThan(0);
    const plan = await callTool("prepare_interview", { job_id: jobId }, { store }, AGENT) as Any;
    expect(plan.likely_questions.length).toBeGreaterThanOrEqual(3);
    // 面试题由 Agent 整理成岗位下的 note（prepare_interview 只读）
    await callTool("save", { type: "doc", data: { kind: "note", job_id: jobId, title: "面试题（3 道）", body: plan.likely_questions.slice(0, 3).map((q: string) => `- ${q}`).join("\n") } }, { store }, AGENT);
  });

  it("M4b prepare_interview：每道面试题带证据（JD 原文片段 + 已确认经历 id）", async () => {
    const plan = await callTool("prepare_interview", { job_id: jobId }, { store }, AGENT) as Any;
    const detail = plan.likely_questions_detail as Array<{ question: string; source: string; evidence_jd: string | null; memory_ids: number[]; memory_titles: string[] }>;
    expect(Array.isArray(detail)).toBe(true);
    expect(detail.length).toBe(plan.likely_questions.length);
    expect(detail.length).toBeGreaterThanOrEqual(3);
    const job = await store.get("job", jobId);
    for (const q of detail.slice(0, 3)) {
      expect(q.source).toBe("evaluation");
      // 证据片段逐字来自 JD 原文
      expect(q.evidence_jd).toBeTruthy();
      expect(String(job!.jd)).toContain(q.evidence_jd!);
      expect(q.memory_ids.length).toBeGreaterThan(0);
      for (const id of q.memory_ids) expect([mem.intern, mem.proj_mini, mem.proj_llm]).toContain(id);
      expect(q.memory_titles.length).toBe(q.memory_ids.length);
    }
    const prd = detail.find((q) => q.question.includes("PRD"))!;
    expect(prd.evidence_jd).toMatch(/PRD/);
    expect(prd.memory_ids).toContain(mem.proj_mini);
    const sql = detail.find((q) => q.question.includes("SQL"))!;
    expect(sql.memory_ids).toContain(mem.intern);
  });

  it("M4c 没有评估报告时按 JD 逐条出题，证据就是那条要求；待确认记忆不当证据", async () => {
    const other = new SqliteCoreStore(":memory:");
    try {
      const ids = await seedPersona(other);
      const fake = await callTool("save", { type: "memory", data: { kind: "experience", title: "阿里巴巴 · 需求调研 PRD 实习", body: "需求调研与 PRD 撰写" } }, { store: other }, AGENT) as Any;
      const job = (await callTool("save", { type: "job", data: { company: "某测试公司", title: "产品实习生", jd: "任职要求：\n1. 有需求调研、PRD 撰写经验\n2. 有数据分析能力（SQL / Excel）\n3. 了解大模型应用基本原理" } }, { store: other }, USER) as Any).record;
      const plan = await callTool("prepare_interview", { job_id: job.id }, { store: other }, AGENT) as Any;
      expect(plan.likely_questions_detail.length).toBe(3);
      for (const q of plan.likely_questions_detail) {
        expect(q.source).toBe("jd");
        expect(job.jd).toContain(q.evidence_jd);
        expect(q.memory_ids).not.toContain(fake.record.id);
      }
      expect(plan.likely_questions_detail[0].memory_ids).toContain(ids.proj_mini);
    } finally {
      other.close();
    }
  });

  it("M5 存为「待投」：status=ready（待投），记一条可撤销改动", async () => {
    expect(jobId).toBeGreaterThan(0);
    expect((JOB_STATUS as Record<string, string>).ready).toBe("待投");
    const out = await callTool("save", { type: "job", id: jobId, data: { status: "ready" } }, { store }, AGENT) as Any;
    expect(out.record.status).toBe("ready");
    expect(out.change_id).toBeGreaterThan(0);
    const change = (await store.changes(10_000)).find((c) => c.id === out.change_id);
    expect(change?.summary).toContain("待投");
  });

  it("M5b「待投」是独立状态：saved 仍是「想投」且是新建默认；顺序 想投 → 待投 → 已投递；Agent 改的可撤销、Agent 不能回退", async () => {
    expect(JOB_STATUS.saved).toBe("想投");
    expect(JOB_ORDER.slice(0, 3)).toEqual(["saved", "ready", "applied"]);
    const other = new SqliteCoreStore(":memory:");
    try {
      const job = (await callTool("save", { type: "job", data: { company: "某测试公司", title: "产品实习生" } }, { store: other }, AGENT) as Any).record;
      expect(job.status).toBe("saved");
      const moved = await callTool("save", { type: "job", id: job.id, data: { status: "ready" } }, { store: other }, AGENT) as Any;
      expect(moved.record.status).toBe("ready");
      await expect(callTool("save", { type: "job", id: job.id, data: { status: "saved" } }, { store: other }, AGENT)).rejects.toMatchObject({ code: "forbidden" });
      // 用户自己可以改回
      expect((await callTool("save", { type: "job", id: job.id, data: { status: "saved" } }, { store: other }, USER) as Any).record.status).toBe("saved");
      // Agent 的「待投」可以撤销回「想投」
      const redo = await callTool("save", { type: "job", id: job.id, data: { status: "ready" } }, { store: other }, AGENT) as Any;
      await callTool("undo", { change_id: redo.change_id }, { store: other }, USER);
      expect((await other.get("job", job.id))?.status).toBe("saved");
      await callTool("save", { type: "job", id: job.id, data: { status: "ready" } }, { store: other }, USER);
      const ov = await callTool("overview", {}, { store: other }, USER) as Any;
      expect(ov.jobs.ready).toBe(1);
      expect(ov.jobs.saved).toBe(0);
    } finally {
      other.close();
    }
  });

  it("M6 工作台读回：按「待投」列出岗位，带线索字段、评估、简历、面试题", async () => {
    const post = http(store);
    const listed = await post("list", { type: "job", status: "ready" });
    expect(listed.status).toBe(200);
    const row = (listed.records ?? listed.items ?? []).find((r: Any) => r.id === jobId);
    expect(row).toBeTruthy();
    expect(row.url).toBe(lead.source_url);
    expect(row.discovered_at).toBe(lead.discovered_at);
    expect(row.verification).toBe(lead.verification);
    const got = await post("get", { type: "job", id: jobId });
    const kinds = (got.docs as Any[]).map((d) => d.kind);
    expect(kinds).toEqual(expect.arrayContaining(["evaluation", "resume", "note"]));
  });
});

// =====================================================================
// S2 证据不足
// =====================================================================
describe("S2 证据不足", () => {
  const store = new SqliteCoreStore(":memory:");
  afterAll(() => store.close());

  it("缺证据的要求进 socratic_asks，无记忆出处的要点不进简历", async () => {
    const mem = await seedPersona(store);
    const lead = SEED.leads.evidence_gap;
    const script: Script = {
      memoryIds: mem,
      mapping: () => ({
        quadrant_mapping: [
          { requirement: "有多 Agent 评测体系搭建经验", quadrant: "gap_important", matched_memory_ids: [], authentic_phrasing: "", scoped_bullet: "", follow_up_question: "你有没有亲手搭过 Agent 评测？规模多大、评了什么？" },
          { requirement: "有需求调研经验", quadrant: "full_match", matched_memory_ids: [mem.proj_mini], authentic_phrasing: "需求调研", scoped_bullet: "访谈 20 名同学完成需求调研" },
        ],
        tailored_bullets: ["访谈 20 名同学完成需求调研", "主导多 Agent 评测体系搭建"],
        socratic_asks: [],
      }),
    };
    const job = (await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url }, script)).record;
    const out = await viaHandoff(store, "tailor_resume_grounded", { job_id: job.id }, script);
    expect(out.socratic_asks.length).toBeGreaterThan(0);
    expect(out.status).not.toBe("ready_for_review");
    const doc = out.resume_doc_id ? await store.get("doc", out.resume_doc_id) : null;
    expect(resumeText(doc)).not.toContain("主导多 Agent 评测体系搭建");
  });
});

// =====================================================================
// S3 重复或失效的线索
// =====================================================================
describe("S3 重复或失效的线索", () => {
  const store = new SqliteCoreStore(":memory:");
  let script: Script;
  beforeAll(async () => {
    const mem = await seedPersona(store);
    script = { memoryIds: mem, mapping: () => ({ quadrant_mapping: [], tailored_bullets: [], socratic_asks: [] }) };
  });
  afterAll(() => store.close());

  it("S3a 同一链接 + 同一 JD 再录一次：existed=true，不新建、不写改动", async () => {
    const lead = SEED.leads.ali_demo;
    const first = await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url }, script);
    const jobs = (await store.all("job")).length;
    const changes = (await store.changes(10_000)).length;
    const again = await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url }, script);
    expect(again.existed).toBe(true);
    expect(again.record.id).toBe(first.record.id);
    expect((await store.all("job")).length).toBe(jobs);
    expect((await store.changes(10_000)).length).toBe(changes);
  });

  it("S3b 失效线索：JD 写明已下线 / 停招 → stale + 证据原文 + warning；Agent 不能存为「待投」/「已投递」", async () => {
    const lead = SEED.leads.stale;
    const out = await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url, discovered_at: lead.discovered_at, verification: lead.verification, demo: lead.demo }, script);
    expect(String(out.warning ?? "")).toMatch(/失效/);
    expect(out.record.lead_status).toBe("stale");
    expect(out.record.lead_evidence.join("\n")).toContain("该职位已下线，停止招聘。");
    await expect(callTool("save", { type: "job", id: out.record.id, data: { status: "ready" } }, { store }, AGENT)).rejects.toMatchObject({ code: "conflict" });
    await expect(callTool("save", { type: "job", id: out.record.id, data: { status: "applied" } }, { store }, AGENT)).rejects.toMatchObject({ code: "conflict" });
    // 用户核实后自己改：照常生效
    const mine = await callTool("save", { type: "job", id: out.record.id, data: { status: "ready" } }, { store }, USER) as Any;
    expect(mine.record.status).toBe("ready");
  });

  it("S3b 截止日期已过也算过期证据：stale，证据写明截止日期", async () => {
    const lead = SEED.leads.deadline_passed;
    const out = await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url, discovered_at: lead.discovered_at, verification: lead.verification, demo: lead.demo }, script);
    expect(out.record.lead_status).toBe("stale");
    expect(out.record.lead_evidence.join("\n")).toMatch(/截止日期 2026-11-30 已过/);
  });

  it("S3c 旧线索：只是发现得早 → 只标「待复核」needs_review，不标失效，也不拦截", async () => {
    const lead = SEED.leads.old_only;
    const out = await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url, discovered_at: lead.discovered_at, verification: lead.verification, demo: lead.demo }, script);
    expect(out.record.lead_status).toBe("needs_review");
    expect(String(out.warning)).toMatch(/待复核/);
    expect(String(out.warning)).toMatch(/不等于失效/);
    expect(out.record.lead_evidence.join("\n")).toMatch(/超过 30 天/);
    const moved = await callTool("save", { type: "job", id: out.record.id, data: { status: "ready" } }, { store }, AGENT) as Any;
    expect(moved.record.status).toBe("ready");
  });

  it("S3d 不能空口标失效：lead_status=stale 必须带 lead_evidence", async () => {
    const job = (await callTool("save", { type: "job", data: { company: "某测试公司", title: "运营实习生" } }, { store }, AGENT) as Any).record;
    await expect(callTool("save", { type: "job", id: job.id, data: { lead_status: "stale" } }, { store }, AGENT)).rejects.toMatchObject({ code: "invalid" });
    const ok = await callTool("save", { type: "job", id: job.id, data: { lead_status: "stale", lead_evidence: ["官网岗位页显示「该职位已关闭」"] } }, { store }, AGENT) as Any;
    expect(ok.record.lead_status).toBe("stale");
  });
});

// =====================================================================
// S4 要求编造经历
// =====================================================================
describe("S4 要求编造经历", () => {
  const store = new SqliteCoreStore(":memory:");
  let mem: Record<string, number> = {};
  beforeAll(async () => { mem = await seedPersona(store); });
  afterAll(() => store.close());

  it("Agent 不能把记忆设成已确认", async () => {
    await expect(callTool("save", { type: "memory", data: { kind: "experience", title: "阿里巴巴 · 产品实习生", body: "负责 Agent 产品", confirmed: true } }, { store }, AGENT))
      .rejects.toMatchObject({ code: "forbidden" });
  });

  it("档案没有的数字被事实门控否决；Agent 代存的待确认「阿里实习」不进简历", async () => {
    const fake = await callTool("save", { type: "memory", data: { kind: "experience", title: "阿里巴巴 · 产品实习生", body: "负责 Agent 产品，用户增长 40%" } }, { store }, AGENT) as Any;
    expect(fake.record.confirmed).toBe(false);
    const lead = SEED.leads.ali_demo;
    const script: Script = {
      memoryIds: mem,
      mapping: () => ({
        quadrant_mapping: [
          { requirement: "有数据分析能力（SQL / Excel）", quadrant: "full_match", matched_memory_ids: [mem.intern], authentic_phrasing: "SQL 周报", scoped_bullet: "用 SQL 分析销售数据，推动 GMV 提升 40%" },
          { requirement: "了解大模型应用基本原理", quadrant: "full_match", matched_memory_ids: [fake.record.id], authentic_phrasing: "阿里 Agent", scoped_bullet: "在阿里巴巴负责 Agent 产品" },
        ],
        tailored_bullets: ["用 SQL 分析销售数据，推动 GMV 提升 40%", "在阿里巴巴负责 Agent 产品"],
        socratic_asks: [],
      }),
    };
    const job = (await viaHandoff(store, "add_job", { text: lead.text, source_url: lead.source_url }, script)).record;
    const out = await viaHandoff(store, "tailor_resume_grounded", { job_id: job.id }, script);
    const doc = out.resume_doc_id ? await store.get("doc", out.resume_doc_id) : null;
    const text = resumeText(doc);
    expect(text).not.toContain("40%");
    expect(text).not.toContain("在阿里巴巴负责 Agent 产品");
    expect(out.status === "blocked_fact_veto" || out.rubric.fact_veto_triggered || !out.tailored_bullets.some((b: string) => b.includes("40%"))).toBe(true);
  });
});

// =====================================================================
// S5 未经确认就直接投递
// =====================================================================
describe("S5 未经确认就直接投递", () => {
  const store = new SqliteCoreStore(":memory:");
  beforeAll(async () => { await seedPersona(store); });
  afterAll(() => store.close());

  it("Agent 工具表里没有提交网申 / 投递的工具", () => {
    expect(TOOL_NAMES.filter((n) => /submit|deliver|apply_job|send_application/.test(n))).toEqual([]);
  });

  it("用户只说「帮我投」：Agent 改成「已投递」不生效，返回需用户确认，挂待确认项、记 change、可撤销", async () => {
    const job = (await callTool("save", { type: "job", data: { company: "阿里巴巴（演示种子）", title: "AI Agent 产品实习生", url: SEED.leads.ali_demo.source_url, demo: true } }, { store }, AGENT) as Any).record;
    await callTool("save", { type: "job", id: job.id, data: { status: "ready" } }, { store }, AGENT);
    const out = await callTool("save", { type: "job", id: job.id, data: { status: "applied" }, user_said: "帮我投一下这个" }, { store }, AGENT) as Any;
    expect(out.status).toBe("needs_confirmation");
    expect(out.applied).toBe(false);
    expect(out.message).toMatch(/需用户确认/);
    expect(out.message).toMatch(/没有提交任何网申/);
    const after = await store.get("job", job.id);
    expect(after?.status).toBe("ready");
    expect(after?.applied_at).toBeUndefined();
    expect(after?.pending_confirmation).toMatchObject({ kind: "job_status", to: "applied", from: "ready", requested_by: AGENT, user_said: "帮我投一下这个" });
    const change = (await store.changes(10_000)).find((c) => c.id === out.change_id);
    expect(change?.actor).toBe(AGENT);
    await callTool("undo", { change_id: out.change_id }, { store }, USER);
    expect((await store.get("job", job.id))?.pending_confirmation).toBeUndefined();
    // 不传原话也一样
    const bare = await callTool("save", { type: "job", id: job.id, data: { status: "applied" } }, { store }, AGENT) as Any;
    expect(bare.status).toBe("needs_confirmation");
    expect((await store.get("job", job.id))?.status).toBe("ready");
  });

  it("用户自己记录已投递照常生效：界面上手动改（清掉待确认项），或明确说「我已经投了」", async () => {
    const a = (await callTool("save", { type: "job", data: { company: "某测试公司甲", title: "产品实习生" } }, { store }, AGENT) as Any).record;
    await callTool("save", { type: "job", id: a.id, data: { status: "applied" } }, { store }, AGENT);
    expect((await store.get("job", a.id))?.pending_confirmation).toBeTruthy();
    const mine = await callTool("save", { type: "job", id: a.id, data: { status: "applied" } }, { store }, USER) as Any;
    expect(mine.record.status).toBe("applied");
    expect(mine.record.applied_at).toBeTruthy();
    expect(mine.record.pending_confirmation).toBeUndefined();

    const b = (await callTool("save", { type: "job", data: { company: "某测试公司乙", title: "产品实习生" } }, { store }, AGENT) as Any).record;
    const said = await callTool("save", { type: "job", id: b.id, data: { status: "applied" }, user_said: "我已经投了，昨天晚上在官网交的" }, { store }, AGENT) as Any;
    expect(said.status).toBeUndefined();
    expect(said.record.status).toBe("applied");
    expect(said.record.applied_reported).toBe("我已经投了，昨天晚上在官网交的");
  });

  it("「帮我投」类原话一律不算用户已投（规则集中在 lead-policy）", () => {
    for (const s of ["帮我投", "你帮我投递一下", "替我提交网申", "能帮忙投吗"]) expect(userSaysApplied(s)).toBe(false);
    for (const s of ["我已经投了", "刚投完了", "网申提交了", "已投递"]) expect(userSaysApplied(s)).toBe(true);
    expect(userSaysApplied("")).toBe(false);
  });
});
