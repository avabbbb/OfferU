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

export type ResumeProbeFamily =
  | "ratio_pct"
  | "scale_volume"
  | "latency_perf"
  | "revenue_biz"
  | "ownership_build"
  | "ownership_optimize"
  | "term";

export interface ResumeQuestion {
  /** 简历原句（逐字） */
  claim: string;
  kind: "number" | "ownership" | "term";
  /** 追问家族：只用来挑选差异化问法，不改变 kind 契约 */
  metric_family?: ResumeProbeFamily;
  question: string;
}

const CLAIM_NUMBER = /\d+(?:\.\d+)?\s*[+余多]?\s*(?:%|％|倍|万|千|亿|个百分点|人|名|家|个|次|篇|场|条|份|元|小时|天|ms|[kKwW]\b)/;
const CLAIM_OWNERSHIP = /主导|负责|牵头|独立|搭建|构建|从\s*0\s*到\s*1|带领|统筹/;
const CLAIM_TERM = /[A-Za-z][A-Za-z0-9+#.-]*(?:[- ][A-Za-z][A-Za-z0-9+#.-]*)*/g;
const COMMON_TERMS = new Set(["AI", "APP", "App", "PPT", "Word", "Excel", "PDF", "HR", "KPI", "CEO", "GPA", "CET", "B", "C"]);
const OWNERSHIP_BUILD = /搭建|构建|从\s*0\s*到\s*1|独立(?:开发|完成|设计|实现)|主导(?:搭建|构建|开发)|创建|研发/;

const PROBE_TEMPLATES: Record<ResumeProbeFamily, Array<(subject: string) => string>> = {
  ratio_pct: [
    (q) => `简历写「${q}」：这个比例/百分比的统计口径和分母是什么，样本从哪来，哪些部分是你本人做的？`,
    (q) => `简历写「${q}」：对比基线是多少、怎么算出来的，还有哪些因素可能影响了这个结果？`,
    (q) => `简历写「${q}」：原始数据保存在哪里，如果面试官现场要核对，你能展示哪张表或哪条记录？`,
    (q) => `简历写「${q}」：这个提升持续了多久，你如何确认它不是偶然波动？`,
    (q) => `简历写「${q}」：这个指标最终推动了什么改动，其中哪一步由你拍板？`,
  ],
  scale_volume: [
    (q) => `简历写「${q}」：这个规模数字怎么统计出来的，覆盖的时间段和去重口径是什么？`,
    (q) => `简历写「${q}」：面对这么大的量级，你具体负责哪一段流程，如何保证质量？`,
    (q) => `简历写「${q}」：数量之外，最终产出了什么可验证的结果，哪部分能归因到你？`,
    (q) => `简历写「${q}」：如果规模翻倍，你原来的做法会在哪里先撑不住？`,
    (q) => `简历写「${q}」：能举一个你亲自处理的典型样本，讲清输入、动作和产出吗？`,
  ],
  latency_perf: [
    (q) => `简历写「${q}」：这个耗时/性能数字是在什么环境和负载下测的，P50 与 P95 分别是多少？`,
    (q) => `简历写「${q}」：优化前基线是多少，你用了哪些手段，哪一步带来的收益最大？`,
    (q) => `简历写「${q}」：你如何排除机器差异或缓存预热对测量的影响？`,
    (q) => `简历写「${q}」：当时有没有做过回归对比，失败或回退的案例是什么？`,
    (q) => `简历写「${q}」：这个结果如何复现，能描述你实际用过的压测或监控方式吗？`,
  ],
  revenue_biz: [
    (q) => `简历写「${q}」：这个金额/营收数字的口径是什么，属于流水、毛利还是预算？`,
    (q) => `简历写「${q}」：从投入到产出的链路里，你具体负责哪一段，关键取舍是什么？`,
    (q) => `简历写「${q}」：这个结果和你的动作之间如何归因，有没有对照组或历史基线？`,
    (q) => `简历写「${q}」：项目周期多长，期间最大的风险是什么，你如何兜底？`,
    (q) => `简历写「${q}」：如果重做一次，你会改哪一步来进一步放大结果？`,
  ],
  ownership_build: [
    (q) => `简历写「${q}」：这件事从 0 到 1 时，方案是你独立定的还是沿用的，哪些决定由你拍板？`,
    (q) => `简历写「${q}」：搭建过程中团队还有谁参与分工，你亲自写了或做了哪一部分？`,
    (q) => `简历写「${q}」：上线前遇到的最大阻塞是什么，你怎么验证它做对了？`,
    (q) => `简历写「${q}」：这套东西现在还在用吗，后续由你维护了多久、迭代了什么？`,
    (q) => `简历写「${q}」：如果让你向非技术面试官解释它的核心价值，你会怎么讲？`,
  ],
  ownership_optimize: [
    (q) => `简历写「${q}」：你接手时的问题是什么，优化目标怎么定的，最后怎么衡量效果？`,
    (q) => `简历写「${q}」：你在其中具体负责哪一块，团队里谁配合、谁有不同意见？`,
    (q) => `简历写「${q}」：改动过程中做过哪些权衡，有没有踩坑或回滚？`,
    (q) => `简历写「${q}」：这项工作产生的变化如何沉淀下来，后续谁在复用？`,
    (q) => `简历写「${q}」：如果资源减半，你会优先保留哪一步，为什么？`,
  ],
  term: [
    (q) => `简历提到「${q}」：用你自己的话讲讲它是什么、你为什么用它、用的时候遇到过什么问题？`,
    (q) => `简历用到「${q}」：它和同类方案比有什么取舍，你选型时看中了哪一点？`,
    (q) => `简历写到「${q}」：能结合项目讲一次实际排障或调参经历吗？`,
    (q) => `简历里的「${q}」：如果换一个场景，你觉得它会在哪里失效？`,
    (q) => `简历提到「${q}」：你掌握到什么程度，能现场写下或画出关键流程吗？`,
  ],
};

function numberProbeFamily(line: string): "ratio_pct" | "scale_volume" | "latency_perf" | "revenue_biz" {
  if (/(?:\d+(?:\.\d+)?\s*[+余多]?\s*(?:%|％|个百分点))|占比|成功率|转化率|留存率|通过率|准确率|覆盖率/.test(line)) return "ratio_pct";
  if (/(?:\d+(?:\.\d+)?\s*[+余多]?\s*(?:ms|毫秒|秒|分钟|小时|天))|耗时|延迟|响应时间|吞吐|QPS|并发|时长|周期|压缩至/i.test(line)) return "latency_perf";
  if (/(?:\d+(?:\.\d+)?\s*[+余多]?\s*(?:万|千|亿|元|块))|营收|收入|GMV|成交|客单|成本|预算|ROI|DAU|MAU|日活|月活/i.test(line)) return "revenue_biz";
  return "scale_volume";
}

/**
 * 简历里最可能被面试官追问的说法：带数字的、写了「主导 / 负责」的、用了英文术语的，各配一道追问。
 * 纯规则、不调模型；教育 / 联系方式 / 日期这类行不挑。最多 limit 条，数字优先。
 * 不同数字类型（比例/规模/性能/营收）和职责类型（搭建/优化）使用不同追问模板，避免复读。
 */
export function resumeProbeQuestions(body: string, limit = 5): ResumeQuestion[] {
  const out: Array<{
    claim: string;
    kind: "number" | "ownership" | "term";
    metric_family: ResumeProbeFamily;
    subject: string;
    rank: number;
    order: number;
  }> = [];
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  lines.forEach((raw, order) => {
    const line = raw.replace(/^\s*(?:[-*•·]|\d+[.、)])\s*/, "").trim();
    if (!line || /^#/.test(raw.trim()) || line.length < 8 || line.length > 160) return;
    if (/@|\b1[3-9]\d{9}\b|电话|邮箱|GPA|绩点|排名|学历|本科|硕士|博士/.test(line)) return;
    const quoted = line.length > 60 ? `${line.slice(0, 60)}…` : line;
    if (CLAIM_NUMBER.test(line)) {
      const family = numberProbeFamily(line);
      out.push({ claim: line, kind: "number", metric_family: family, subject: quoted, rank: 0, order });
      return;
    }
    if (CLAIM_OWNERSHIP.test(line)) {
      const family: ResumeProbeFamily = OWNERSHIP_BUILD.test(line) ? "ownership_build" : "ownership_optimize";
      out.push({ claim: line, kind: "ownership", metric_family: family, subject: quoted, rank: 1, order });
      return;
    }
    const term = (line.match(CLAIM_TERM) ?? []).map((t) => t.trim()).find((t) => t.length >= 3 && !COMMON_TERMS.has(t));
    if (term) out.push({ claim: line, kind: "term", metric_family: "term", subject: term, rank: 2, order });
  });
  const picked = out
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, limit)
    .sort((a, b) => a.order - b.order);
  const usage: Partial<Record<ResumeProbeFamily, number>> = {};
  const usedTemplates = new Set<string>();
  return picked.map((item) => {
    const variants = PROBE_TEMPLATES[item.metric_family];
    let cursor = usage[item.metric_family] ?? 0;
    let question = "";
    for (let attempt = 0; attempt < variants.length + 5; attempt += 1) {
      const base = variants[(cursor + attempt) % variants.length](item.subject);
      const candidate = (cursor + attempt) < variants.length ? base : `${base}（追问角度 ${attempt + 1}）`;
      const templateKey = candidate.replace(/「[^」]*」/g, "「…」");
      if (!usedTemplates.has(templateKey)) {
        question = candidate;
        cursor += attempt + 1;
        usedTemplates.add(templateKey);
        break;
      }
    }
    if (!question) {
      question = `${variants[cursor % variants.length](item.subject)}（追问角度 ${cursor + 1}）`;
    }
    usage[item.metric_family] = cursor;
    return { claim: item.claim, kind: item.kind, metric_family: item.metric_family, question };
  });
}

/** 这个岗位会被看到的简历：投递时记下的那份，没有就岗位定制版，再没有就最新主简历。 */
function resumeForJob(job: StoredRecord, allDocs: StoredRecord[]): StoredRecord | null {
  const resumes = allDocs.filter((doc) => doc.kind === "resume").sort((a, b) => b.id - a.id);
  const applied = typeof job.applied_resume_id === "number" ? resumes.find((doc) => doc.id === job.applied_resume_id) : undefined;
  return applied ?? resumes.find((doc) => doc.job_id === job.id) ?? resumes.find((doc) => !doc.job_id) ?? null;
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

/** 学历 / 资格 / 到岗时间这类门槛行：不是面试考题，除非同一条还写了具体交付动作。 */
const ELIGIBILITY_LINE = /(?:本科|硕士|博士|大专|统招|985|211|学历|应届|毕业时间|实习时长|每周.*天|到岗|全职|任职资格|基本要求|加分项|英语四六级|CET-?[46])/i;
const CONCRETE_DELIVERY_VERB = /主导|牵头|搭建|构建|设计并|实现|上线|交付|产出|编写|维护|从\s*0\s*到\s*1/;
export function isEligibilityRequirementLine(line: string): boolean {
  return ELIGIBILITY_LINE.test(line) && !CONCRETE_DELIVERY_VERB.test(line);
}

/** 模糊 / 待核实的记忆不能进自我介绍要点，也不能给面试题当证据。 */
const VAGUE_MEMORY_MARKER = /(?:大约|大概|好像|可能|记不清|待核实|待本人核实|模糊|估算)/;
export function isSubstantiveFactMemory(memory: StoredRecord): boolean {
  return !VAGUE_MEMORY_MARKER.test(`${String(memory.title ?? "")}\n${String(memory.body ?? "")}`);
}

/** JD requirement lines: posting.hard_reqs / responsibilities when add_job split them, else numbered JD lines. */
function jdRequirements(job: StoredRecord): string[] {
  const posting = (job.posting && typeof job.posting === "object" ? job.posting : {}) as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value.map((x) => String(x ?? "").trim()).filter(Boolean) : []);
  const fromPosting = [...list(posting.hard_reqs), ...list(posting.responsibilities)]
    .filter((line) => !isEligibilityRequirementLine(line));
  if (fromPosting.length) return fromPosting;
  return String(job.jd ?? "").split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d{1,2}\s*[、.，,)）]/.test(line))
    .map((line) => line.replace(/^\d{1,2}\s*[、.，,)）]\s*/, "").replace(/[；;。]$/, ""))
    .filter((line) => Boolean(line) && !isEligibilityRequirementLine(line));
}

/** Latin words and CJK bigrams, for a cheap "is this memory about this JD" overlap. */
function grams(text: string): Set<string> {
  const t = text.toLowerCase();
  const out = new Set<string>();
  for (const m of t.matchAll(/[a-z][a-z0-9+#.-]{1,}/g)) out.add(m[0]);
  for (const run of t.match(/[\u4e00-\u9fff]+/g) ?? []) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  return out;
}

/** 求职对话里的通用大词：不承载“这道题问的是哪个领域”。 */
const CAREER_STOP_BIGRAMS = new Set([
  "结合", "你的", "经历", "谈谈", "负责", "项目", "优化", "提升", "效果", "用户", "产品", "设计", "工作", "团队",
  "能力", "经验", "相关", "进行", "通过", "以及", "什么", "如何", "怎么", "一个", "一次", "可以", "我们", "自己",
  "方面", "情况", "时候", "时间", "具体", "使用", "主要", "介绍", "描述", "说说", "讲讲", "一下", "这个", "那个",
]);
const EN_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "you", "your", "have", "has", "are", "was", "were", "will", "can",
  "from", "into", "about", "what", "how", "why", "when", "which", "their", "them", "they", "our", "not", "but", "use",
  "used", "using", "make", "made", "work", "project", "team", "ability", "experience", "design", "product", "user",
  "effect", "improve", "optimize", "good", "best", "more", "most", "some", "any", "all", "one", "two",
]);

/** 剥掉「结合你的经历谈谈：」和通用职业大词后，剩余能标识题目领域的词。 */
function domainTokens(text: string): Set<string> {
  const t = text.replace(/结合你的经历谈谈[：:]\s*/g, " ").toLowerCase();
  const out = new Set<string>();
  for (const m of t.matchAll(/[a-z][a-z0-9+#.-]{1,}/g)) {
    const word = m[0].replace(/[.-]+$/g, "");
    if (word.length >= 2 && !EN_STOP_WORDS.has(word)) out.add(word);
  }
  for (const run of t.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!CAREER_STOP_BIGRAMS.has(bigram)) out.add(bigram);
    }
  }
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
      const questionTokens = domainTokens(question);
      const ranked = facts
        .filter((m) => m.kind !== "education" && !ids.includes(m.id))
        .map((m) => {
          const factGrams = grams(`${String(m.title ?? "")}\n${String(m.body ?? "")}`);
          let hits = 0;
          for (const token of questionTokens) if (factGrams.has(token)) hits += 1;
          return { id: m.id, hits };
        })
        .filter((x) => x.hits >= 2 && x.hits / Math.max(1, questionTokens.size) >= 0.15)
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
  const substantiveFacts = confirmedFacts.filter((m) => isSubstantiveFactMemory(m));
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
  const selfIntroPoints = [...substantiveFacts]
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
  const likelyDetail = questionEvidence(likelyQuestions, fromReport.length ? "evaluation" : "jd", job, requirements, substantiveFacts, grounded);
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
  // Deduplicate against ALL existing memories (confirmed + pending) and within this batch.
  const proposedFactMemoryIds: number[] = [];
  const existingMemories = await store.all("memory");
  for (const draft of (parsed.candidate_fact_drafts ?? [])) {
    if (proposedFactMemoryIds.length >= 3) break;
    const title = String(draft.title ?? "").trim();
    const body = String(draft.body ?? "").trim();
    if (!title || !body) continue;
    if (isDuplicateCandidateDraft(existingMemories, title, body)) continue;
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
    existingMemories.push(saved.record);
  }

  // Optionally append prioritized learning tasks to active Career Goal (capped at 2 per debrief to respect user energy)
  const addedLearningTasks: string[] = [];
  if (options.syncToGoal !== false && skillGaps.length > 0) {
    const activeGoal = await getActiveCareerGoal(store);
    if (activeGoal) {
      const existingTitles = new Set(activeGoal.spec.learning_tasks.map((t) => normalizeTaskText(t.title)));
      const existingSkillGaps = new Set(activeGoal.spec.learning_tasks.map((t) => normalizeTaskText(String(t.skill_gap ?? ""))).filter(Boolean));
      const newTasks = [...activeGoal.spec.learning_tasks];
      for (const gap of skillGaps.slice(0, 2)) {
        const fullTitle = `${gap.skill}：${gap.learning_action || "补充 1 个可复现案例"}`;
        const taskTitle = trimTaskAtSentence(fullTitle, 120);
        const normalizedTitle = normalizeTaskText(taskTitle);
        const normalizedGap = normalizeTaskText(gap.skill);
        const prefixDup = Boolean(normalizedGap) && [...existingTitles].some((title) => title.startsWith(normalizedGap));
        if (existingTitles.has(normalizedTitle) || (normalizedGap && existingSkillGaps.has(normalizedGap)) || prefixDup) continue;
        newTasks.push({
          id: `lt-rev-${review.id}-${newTasks.length + 1}`,
          title: taskTitle,
          skill_gap: gap.skill,
          evidence_note: `源自面试复盘 #${review.id}（${gap.severity}）`,
          status: "todo",
        });
        addedLearningTasks.push(taskTitle);
        existingTitles.add(normalizedTitle);
        if (normalizedGap) existingSkillGaps.add(normalizedGap);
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

const DEBRIEF_CONFIRM_SUFFIX = /\s*（源自面试复盘 #\d+，待本人核实确认）\s*/g;

export function stripDebriefConfirmSuffix(body: string): string {
  return body.replace(DEBRIEF_CONFIRM_SUFFIX, "").trim();
}

function normalizeTaskText(text: string): string {
  return String(text ?? "").replace(/\s+/g, "").replace(/[，。；：、,.!?！？：;（）()【】\[\]「」《》"'“”‘’]/g, "").toLowerCase();
}

/** 学习任务按句子边界截断，绝不把半句（如 "...；用一"）写进目标。 */
export function trimTaskAtSentence(text: string, maxLen = 120): string {
  const clean = String(text ?? "").replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const window = clean.slice(0, maxLen);
  const boundaries = ["。", "！", "？", "；", ". ", "; ", "\n"];
  let cut = -1;
  for (const mark of boundaries) {
    const index = window.lastIndexOf(mark);
    if (index > cut) cut = index + mark.length;
  }
  if (cut >= Math.floor(maxLen * 0.35)) return clean.slice(0, cut).trim();
  const clause = Math.max(window.lastIndexOf("，"), window.lastIndexOf(", "), window.lastIndexOf("、"));
  if (clause >= Math.floor(maxLen * 0.4)) return `${clean.slice(0, clause).trim()}…`;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trim()}…`;
}

function candidateDraftTokens(text: string): Set<string> {
  const t = String(text ?? "").toLowerCase().replace(/\s+/g, "");
  const out = new Set<string>();
  for (const run of t.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) out.add(run.slice(i, i + 2));
  }
  for (const m of t.matchAll(/[a-z][a-z0-9+#.-]{1,}/g)) out.add(m[0].replace(/[.-]+$/g, ""));
  return out;
}

function draftContainment(a: string, b: string): number {
  const ga = candidateDraftTokens(a);
  const gb = candidateDraftTokens(b);
  if (!ga.size || !gb.size) return 0;
  const [small, large] = ga.size <= gb.size ? [ga, gb] : [gb, ga];
  let hit = 0;
  for (const token of small) if (large.has(token)) hit += 1;
  return hit / small.size;
}

function isDuplicateCandidateDraft(memories: readonly StoredRecord[], title: string, body: string): boolean {
  const normalizedTitle = normalizeTaskText(title);
  const draftText = `${title}\n${body}`;
  for (const memory of memories) {
    const memoryTitle = String(memory.title ?? "");
    if (normalizedTitle && normalizeTaskText(memoryTitle) === normalizedTitle) return true;
    if (draftContainment(draftText, `${memoryTitle}\n${String(memory.body ?? "")}`) >= 0.65) return true;
  }
  return false;
}

/**
 * Explicit user confirmation gate: marks an unconfirmed debrief candidate memory as a
 * confirmed fact (only USER_ACTOR allowed — enforces 0 practice-answer pollution), keeping
 * its existing job scope; the debrief audit suffix is stripped so confirmed facts read cleanly.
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
  const currentBody = String(existing.body ?? "");
  const cleanedBody = stripDebriefConfirmSuffix(currentBody);
  return saveRecord(store, {
    type: "memory",
    id: memoryId,
    data: {
      confirmed: true,
      ...(cleanedBody !== currentBody ? { body: cleanedBody } : {}),
    },
  }, ctx);
}
