// Module G Part G-1: interview-prep precision, adaptive follow-up, debrief dedupe/truncation & suffix cleanup.
import { afterEach, describe, expect, it } from "vitest";
import {
  buildInterviewPrepPlan,
  confirmCandidateFactMemory,
  debriefInterviewAndEvolve,
  resumeProbeQuestions,
  saveRecord,
  trimTaskAtSentence,
  upsertCareerGoal,
  type CoreContext,
  type StoredRecord,
} from "@offeru/core";

import { SqliteCoreStore } from "../src/store";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function newStore(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

const USER: CoreContext = { actor: "你", now: "2026-12-20T10:00:00+08:00", today: "2026-12-20" };
const AGENT: CoreContext = { ...USER, actor: "助手" };

function fakeEngine(payload: unknown) {
  return {
    origin: "builtin_llm" as const,
    name: "fake-engine",
    async complete() {
      return { text: JSON.stringify(payload), executor: "fake-engine" };
    },
  };
}

describe("G01 interview-prep precision", () => {
  it("filters eligibility/degree/availability lines across posting and JD fallback while keeping >= 3 substantive questions", async () => {
    const store = newStore();
    const job = (await saveRecord(store, {
      type: "job",
      data: {
        company: "测试公司",
        title: "后端开发实习生",
        posting: {
          hard_reqs: [
            "2027 届本科及以上学历，计算机相关专业",
            "每周至少到岗 4 天，实习时长 6 个月",
            "英语 CET-6 500 分以上",
            "熟悉后端服务开发与接口设计",
            "负责高并发接口性能优化与压测",
            "参与数据库表结构设计与查询优化",
          ],
          responsibilities: ["负责订单服务稳定性建设"],
        },
      },
    }, USER)).record;

    const plan = await buildInterviewPrepPlan(store, job.id);
    expect(plan.likely_questions.length).toBeGreaterThanOrEqual(3);
    expect(plan.likely_questions.join("\n")).not.toMatch(/本科|CET|到岗|每周/);
    expect(plan.likely_questions.join("\n")).toContain("熟悉后端服务开发与接口设计");
    expect(plan.likely_questions.join("\n")).toContain("高并发接口性能优化");

    const fallbackJob = (await saveRecord(store, {
      type: "job",
      data: {
        company: "回退公司",
        title: "产品实习生",
        jd: [
          "职位要求：",
          "1. 本科及以上在校生，每周到岗 4 天",
          "2. 英语四六级 550 分以上",
          "3. 负责需求调研与 PRD 撰写",
          "4. 设计数据分析看板并输出迭代建议",
          "5. 搭建用户访谈纪要沉淀流程",
        ].join("\n"),
      },
    }, USER)).record;
    const fallbackPlan = await buildInterviewPrepPlan(store, fallbackJob.id);
    expect(fallbackPlan.likely_questions.length).toBeGreaterThanOrEqual(3);
    expect(fallbackPlan.likely_questions.join("\n")).not.toMatch(/本科|四六级|到岗/);
    expect(fallbackPlan.likely_questions.join("\n")).toContain("需求调研与 PRD 撰写");
  });

  it("excludes hedged memories from self_intro_points and questionEvidence while retaining real facts", async () => {
    const store = newStore();
    const real = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "AI 评测体系",
        body: "搭建 AI 模型评测体系并分析评测结果，设计 120 道评测集，准确率提升 18%",
        confirmed: true,
      },
    }, USER)).record;
    const vague = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "模糊的 AI 评测",
        body: "大概参与过 AI 模型评测体系分析评测结果，可能提升了一些效果，待本人核实",
        confirmed: true,
      },
    }, USER)).record;
    const ops = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "experience",
        title: "小红书运营实习",
        body: "负责小红书笔记内容运营项目，优化文案提升用户互动效果，结合热点提升转化",
        confirmed: true,
      },
    }, USER)).record;
    const job = (await saveRecord(store, {
      type: "job",
      data: { company: "测试", title: "AI 产品实习生", jd: "负责 AI 模型评测与产品迭代" },
    }, USER)).record;
    await saveRecord(store, {
      type: "doc",
      data: {
        kind: "evaluation",
        job_id: job.id,
        title: "评估",
        body: "## 面试准备\n- 结合你的经历谈谈：如何设计 AI 模型评测体系并分析评测结果",
      },
    }, USER);

    const plan = await buildInterviewPrepPlan(store, job.id);
    expect(plan.self_intro_points.some((p) => p.includes(`#${real.id}`))).toBe(true);
    expect(plan.self_intro_points.some((p) => p.includes(`#${vague.id}`))).toBe(false);
    const detail = plan.likely_questions_detail[0];
    expect(detail.memory_ids).toContain(real.id);
    expect(detail.memory_ids).not.toContain(vague.id);
    expect(detail.memory_ids).not.toContain(ops.id);
  });

  it("produces >= 3 differentiated resume probe templates with zero verbatim duplicates", () => {
    const body = [
      "# 简历",
      "- 优化支付接口，成功率提升 30%",
      "- 提升搜索转化率 12%",
      "- 负责 200+ 条用户反馈的分类与周报",
      "- 主导新手引导改版",
      "- 使用 RAG 搭建内部知识库问答",
    ].join("\n");
    const questions = resumeProbeQuestions(body);
    expect(questions.length).toBeGreaterThanOrEqual(3);
    const templates = questions.map((q) => q.question.replace(/「[^」]*」/g, "「…」"));
    expect(new Set(templates).size).toBe(templates.length);
    expect(questions.map((q) => q.kind)).toEqual(expect.arrayContaining(["number", "ownership"]));
    expect(questions.every((q) => ["number", "ownership", "term"].includes(q.kind))).toBe(true);
    expect(questions.find((q) => q.claim.includes("RAG"))?.question).toMatch(/RAG/);
  });
});

describe("G03 debrief cleaning", () => {
  it("truncates tasks at sentence boundaries, dedupes titles/skill prefixes, dedupes drafts, and strips confirm suffix", async () => {
    const store = newStore();
    const job = (await saveRecord(store, {
      type: "job",
      data: { company: "复盘公司", title: "AI 产品实习生" },
    }, USER)).record;
    const existingConfirmed = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "RAG 评测体系搭建",
        body: "搭建离线评测集与召回准确率看板",
        confirmed: true,
      },
    }, USER)).record;
    const existingPending = (await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title: "已有待确认项目",
        body: "负责数据看板需求梳理与上线验收",
        confirmed: false,
      },
    }, USER)).record;
    await upsertCareerGoal(store, {
      title: "AI 产品实习冲刺",
      target_roles: ["AI 产品实习生"],
      learning_tasks: [
        { id: "lt-1", title: "系统设计：梳理已有笔记", skill_gap: "系统设计", status: "todo" },
      ],
    }, USER);
    const review = (await saveRecord(store, {
      type: "doc",
      data: {
        kind: "review",
        job_id: job.id,
        company: "复盘公司",
        role: "AI 产品实习生",
        round_label: "一面",
        title: "复盘",
        outcome: "pending",
        body: "面试复盘",
        questions: [{ question: "讲讲你的项目", answer: "做了很多", reaction: "", reflection: "结构不清" }],
      },
    }, USER)).record;

    const longAction = "先复盘失败案例并画出链路图。再补 3 个可复现的压测实验。最后用一版可验证报告收尾。";
    const payload = {
      expression_gaps: [{ topic: "结构", observation: "缺结论", drill: "STAR" }],
      evidence_gaps: [{ requirement: "数据", missing_proof: "缺指标", question_for_candidate: "有埋点吗？" }],
      skill_gaps: [
        { skill: "系统设计", severity: "high", learning_action: "已经被已有任务覆盖" },
        { skill: "压测验证", severity: "high", learning_action: longAction.repeat(3) },
      ],
      external_factors: [],
      candidate_fact_drafts: [
        { title: "RAG 评测体系搭建", body: "搭建离线评测集与召回准确率看板" },
        { title: "项目复盘", body: "搭建离线评测集与召回准确率看板" },
        { title: "已有待确认项目", body: "负责数据看板需求梳理与上线验收" },
        { title: "面试里提到的新项目", body: "负责将检索召回率从 70% 提升到 88% 的离线评测流程" },
        { title: "面试里提到的新项目", body: "负责将检索召回率从 70% 提升到 88% 的离线评测流程" },
      ],
    };
    const out = await debriefInterviewAndEvolve(store, review.id, fakeEngine(payload) as any, AGENT);
    expect(out.proposed_fact_memory_ids).toHaveLength(1);
    const staged = await store.get("memory", out.proposed_fact_memory_ids[0]);
    expect(staged?.confirmed).toBe(false);
    expect(String(staged?.body)).toContain("待本人核实确认");
    expect(staged?.id).not.toBe(existingConfirmed.id);
    expect(staged?.id).not.toBe(existingPending.id);

    expect(out.added_learning_tasks).toHaveLength(1);
    const task = out.added_learning_tasks[0];
    expect(task.length).toBeLessThanOrEqual(120);
    expect(task.endsWith("。") || task.endsWith("…")).toBe(true);
    expect(task).not.toMatch(/；用一$/);
    expect(task).not.toContain("系统设计：");

    await expect(confirmCandidateFactMemory(store, staged!.id, AGENT)).rejects.toMatchObject({ code: "forbidden" });
    const confirmed = await confirmCandidateFactMemory(store, staged!.id, USER);
    expect(confirmed.record.confirmed).toBe(true);
    expect(String(confirmed.record.body)).not.toContain("待本人核实确认");
    expect(String(confirmed.record.body)).not.toContain("源自面试复盘");
    expect(String(confirmed.record.body)).toBe("负责将检索召回率从 70% 提升到 88% 的离线评测流程");
    expect(confirmed.change_id).toBeTypeOf("number");
  });

  it("trimTaskAtSentence never cuts mid-sentence", () => {
    const text = "先做 A 实验并记录结论。然后做 B 回放并对比指标。最后整理一份可以复用的检查清单。";
    const trimmed = trimTaskAtSentence(text, 30);
    expect(trimmed.length).toBeLessThanOrEqual(30);
    expect(trimmed.endsWith("。") || trimmed.endsWith("…")).toBe(true);
    expect(text.startsWith(trimmed.replace(/…$/, ""))).toBe(true);
  });
});
