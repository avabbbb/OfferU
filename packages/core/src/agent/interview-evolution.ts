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
import { isOriginalMasterResume } from "../resume/master";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import { extractJsonPayload, wrapUntrustedExternalContent, type ReasoningEngine } from "./autonomy";
import { getActiveCareerGoal, upsertCareerGoal } from "./goals";
import { isConfirmedFactMemory, type RoleIntelligenceSpec } from "./role-intelligence";
import { jobTarget, resolveStepSkills, SKILL_SYSTEM_RULE, skillPromptBlock, skillUsage, type SkillOverride, type SkillUsage } from "./user-skills";

export interface InterviewPrepPlan {
  job_id: number;
  job_label: string;
  reused_role_intelligence_doc_id: number | null;
  confirmed_evidence_ids: number[];
  past_review_ids: number[];
  focus_areas: Array<{ area: string; source: "jd" | "common_ground" | "role_delta" | "evidence_gap" | "past_review"; prompt: string }>;
  self_intro_points: string[];
  /** Questions this job is likely to ask: the evaluation report's 「面试准备」 section, else one per JD requirement. */
  likely_questions: string[];
  /**
   * likely_questions 逐题带证据（演示闭环 M2）：evidence_jd 是这道题对应的 JD 原文片段（找不到为 null），
   * memory_ids 是能用来回答它的已确认经历 id（带证据定制简历时映射到同一要求的经历优先）。
   */
  likely_questions_detail: InterviewQuestionDetail[];
  candidate_questions: string[];
  /**
   * 简历深挖题（面试可辩护性）：从这个岗位会被看到的那份简历里挑数字、「主导 / 负责」、专业术语这类最容易被追问的说法，
   * 每条配一道追问。简历：投递时记下的 applied_resume_id，没有就这个岗位的定制版，再没有就最新主简历；都没有为 []。
   */
  resume_questions: ResumeQuestion[];
  resume_doc_id: number | null;
  evaluation_doc_id: number | null;
  /** 挂到「面试准备」的定制技能（按公司 / 岗位选中）；没有就是 []。 */
  skills_used: SkillUsage[];
  /**
   * 这一步不调模型，技能交给接着写面试准备的模型（内置 Agent / 外部 Agent）：带边界的写法指导，
   * 只管侧重点和结构，不是事实来源。没选中技能时没有这个字段。
   */
  skill_guidance?: string;
  /** The plan is read-only: what the caller does with it. */
  next: string;
  generated_at: string;
}

export interface InterviewQuestionDetail {
  question: string;
  /** 题目从哪来：evaluation＝评估报告「面试准备」；jd＝按 JD 要求逐条出 */
  source: "evaluation" | "jd";
  /** 对应的 JD 原文片段（逐字取自 job.jd；JD 里找不到时取拆出来的要求），没有对应要求为 null */
  evidence_jd: string | null;
  /** 可以拿来回答这道题的已确认经历 id */
  memory_ids: number[];
  /** 这些经历的标题，方便界面直接显示 */
  memory_titles: string[];
}

export interface ResumeQuestion {
  /** 简历原句（逐字） */
  claim: string;
  kind: "number" | "ownership" | "term";
  question: string;
}

const CLAIM_NUMBER = /\d+(?:\.\d+)?\s*[+余多]?\s*(?:%|％|倍|万|千|亿|个百分点|人|名|家|个|次|篇|场|条|份|元|小时|天|ms|[kKwW]\b)/;
const CLAIM_OWNERSHIP = /主导|负责|牵头|独立|搭建|构建|从\s*0\s*到\s*1|带领|统筹/;
const CLAIM_TERM = /[A-Za-z][A-Za-z0-9+#.-]*(?:[- ][A-Za-z][A-Za-z0-9+#.-]*)*/g;
const COMMON_TERMS = new Set(["AI", "APP", "App", "PPT", "Word", "Excel", "PDF", "HR", "KPI", "CEO", "GPA", "CET", "B", "C"]);

/**
 * 简历里最可能被面试官追问的说法：带数字的、写了「主导 / 负责」的、用了英文术语的，各配一道追问。
 * 纯规则、不调模型；教育 / 联系方式 / 日期这类行不挑。最多 limit 条，数字优先。
 */
export function resumeProbeQuestions(body: string, limit = 5): ResumeQuestion[] {
  const out: Array<ResumeQuestion & { rank: number; order: number }> = [];
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  lines.forEach((raw, order) => {
    const line = raw.replace(/^\s*(?:[-*•·]|\d+[.、)])\s*/, "").trim();
    if (!line || /^#/.test(raw.trim()) || line.length < 8 || line.length > 160) return;
    if (/@|\b1[3-9]\d{9}\b|电话|邮箱|GPA|绩点|排名|学历|本科|硕士|博士/.test(line)) return;
    const quoted = line.length > 60 ? `${line.slice(0, 60)}…` : line;
    if (CLAIM_NUMBER.test(line)) {
      out.push({ claim: line, kind: "number", rank: 0, order, question: `简历写「${quoted}」：这个数字怎么来的——统计口径、时间段、对比基准各是什么，你本人贡献了哪部分？` });
      return;
    }
    if (CLAIM_OWNERSHIP.test(line)) {
      out.push({ claim: line, kind: "ownership", rank: 1, order, question: `简历写「${quoted}」：你本人具体负责哪一块，团队里还有谁，关键决定是谁拍板的？` });
      return;
    }
    const term = (line.match(CLAIM_TERM) ?? []).map((t) => t.trim()).find((t) => t.length >= 3 && !COMMON_TERMS.has(t));
    if (term) out.push({ claim: line, kind: "term", rank: 2, order, question: `简历提到「${term}」：用你自己的话讲讲它是什么、你为什么用它、用的时候遇到过什么问题？` });
  });
  return out
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, limit)
    .sort((a, b) => a.order - b.order)
    .map(({ claim, kind, question }) => ({ claim, kind, question }));
}

/** 这个岗位会被看到的简历：投递时记下的那份，没有就岗位定制版，再没有就最新主简历。 */
function resumeForJob(job: StoredRecord, allDocs: StoredRecord[]): StoredRecord | null {
  const resumes = allDocs.filter((doc) => doc.kind === "resume").sort((a, b) => b.id - a.id);
  const applied = typeof job.applied_resume_id === "number" ? resumes.find((doc) => doc.id === job.applied_resume_id) : undefined;
  return applied ?? resumes.find((doc) => doc.job_id === job.id) ?? resumes.find((doc) => isOriginalMasterResume(doc)) ?? null;
}

/** Bullet lines of one `## 标题` section of a Markdown report, tags like [inference S2] stripped. */
function reportSection(body: string, title: string): string[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^##\s/.test(line) && line.includes(title));
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    const m = /^\s*[-*]\s+(.+)$/.exec(line);
    if (m) out.push(m[1].replace(/\s*\[(?:official|community|inference|gap)[^\]]*\]\s*$/i, "").trim());
  }
  return out.filter(Boolean);
}

/** JD requirement lines: posting.hard_reqs / responsibilities when add_job split them, else numbered JD lines. */
function jdRequirements(job: StoredRecord): string[] {
  const posting = (job.posting && typeof job.posting === "object" ? job.posting : {}) as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value.map((x) => String(x ?? "").trim()).filter(Boolean) : []);
  const fromPosting = [...list(posting.hard_reqs), ...list(posting.responsibilities)];
  if (fromPosting.length) return fromPosting;
  return String(job.jd ?? "").split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d{1,2}\s*[、.，,)）]/.test(line))
    .map((line) => line.replace(/^\d{1,2}\s*[、.，,)）]\s*/, "").replace(/[；;。]$/, ""));
}

/** Latin words and CJK bigrams, for a cheap "is this memory about this JD" overlap. */
function grams(text: string): Set<string> {
  const t = text.toLowerCase();
  const out = new Set<string>();
  for (const m of t.matchAll(/[a-z][a-z0-9+#.-]{1,}/g)) out.add(m[0]);
  for (const run of t.match(/[\u4e00-\u9fff]+/g) ?? []) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  return out;
}

/** a 的双字组 / 英文词里有多少比例出现在 b 里（0–1）。 */
function overlap(a: string, b: Set<string>): number {
  const g = grams(a);
  if (!g.size) return 0;
  let hit = 0;
  for (const w of g) if (b.has(w)) hit += 1;
  return hit / g.size;
}

/** JD 原文的逐行片段（去掉编号和行尾标点），给面试题找出处用。 */
function jdLines(job: StoredRecord): string[] {
  return String(job.jd ?? "").replace(/\r\n/g, "\n").split("\n")
    .map((line) => line.trim().replace(/^\d{1,2}\s*[、.，,)）]\s*/, "").replace(/[；;。]$/, "").trim())
    .filter((line) => [...line].length >= 4 && !/^【.*】$/.test(line) && !/^(岗位职责|任职要求|职位描述|职位要求)[：:]?$/.test(line));
}

/**
 * 每道题配证据：JD 原文里和题目重合最多的一行（≥2 个共同词组）作 evidence_jd；
 * 回答它的经历：带证据定制简历里映射到同一要求的经历优先，其次是和题目 / 要求字面重合的已确认经历（最多 2 条）。
 */
function questionEvidence(
  questions: string[],
  source: InterviewQuestionDetail["source"],
  job: StoredRecord,
  requirements: string[],
  facts: StoredRecord[],
  grounded: Array<{ requirement: string; memory_ids: number[] }>,
): InterviewQuestionDetail[] {
  const lines = jdLines(job);
  const candidates = [...lines, ...requirements.filter((req) => !lines.some((line) => line.includes(req)))];
  const factIds = new Set(facts.map((m) => m.id));
  const titleOf = new Map(facts.map((m) => [m.id, String(m.title ?? `记忆 #${m.id}`)]));
  return questions.map((question) => {
    const qGrams = grams(question);
    let best: string | null = null;
    let bestHits = 0;
    for (const line of candidates) {
      let hits = 0;
      for (const w of grams(line)) if (qGrams.has(w)) hits += 1;
      if (hits > bestHits) { bestHits = hits; best = line; }
    }
    const evidenceJd = bestHits >= 2 ? best : null;
    const ids: number[] = [];
    if (evidenceJd) {
      const target = grams(evidenceJd);
      for (const row of grounded) {
        if (overlap(row.requirement, target) < 0.4 && overlap(evidenceJd, grams(row.requirement)) < 0.4) continue;
        for (const id of row.memory_ids) if (factIds.has(id) && !ids.includes(id)) ids.push(id);
      }
    }
    if (ids.length < 2) {
      const about = grams([question, evidenceJd].filter(Boolean).join("\n"));
      const ranked = facts
        .filter((m) => m.kind !== "education" && !ids.includes(m.id))
        .map((m) => {
          let hits = 0;
          for (const w of grams(`${String(m.title ?? "")}\n${String(m.body ?? "")}`)) if (about.has(w)) hits += 1;
          return { id: m.id, hits };
        })
        .filter((x) => x.hits >= 3)
        .sort((a, b) => b.hits - a.hits || b.id - a.id);
      for (const x of ranked) {
        if (ids.length >= 2) break;
        ids.push(x.id);
      }
    }
    return { question, source, evidence_jd: evidenceJd, memory_ids: ids, memory_titles: ids.map((id) => titleOf.get(id) ?? `记忆 #${id}`) };
  });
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

export async function buildInterviewPrepPlan(store: CoreStore, jobId: number, options: { skills?: SkillOverride } = {}): Promise<InterviewPrepPlan> {
  const job = await store.get("job", jobId);
  if (!job) throw new CoreError(`岗位 #${jobId} 不存在`, "not_found");
  const skills = await resolveStepSkills(store, "prepare_interview", jobTarget(job), options.skills ?? null);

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
  // The target job's own requirements come first (cold BYOA run 2026-12-05: the plan ignored the JD and the evaluation).
  const requirements = jdRequirements(job);
  for (const req of requirements.slice(0, 4)) {
    focusAreas.push({
      area: req.length > 60 ? `${req.slice(0, 60)}…` : req,
      source: "jd",
      prompt: `JD 原文要求「${req}」：准备 1 个真实经历（背景-动作-可核查结果）；档案里没有就照实说边界和打算怎么补。`,
    });
  }
  const evaluationDoc = [...jobDocs].sort((a, b) => b.id - a.id).find((d) => d.kind === "evaluation") ?? null;
  const evaluationBody = String(evaluationDoc?.body ?? "");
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

  // Intro points: the confirmed facts closest to this JD (experience / project before skill lists), not the newest four.
  const jobGrams = grams([job.title, job.jd, ...requirements].filter(Boolean).map(String).join("\n"));
  const kindWeight: Record<string, number> = { experience: 3, project: 2, education: 0.5, award: 1, skill: 0 };
  const relevance = (m: StoredRecord) => {
    const g = grams(`${String(m.title ?? "")}\n${String(m.body ?? "")}`);
    let hit = 0;
    for (const w of g) if (jobGrams.has(w)) hit += 1;
    return hit + (kindWeight[String(m.kind ?? "")] ?? 0);
  };
  const selfIntroPoints = [...confirmedFacts]
    .sort((a, b) => relevance(b) - relevance(a) || b.id - a.id)
    .slice(0, 4)
    .map((m) => `[memory #${m.id}] ${String(m.title ?? "")}：${trimSentence(String(m.body ?? ""), 140)}`);

  const fromReport = reportSection(evaluationBody, "面试准备");
  const likelyQuestions = fromReport.length
    ? fromReport.slice(0, 8)
    : requirements.slice(0, 6).map((req) => `结合你的经历谈谈：${req}`);

  // 带证据定制简历（tailor_resume_grounded）存下的「要求 → 经历」映射，给面试题找经历时优先用。
  const groundedDoc = [...jobDocs].sort((a, b) => b.id - a.id).find((d) => d.kind === "resume" && Array.isArray(d.grounded_evidence));
  const grounded = ((groundedDoc?.grounded_evidence ?? []) as Array<Record<string, unknown>>)
    .filter((row) => typeof row.requirement === "string" && Array.isArray(row.memory_ids))
    .map((row) => ({ requirement: String(row.requirement), memory_ids: (row.memory_ids as unknown[]).filter((id): id is number => typeof id === "number") }));
  const likelyDetail = questionEvidence(likelyQuestions, fromReport.length ? "evaluation" : "jd", job, requirements, confirmedFacts, grounded);
  // JD 逐条出的题，题目本身就是从那条要求来的：证据就是那条要求。
  if (!fromReport.length) likelyDetail.forEach((item, index) => { item.evidence_jd = item.evidence_jd ?? requirements[index] ?? null; });

  const resumeDoc = resumeForJob(job, allDocs);
  const resumeQuestions = resumeDoc ? resumeProbeQuestions(String(resumeDoc.body ?? "")) : [];

  const askBack = reportSection(evaluationBody, "反问");
  const candidateQuestions = askBack.length ? askBack.slice(0, 5) : [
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
    likely_questions: likelyQuestions,
    likely_questions_detail: likelyDetail,
    candidate_questions: candidateQuestions,
    resume_questions: resumeQuestions,
    resume_doc_id: resumeDoc?.id ?? null,
    evaluation_doc_id: evaluationDoc?.id ?? null,
    skills_used: skillUsage(skills),
    ...(skills.length ? { skill_guidance: `${SKILL_SYSTEM_RULE}\n${skillPromptBlock(skills, "prepare_interview").trim()}` } : {}),
    next: "这是只读方案，库里什么都没写：按它整理成面试题文档后 save(type=doc, data={kind:\"note\", job_id, title:\"面试准备 · …\", body})；只用已确认的经历，缺的标【待补：…】。"
      + (resumeQuestions.length ? " resume_questions 是从这份简历里挑的、最容易被追问的说法：一次一道让用户讲；讲不清的按 interview-practice 的简历深挖分五种处理，改简历要用户点头。" : "")
      + (ri ? "" : " 还没有岗位情报：需要同级对标时先跑 run_role_intelligence。")
      + (evaluationDoc ? "" : " 还没有评估报告：先 evaluate_jobs，题目会更贴这个岗位。")
      + (skills.length ? ` 整理时按 skill_guidance 里用户挂的技能（${skills.map(({ skill }) => `${skill.name} v${skill.version}`).join("、")}）安排侧重点，并在文档末尾注明用了哪个技能；事实仍只用已确认经历。` : ""),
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
