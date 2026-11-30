// Generative / Dynamic Data-Bound Business Panels (Hark+):
// Agent generates a declarative PanelSpec (stored as undoable doc(kind="panel"))
// that executes live queries over CoreStore records and automatically updates
// whenever jobs, interview reviews, evaluations, memories, or career goals change.
// Zero unsafe eval; zero hardcoded fake numbers.

import { DOC_KIND, JOB_ORDER, JOB_STATUS, MEMORY_KIND, label } from "../labels";
import { saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type DocKind, type JobStatus, type MemoryKind, type RecordType, type StoredRecord } from "../types";
import { extractJsonPayload, type ReasoningEngine } from "./autonomy";
import { getActiveCareerGoal } from "./goals";

export type DynamicPanelKind =
  | "competency_gap"
  | "pipeline_funnel"
  | "interview_weakness"
  | "resume_impact"
  | "learning_tracker"
  | "record_table";

export interface CompetencyDimensionSpec {
  name: string;
  keywords: string[];
  target_weight?: number;
}

export interface DynamicPanelFilter {
  tag?: string;
  company?: string;
  status?: string;
  job_id?: number | null;
  record_type?: RecordType;
  doc_kind?: DocKind;
  min_score?: number;
  limit?: number;
}

export interface DynamicPanelSpec {
  version: 1;
  kind: DynamicPanelKind;
  subtitle?: string;
  /** Natural-language request that generated this panel (for traceability). */
  prompt_origin?: string;
  /** Tag filter tabs the user can click interactively (e.g. ["全部岗位", "Agent", "云服务"]). */
  filter_tags?: string[];
  filter?: DynamicPanelFilter;
  /** Custom dimensions for competency_gap (auto-inferred from goal & JDs if omitted). */
  dimensions?: CompetencyDimensionSpec[];
  /** Columns to project for record_table. */
  columns?: string[];
  pinned?: boolean;
  auto_refresh: boolean;
}

export interface CompetencyGapRow {
  dimension: string;
  evidence_score: number;
  demand_score: number;
  gap: number;
  evidence_ids: number[];
  job_ids: number[];
  review_mentions: number;
}

export interface FunnelStepRow {
  status: JobStatus;
  label: string;
  count: number;
  ratio: number;
}

export interface WeaknessRow {
  topic: string;
  mentions: number;
  evidence_docs: Array<{ id: number; title: string; job_id: number | null }>;
  sample_reflection: string;
}

export interface ResumeImpactRow {
  doc_id: number;
  title: string;
  job_id: number | null;
  job_label: string;
  job_status: string;
  score: number | null;
  updated_at: string;
}

export interface LearningChecklistRow {
  id: string;
  source: "goal_milestone" | "goal_learning" | "event";
  goal_id?: number;
  event_id?: number;
  title: string;
  detail: string;
  status: "todo" | "in_progress" | "done";
}

export interface EvaluatedDynamicPanel {
  id: number;
  title: string;
  subtitle: string;
  spec: DynamicPanelSpec;
  computed_at: string;
  active_tag: string;
  available_tags: string[];
  headline_insight: string;
  source_counts: { jobs: number; memories: number; reviews: number; evaluations: number; docs: number };
  data:
    | { kind: "competency_gap"; rows: CompetencyGapRow[] }
    | { kind: "pipeline_funnel"; total_jobs: number; steps: FunnelStepRow[]; rejected: number; closed: number }
    | { kind: "interview_weakness"; total_reviews: number; rows: WeaknessRow[] }
    | { kind: "resume_impact"; rows: ResumeImpactRow[]; interview_rate: number }
    | { kind: "learning_tracker"; goal_title: string; done_count: number; total_count: number; items: LearningChecklistRow[] }
    | { kind: "record_table"; columns: string[]; rows: Array<Record<string, unknown>>; total: number };
}

const VALID_PANEL_KINDS = new Set<DynamicPanelKind>([
  "competency_gap",
  "pipeline_funnel",
  "interview_weakness",
  "resume_impact",
  "learning_tracker",
  "record_table",
]);

const DEFAULT_DIMENSIONS: CompetencyDimensionSpec[] = [
  { name: "Agent 架构与编排", keywords: ["agent", "runtime", "harness", "编排", "调度", "workflow", "多智能体", "mcp", "tool"] },
  { name: "Eval 与评测数据集", keywords: ["eval", "评测", "评估", "benchmark", "数据集", "回归", "指标", "a/b", "基线"] },
  { name: "产品定义与工作流设计", keywords: ["产品", "需求", "工作流", "体验", "转化", "用户", "prd", "落地"] },
  { name: "工程交付与系统稳定性", keywords: ["工程", "架构", "后端", "前端", "typescript", "python", "sqlite", "并发", "恢复", "交付"] },
  { name: "业务理解与沟通协作", keywords: ["沟通", "协作", "推动", "跨团队", "客户", "商业", "fde", "汇报"] },
];

export function normalizePanelSpec(raw: unknown): DynamicPanelSpec {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const kindRaw = String(obj.kind ?? "competency_gap").trim().toLowerCase() as DynamicPanelKind;
  if (!VALID_PANEL_KINDS.has(kindRaw)) {
    throw new CoreError(`不支持的面板类型 ${kindRaw}，可用：${[...VALID_PANEL_KINDS].join(", ")}`, "invalid");
  }
  const filterRaw = obj.filter && typeof obj.filter === "object" && !Array.isArray(obj.filter)
    ? obj.filter as Record<string, unknown>
    : {};
  const filter: DynamicPanelFilter = {
    ...(typeof filterRaw.tag === "string" && filterRaw.tag.trim() ? { tag: filterRaw.tag.trim().slice(0, 40) } : {}),
    ...(typeof filterRaw.company === "string" && filterRaw.company.trim() ? { company: filterRaw.company.trim().slice(0, 60) } : {}),
    ...(typeof filterRaw.status === "string" && filterRaw.status.trim() ? { status: filterRaw.status.trim().slice(0, 30) } : {}),
    ...(typeof filterRaw.job_id === "number" && Number.isInteger(filterRaw.job_id) ? { job_id: filterRaw.job_id } : {}),
    ...(typeof filterRaw.record_type === "string" && ["profile", "memory", "job", "event", "doc"].includes(filterRaw.record_type)
      ? { record_type: filterRaw.record_type as RecordType }
      : {}),
    ...(typeof filterRaw.doc_kind === "string" && filterRaw.doc_kind in DOC_KIND
      ? { doc_kind: filterRaw.doc_kind as DocKind }
      : {}),
    ...(typeof filterRaw.min_score === "number" && Number.isFinite(filterRaw.min_score) ? { min_score: filterRaw.min_score } : {}),
    ...(typeof filterRaw.limit === "number" && Number.isFinite(filterRaw.limit) ? { limit: Math.max(1, Math.min(50, Math.trunc(filterRaw.limit))) } : {}),
  };

  const dimensions: CompetencyDimensionSpec[] | undefined = Array.isArray(obj.dimensions)
    ? obj.dimensions
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        name: String(item.name ?? "").trim().slice(0, 40),
        keywords: Array.isArray(item.keywords)
          ? item.keywords.map((k) => String(k ?? "").trim().toLowerCase()).filter(Boolean).slice(0, 16)
          : [],
        ...(typeof item.target_weight === "number" && Number.isFinite(item.target_weight) ? { target_weight: item.target_weight } : {}),
      }))
      .filter((item) => item.name.length > 0 && item.keywords.length > 0)
      .slice(0, 10)
    : undefined;

  const filterTags = Array.isArray(obj.filter_tags)
    ? [...new Set(obj.filter_tags.map((t) => String(t ?? "").trim()).filter(Boolean))].slice(0, 8)
    : undefined;

  const columns = Array.isArray(obj.columns)
    ? obj.columns.map((c) => String(c ?? "").trim()).filter(Boolean).slice(0, 8)
    : undefined;

  return {
    version: 1,
    kind: kindRaw,
    ...(typeof obj.subtitle === "string" && obj.subtitle.trim() ? { subtitle: obj.subtitle.trim().slice(0, 160) } : {}),
    ...(typeof obj.prompt_origin === "string" && obj.prompt_origin.trim() ? { prompt_origin: obj.prompt_origin.trim().slice(0, 400) } : {}),
    ...(filterTags?.length ? { filter_tags: filterTags } : {}),
    ...(Object.keys(filter).length ? { filter } : {}),
    ...(dimensions?.length ? { dimensions } : {}),
    ...(columns?.length ? { columns } : {}),
    pinned: obj.pinned !== false,
    auto_refresh: obj.auto_refresh !== false,
  };
}

function lowerText(...parts: unknown[]): string {
  return parts
    .map((part) => (typeof part === "string" ? part : part ? JSON.stringify(part) : ""))
    .join(" ")
    .toLowerCase();
}

function matchCount(text: string, keywords: readonly string[]): number {
  let hits = 0;
  for (const kw of keywords) {
    if (kw && text.includes(kw.toLowerCase())) hits += 1;
  }
  return hits;
}

function filterJobs(jobs: readonly StoredRecord[], filter: DynamicPanelFilter | undefined, activeTag: string): StoredRecord[] {
  return jobs.filter((job) => {
    const tags = Array.isArray(job.tags) ? job.tags.map(String) : [];
    const tagNeed = activeTag || filter?.tag || "";
    if (tagNeed && !tags.includes(tagNeed) && !lowerText(job.company, job.title, job.jd).includes(tagNeed.toLowerCase())) {
      return false;
    }
    if (filter?.company && !lowerText(job.company).includes(filter.company.toLowerCase())) return false;
    if (filter?.status && String(job.status) !== filter.status) return false;
    if (typeof filter?.job_id === "number" && job.id !== filter.job_id) return false;
    if (typeof filter?.min_score === "number" && (typeof job.score !== "number" || job.score < filter.min_score)) return false;
    return true;
  });
}

function extractWeaknessTopics(reviews: readonly StoredRecord[], evaluations: readonly StoredRecord[]): WeaknessRow[] {
  const buckets = new Map<string, { mentions: number; docs: Map<number, { id: number; title: string; job_id: number | null }>; reflection: string }>();
  const topicMatchers: Array<{ topic: string; pattern: RegExp }> = [
    { topic: "Eval 与评测数据集", pattern: /eval|评测|评估|数据集|benchmark|回归|baseline|基线/i },
    { topic: "量化结果与真实数据", pattern: /真实用户|量化|数字|指标|转化|收益|数据支撑|缺少数据/i },
    { topic: "系统架构与稳定性", pattern: /架构|并发|稳定性|恢复|状态机|延迟|性能|扩展性/i },
    { topic: "业务理解与产品取舍", pattern: /业务|商业化|产品|场景|取舍|优先级|用户价值/i },
    { topic: "项目深挖与本人贡献", pattern: /本人贡献|主导|细节|深挖|追问|讲不清|含糊/i },
    { topic: "Agent 工具与编排设计", pattern: /工具|tool|编排|harness|runtime|memory|记忆|上下文/i },
  ];

  const scan = (doc: StoredRecord, text: string, reflectionHint: string) => {
    let matched = false;
    for (const matcher of topicMatchers) {
      if (matcher.pattern.test(text)) {
        matched = true;
        const entry = buckets.get(matcher.topic) ?? { mentions: 0, docs: new Map(), reflection: "" };
        entry.mentions += 1;
        entry.docs.set(doc.id, { id: doc.id, title: label(doc), job_id: doc.job_id });
        if (!entry.reflection && reflectionHint) entry.reflection = reflectionHint.slice(0, 140);
        buckets.set(matcher.topic, entry);
      }
    }
    if (!matched && reflectionHint) {
      const key = "其他待复盘项";
      const entry = buckets.get(key) ?? { mentions: 0, docs: new Map(), reflection: "" };
      entry.mentions += 1;
      entry.docs.set(doc.id, { id: doc.id, title: label(doc), job_id: doc.job_id });
      if (!entry.reflection) entry.reflection = reflectionHint.slice(0, 140);
      buckets.set(key, entry);
    }
  };

  for (const rev of reviews) {
    const questions = Array.isArray(rev.questions) ? rev.questions as Array<Record<string, string>> : [];
    const reflections = questions.map((q) => q.reflection || "").filter(Boolean);
    const fullText = `${String(rev.title ?? "")}\n${String(rev.body ?? "")}\n${questions.map((q) => `${q.question || ""} ${q.reflection || ""} ${q.reaction || ""}`).join("\n")}`;
    scan(rev, fullText, reflections[0] || String(rev.body ?? "").trim());
  }

  for (const ev of evaluations) {
    const body = String(ev.body ?? "");
    if (/差距|不足|缺口|弱项|风险/.test(body)) {
      scan(ev, body, body.split("\n").find((line) => /差距|不足|缺口|弱项/.test(line)) ?? "");
    }
  }

  return [...buckets.entries()]
    .map(([topic, info]) => ({
      topic,
      mentions: info.mentions,
      evidence_docs: [...info.docs.values()],
      sample_reflection: info.reflection,
    }))
    .sort((a, b) => b.mentions - a.mentions)
    .slice(0, 8);
}

export async function evaluateDynamicPanel(
  store: CoreStore,
  doc: StoredRecord,
  ctx: CoreContext,
  overrideTag = "",
): Promise<EvaluatedDynamicPanel> {
  const spec = normalizePanelSpec(doc.panel_spec);
  const [jobs, memories, docs, events, activeGoal] = await Promise.all([
    store.all("job"),
    store.all("memory"),
    store.all("doc"),
    store.all("event"),
    getActiveCareerGoal(store),
  ]);

  const activeTag = overrideTag.trim();
  const tagCounts = new Map<string, number>();
  for (const job of jobs) {
    for (const tag of Array.isArray(job.tags) ? job.tags : []) {
      const clean = String(tag ?? "").trim();
      if (clean) tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 1);
    }
  }
  const availableTags = spec.filter_tags?.length
    ? spec.filter_tags
    : [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => tag).slice(0, 6);

  const scopedJobs = filterJobs(jobs, spec.filter, activeTag);
  const scopedJobIds = new Set(scopedJobs.map((j) => j.id));
  const confirmedMemories = memories.filter((m) => m.confirmed !== false && m.kind !== "preference");
  const reviews = docs
    .filter((d) => d.kind === "review" && (!activeTag || (d.job_id !== null && scopedJobIds.has(d.job_id))))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
  const evaluations = docs
    .filter((d) => d.kind === "evaluation" && (!activeTag || (d.job_id !== null && scopedJobIds.has(d.job_id))));

  const baseMeta = {
    id: doc.id,
    title: String(doc.title ?? "动态业务面板").trim() || "动态业务面板",
    subtitle: spec.subtitle || spec.prompt_origin || "绑定真实 OfferU 数据，记录变化时自动更新",
    spec,
    computed_at: ctx.now,
    active_tag: activeTag,
    available_tags: availableTags,
    source_counts: {
      jobs: scopedJobs.length,
      memories: confirmedMemories.length,
      reviews: reviews.length,
      evaluations: evaluations.length,
      docs: docs.length,
    },
  };

  if (spec.kind === "competency_gap") {
    const dims: CompetencyDimensionSpec[] = spec.dimensions?.length
      ? spec.dimensions
      : [
        ...(activeGoal?.spec.priority_focus.slice(0, 2).map((focus) => ({
          name: focus,
          keywords: [focus.toLowerCase(), ...focus.toLowerCase().split(/[\s/+与和、-]+/).filter((s) => s.length >= 2)],
        })) ?? []),
        ...DEFAULT_DIMENSIONS,
      ].filter((dim, idx, arr) => arr.findIndex((other) => other.name === dim.name) === idx).slice(0, 6);

    const rows: CompetencyGapRow[] = dims.map((dim) => {
      const matchedMems = confirmedMemories.filter((m) => matchCount(lowerText(m.title, m.body, m.tags, m.quote), dim.keywords) > 0);
      const matchedJobs = scopedJobs.filter((j) => matchCount(lowerText(j.title, j.jd, j.posting, j.tags), dim.keywords) > 0);
      const matchedReviews = reviews.filter((r) => matchCount(lowerText(r.title, r.body, r.questions), dim.keywords) > 0);
      const reviewWeaknessPenalty = matchedReviews.filter((r) => /缺少|不足|扣分|不太满意|追问|缺口/.test(lowerText(r.body, r.questions))).length;

      // Grounded scoring strictly derived from real record density (0–100)
      const jobRatio = scopedJobs.length ? matchedJobs.length / scopedJobs.length : 0;
      const demand = Math.min(100, Math.round(45 + jobRatio * 40 + Math.min(15, matchedReviews.length * 8)));
      const rawEvidence = matchedMems.reduce((sum, m) => sum + (m.quote ? 28 : 22) + (String(m.body ?? "").length > 40 ? 8 : 0), 0);
      const evidence = Math.max(10, Math.min(98, rawEvidence - reviewWeaknessPenalty * 14));

      return {
        dimension: dim.name,
        evidence_score: matchedMems.length === 0 ? Math.max(0, 20 - reviewWeaknessPenalty * 10) : evidence,
        demand_score: demand,
        gap: Math.max(0, demand - (matchedMems.length === 0 ? Math.max(0, 20 - reviewWeaknessPenalty * 10) : evidence)),
        evidence_ids: matchedMems.map((m) => m.id),
        job_ids: matchedJobs.map((j) => j.id),
        review_mentions: matchedReviews.length,
      };
    });

    const biggestGap = [...rows].sort((a, b) => b.gap - a.gap)[0];
    const headline = biggestGap && biggestGap.gap > 0
      ? `当前优先补强：「${biggestGap.dimension}」（证据强度 ${biggestGap.evidence_score} / 岗位需求 ${biggestGap.demand_score}，差距 ${biggestGap.gap} 分）`
      : "当前各核心能力维度的证据储备相对均衡。";
    return { ...baseMeta, headline_insight: headline, data: { kind: "competency_gap", rows } };
  }

  if (spec.kind === "pipeline_funnel") {
    const total = scopedJobs.length;
    const countOf = (st: JobStatus) => scopedJobs.filter((j) => j.status === st).length;
    const reached = (st: JobStatus) => {
      const idx = JOB_ORDER.indexOf(st);
      if (idx < 0) return countOf(st);
      return scopedJobs.filter((j) => JOB_ORDER.indexOf(j.status as JobStatus) >= idx).length;
    };
    const steps: FunnelStepRow[] = JOB_ORDER.map((status) => {
      const count = status === "saved" ? total : reached(status);
      return {
        status,
        label: JOB_STATUS[status],
        count,
        ratio: total > 0 ? Math.round((count / total) * 100) : 0,
      };
    });
    const rejected = countOf("rejected");
    const closed = countOf("closed");
    const appliedStep = steps.find((s) => s.status === "applied")?.count ?? 0;
    const interviewStep = steps.find((s) => s.status === "interview")?.count ?? 0;
    const conv = appliedStep > 0 ? Math.round((interviewStep / appliedStep) * 100) : 0;
    const headline = total === 0
      ? "当前筛选条件下还没有岗位记录。"
      : `共 ${total} 个岗位：已投递 ${appliedStep} 个，进入面试 ${interviewStep} 个（投递→面试转化率 ${conv}%）。`;
    return { ...baseMeta, headline_insight: headline, data: { kind: "pipeline_funnel", total_jobs: total, steps, rejected, closed } };
  }

  if (spec.kind === "interview_weakness") {
    const limit = spec.filter?.limit ?? 5;
    const recentReviews = reviews.slice(0, limit);
    const rows = extractWeaknessTopics(recentReviews, evaluations);
    const top = rows[0];
    const headline = top
      ? `基于最近 ${recentReviews.length} 次复盘，最高频短板是「${top.topic}」（出现 ${top.mentions} 次）。`
      : "还没有面试复盘文档，完成一次面试复盘后这里会自动更新短板统计。";
    return { ...baseMeta, headline_insight: headline, data: { kind: "interview_weakness", total_reviews: recentReviews.length, rows } };
  }

  if (spec.kind === "resume_impact") {
    const jobsById = new Map(jobs.map((j) => [j.id, j]));
    const resumes = docs.filter((d) => d.kind === "resume").sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const rows: ResumeImpactRow[] = resumes.map((docItem) => {
      const job = typeof docItem.job_id === "number" ? jobsById.get(docItem.job_id) : undefined;
      return {
        doc_id: docItem.id,
        title: label(docItem),
        job_id: docItem.job_id,
        job_label: job ? label(job) : "通用基准简历",
        job_status: job ? (JOB_STATUS[job.status as JobStatus] ?? String(job.status)) : "未绑定岗位",
        score: job && typeof job.score === "number" ? job.score : null,
        updated_at: docItem.updated_at.slice(0, 10),
      };
    });
    const jobBound = rows.filter((r) => r.job_id !== null);
    const reachedInterview = jobBound.filter((r) => {
      const job = jobsById.get(r.job_id!);
      return job && ["interview", "offer"].includes(String(job.status));
    }).length;
    const rate = jobBound.length ? Math.round((reachedInterview / jobBound.length) * 100) : 0;
    const headline = jobBound.length
      ? `共有 ${rows.length} 份简历（${jobBound.length} 份岗位定制版），关联岗位进入面试/Offer 比例 ${rate}%。`
      : `共有 ${rows.length} 份简历，暂无绑定特定岗位的定制简历。`;
    return { ...baseMeta, headline_insight: headline, data: { kind: "resume_impact", rows, interview_rate: rate } };
  }

  if (spec.kind === "learning_tracker") {
    const items: LearningChecklistRow[] = [];
    if (activeGoal) {
      for (const task of activeGoal.spec.learning_tasks) {
        items.push({
          id: `lt:${activeGoal.id}:${task.id}`,
          source: "goal_learning",
          goal_id: activeGoal.id,
          title: task.title,
          detail: task.skill_gap ? `补强方向：${task.skill_gap}` : "能力补强任务",
          status: task.status,
        });
      }
      for (const ms of activeGoal.spec.milestones) {
        items.push({
          id: `ms:${activeGoal.id}:${ms.id}`,
          source: "goal_milestone",
          goal_id: activeGoal.id,
          title: ms.title,
          detail: ms.due_at ? `里程碑 · 截止 ${ms.due_at}` : "阶段里程碑",
          status: ms.status,
        });
      }
    }
    for (const ev of events.filter((e) => e.kind === "todo").slice(0, 8)) {
      items.push({
        id: `ev:${ev.id}`,
        source: "event",
        event_id: ev.id,
        title: String(ev.title ?? "待办"),
        detail: ev.at ? `待办 · ${String(ev.at).replace("T", " ")}` : "待办事项",
        status: ev.done ? "done" : "todo",
      });
    }
    const doneCount = items.filter((item) => item.status === "done").length;
    const headline = items.length
      ? `已完成 ${doneCount} / ${items.length} 项成长与推进任务。`
      : "尚未设定职业目标或学习任务，设定目标后这里会自动同步进度。";
    return {
      ...baseMeta,
      headline_insight: headline,
      data: { kind: "learning_tracker", goal_title: activeGoal?.title ?? "未设定职业目标", done_count: doneCount, total_count: items.length, items },
    };
  }

  // record_table
  const recType = spec.filter?.record_type ?? "job";
  const allRows = recType === "job" ? scopedJobs : await store.all(recType);
  const filtered = allRows.filter((row) => {
    if (recType === "doc" && spec.filter?.doc_kind && row.kind !== spec.filter.doc_kind) return false;
    if (typeof spec.filter?.job_id === "number" && row.job_id !== spec.filter.job_id) return false;
    return true;
  });
  const limit = spec.filter?.limit ?? 12;
  const cols = spec.columns?.length
    ? spec.columns
    : recType === "job"
      ? ["company", "title", "status", "score", "city"]
      : recType === "memory"
        ? ["kind", "title", "confirmed", "said_at"]
        : ["kind", "title", "updated_at"];
  const rows = filtered.slice(0, limit).map((row) => {
    const out: Record<string, unknown> = { id: row.id, label: label(row) };
    for (const col of cols) {
      let val = row[col];
      if (col === "status" && recType === "job" && typeof val === "string") val = JOB_STATUS[val as JobStatus] ?? val;
      if (col === "kind" && recType === "memory" && typeof val === "string") val = MEMORY_KIND[val as MemoryKind] ?? val;
      if (col === "kind" && recType === "doc" && typeof val === "string") val = DOC_KIND[val as DocKind] ?? val;
      out[col] = val ?? "";
    }
    return out;
  });
  return {
    ...baseMeta,
    headline_insight: `共匹配 ${filtered.length} 条记录（展示前 ${rows.length} 条），随真实数据自动刷新。`,
    data: { kind: "record_table", columns: cols, rows, total: filtered.length },
  };
}

export async function listEvaluatedPanels(
  store: CoreStore,
  ctx: CoreContext,
  tagByPanelId: Record<number, string> = {},
): Promise<EvaluatedDynamicPanel[]> {
  const docs = (await store.all("doc"))
    .filter((d) => d.kind === "panel" && d.panel_spec)
    .sort((a, b) => Number(Boolean((b.panel_spec as { pinned?: boolean })?.pinned !== false))
      - Number(Boolean((a.panel_spec as { pinned?: boolean })?.pinned !== false))
      || b.updated_at.localeCompare(a.updated_at)
      || b.id - a.id);
  const out: EvaluatedDynamicPanel[] = [];
  for (const doc of docs) {
    try {
      out.push(await evaluateDynamicPanel(store, doc, ctx, tagByPanelId[doc.id] ?? ""));
    } catch {
      // Skip malformed panel doc without breaking the workspace
    }
  }
  return out;
}

export async function saveDynamicPanel(
  store: CoreStore,
  input: { id?: number | null; title: string; spec: unknown },
  ctx: CoreContext,
): Promise<{ panel: EvaluatedDynamicPanel; change_id: number | null }> {
  const title = String(input.title ?? "").trim();
  if (!title) throw new CoreError("动态面板需要标题（title）", "invalid");
  const spec = normalizePanelSpec(input.spec);
  const body = `# ${title}\n\n- 类型：${spec.kind}\n- 数据自动刷新：${spec.auto_refresh ? "开启" : "关闭"}${spec.prompt_origin ? `\n- 生成需求：${spec.prompt_origin}` : ""}`;
  const saved = await saveRecord(store, {
    type: "doc",
    ...(typeof input.id === "number" ? { id: input.id } : {}),
    data: {
      kind: "panel",
      title,
      panel_spec: spec,
      body,
    },
  }, ctx);
  const panel = await evaluateDynamicPanel(store, saved.record, ctx);
  return { panel, change_id: saved.change_id };
}

/**
 * Real-model Generative Panel synthesis: uses Built-in BYOK LLM OR External Super Agent
 * to turn a natural-language user request into a validated, live-data-bound DynamicPanelSpec.
 * Refuses to fake AI with keyword matching when no real model/agent is available.
 */
export async function generateDynamicPanel(
  store: CoreStore,
  promptText: string,
  engine: ReasoningEngine | null,
  ctx: CoreContext,
): Promise<{ panel: EvaluatedDynamicPanel; change_id: number | null; reasoning: { executor: string; origin: string; duration_ms: number; tokens_used: number } }> {
  const request = String(promptText ?? "").trim();
  if (!request) throw new CoreError("请描述你想生成的业务面板", "invalid");
  if (!engine) {
    throw new CoreError("未检测到可用大模型或本机外部 Agent，无法通过自然语言生成动态面板；请先在设置中配置模型或连接本机 Super Agent。", "not_configured");
  }

  const [jobs, activeGoal] = await Promise.all([store.all("job"), getActiveCareerGoal(store)]);
  const tags = [...new Set(jobs.flatMap((j) => (Array.isArray(j.tags) ? j.tags.map(String) : [])))].slice(0, 12);

  const systemPrompt = [
    "你是 OfferU 的 Generative UI 面板架构师。你只输出一个合法 JSON 对象，不要输出任何额外解释或 Markdown。",
    "根据用户的自然语言需求，返回一个绑定 OfferU 真实数据的动态面板规范：",
    '{"title":"面板标题","spec":{"version":1,"kind":"competency_gap|pipeline_funnel|interview_weakness|resume_impact|learning_tracker|record_table","subtitle":"一句话说明","filter_tags":["可选标签"],"filter":{"tag":"可选","company":"可选","status":"可选","record_type":"job|doc|memory|event","doc_kind":"review|evaluation|resume","limit":5},"dimensions":[{"name":"维度名","keywords":["关键词1","关键词2"]}],"columns":["可选列"],"auto_refresh":true,"pinned":true}}',
    "规则：",
    "- 能力差距/短板对比 -> kind=competency_gap，结合用户目标和需求给出 4-6 个具体 dimensions（每个含 3-6 个中英文关键词）。",
    "- 最近 N 次面试短板/复盘统计 -> kind=interview_weakness，filter.limit 设为 N。",
    "- 投递转化漏斗 -> kind=pipeline_funnel。",
    "- 简历版本效果对比 -> kind=resume_impact。",
    "- 学习任务/补强看板 -> kind=learning_tracker。",
    "- 其他自定义清单/筛选表 -> kind=record_table。",
  ].join("\n");

  const userPrompt = [
    `用户需求：${request}`,
    `当前职业目标：${activeGoal ? `${activeGoal.title}（方向：${activeGoal.spec.target_roles.join("/")}；重点：${activeGoal.spec.priority_focus.join("、")}）` : "尚未设定"}`,
    `现有岗位标签：${tags.join("、") || "无"}`,
    `现有岗位数：${jobs.length}`,
  ].join("\n");

  const res = await engine.complete({ systemPrompt, userPrompt, expectJson: true, maxTokens: 1200 });
  const parsed = extractJsonPayload<{ title?: string; spec?: Record<string, unknown> }>(res.text);
  if (!parsed || !parsed.spec) {
    throw new CoreError("模型未能返回合法的面板规范 JSON，请重试或换一种描述方式。", "upstream");
  }
  const title = String(parsed.title ?? "").trim() || request.slice(0, 28);
  const spec = normalizePanelSpec({ ...parsed.spec, prompt_origin: request, auto_refresh: true });
  const saved = await saveDynamicPanel(store, { title, spec }, ctx);
  return {
    ...saved,
    reasoning: {
      executor: res.executor,
      origin: res.origin,
      duration_ms: res.duration_ms,
      tokens_used: res.tokens_used,
    },
  };
}
