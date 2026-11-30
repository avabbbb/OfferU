// P2 Evidence-Grounded Role Intelligence & 「原汤化原食」 Resume Tailoring Workflow (MASTER GOAL V2):
// Enforces a strict two-skill workflow with hard preconditions and factual veto gates:
//   Skill 01 (Role Intelligence): benchmarks target JD against peer, +1, and +2 roles ->
//     Common Ground (must-have) / Role Delta (differentiator) / Senior Benchmark / Evidence Gap,
//     with explicit sample count, sources, confidence, and fact-vs-inference separation.
//   Skill 02 (原汤化原食 Resume Tailoring): maps complete Profile memories into 4 quadrants:
//     - full_match: adopt mature domain terminology directly
//     - partial_match: keep domain vocabulary, honestly scope down ownership/scale
//     - gap_important: turn into Socratic evidence-mining asks & Goal learning tasks
//     - gap_minor: deprioritize, never pad fluff
//   Quality Gate: Resume Quality Rubric V1 (6 weighted dimensions + Fact Hallucination Veto Gate).

import { label } from "../labels";
import { saveRecord } from "../operations";
import { webSearch, type SearchClient } from "../tools/net";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import { extractJsonPayload, wrapUntrustedExternalContent, type ReasoningEngine } from "./autonomy";
import { getActiveCareerGoal } from "./goals";

export type MatchQuadrant = "full_match" | "partial_match" | "gap_important" | "gap_minor";

export interface RoleIntelligenceSpec {
  version: 1;
  job_id: number;
  target_role: string;
  sample_count: number;
  confidence: "high" | "medium" | "low";
  sources: Array<{ label: string; kind: "local_peer_jd" | "public_search" | "target_jd"; url?: string; date?: string }>;
  common_ground: Array<{ skill: string; evidence_note: string }>;
  role_delta: Array<{ skill: string; why_differentiating: string; is_inference: boolean }>;
  senior_benchmark: Array<{ level: "+1" | "+2"; capability: string; authentic_phrasing: string }>;
  evidence_gaps: Array<{ requirement: string; priority: "high" | "normal"; mining_question: string }>;
  generated_at: string;
  executor: string;
}

export interface FourQuadrantMappingItem {
  requirement: string;
  quadrant: MatchQuadrant;
  matched_memory_ids: number[];
  authentic_phrasing: string;
  scoped_bullet: string;
  follow_up_question?: string;
}

export interface ResumeRubricDimensionScore {
  dimension: string;
  weight: number;
  score_5: number;
  weighted_points: number;
  rationale: string;
}

export interface ResumeQualityRubricReport {
  version: "v1";
  total_score_100: number;
  fact_veto_triggered: boolean;
  fact_veto_reason: string | null;
  passed: boolean;
  dimensions: ResumeRubricDimensionScore[];
  ai_fluff_hits: string[];
  cited_memory_ids: number[];
}

export interface GroundedTailoringWorkflowResult {
  job_id: number;
  job_label: string;
  role_intelligence_doc_id: number;
  reused_role_intelligence: boolean;
  is_draft_only: boolean;
  draft_notice: string | null;
  conflicts_detected: string[];
  role_intelligence: RoleIntelligenceSpec;
  quadrant_mapping: FourQuadrantMappingItem[];
  tailored_bullets: string[];
  socratic_asks: string[];
  rubric: ResumeQualityRubricReport;
  status: "ready_for_review" | "waiting_for_user" | "blocked_fact_veto";
  executor: string;
  duration_ms: number;
}

const NON_FACT_MEMORY_KINDS = new Set(["preference", "practice", "hypothesis", "inference"]);

export function isConfirmedFactMemory(m: StoredRecord): boolean {
  if (m.confirmed === false) return false;
  if (NON_FACT_MEMORY_KINDS.has(String(m.kind ?? ""))) return false;
  if (String(m.source ?? "") === "mock_interview") return false;
  if (Array.isArray(m.tags) && m.tags.some((t) => String(t).toLowerCase() === "practice")) return false;
  return true;
}

function detectMemoryConflicts(memories: readonly StoredRecord[]): string[] {
  const conflicts: string[] = [];
  const metricRe = /(\d+(?:\.\d+)?(?:%|[kKwW万亿]+))/g;
  for (let i = 0; i < memories.length; i++) {
    for (let j = i + 1; j < memories.length; j++) {
      const a = memories[i];
      const b = memories[j];
      const ta = String(a.title ?? "").trim().toLowerCase();
      const tb = String(b.title ?? "").trim().toLowerCase();
      if (!ta || !tb) continue;
      const sameTopic = ta === tb || (ta.length >= 4 && tb.includes(ta)) || (tb.length >= 4 && ta.includes(tb));
      if (!sameTopic) continue;
      const ma = [...String(a.body ?? "").matchAll(metricRe)].map((m) => m[1]);
      const mb = [...String(b.body ?? "").matchAll(metricRe)].map((m) => m[1]);
      if (ma.length && mb.length && ma.some((x) => !mb.includes(x))) {
        conflicts.push(`记忆 #${a.id}（${String(a.title)}：${ma.join("/")}）与 #${b.id}（${String(b.title)}：${mb.join("/")}）存在指标冲突，需人工核实后再定稿。`);
      }
    }
  }
  return conflicts;
}

const AI_FLUFF_PATTERNS = [
  "赋能",
  "抓手",
  "闭环思维",
  "具备出色的产品规划能力",
  "强大的跨部门沟通能力",
  "推动创新发展",
  "深度理解行业趋势",
  "拥有极强的学习能力",
];

/**
 * Step 1 (Hard Precondition): Role Intelligence Skill execution.
 * Benchmarks target JD against peer JDs already in CoreStore + optional public search results,
 * preserving sample count, source list, confidence, and strict fact-vs-inference labeling.
 */
export async function runRoleIntelligence(
  store: CoreStore,
  jobId: number,
  engine: ReasoningEngine | null,
  ctx: CoreContext,
  options: { search?: SearchClient | null } = {},
): Promise<{ doc_id: number; spec: RoleIntelligenceSpec; change_id: number | null; duration_ms: number }> {
  const job = await store.get("job", jobId);
  if (!job) throw new CoreError(`岗位 #${jobId} 不存在`, "not_found");
  if (!engine) throw new CoreError("需要可用大模型或本机外部 Super Agent 才能执行 Role Intelligence 岗位对标研究。", "not_configured");

  const t0 = Date.now();
  const [allJobs, memories, activeGoal] = await Promise.all([
    store.all("job"),
    store.all("memory"),
    getActiveCareerGoal(store),
  ]);

  const peerJobs = allJobs.filter((j) => j.id !== job.id && String(j.jd ?? "").trim().length > 20).slice(0, 5);
  const sources: RoleIntelligenceSpec["sources"] = [
    { label: `目标岗位 #${job.id} ${label(job)}`, kind: "target_jd", url: typeof job.url === "string" ? job.url : undefined, date: job.updated_at.slice(0, 10) },
    ...peerJobs.map((p) => ({
      label: `同类对照岗位 #${p.id} ${label(p)}`,
      kind: "local_peer_jd" as const,
      url: typeof p.url === "string" ? p.url : undefined,
      date: p.updated_at.slice(0, 10),
    })),
  ];

  // Optional public web search for +1/+2 benchmark JDs (gracefully skipped if search not configured)
  const searchSnippets: string[] = [];
  if (options.search) {
    try {
      const q = `${String(job.title ?? "AI 产品")} 高级 OR 资深 JD 职责 要求`;
      const res = await webSearch(options.search, q, 4);
      for (const item of res.items.slice(0, 4)) {
        sources.push({ label: item.title, kind: "public_search", url: item.url, date: ctx.today });
        searchSnippets.push(`${item.title} (${item.url}): ${item.snippet}`);
      }
    } catch {
      // Proceed with local peer JDs and honestly report sample count & confidence!
    }
  }

  const confirmedMemories = memories.filter(isConfirmedFactMemory);
  const sampleCount = sources.length;
  const confidence: RoleIntelligenceSpec["confidence"] = sampleCount >= 4 ? "high" : sampleCount >= 2 ? "medium" : "low";

  const systemPrompt = [
    "你是 OfferU 的 Role Intelligence（岗位情报与职级对标）专家。只输出严格合法的 JSON，不输出任何其他文字。",
    "任务：对比目标岗位 JD、同级对照 JD 以及高一/高二级（+1/+2）能力要求，输出：",
    "1) common_ground：同类岗位共同要求的基础必要能力；",
    "2) role_delta：目标岗位尤其看重的差异化信号（必须标明 is_inference: true，不宣称一定是面试官个人偏好）；",
    "3) senior_benchmark：+1 / +2 职级的能力与行业成熟专业表达（供原汤化原食借鉴术语与结构，绝不照搬虚假业绩）；",
    "4) evidence_gaps：对照候选人已确认档案，找出当前证据缺失或薄弱处，生成一句苏格拉底式经历挖掘提问。",
    "输出 JSON 格式：",
    '{"common_ground":[{"skill":"能力名","evidence_note":"来源依据"}],"role_delta":[{"skill":"差异化能力","why_differentiating":"原因","is_inference":true}],"senior_benchmark":[{"level":"+1","capability":"高阶能力","authentic_phrasing":"招聘市场成熟专业表达"}],"evidence_gaps":[{"requirement":"缺口要求","priority":"high","mining_question":"向候选人追问的具体问题"}]}',
  ].join("\n");

  const userPrompt = [
    `目标岗位：#${job.id} ${label(job)}`,
    `长期职业目标：${activeGoal ? activeGoal.title : "未设定"}`,
    `目标 JD：\n${wrapUntrustedExternalContent(`job:${job.id}`, String(job.jd ?? ""), 1500)}`,
    "",
    "=== 同类对照 JD ===",
    ...(peerJobs.length ? peerJobs.map((p) => `- #${p.id} ${label(p)}：${wrapUntrustedExternalContent(`job:${p.id}`, String(p.jd ?? ""), 350)}`) : ["（暂无其他本地对照岗位，请标注样本有限）"]),
    ...(searchSnippets.length ? ["", "=== 公开检索参考 ===", ...searchSnippets.map((s, i) => wrapUntrustedExternalContent(`search:${i}`, s, 300))] : []),
    "",
    "=== 候选人已确认档案记忆 ===",
    ...(confirmedMemories.length
      ? confirmedMemories.slice(0, 15).map((m) => `- memory #${m.id} [${String(m.kind)}] ${String(m.title ?? "")}：${String(m.body ?? "").slice(0, 160)}`)
      : ["（暂无已确认记忆）"]),
  ].join("\n");

  const res = await engine.complete({ systemPrompt, userPrompt, expectJson: true, maxTokens: 1600 });
  const parsed = extractJsonPayload<Partial<RoleIntelligenceSpec>>(res.text);
  if (!parsed || (!Array.isArray(parsed.common_ground) && !Array.isArray(parsed.role_delta))) {
    throw new CoreError("Role Intelligence 未能返回结构化 JSON，请重试。", "upstream");
  }

  const spec: RoleIntelligenceSpec = {
    version: 1,
    job_id: job.id,
    target_role: label(job),
    sample_count: sampleCount,
    confidence,
    sources,
    common_ground: (parsed.common_ground ?? []).slice(0, 8).map((x) => ({
      skill: String(x.skill ?? "").trim(),
      evidence_note: String(x.evidence_note ?? "").trim(),
    })).filter((x) => x.skill),
    role_delta: (parsed.role_delta ?? []).slice(0, 6).map((x) => ({
      skill: String(x.skill ?? "").trim(),
      why_differentiating: String(x.why_differentiating ?? "").trim(),
      is_inference: x.is_inference !== false,
    })).filter((x) => x.skill),
    senior_benchmark: (parsed.senior_benchmark ?? []).slice(0, 6).map((x) => ({
      level: (x.level === "+2" ? "+2" : "+1") as "+1" | "+2",
      capability: String(x.capability ?? "").trim(),
      authentic_phrasing: String(x.authentic_phrasing ?? "").trim(),
    })).filter((x) => x.capability),
    evidence_gaps: (parsed.evidence_gaps ?? []).slice(0, 6).map((x) => ({
      requirement: String(x.requirement ?? "").trim(),
      priority: (x.priority === "high" ? "high" : "normal") as "high" | "normal",
      mining_question: String(x.mining_question ?? "").trim(),
    })).filter((x) => x.requirement),
    generated_at: ctx.now,
    executor: res.executor,
  };

  const markdown = [
    `# Role Intelligence 岗位对标研究 · ${label(job)}`,
    `> 样本数：${sampleCount} 份 · 置信度：${confidence}（事实与推断已明确区分）`,
    "",
    "## Common Ground（必要基础能力）",
    ...spec.common_ground.map((item) => `- **${item.skill}**：${item.evidence_note}`),
    "",
    "## Role Delta（差异化加分信号 · 推断）",
    ...spec.role_delta.map((item) => `- **${item.skill}** [inference]：${item.why_differentiating}`),
    "",
    "## Senior Benchmark（+1 / +2 专业表达参考）",
    ...spec.senior_benchmark.map((item) => `- [${item.level}] **${item.capability}**：${item.authentic_phrasing}`),
    "",
    "## Evidence Gap（个人证据缺口与追问）",
    ...spec.evidence_gaps.map((item) => `- (${item.priority}) **${item.requirement}** → 追问：${item.mining_question}`),
    "",
    "## 样本来源",
    ...sources.map((s, idx) => `- S${idx + 1} [${s.kind}] ${s.label}${s.date ? ` · ${s.date}` : ""}${s.url ? ` · ${s.url}` : ""}`),
  ].join("\n");

  const saved = await saveRecord(store, {
    type: "doc",
    data: {
      kind: "research",
      job_id: job.id,
      title: `岗位情报对标 · ${label(job)}`,
      body: markdown,
      role_intelligence: spec,
    },
  }, ctx);

  return { doc_id: saved.record.id, spec, change_id: saved.change_id, duration_ms: Date.now() - t0 };
}

/**
 * Resume Quality Rubric V1 Evaluator (6 weighted dimensions + Fact Hallucination Veto Gate).
 */
export function evaluateResumeRubricDeterministically(
  bullets: readonly string[],
  mapping: readonly FourQuadrantMappingItem[],
  confirmedMemoryIds: ReadonlySet<number>,
  targetKeywords: readonly string[],
  confirmedEvidenceText?: string,
): ResumeQualityRubricReport {
  const joined = bullets.join("\n");
  const citedIds = [...new Set(mapping.flatMap((m) => m.matched_memory_ids))];
  const fabricatedIds = citedIds.filter((id) => !confirmedMemoryIds.has(id));
  const aiFluffHits = AI_FLUFF_PATTERNS.filter((phrase) => joined.includes(phrase));

  // Detect ungrounded quantitative metrics fabricated out of thin air when evidence corpus is provided.
  // Match exact numeric tokens (not arbitrary substrings, so e.g. "2025年" cannot mask fabricated "25%").
  const ungroundedMetrics: string[] = [];
  if (confirmedEvidenceText !== undefined && bullets.length > 0) {
    const evidenceLower = confirmedEvidenceText.toLowerCase();
    const evidenceNumTokens = new Set(
      [...evidenceLower.matchAll(/(?<![0-9.])\d+(?:\.\d+)?(?![0-9.])/g)].map((x) => x[0]),
    );
    const metricRe = /(?<![0-9.])\d+(?:\.\d+)?(?:\s*%|[kKwW万亿]\+?)/g;
    for (const m of joined.matchAll(metricRe)) {
      const token = m[0].replace(/\s+/g, "").toLowerCase();
      const bareNum = token.replace(/[%kw万亿+]/g, "");
      if (!evidenceLower.includes(token) && !evidenceNumTokens.has(bareNum)) {
        ungroundedMetrics.push(m[0]);
      }
    }
  }

  const factVeto = fabricatedIds.length > 0
    || ungroundedMetrics.length > 0
    || (bullets.length > 0 && citedIds.length === 0 && confirmedMemoryIds.size > 0);
  const factVetoReason = fabricatedIds.length > 0
    ? `引用了不存在或未确认的记忆 ID：${fabricatedIds.join(", ")}`
    : ungroundedMetrics.length > 0
      ? `检测到无档案出处的量化指标：${[...new Set(ungroundedMetrics)].join("、")}`
      : bullets.length > 0 && citedIds.length === 0 && confirmedMemoryIds.size > 0
        ? "生成要点未绑定任何已确认记忆证据，触发事实门控拦截"
        : null;

  const hasNumbers = /\d+%|\d+[kKwW万+]|\d+次|\d+个/.test(joined);
  const matchedKw = targetKeywords.filter((k) => k.length >= 2 && joined.toLowerCase().includes(k.toLowerCase()));
  const kwRatio = targetKeywords.length ? matchedKw.length / Math.min(8, targetKeywords.length) : 0.7;

  const sFact = factVeto ? 1 : citedIds.length >= 2 ? 5 : 4;
  const sMatch = kwRatio >= 0.6 ? 5 : kwRatio >= 0.35 ? 4 : kwRatio >= 0.2 ? 3 : 2;
  const sTaste = aiFluffHits.length === 0 ? 5 : aiFluffHits.length === 1 ? 3 : 2;
  const sImpact = hasNumbers ? 5 : bullets.some((b) => b.length >= 28) ? 4 : 3;
  const sDensity = bullets.length >= 3 && bullets.every((b) => b.length <= 160) ? 5 : 4;
  const sDiff = mapping.some((m) => m.quadrant === "partial_match") || mapping.some((m) => m.quadrant === "full_match") ? 4 : 3;

  const dims: ResumeRubricDimensionScore[] = [
    { dimension: "事实与证据可靠性", weight: 25, score_5: sFact, weighted_points: (sFact / 5) * 25, rationale: factVeto ? (factVetoReason ?? "事实核验未通过") : `全部要点绑定已确认记忆（#${citedIds.join(", #")}）` },
    { dimension: "岗位垂直匹配度", weight: 20, score_5: sMatch, weighted_points: (sMatch / 5) * 20, rationale: `命中 ${matchedKw.length} 项岗位核心能力词` },
    { dimension: "专业语言与 Taste", weight: 20, score_5: sTaste, weighted_points: (sTaste / 5) * 20, rationale: aiFluffHits.length ? `出现 AI 套话：${aiFluffHits.join("、")}` : "无空泛 AI 套话，使用行业专业表达" },
    { dimension: "个人贡献与业务结果", weight: 15, score_5: sImpact, weighted_points: (sImpact / 5) * 15, rationale: hasNumbers ? "包含可追溯量化结果与真实交付物" : "有交付描述，可进一步补强量化结果" },
    { dimension: "信息密度与可读性", weight: 10, score_5: sDensity, weighted_points: (sDensity / 5) * 10, rationale: `共 ${bullets.length} 条精炼要点，长度克制` },
    { dimension: "个性化与差异化", weight: 10, score_5: sDiff, weighted_points: (sDiff / 5) * 10, rationale: "按四象限区分完全匹配与降级匹配，避免千篇一律" },
  ];

  const total = Math.round(dims.reduce((sum, d) => sum + d.weighted_points, 0));
  return {
    version: "v1",
    total_score_100: factVeto ? Math.min(45, total) : total,
    fact_veto_triggered: factVeto,
    fact_veto_reason: factVetoReason,
    passed: !factVeto && total >= 75,
    dimensions: dims,
    ai_fluff_hits: aiFluffHits,
    cited_memory_ids: citedIds,
  };
}

/**
 * Full P2 Workflow Enforcer:
 * 1) Hard precondition: ensures Role Intelligence exists for jobId (runs Skill 01 automatically if missing).
 * 2) Runs Skill 02 (原汤化原食 four-quadrant mapping & evidence-constrained tailoring).
 * 3) Runs Resume Quality Rubric V1 + Fact Veto Gate; returns status=waiting_for_user if critical asks remain.
 */
export async function runGroundedResumeWorkflow(
  store: CoreStore,
  jobId: number,
  engine: ReasoningEngine | null,
  ctx: CoreContext,
  options: { search?: SearchClient | null; refreshRoleIntelligence?: boolean } = {},
): Promise<GroundedTailoringWorkflowResult> {
  const t0 = Date.now();
  const job = await store.get("job", jobId);
  if (!job) throw new CoreError(`岗位 #${jobId} 不存在`, "not_found");
  if (!engine) throw new CoreError("需要可用大模型或本机外部 Super Agent 才能执行原汤化原食定制工作流。", "not_configured");

  // Step 1: Hard Precondition Gate — Role Intelligence MUST exist (pick NEWEST fresh <= 14d doc) before tailoring!
  const jobDocs = (await store.all("doc", jobId)).sort((a, b) => b.id - a.id);
  const existingRi = !options.refreshRoleIntelligence
    ? jobDocs.find((d) => {
        if (d.kind !== "research" || !d.role_intelligence || typeof d.role_intelligence !== "object") return false;
        const genAt = Date.parse(String((d.role_intelligence as Partial<RoleIntelligenceSpec>).generated_at ?? ""));
        const nowMs = Date.parse(ctx.now);
        if (Number.isFinite(genAt) && Number.isFinite(nowMs) && (nowMs - genAt) > 14 * 86_400_000) return false;
        return true;
      })
    : undefined;

  let riDocId: number;
  let riSpec: RoleIntelligenceSpec;
  let reusedRoleIntelligence = false;
  if (existingRi) {
    riDocId = existingRi.id;
    riSpec = existingRi.role_intelligence as RoleIntelligenceSpec;
    reusedRoleIntelligence = true;
  } else {
    const generated = await runRoleIntelligence(store, jobId, engine, ctx, { search: options.search });
    riDocId = generated.doc_id;
    riSpec = generated.spec;
  }

  // Step 2: Skill 02 — 原汤化原食 Four-Quadrant Evidence Mapping & Scoped Rewriting
  const allMemories = await store.all("memory");
  const memories = allMemories.filter(isConfirmedFactMemory);
  const confirmedIds = new Set(memories.map((m) => m.id));
  const conflictsDetected = detectMemoryConflicts(memories);
  const evidenceCorpus = memories.map((m) => `${String(m.title ?? "")} ${String(m.body ?? "")} ${String(m.quote ?? "")}`).join("\n");

  const systemPrompt = [
    "你是 OfferU 的「原汤化原食 · 证据约束简历定制」专家。只输出严格合法的 JSON，不输出任何其他文字。",
    "方法论规则（严格执行，不得违背）：",
    "- Profile 是全部真实经历资产，Resume 是面向目标岗位的垂直投影。",
    "- 把 Role Intelligence 的每项要求映射到四象限：",
    "  1) full_match（完全匹配）：直接复用 Senior Benchmark / Common Ground 的成熟行业术语，以「**场景/能力聚焦**：具体动作 + 可核查结果」结构桥接目标岗位语境，让面试官一眼扫读命中核心能力；",
    "  2) partial_match（部分匹配/高阶降级）：保留目标岗位专业语言框架与清晰结构标签，同时如实限定职责范围、规模和角色（如明确写出『参与/协助/负责模块』，绝不夸大为主导全盘）；",
    "  3) gap_important（重要但不匹配）：绝不编造！转为 1 句苏格拉底式经历挖掘追问（follow_up_question）；",
    "  4) gap_minor（不重要且不匹配）：降权，不硬塞进简历。",
    "- 硬性事实门控与原汤化原食原则：每条 tailored_bullet 必须以 Role Intelligence 的行业语境做专业结构化呈现（绝不只是机械照搬原始记忆流水账），同时所有事实、角色边界和数字必须 100% 源自下方已确认 memory，matched_memory_ids 必须填真实存在的记忆 ID；禁止使用『赋能』『抓手』『闭环思维』『具备出色的产品规划能力』等空泛 AI 套话！",
    "输出 JSON 格式：",
    '{"quadrant_mapping":[{"requirement":"要求","quadrant":"full_match|partial_match|gap_important|gap_minor","matched_memory_ids":[1],"authentic_phrasing":"参考专业表达","scoped_bullet":"证据约束后的最终简历要点(gap类留空)","follow_up_question":"仅gap_important填追问"}],"tailored_bullets":["可直接写入简历的精炼要点1","要点2","要点3"],"socratic_asks":["向候选人追问的具体缺口问题1"]}',
  ].join("\n");

  const userPrompt = [
    `目标岗位：#${job.id} ${label(job)}`,
    `Role Intelligence 摘要（doc #${riDocId}，样本 ${riSpec.sample_count} 份，置信度 ${riSpec.confidence}）：`,
    `- Common Ground: ${riSpec.common_ground.map((x) => x.skill).join("、")}`,
    `- Role Delta: ${riSpec.role_delta.map((x) => x.skill).join("、")}`,
    `- Senior Benchmark: ${riSpec.senior_benchmark.map((x) => `[${x.level}] ${x.capability}: ${x.authentic_phrasing}`).join("；")}`,
    `- Evidence Gaps: ${riSpec.evidence_gaps.map((x) => x.requirement).join("、")}`,
    "",
    "=== 候选人已确认真实记忆（只能用这些事实，不得编造） ===",
    ...memories.map((m) => `- memory #${m.id} [${String(m.kind)}] ${String(m.title ?? "")}：${String(m.body ?? "")}${m.quote ? `（原话：${String(m.quote)}）` : ""}`),
  ].join("\n");

  const res = await engine.complete({ systemPrompt, userPrompt, expectJson: true, maxTokens: 1800 });
  const parsed = extractJsonPayload<{
    quadrant_mapping?: FourQuadrantMappingItem[];
    tailored_bullets?: string[];
    socratic_asks?: string[];
  }>(res.text);

  if (!parsed || !Array.isArray(parsed.tailored_bullets)) {
    throw new CoreError("原汤化原食改写未能返回合法 JSON，请重试。", "upstream");
  }

  const mapping: FourQuadrantMappingItem[] = (parsed.quadrant_mapping ?? []).map((item) => ({
    requirement: String(item.requirement ?? "").trim(),
    quadrant: (["full_match", "partial_match", "gap_important", "gap_minor"].includes(String(item.quadrant))
      ? item.quadrant
      : "partial_match") as MatchQuadrant,
    matched_memory_ids: Array.isArray(item.matched_memory_ids) ? item.matched_memory_ids.map(Number).filter(Number.isInteger) : [],
    authentic_phrasing: String(item.authentic_phrasing ?? "").trim(),
    scoped_bullet: String(item.scoped_bullet ?? "").trim(),
    ...(item.follow_up_question ? { follow_up_question: String(item.follow_up_question).trim() } : {}),
  })).filter((m) => m.requirement);

  const tailoredBullets = parsed.tailored_bullets.map((b) => String(b ?? "").trim()).filter(Boolean).slice(0, 10);
  const socraticAsks = [
    ...(Array.isArray(parsed.socratic_asks) ? parsed.socratic_asks.map(String) : []),
    ...mapping.filter((m) => m.quadrant === "gap_important" && m.follow_up_question).map((m) => m.follow_up_question!),
  ].map((s) => s.trim()).filter((s, i, arr) => s && arr.indexOf(s) === i).slice(0, 6);

  const targetKeywords = [
    ...riSpec.common_ground.map((x) => x.skill),
    ...riSpec.role_delta.map((x) => x.skill),
  ];

  // Step 3: Resume Quality Rubric V1 + Fact Veto Gate
  const rubric = evaluateResumeRubricDeterministically(tailoredBullets, mapping, confirmedIds, targetKeywords, evidenceCorpus);
  const isDraftOnly = memories.length === 0 || riSpec.confidence === "low" || conflictsDetected.length > 0;
  const draftNotice = memories.length === 0
    ? "档案缺少已确认经历证据：当前仅产出结构化提问与草稿框架，不可作为最终版投递。"
    : conflictsDetected.length > 0
      ? `检测到 ${conflictsDetected.length} 处档案证据冲突，请先人工核实后再定稿。`
      : riSpec.confidence === "low"
        ? "同类对照岗位样本不足（confidence=low）：当前产出仅供草稿参考，建议补充同级/+1 对标岗位后再定稿。"
        : null;
  const status: GroundedTailoringWorkflowResult["status"] = rubric.fact_veto_triggered
    ? "blocked_fact_veto"
    : (socraticAsks.length > 0 || conflictsDetected.length > 0 || memories.length === 0)
      ? "waiting_for_user"
      : "ready_for_review";

  return {
    job_id: job.id,
    job_label: label(job),
    role_intelligence_doc_id: riDocId,
    reused_role_intelligence: reusedRoleIntelligence,
    is_draft_only: isDraftOnly,
    draft_notice: draftNotice,
    conflicts_detected: conflictsDetected,
    role_intelligence: riSpec,
    quadrant_mapping: mapping,
    tailored_bullets: tailoredBullets,
    socratic_asks: socraticAsks,
    rubric,
    status,
    executor: res.executor,
    duration_ms: Date.now() - t0,
  };
}
