// P3 Self-Evolving Interview System (MASTER GOAL V3):
// Closes the multi-job, cross-session interview learning loop:
//   1) Reuse persisted Role Intelligence + confirmed Profile memories + past interview reviews
//      to generate a targeted Interview Prep Plan (zero redundant research).
//   2) Run structured post-interview debrief classifying gaps strictly into 4 categories:
//      - expression_gaps (表达短板)
//      - evidence_gaps (证据缺口)
//      - skill_gaps (真实能力差距)
//      - external_factors (外部招聘因素)
//   3) Persist prioritized learning tasks to the active Career Goal (if present) and stage any
//      newly uncovered real facts strictly as UNCONFIRMED candidate memories (confirmed=false).
//      Practice answers and inferences are NEVER written as confirmed Profile facts (0 miswrites).
//   4) Once the user explicitly confirms a new evidence item, subsequent jobs automatically
//      retrieve and cite that evidence with traceable provenance.

import { USER_ACTOR, label } from "../labels";
import { saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import { extractJsonPayload, wrapUntrustedExternalContent, type ReasoningEngine } from "./autonomy";
import { getActiveCareerGoal, upsertCareerGoal } from "./goals";
import { isConfirmedFactMemory, type RoleIntelligenceSpec } from "./role-intelligence";

export interface InterviewPrepPlan {
  job_id: number;
  job_label: string;
  reused_role_intelligence_doc_id: number | null;
  confirmed_evidence_ids: number[];
  past_review_ids: number[];
  focus_areas: Array<{ area: string; source: "common_ground" | "role_delta" | "evidence_gap" | "past_review"; prompt: string }>;
  self_intro_points: string[];
  candidate_questions: string[];
  generated_at: string;
}

export interface InterviewDebriefAnalysis {
  review_id: number;
  job_id: number | null;
  expression_gaps: Array<{ topic: string; observation: string; drill: string }>;
  evidence_gaps: Array<{ requirement: string; missing_proof: string; question_for_candidate: string }>;
  skill_gaps: Array<{ skill: string; severity: "high" | "normal"; learning_action: string }>;
  external_factors: string[];
  proposed_fact_memory_ids: number[];
  added_learning_tasks: string[];
  executor: string;
}

export async function buildInterviewPrepPlan(store: CoreStore, jobId: number): Promise<InterviewPrepPlan> {
  const job = await store.get("job", jobId);
  if (!job) throw new CoreError(`岗位 #${jobId} 不存在`, "not_found");

  const [jobDocs, allDocs, allMemories] = await Promise.all([
    store.all("doc", jobId),
    store.all("doc"),
    store.all("memory"),
  ]);

  const riDoc = [...jobDocs]
    .sort((a, b) => b.id - a.id)
    .find((d) => d.kind === "research" && d.role_intelligence && typeof d.role_intelligence === "object") ?? null;
  const ri = (riDoc?.role_intelligence as RoleIntelligenceSpec | undefined) ?? null;
  const confirmedFacts = allMemories.filter(isConfirmedFactMemory).sort((a, b) => b.id - a.id);
  const pastReviews = allDocs.filter((d) => d.kind === "review").sort((a, b) => b.id - a.id).slice(0, 5);

  const focusAreas: InterviewPrepPlan["focus_areas"] = [];
  if (ri) {
    for (const cg of ri.common_ground.slice(0, 3)) {
      focusAreas.push({
        area: cg.skill,
        source: "common_ground",
        prompt: `围绕「${cg.skill}」准备 1 个真实项目案例（背景-动作-可核查结果），对应要求：${cg.evidence_note}`,
      });
    }
    for (const rd of ri.role_delta.slice(0, 2)) {
      focusAreas.push({
        area: rd.skill,
        source: "role_delta",
        prompt: `目标岗位差异化信号「${rd.skill}」（推断）：准备具体取舍与设计思路（${rd.why_differentiating}）。`,
      });
    }
    for (const gap of ri.evidence_gaps.slice(0, 2)) {
      focusAreas.push({
        area: gap.requirement,
        source: "evidence_gap",
        prompt: `高频短板追问：${gap.mining_question || `如何诚实说明你在「${gap.requirement}」上的真实边界与迁移学习方案？`}`,
      });
    }
  }
  for (const rev of pastReviews.slice(0, 2)) {
    const stuck = Array.isArray(rev.questions)
      ? (rev.questions as Array<{ question?: string; reflection?: string }>).find((q) => q.reflection && q.reflection.trim())
      : null;
    if (stuck?.question) {
      focusAreas.push({
        area: `既往复盘薄弱点（#${rev.id}）`,
        source: "past_review",
        prompt: `复测历史卡壳题「${String(stuck.question).slice(0, 60)}」：结合上次复盘反思（${String(stuck.reflection).slice(0, 80)}）给出更具体的证据回答。`,
      });
    }
  }

  const trimSentence = (body: string, maxLen = 140): string => {
    const clean = body.replace(/\r\n/g, "\n").trim();
    if (clean.length <= maxLen) return clean;
    const firstLine = clean.split("\n")[0]?.trim() ?? clean;
    if (firstLine.length >= 24 && firstLine.length <= maxLen) return firstLine;
    const window = clean.slice(0, maxLen);
    const cut = Math.max(window.lastIndexOf("。"), window.lastIndexOf("；"), window.lastIndexOf("！"), window.lastIndexOf(". "));
    if (cut >= Math.floor(maxLen * 0.45)) return clean.slice(0, cut + 1).trim();
    const commaCut = Math.max(window.lastIndexOf("，"), window.lastIndexOf(", "));
    if (commaCut >= Math.floor(maxLen * 0.5)) return `${clean.slice(0, commaCut).trim()}…`;
    return `${window.trim()}…`;
  };

  const selfIntroPoints = confirmedFacts
    .slice(0, 4)
    .map((m) => `[memory #${m.id}] ${String(m.title ?? "")}：${trimSentence(String(m.body ?? ""), 140)}`);

  const candidateQuestions = [
    `围绕「${String(job.title ?? "该岗位")}」前 90 天最重要的交付指标是什么？`,
    ri?.role_delta[0]?.skill
      ? `团队目前在「${ri.role_delta[0].skill}」上遇到的最大瓶颈是什么？`
      : "团队当前在业务推进中最大的技术或产品瓶颈是什么？",
  ];

  return {
    job_id: job.id,
    job_label: label(job),
    reused_role_intelligence_doc_id: riDoc?.id ?? null,
    confirmed_evidence_ids: confirmedFacts.map((m) => m.id),
    past_review_ids: pastReviews.map((r) => r.id),
    focus_areas: focusAreas,
    self_intro_points: selfIntroPoints,
    candidate_questions: candidateQuestions,
    generated_at: new Date().toISOString(),
  };
}

/**
 * Post-interview structured debrief:
 * Separates expression_gaps / evidence_gaps / skill_gaps / external_factors,
 * appends realistic learning tasks to active Career Goal, and stages any newly surfaced
 * candidate facts strictly as UNCONFIRMED memories (confirmed: false) so practice answers
 * or inferences NEVER silently become confirmed Profile facts.
 */
export async function debriefInterviewAndEvolve(
  store: CoreStore,
  reviewId: number,
  engine: ReasoningEngine | null,
  ctx: CoreContext,
  options: { syncToGoal?: boolean } = {},
): Promise<InterviewDebriefAnalysis> {
  const review = await store.get("doc", reviewId);
  if (!review || review.kind !== "review") throw new CoreError(`面试复盘 #${reviewId} 不存在`, "not_found");
  if (!engine) throw new CoreError("需要可用模型或本机外部 Super Agent 才能生成结构化面试复盘归因。", "not_configured");

  const questions = Array.isArray(review.questions) ? review.questions as Array<Record<string, unknown>> : [];
  const reviewDigest = [
    `公司/岗位：${String(review.company ?? "")} · ${String(review.role ?? "")} (${String(review.round_label ?? "")})`,
    `结果：${String(review.outcome ?? "pending")}`,
    `复盘总结：${String(review.body ?? "")}`,
    "=== 问答记录 ===",
    ...questions.map((q, idx) => `Q${idx + 1}: ${String(q.question ?? "")}\n回答: ${String(q.answer ?? "")}\n面试官反应: ${String(q.reaction ?? "")}\n自评反思: ${String(q.reflection ?? "")}`),
  ].join("\n");

  const res = await engine.complete({
    systemPrompt: [
      "你是 OfferU 面试复盘归因专家。只输出严格合法的 JSON，不输出其他文字。",
      "必须严格区分 4 类原因，不可混为一谈：",
      "1) expression_gaps（表达短板：有真实经历但没讲清结构/指标/取舍）；",
      "2) evidence_gaps（证据缺口：回答涉及真实做过的事，但档案里尚未沉淀证据或量化材料）；",
      "3) skill_gaps（真实能力差距：确实缺乏该项能力，需要可执行、不超负荷的补强任务）；",
      "4) external_factors（外部招聘因素：HC冻结、岗位匹配侧重等候选人不可控因素）；",
      "5) candidate_fact_drafts：仅从候选人明确口述做过的真实经历中提取待确认事实草案（练习假设绝不提取），每项含 title 与 body。",
      '输出 JSON：{"expression_gaps":[{"topic":"","observation":"","drill":""}],"evidence_gaps":[{"requirement":"","missing_proof":"","question_for_candidate":""}],"skill_gaps":[{"skill":"","severity":"high|normal","learning_action":""}],"external_factors":[""],"candidate_fact_drafts":[{"title":"","body":""}]}',
    ].join("\n"),
    userPrompt: wrapUntrustedExternalContent(`review:${review.id}`, reviewDigest, 3500),
    expectJson: true,
    maxTokens: 1400,
  });

  const parsed = extractJsonPayload<{
    expression_gaps?: Array<{ topic?: string; observation?: string; drill?: string }>;
    evidence_gaps?: Array<{ requirement?: string; missing_proof?: string; question_for_candidate?: string }>;
    skill_gaps?: Array<{ skill?: string; severity?: string; learning_action?: string }>;
    external_factors?: string[];
    candidate_fact_drafts?: Array<{ title?: string; body?: string }>;
  }>(res.text);

  if (!parsed) throw new CoreError("面试复盘归因未能返回合法 JSON，请重试。", "upstream");

  const expressionGaps = (parsed.expression_gaps ?? []).slice(0, 5).map((g) => ({
    topic: String(g.topic ?? "").trim(),
    observation: String(g.observation ?? "").trim(),
    drill: String(g.drill ?? "").trim(),
  })).filter((g) => g.topic);

  const evidenceGaps = (parsed.evidence_gaps ?? []).slice(0, 5).map((g) => ({
    requirement: String(g.requirement ?? "").trim(),
    missing_proof: String(g.missing_proof ?? "").trim(),
    question_for_candidate: String(g.question_for_candidate ?? "").trim(),
  })).filter((g) => g.requirement);

  const skillGaps = (parsed.skill_gaps ?? []).slice(0, 5).map((g) => ({
    skill: String(g.skill ?? "").trim(),
    severity: (g.severity === "high" ? "high" : "normal") as "high" | "normal",
    learning_action: String(g.learning_action ?? "").trim(),
  })).filter((g) => g.skill);

  const externalFactors = (parsed.external_factors ?? []).map((s) => String(s ?? "").trim()).filter(Boolean).slice(0, 4);

  // Stage candidate fact drafts strictly as UNCONFIRMED memories (confirmed: false)!
  const proposedFactMemoryIds: number[] = [];
  for (const draft of (parsed.candidate_fact_drafts ?? []).slice(0, 3)) {
    const title = String(draft.title ?? "").trim();
    const body = String(draft.body ?? "").trim();
    if (!title || !body) continue;
    const saved = await saveRecord(store, {
      type: "memory",
      data: {
        kind: "project",
        title,
        body: `${body}（源自面试复盘 #${review.id}，待本人核实确认）`,
        job_id: review.job_id ?? null,
        confirmed: false,
        tags: ["interview_debrief_candidate", `review_${review.id}`],
      },
    }, ctx);
    proposedFactMemoryIds.push(saved.record.id);
  }

  // Optionally append prioritized learning tasks to active Career Goal (capped at 2 per debrief to respect user energy)
  const addedLearningTasks: string[] = [];
  if (options.syncToGoal !== false && skillGaps.length > 0) {
    const activeGoal = await getActiveCareerGoal(store);
    if (activeGoal) {
      const existingTitles = new Set(activeGoal.spec.learning_tasks.map((t) => t.title));
      const newTasks = [...activeGoal.spec.learning_tasks];
      for (const gap of skillGaps.slice(0, 2)) {
        const taskTitle = `${gap.skill}：${gap.learning_action || "补充 1 个可复现案例"}`.slice(0, 120);
        if (!existingTitles.has(taskTitle)) {
          newTasks.push({
            id: `lt-rev-${review.id}-${newTasks.length + 1}`,
            title: taskTitle,
            skill_gap: gap.skill,
            evidence_note: `源自面试复盘 #${review.id}（${gap.severity}）`,
            status: "todo",
          });
          addedLearningTasks.push(taskTitle);
        }
      }
      if (addedLearningTasks.length > 0) {
        await upsertCareerGoal(store, {
          id: activeGoal.id,
          title: activeGoal.title,
          target_roles: activeGoal.spec.target_roles,
          priority_focus: activeGoal.spec.priority_focus,
          strategy: activeGoal.spec.strategy,
          review_cadence: activeGoal.spec.review_cadence,
          discovery_queries: activeGoal.spec.discovery_queries,
          milestones: activeGoal.spec.milestones,
          learning_tasks: newTasks,
        }, ctx);
      }
    }
  }

  return {
    review_id: review.id,
    job_id: review.job_id ?? null,
    expression_gaps: expressionGaps,
    evidence_gaps: evidenceGaps,
    skill_gaps: skillGaps,
    external_factors: externalFactors,
    proposed_fact_memory_ids: proposedFactMemoryIds,
    added_learning_tasks: addedLearningTasks,
    executor: res.executor,
  };
}

/**
 * Explicit user confirmation gate: promotes an unconfirmed debrief candidate memory into
 * a confirmed global Profile fact (only USER_ACTOR allowed — enforces 0 practice-answer pollution).
 */
export async function confirmCandidateFactMemory(
  store: CoreStore,
  memoryId: number,
  ctx: CoreContext,
): Promise<{ record: StoredRecord; change_id: number | null }> {
  if (ctx.actor !== USER_ACTOR) {
    throw new CoreError("只有用户本人能确认新事实写入长期档案。", "forbidden");
  }
  const existing = await store.get("memory", memoryId);
  if (!existing) throw new CoreError(`记忆 #${memoryId} 不存在`, "not_found");
  const blockedKinds = new Set(["preference", "practice", "hypothesis", "inference"]);
  if (
    blockedKinds.has(String(existing.kind ?? ""))
    || String(existing.source ?? "") === "mock_interview"
    || (Array.isArray(existing.tags) && existing.tags.some((t) => String(t).toLowerCase() === "practice"))
  ) {
    throw new CoreError("模拟面试练习回答、推断或偏好记录不能直接确认为职业事实。", "forbidden");
  }
  return saveRecord(store, {
    type: "memory",
    id: memoryId,
    data: {
      confirmed: true,
      job_id: null, // Promote to global Profile so subsequent jobs automatically reuse it!
    },
  }, ctx);
}
