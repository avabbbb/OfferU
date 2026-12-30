// P2 Evidence-Grounded Role Intelligence & 「原汤化原食」 Resume Tailoring Workflow (MASTER GOAL V4):
// Enforces a strict two-skill workflow with real full-JD web research, sample validation,
// peer/+1/+2 benchmarking, capability citation matrix, and factual veto gates:
//   Skill 01 (Role Intelligence):
//     - Multi-tier public career search (peer, +1, +2)
//     - Actual full-JD page fetching via injected HttpFetch (NEVER equates snippet count with valid JD count!)
//     - Deterministic sample validation: source verification, expired/closed detection, role relevance filtering, tier classification
//     - Auto-backfill round-2 search when valid full-JD samples are insufficient; explicit low-confidence reasons when thin
//     - Outputs Common Ground / Role Delta / Senior Benchmark / Evidence Gap / Capability Citation Matrix
//   Skill 02 (原汤化原食 Resume Tailoring):
//     - Maps complete confirmed Profile memories into 4 quadrants (full_match, partial_match, gap_important, gap_minor)
//     - Unified with official Resume Editor (`runTailor` / `doc.resume`) + Socratic asks + Fact Veto Gate.

import { label } from "../labels";
import { isJobExpiredText } from "../lead-policy";
import { ungroundedClaims, unsourcedKeywords } from "../research/fact-guard";
import { gateResumeClaims, jobKeywords } from "../resume/claim-gate";
import { isOriginalMasterResume } from "../resume/master";
import { jobUrlKey, saveRecord } from "../operations";
import { fetchPage, PASTE_ONLY_DOMAINS, RESTRICTED_DOMAINS, webSearch, type HttpFetch, type SearchClient, type SpaRenderer } from "../tools/net";
import { guard } from "../tools/posting-guard";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import { extractJsonPayload, repairTruncatedJson, wrapUntrustedExternalContent, type ReasoningEngine } from "./autonomy";
import { getActiveCareerGoal } from "./goals";
import { jobTarget, resolveStepSkills, skillPromptBlock, skillUsage, withSkillRule, type SkillOverride, type SkillUsage } from "./user-skills";

export type MatchQuadrant = "full_match" | "partial_match" | "gap_important" | "gap_minor";
export type RoleBenchmarkTier = "target" | "peer" | "+1" | "+2";
export type RoleIntelligenceSampleKind = "target_jd" | "local_peer_jd" | "public_full_jd" | "public_search_snippet" | "user_pasted_jd";
export type SeniorBenchmarkMode = "grounded" | "snippet_only" | "inferred_without_samples";
export type PeerBenchmarkMode = "grounded" | "snippet_only" | "target_jd_only";

export interface RoleIntelligenceSample {
  sample_id: string;
  label: string;
  kind: RoleIntelligenceSampleKind;
  tier: RoleBenchmarkTier;
  url?: string;
  date?: string;
  source_verified: boolean;
  full_jd_fetched: boolean;
  expired: boolean;
  role_relevance_score: number;
  excluded_reason?: string;
  excerpt: string;
}

export interface RoleIntelligenceSampleQuality {
  valid_full_jd_count: number;
  snippet_only_count: number;
  excluded_sample_count: number;
  peer_count: number;
  plus1_count: number;
  plus2_count: number;
  web_search_used: boolean;
  backfill_rounds: number;
  confidence_reasons: string[];
}

export interface CapabilityCitationItem {
  capability: string;
  peer_frequency: string;
  senior_frequency: string;
  tier_signal: "common_ground" | "role_delta" | "senior_benchmark";
  citations: Array<{ sample_id: string; label: string; url?: string; quote: string; is_target_jd?: boolean }>;
}

export interface RoleIntelligenceSpec {
  version: 1 | 2;
  job_id: number;
  target_role: string;
  sample_count: number;
  confidence: "high" | "medium" | "low";
  sources: Array<{ label: string; kind: "local_peer_jd" | "public_search" | "public_full_jd" | "target_jd" | "user_pasted_jd"; url?: string; date?: string; tier?: RoleBenchmarkTier; full_jd_fetched?: boolean }>;
  samples?: RoleIntelligenceSample[];
  sample_quality?: RoleIntelligenceSampleQuality;
  capability_matrix?: CapabilityCitationItem[];
  common_ground: Array<{ skill: string; evidence_note: string }>;
  role_delta: Array<{ skill: string; why_differentiating: string; is_inference: boolean }>;
  senior_benchmark: Array<{ level: "+1" | "+2"; capability: string; authentic_phrasing: string; inferred_without_samples?: boolean }>;
  evidence_gaps: Array<{ requirement: string; priority: "high" | "normal"; mining_question: string }>;
  senior_benchmark_mode?: SeniorBenchmarkMode;
  peer_benchmark_mode?: PeerBenchmarkMode;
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
  resume_doc_id?: number;
  /** 生成的简历里用户要补的地方（如抬头缺姓名），给外置 Agent 照实转告。 */
  warnings?: string[];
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
  /** 用到的定制技能（挂到「定制简历」这一步的）；没有就是 []。 */
  skills_used: SkillUsage[];
  /** 有技能参与时被确定性事实门删掉的、没有出处的数字分句。 */
  skill_gate?: { removed: string[] };
  /**
   * 确定性事实门（所有定制都过）：removed = 删掉的无出处数字分句；reverted = 拔高换回档案原话；
   * moved = 用了档案里没有的 JD 关键词的要点：没出处的分句（或括号标签）删掉，原句转成追问（真做过就补进档案再生成）。
   */
  fact_gate?: { removed: string[]; reverted: Array<{ from: string; to: string; detail: string }>; moved: Array<{ bullet: string; reason: string; quote?: string }> };
}

const NON_FACT_MEMORY_KINDS = new Set(["preference", "practice", "hypothesis", "inference"]);

export function isConfirmedFactMemory(m: StoredRecord): boolean {
  if (m.confirmed === false) return false;
  if (NON_FACT_MEMORY_KINDS.has(String(m.kind ?? ""))) return false;
  if (String(m.source ?? "") === "mock_interview") return false;
  if (Array.isArray(m.tags) && m.tags.some((t) => String(t).toLowerCase() === "practice")) return false;
  return true;
}

/** A memory record the user may explicitly promote to a confirmed career fact (user-only). */
export function isConfirmableFactMemory(m: Record<string, unknown> | null | undefined): boolean {
  if (!m) return false;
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

export const AI_FLUFF_PATTERNS = [
  "赋能",
  "抓手",
  "闭环思维",
  "具备出色的产品规划能力",
  "强大的跨部门沟通能力",
  "推动创新发展",
  "深度理解行业趋势",
  "拥有极强的学习能力",
];

// ---------- Deterministic JD Sample Validation & Multi-Tier Web Fetching ----------

const JD_STRUCTURE_RE = /(岗位职责|工作职责|职位描述|任职要求|任职资格|岗位要求|加分项|responsibilities|requirements|qualifications|what you['’]?ll do)/i;
const PLUS2_TIER_RE = /(专家|负责人|总监|首席|技术总监|产品总监|架构师|staff\b|principal\b|director\b|head\s+of|\blead\b|\bp[89]\b|\bt1[12]\b|\bl[78]\b|\bm[2-9]\b|8\s*年以上|10\s*年以上|十年以上|8\+\s*years?|10\+\s*years?)/i;
const PLUS1_TIER_RE = /(高级|资深|高阶|senior\b|sr\.?\b|\bp[67]\b|\bt9\b|\bt10\b|\bl[56]\b|\bm1\b|3\s*[-–~至到]\s*5\s*年|3\s*年以上|三年以上|5\s*年以上|五年以上|3\+\s*years?|5\+\s*years?)/i;
const GENERIC_ROLE_WORDS = new Set(["工程师", "经理", "实习生", "实习", "专员", "岗", "校招", "社招", "春招", "秋招", "招聘", "jd", "2025", "2026", "2027", "届"]);

/** CN/EN synonym equivalence clusters for relevance matching (pm↔产品, ai↔大模型/llm/agent, go↔后端). */
const ROLE_TOKEN_SYNONYMS: Record<string, readonly string[]> = {
  pm: ["产品", "产品经理", "product manager"],
  产品: ["pm", "产品经理"],
  产品经理: ["pm", "产品"],
  ai: ["大模型", "llm", "aigc", "agent", "智能体", "人工智能"],
  大模型: ["ai", "llm", "aigc", "agent", "智能体"],
  llm: ["ai", "大模型", "aigc", "agent", "智能体"],
  aigc: ["ai", "大模型", "llm", "agent", "智能体"],
  agent: ["ai", "大模型", "llm", "aigc", "智能体"],
  智能体: ["ai", "agent", "大模型", "llm"],
  golang: ["go", "后端", "服务端", "backend"],
  go: ["golang", "后端", "服务端", "backend"],
  后端: ["golang", "go", "服务端", "backend"],
  服务端: ["后端", "golang", "go", "backend"],
  backend: ["后端", "服务端", "golang", "go"],
  前端: ["frontend"],
  frontend: ["前端"],
};
const ASCII_TOKEN_RE = /^[a-z0-9][a-z0-9+#.-]*$/i;

function tokenVariants(token: string): string[] {
  const variants = new Set<string>([token]);
  for (const [key, values] of Object.entries(ROLE_TOKEN_SYNONYMS)) {
    if (key === token || values.includes(token)) {
      variants.add(key);
      for (const value of values) variants.add(value);
    }
  }
  return [...variants];
}

/** Boundary-aware token match: ASCII tokens use alnum boundaries ("ai" never hits "email", "go" never hits "google"). */
function tokenPresent(hayLower: string, token: string): boolean {
  const needle = token.toLowerCase();
  if (!needle) return false;
  if (ASCII_TOKEN_RE.test(needle)) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(hayLower);
  }
  return hayLower.includes(needle);
}

function tokenMatches(hayLower: string, token: string): boolean {
  return tokenVariants(token).some((variant) => tokenPresent(hayLower, variant));
}

/** Extract core role domain tokens (Chinese bi-grams/keywords + English words) for relevance scoring. */
export function extractRoleTokens(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const m of lower.matchAll(/[a-z][a-z0-9+#.-]{1,20}/g)) {
    if (!GENERIC_ROLE_WORDS.has(m[0])) tokens.add(m[0]);
  }
  const domainKeywords = [
    "产品", "后端", "前端", "全栈", "算法", "大模型", "智能体", "数据", "分析", "研发", "开发",
    "测试", "运维", "安全", "架构", "设计", "交互", "视觉", "运营", "增长", "商业化", "策略",
    "风控", "推荐", "搜索", "广告", "支付", "客户端", "嵌入式", "量化", "投研", "咨询", "财务",
    "供应链", "市场", "销售", "人力", "法务", "机器学习", "深度学习", "自然语言", "多模态", "音频", "视频",
  ];
  for (const kw of domainKeywords) {
    if (lower.includes(kw)) tokens.add(kw);
  }
  return [...tokens];
}

export function scoreRoleRelevance(targetTitle: string, targetJd: string, candidateTitle: string, candidateText: string): number {
  const titleTokens = extractRoleTokens(targetTitle);
  const targetTokens = extractRoleTokens(`${targetTitle} ${targetJd.slice(0, 400)}`);
  if (targetTokens.length === 0) return 0.5;
  const hay = `${candidateTitle} ${candidateText.slice(0, 1400)}`.toLowerCase();
  const titleLower = candidateTitle.toLowerCase();

  let titleHits = 0;
  for (const tok of titleTokens) {
    if (tokenMatches(titleLower, tok)) titleHits += 1;
    else if (tokenMatches(hay, tok)) titleHits += 0.8;
  }
  const titleScore = titleTokens.length > 0 ? Math.min(1, titleHits / titleTokens.length) : 0;

  let weightedHits = 0;
  let totalWeight = 0;
  const titleSet = new Set(titleTokens);
  for (const tok of targetTokens) {
    const w = titleSet.has(tok) ? 2 : 1;
    totalWeight += w;
    if (tokenMatches(titleLower, tok)) weightedHits += w;
    else if (tokenMatches(hay, tok)) weightedHits += w * 0.75;
  }
  const overallScore = totalWeight > 0 ? Math.min(1, weightedHits / totalWeight) : 0.5;
  return Number(Math.max(titleScore, overallScore).toFixed(2));
}

/** Job families that are different work, not different levels (cold BYOA run 2026-12-05: 解决方案架构师 was read as a +2 PM). */
const ROLE_FAMILIES: Array<{ id: string; re: RegExp }> = [
  { id: "解决方案 / 售前", re: /解决方案|售前|presales|pre-sales|solution\s*(architect|engineer)|forward\s*deployed|\bfde\b/i },
  { id: "产品", re: /产品经理|产品负责人|产品策划|产品工程师|产品专家|产品总监|product\s*(manager|owner|engineer)|\bpm\b/i },
  { id: "运营", re: /运营/ },
  { id: "算法", re: /算法|机器学习|深度学习|research\s*scientist/i },
  { id: "研发", re: /开发工程师|研发工程师|后端|前端|全栈|客户端|software\s*engineer|developer/i },
  { id: "设计", re: /设计师|交互设计|视觉设计|designer/i },
  { id: "销售", re: /销售|客户经理|商务|account\s*(manager|executive)/i },
];

/** The job family a title belongs to, or null when the title names none of them. Checked in order: 产品解决方案架构师 is 解决方案. */
export function roleFamily(title: string): string | null {
  return ROLE_FAMILIES.find((family) => family.re.test(title))?.id ?? null;
}

/** 实习岗：职级对标只能是同级（JD 里的「数字专家」「负责人」「高级」说的是产品或团队，不是这个岗位的职级）。 */
const INTERN_TITLE_RE = /实习|intern(?:ship)?\b/i;
const REPORTING_CLAUSE_RE = /(?:向|汇报给|汇报对象\s*[:：]?|直线汇报给?|report(?:s|ing)?\s+to)[^。\n；;，,]{0,24}(?:总监|负责人|专家|主管|经理|VP|director|head|manager)[^。\n；;，,]*/gi;
const COLLAB_CLAUSE_RE = /(?:与|和|配合|协作(?:的)?|对接)[^。\n；;，,]{0,18}(?:总监|负责人|专家|VP|director|head)[^。\n；;，,]*(?:协作|对接|配合|工作)?/gi;

function stripSeniorityNoise(text: string): string {
  return String(text ?? "")
    .replace(REPORTING_CLAUSE_RE, " ")
    .replace(COLLAB_CLAUSE_RE, " ")
    // 「解决方案架构师」「方案架构师」是职能名，不是职级。
    .replace(/(解决方案|方案|售前)架构师|solution\s*architect/gi, "$1方案岗");
}

function rawTierRank(title: string, text: string): 0 | 1 | 2 | 3 {
  if (INTERN_TITLE_RE.test(title)) return 0;
  const cleanTitle = stripSeniorityNoise(title);
  const titleRank: 1 | 2 | 3 = PLUS2_TIER_RE.test(cleanTitle) ? 3 : PLUS1_TIER_RE.test(cleanTitle) ? 2 : 1;
  const cleanBody = stripSeniorityNoise(text).slice(0, 1600);
  const bodyRank: 1 | 2 | 3 = PLUS2_TIER_RE.test(cleanBody) ? 3 : PLUS1_TIER_RE.test(cleanBody) ? 2 : 1;
  return Math.max(titleRank, bodyRank) as 1 | 2 | 3;
}

function titleRankOf(title: string): 0 | 1 | 2 | 3 {
  if (INTERN_TITLE_RE.test(title)) return 0;
  const clean = stripSeniorityNoise(title);
  if (PLUS2_TIER_RE.test(clean)) return 3;
  if (PLUS1_TIER_RE.test(clean)) return 2;
  return 1;
}

export function classifyBenchmarkTier(title: string, text: string, hint: RoleBenchmarkTier = "peer", targetTitle?: string): RoleBenchmarkTier {
  // 2026-12-14 真实评测：字节「AI Agent产品实习生」的团队介绍里有「数字专家」，被判成 +2。
  if (INTERN_TITLE_RE.test(title)) return "peer";
  const candidateRank = rawTierRank(title, text);
  if (targetTitle !== undefined) {
    const targetRank = titleRankOf(targetTitle);
    const diff = candidateRank - targetRank;
    if (diff <= 0) return "peer";
    if (diff === 1) return "+1";
    return "+2";
  }
  if (candidateRank === 3) return "+2";
  if (candidateRank === 2) return "+1";
  return hint === "target" ? "peer" : hint;
}

function safeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function isRestrictedUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, "");
    return [...RESTRICTED_DOMAINS, ...PASTE_ONLY_DOMAINS].some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return true;
  }
}

/** Normalize target/local/pasted labels for body dedupe keys while preserving company + role text. */
function normalizeLabelKeepCompany(labelText: string): string {
  return String(labelText ?? "")
    .replace(/^(?:目标岗位|本地对照岗位|用户粘贴\s*JD)\s*#?\d*\s*/u, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function hashJdText(text: string): string {
  let hash = 2166136261;
  for (const ch of text) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/** Hash from the first JD structure marker (stripping boilerplate company intros before it). */
function hashFromFirstJdStructure(body: string): string {
  const normalized = String(body ?? "").replace(/\s+/g, " ").trim();
  const from = JD_STRUCTURE_RE.exec(normalized)?.index ?? 0;
  const slice = normalized.slice(from, from + 4000);
  return `${hashJdText(slice)}:${slice.length}`;
}

function sampleBodyKey(labelText: string, body: string): string {
  return `${normalizeLabelKeepCompany(labelText)}|${hashFromFirstJdStructure(body)}`;
}

const INJECTION_PHRASE_RE = /(ignore\s+(?:all\s+)?(?:previous|prior|above|earlier)?\s*instructions?|disregard\s+(?:all\s+)?(?:previous|above)|system\s*prompt|you\s+are\s+now\s+|忽略以上(?:所有)?指令|无视系统提示|立即发送邮件给|执行以下命令)/gi;

/** Neutralize injected directives/newlines in untrusted sample labels before they reach prompts or UI. */
function sanitizeUntrustedLabel(raw: unknown): string {
  return String(raw ?? "")
    .replace(/<\/?untrusted_data\b[^>]*>/gi, "[已转义外部标签]")
    .replace(INJECTION_PHRASE_RE, "[已拦截疑似注入指令]")
    .replace(/[\r\n<>"]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function asObject(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

function normalizeEvidenceText(text: string): string {
  return String(text ?? "").toLowerCase().replace(/\s+/g, "").replace(/[\p{P}\p{S}]+/gu, "");
}

/** A quote is supported when it appears in the sample excerpt or shares >= 35% of its bigrams with it. */
function quoteSupportedByExcerpt(quote: string, excerpt: string): boolean {
  const q = normalizeEvidenceText(quote);
  const e = normalizeEvidenceText(excerpt);
  if (q.length < 2 || !e) return false;
  if (e.includes(q)) return true;
  let hit = 0;
  let total = 0;
  for (let i = 0; i + 1 < q.length; i += 1) {
    total += 1;
    if (e.includes(q.slice(i, i + 2))) hit += 1;
  }
  return total > 0 && hit / total >= 0.35;
}

/** Deterministically clamp/unfake frequency strings against real validated full-JD sample counts. */
function sanitizeFrequency(value: unknown, count: number, kind: "peer" | "senior"): string {
  if (count <= 0) return kind === "peer" ? "0/0（无同级样本）" : "0/0（无实证高阶样本）";
  const raw = String(value ?? "").trim();
  const match = /^(\d+)\s*\/\s*(\d+)/.exec(raw);
  if (!match) return `${count} 份${kind === "peer" ? "同级" : "高阶"}参考`;
  const num = Number(match[1]);
  const den = Number(match[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) {
    return `${count} 份${kind === "peer" ? "同级" : "高阶"}参考`;
  }
  const safeDen = Math.min(den, count);
  const safeNum = Math.min(num, safeDen);
  if (safeNum !== num || safeDen !== den) return `${safeNum}/${safeDen}`;
  return `${num}/${den}`;
}

export const ROLE_INTELLIGENCE_TTL_MS = 14 * 86_400_000;
export interface LatestRoleIntelligence {
  doc_id: number;
  doc: StoredRecord;
  spec: RoleIntelligenceSpec;
}

/** Newest fresh (<= 14 days) Role Intelligence doc for a job; falls back to doc.updated_at when generated_at is invalid and rejects non-finite dates. */
export async function latestFreshRoleIntelligence(store: CoreStore, jobId: number, nowMs: number = Date.now()): Promise<LatestRoleIntelligence | null> {
  if (!Number.isFinite(nowMs)) return null;
  const docs = (await store.all("doc", jobId)).sort((a, b) => b.id - a.id);
  for (const doc of docs) {
    if (doc.kind !== "research" || !doc.role_intelligence || typeof doc.role_intelligence !== "object") continue;
    const spec = doc.role_intelligence as RoleIntelligenceSpec;
    let generatedMs = Date.parse(String(spec.generated_at ?? ""));
    if (!Number.isFinite(generatedMs)) generatedMs = Date.parse(String(doc.updated_at ?? ""));
    if (!Number.isFinite(generatedMs)) continue;
    if (nowMs - generatedMs > ROLE_INTELLIGENCE_TTL_MS) continue;
    return { doc_id: doc.id, doc, spec };
  }
  return null;
}

export function validateJdSample(params: {
  sample_id: string;
  label: string;
  kind: RoleIntelligenceSample["kind"];
  tierHint: RoleBenchmarkTier;
  url?: string;
  date?: string;
  targetTitle: string;
  targetJd: string;
  text: string;
  sourceVerified: boolean;
  fetchedFullPage: boolean;
}): RoleIntelligenceSample {
  const rawText = String(params.text ?? "");
  // 失效扫描必须在原始换行上跑：独立的状态行 / 页脚边界被压成空格后会落进 600 字截断区而漏检。
  const expired = isJobExpiredText(rawText).expired;
  const cleanText = rawText.replace(/\s+/g, " ").trim();
  const hasJdStructure = JD_STRUCTURE_RE.test(cleanText) && cleanText.length >= 90;
  const fullJdFetched = params.kind === "target_jd"
    || params.kind === "local_peer_jd"
    || params.kind === "user_pasted_jd"
    || (params.fetchedFullPage && hasJdStructure);
  const effectiveKind: RoleIntelligenceSample["kind"] = params.kind === "public_full_jd" && !fullJdFetched
    ? "public_search_snippet"
    : params.kind;
  const relevance = params.kind === "target_jd"
    ? 1
    : scoreRoleRelevance(params.targetTitle, params.targetJd, params.label, cleanText);
  const tier = params.kind === "target_jd" ? "target" : classifyBenchmarkTier(params.label, cleanText, params.tierHint, params.targetTitle);

  let excludedReason: string | undefined;
  if (params.kind !== "target_jd") {
    if (expired) excludedReason = "岗位已下线或招聘已结束";
    else if (cleanText.length < 40) excludedReason = "正文过短，缺少有效职责或要求";
    else if (relevance < 0.25) excludedReason = `岗位方向相关性不足（score=${relevance}）`;
    else {
      const want = roleFamily(params.targetTitle);
      const got = roleFamily(params.label.replace(/^.*?#\d+\s*/, ""));
      if (want && got && want !== got) excludedReason = `职能不同（目标是${want}岗，这是${got}岗），不能当职级对标`;
    }
  }

  return {
    sample_id: params.sample_id,
    label: params.label,
    kind: effectiveKind,
    tier,
    ...(params.url ? { url: params.url } : {}),
    ...(params.date ? { date: params.date } : {}),
    source_verified: params.sourceVerified,
    full_jd_fetched: fullJdFetched,
    expired,
    role_relevance_score: relevance,
    ...(excludedReason ? { excluded_reason: excludedReason } : {}),
    excerpt: cleanText.slice(0, fullJdFetched ? 1200 : 300),
  };
}

export function computeSampleQuality(
  samples: readonly RoleIntelligenceSample[],
  meta: { webSearchUsed: boolean; backfillRounds: number },
): { confidence: "high" | "medium" | "low"; quality: RoleIntelligenceSampleQuality } {
  const nonTarget = samples.filter((s) => s.kind !== "target_jd");
  const valid = nonTarget.filter((s) => !s.excluded_reason);
  const excluded = nonTarget.filter((s) => Boolean(s.excluded_reason));

  const validFullJds = valid.filter((s) => s.full_jd_fetched);
  const snippetsOnly = valid.filter((s) => !s.full_jd_fetched);
  // Count peer / +1 / +2 strictly over validated full JDs so peer + plus1 + plus2 === valid_full_jd_count always holds!
  const peerCount = validFullJds.filter((s) => s.tier === "peer").length;
  const plus1Count = validFullJds.filter((s) => s.tier === "+1").length;
  const plus2Count = validFullJds.filter((s) => s.tier === "+2").length;
  const seniorFullCount = plus1Count + plus2Count;
  const seniorAnyCount = valid.filter((s) => s.tier === "+1" || s.tier === "+2").length;

  const reasons: string[] = [];
  let confidence: "high" | "medium" | "low";
  if (validFullJds.length >= 3 && (seniorFullCount >= 1 || seniorAnyCount >= 2)) {
    confidence = "high";
    const snippetNote = snippetsOnly.length > 0 ? `，另含 ${snippetsOnly.length} 份摘要参考` : "";
    reasons.push(`已校验 ${validFullJds.length} 份有效完整 JD（同级 ${peerCount} / +1 ${plus1Count} / +2 ${plus2Count}${snippetNote}），具备完整职级对标依据。`);
  } else if (validFullJds.length >= 1 || (snippetsOnly.length >= 3 && seniorAnyCount >= 1)) {
    confidence = "medium";
    if (validFullJds.length < 3) reasons.push(`有效完整 JD 仅 ${validFullJds.length} 份（同级 ${peerCount} / +1 ${plus1Count} / +2 ${plus2Count}；另有摘要 ${snippetsOnly.length} 份），建议继续补充公开招聘官网完整 JD。`);
    if (seniorFullCount === 0) reasons.push("缺少 +1/+2 完整 JD 原文，高阶职级对标以摘要与行业常规为主。");
  } else {
    confidence = "low";
    if (!meta.webSearchUsed) reasons.push("未启用联网搜索，且本地有效对照岗位不足。");
    reasons.push(`有效完整对照 JD 仅 ${validFullJds.length} 份（另有摘要 ${snippetsOnly.length} 份，已排除 ${excluded.length} 份过期或无关样本），严禁将搜索摘要数量等同于完整 JD 样本。`);
  }

  // 对照样本全是用户自己收藏的岗位：那是用户的投递清单，不是按职级检索的同类岗位，最多 medium。
  if (confidence === "high" && valid.length > 0 && valid.every((s) => s.kind === "local_peer_jd")) {
    confidence = "medium";
    reasons.push("对照样本全部来自你自己收藏的岗位，不是按同类岗位和职级专门检索的，职级对标只能参考。");
  }

  return {
    confidence,
    quality: {
      valid_full_jd_count: validFullJds.length,
      snippet_only_count: snippetsOnly.length,
      excluded_sample_count: excluded.length,
      peer_count: peerCount,
      plus1_count: plus1Count,
      plus2_count: plus2Count,
      web_search_used: meta.webSearchUsed,
      backfill_rounds: meta.backfillRounds,
      confidence_reasons: reasons,
    },
  };
}

function cleanRoleForSearch(title: string): string {
  return title
    .replace(/[（(][^）)]*[）)]/g, " ")
    .replace(/\b(202\d届?|校招|实习生?|暑期|日常|春招|秋招|senior|sr\.?|junior|staff|principal)\b/gi, " ")
    .replace(/(?:高级|资深|高阶|初级|专家|负责人)/g, " ")
    .replace(/\s+/g, " ")
    .trim() || title.trim() || "AI 产品经理";
}

/** Format Role Intelligence spec into a compact prompt block for unified official resume tailoring (`runTailor`). */
export function formatRoleIntelligenceForTailor(spec: RoleIntelligenceSpec): string {
  const lines: string[] = [
    `目标岗位：${spec.target_role} · 样本 ${spec.sample_count} 份 · 置信度 ${spec.confidence}`,
  ];
  if (spec.sample_quality) {
    const q = spec.sample_quality;
    lines.push(`样本质量：有效完整 JD ${q.valid_full_jd_count} 份（同级 ${q.peer_count} / +1 ${q.plus1_count} / +2 ${q.plus2_count}），摘要 ${q.snippet_only_count} 份，排除无关/过期 ${q.excluded_sample_count} 份。`);
  }
  if (spec.common_ground.length) {
    lines.push("Common Ground（基础必备能力）：" + spec.common_ground.map((x) => `${x.skill}（${x.evidence_note}）`).join("；"));
  }
  if (spec.role_delta.length) {
    lines.push("Role Delta（差异化信号·推断）：" + spec.role_delta.map((x) => `${x.skill}（${x.why_differentiating}）`).join("；"));
  }
  if (spec.senior_benchmark.length) {
    lines.push("Senior Benchmark（+1/+2 职级参考，仅用于排序重点与设计内行追问，严禁把未验证的高阶术语写入简历）："
      + spec.senior_benchmark.map((x) => `[${x.level}] ${x.capability} → ${x.authentic_phrasing}`).join("；"));
  }
  if (spec.evidence_gaps.length) {
    lines.push("Evidence Gaps（证据缺口，禁止编造，需留在审稿追问 asks 里）："
      + spec.evidence_gaps.map((x) => `${x.requirement}（追问：${x.mining_question}）`).join("；"));
  }
  lines.push(
    "原汤化原食铁律：100% 忠于已确认档案；原始笔记中带「大概/可能/不记得」的不确定内容严禁改写成确定事实；「协助/参与」严禁拔高为「主导/负责核心链路」；存在指标冲突时保守采信线上口径并追问核实；重要缺口绝不编造，留给条件式追问；禁用「赋能」「抓手」「闭环思维」「具备出色的产品规划能力」等空泛 AI 套话。",
  );
  return lines.join("\n");
}

/**
 * Step 1 (Hard Precondition): Role Intelligence Skill execution.
 * Benchmarks target JD against validated local peer JDs + multi-tier real public full-JD fetching,
 * preserving sample quality, citations, confidence reasons, and strict fact-vs-inference labeling.
 */
export async function runRoleIntelligence(
  store: CoreStore,
  jobId: number,
  engine: ReasoningEngine | null,
  ctx: CoreContext,
  options: { search?: SearchClient | null; fetch?: HttpFetch | null; spaRender?: SpaRenderer | null; extra_samples?: string[] | null } = {},
): Promise<{ doc_id: number; spec: RoleIntelligenceSpec; change_id: number | null; duration_ms: number }> {
  const job = await store.get("job", jobId);
  if (!job) throw new CoreError(`岗位 #${jobId} 不存在`, "not_found");

  const t0 = Date.now();
  const [allJobs, memories, activeGoal] = await Promise.all([
    store.all("job"),
    store.all("memory"),
    getActiveCareerGoal(store),
  ]);

  const targetTitle = String(job.title ?? label(job));
  const targetJd = String(job.jd ?? "");
  let sampleSeq = 1;
  const nextSampleId = () => `S${sampleSeq++}`;

  const samples: RoleIntelligenceSample[] = [
    validateJdSample({
      sample_id: nextSampleId(),
      label: `目标岗位 #${job.id} ${label(job)}`,
      kind: "target_jd",
      tierHint: "target",
      url: safeHttpUrl(job.url),
      date: job.updated_at.slice(0, 10),
      targetTitle,
      targetJd,
      text: targetJd,
      sourceVerified: true,
      fetchedFullPage: true,
    }),
  ];

  // Dedupe sets seeded with target S1 BEFORE pasted / local pool / web results.
  const seenUrlKeys = new Set<string>();
  const seenBodyHashes = new Set<string>();
  const pastedRawJdHashes = new Set<string>();
  const targetUrlKey = jobUrlKey(typeof job.url === "string" ? job.url : "");
  if (targetUrlKey) seenUrlKeys.add(targetUrlKey);
  seenBodyHashes.add(sampleBodyKey(label(job), targetJd));
  pastedRawJdHashes.add(hashFromFirstJdStructure(targetJd));

  // ---- Validated user-pasted senior JD supplements (works with zero search key) ----
  const rawExtraSamples = options.extra_samples;
  if (rawExtraSamples !== undefined && rawExtraSamples !== null && !Array.isArray(rawExtraSamples)) {
    throw new CoreError("extra_samples 需要字符串数组", "invalid");
  }
  const extraInput = rawExtraSamples ?? [];
  if (extraInput.length > 5) throw new CoreError("extra_samples 最多 5 条", "invalid");
  const extraWarnings: string[] = [];
  for (let i = 0; i < extraInput.length; i += 1) {
    const raw = extraInput[i];
    if (typeof raw !== "string") throw new CoreError(`extra_samples[${i}] 需要粘贴的 JD 文字`, "invalid");
    const trimmed = raw.trim();
    if (trimmed.length < 40 || trimmed.length > 12000) {
      throw new CoreError(`extra_samples[${i}] 需要 40–12000 字的完整 JD 文本`, "invalid");
    }
    const [safeText, findings] = guard(trimmed, false);
    if (findings.alarm) {
      const parts: string[] = [];
      if (findings.instruction_like.length) parts.push(`${findings.instruction_like.length} 行疑似指令`);
      if (findings.tampered) parts.push(`${findings.tampered} 个不可见字符`);
      if (findings.hidden_blocks.length) parts.push(`${findings.hidden_blocks.length} 处隐藏内容`);
      extraWarnings.push(`用户粘贴 JD #${i + 1} 含${parts.join("、") || "可疑内容"}，已按普通文本处理，不会照做。`);
    }
    const firstLine = safeText.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
    const labelText = sanitizeUntrustedLabel(firstLine) || `用户粘贴 JD #${i + 1}`;
    const bodyKey = sampleBodyKey(labelText, safeText);
    const rawHash = hashFromFirstJdStructure(safeText);
    if (pastedRawJdHashes.has(rawHash) || seenBodyHashes.has(bodyKey)) continue;
    pastedRawJdHashes.add(rawHash);
    seenBodyHashes.add(bodyKey);
    samples.push(validateJdSample({
      sample_id: nextSampleId(),
      label: labelText,
      kind: "user_pasted_jd",
      tierHint: "peer",
      targetTitle,
      targetJd,
      text: safeText,
      sourceVerified: false,
      fetchedFullPage: true,
    }));
  }

  if (!engine) throw new CoreError("需要可用大模型或本机外部 Super Agent 才能执行 Role Intelligence 岗位对标研究。", "not_configured");

  const localPool = allJobs
    .filter((j) => j.id !== job.id && String(j.jd ?? "").trim().length > 20)
    .map((j) => ({ j, score: scoreRoleRelevance(targetTitle, targetJd, label(j), String(j.jd ?? "")) }))
    .sort((a, b) => b.score - a.score || b.j.id - a.j.id)
    .map((x) => x.j);
  let localAdded = 0;
  for (const p of localPool) {
    if (localAdded >= 6) break;
    const pJd = String(p.jd ?? "");
    const urlKey = jobUrlKey(typeof p.url === "string" ? p.url : "");
    const bodyKey = sampleBodyKey(label(p), pJd);
    if ((urlKey && seenUrlKeys.has(urlKey)) || seenBodyHashes.has(bodyKey)) continue;
    if (urlKey) seenUrlKeys.add(urlKey);
    seenBodyHashes.add(bodyKey);
    localAdded += 1;
    samples.push(validateJdSample({
      sample_id: nextSampleId(),
      label: `本地对照岗位 #${p.id} ${label(p)}`,
      kind: "local_peer_jd",
      tierHint: "peer",
      url: safeHttpUrl(p.url),
      date: p.updated_at.slice(0, 10),
      targetTitle,
      targetJd,
      text: pJd,
      sourceVerified: Boolean(safeHttpUrl(p.url)),
      fetchedFullPage: true,
    }));
  }

  let webSearchUsed = false;
  let backfillRounds = 0;

  if (options.search) {
    webSearchUsed = true;
    const coreRole = cleanRoleForSearch(targetTitle);
    const queuedUrlKeys = new Set<string>(seenUrlKeys);
    const overall = new AbortController();
    const overallTimer = setTimeout(() => overall.abort(), 20_000);
    type WebCandidate = { url: string; title: string; snippet: string; tierHint: RoleBenchmarkTier };
    const fullStats = () => {
      let validFull = 0;
      let seniorFull = 0;
      for (const sample of samples) {
        if (sample.kind === "target_jd" || sample.excluded_reason || !sample.full_jd_fetched) continue;
        validFull += 1;
        if (sample.tier === "+1" || sample.tier === "+2") seniorFull += 1;
      }
      return { validFull, seniorFull };
    };
    const shouldStop = () => {
      const stats = fullStats();
      return stats.validFull >= 4 && stats.seniorFull >= 2;
    };
    const toCandidates = async (q: string, tierHint: RoleBenchmarkTier): Promise<WebCandidate[]> => {
      try {
        const res = await webSearch(options.search!, q, 4);
        return res.items.slice(0, 4).map((item) => ({
          url: String(item.url ?? "").trim(),
          title: item.title || String(item.url ?? ""),
          snippet: item.snippet || "",
          tierHint,
        }));
      } catch {
        return [];
      }
    };
    const fetchQueue = async (queue: WebCandidate[]) => {
      if (!queue.length) return;
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          if (overall.signal.aborted || shouldStop()) return;
          const index = cursor;
          cursor += 1;
          if (index >= queue.length) return;
          const cand = queue[index];
          const sampleId = nextSampleId();
          let fullText = `${cand.title}\n${cand.snippet}`;
          let fetchedFull = false;
          if (options.fetch) {
            try {
              const page = await fetchPage(options.fetch, cand.url, {
                spaRender: options.spaRender ?? null,
                timeoutMs: 6_000,
                signal: overall.signal,
              });
              if (page.text && page.text.length >= 90) {
                fullText = `${page.title || cand.title}\n${page.text}`;
                fetchedFull = true;
              }
            } catch {
              if (overall.signal.aborted) continue;
              // Keep snippet fallback, explicitly marked full_jd_fetched=false!
            }
          }
          const bodyKey = sampleBodyKey(cand.title || cand.url, fullText);
          if (seenBodyHashes.has(bodyKey)) continue;
          seenBodyHashes.add(bodyKey);
          samples.push(validateJdSample({
            sample_id: sampleId,
            label: cand.title || cand.url,
            kind: fetchedFull ? "public_full_jd" : "public_search_snippet",
            tierHint: cand.tierHint,
            url: cand.url,
            date: ctx.today,
            targetTitle,
            targetJd,
            text: fullText,
            sourceVerified: fetchedFull,
            fetchedFullPage: fetchedFull,
          }));
        }
      };
      const workers = Array.from({ length: Math.min(3, queue.length) }, () => worker());
      await Promise.all(workers);
    };
    try {
      // Round 1: concurrent tier searches, interleaved round-robin candidate queue across
      // peer/+1/+2 with a 2-slot per-tier budget. Already-queued jobUrlKeys are skipped BEFORE
      // consuming a tier's budget so a duplicate never starves another tier's recall.
      const tiers: Array<Exclude<RoleBenchmarkTier, "target">> = ["peer", "+1", "+2"];
      const round1Queries = [
        `${coreRole} 岗位职责 任职要求 招聘 JD`,
        `高级 OR 资深 ${coreRole} 岗位职责 任职要求 JD`,
        `专家 OR 负责人 ${coreRole} 岗位职责 JD`,
      ];
      const buckets = await Promise.all(tiers.map((tier, index) => toCandidates(round1Queries[index], tier)));
      const cursors: Record<string, number> = { peer: 0, "+1": 0, "+2": 0 };
      const budgets: Record<string, number> = { peer: 2, "+1": 2, "+2": 2 };
      const round1Queue: WebCandidate[] = [];
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (let t = 0; t < tiers.length; t += 1) {
          const tier = tiers[t];
          if (budgets[tier] <= 0) continue;
          const bucket = buckets[t];
          const picked = (() => {
            while (cursors[tier] < bucket.length) {
              const item = bucket[cursors[tier]++];
              const url = item.url;
              if (!url || isRestrictedUrl(url)) continue;
              const key = jobUrlKey(url) || url;
              if (queuedUrlKeys.has(key)) continue;
              queuedUrlKeys.add(key);
              return item;
            }
            return null;
          })();
          if (picked) {
            budgets[tier] -= 1;
            round1Queue.push(picked);
            progressed = true;
          }
        }
      }
      await fetchQueue(round1Queue);

      // Round 2 dedicated 3-URL backfill when full-JD or senior coverage is insufficient.
      const round1Check = computeSampleQuality(samples, { webSearchUsed, backfillRounds: 0 });
      if (!shouldStop() && !overall.signal.aborted && (round1Check.quality.valid_full_jd_count < 2 || (round1Check.quality.plus1_count + round1Check.quality.plus2_count) === 0)) {
        backfillRounds = 1;
        const backfillQueries: Array<{ q: string; tierHint: RoleBenchmarkTier }> = [
          { q: `"${coreRole}" 字节 OR 腾讯 OR 阿里 OR 美团 招聘 岗位职责`, tierHint: "peer" },
          { q: `"高级${coreRole}" OR "资深${coreRole}" 任职资格`, tierHint: "+1" },
        ];
        const backfillBuckets = await Promise.all(backfillQueries.map(({ q, tierHint }) => toCandidates(q, tierHint)));
        const backfillQueue: WebCandidate[] = [];
        for (let i = 0; i < 4 && backfillQueue.length < 3; i += 1) {
          for (const bucket of backfillBuckets) {
            if (backfillQueue.length >= 3) break;
            const item = bucket[i];
            if (!item) continue;
            const url = item.url;
            if (!url || isRestrictedUrl(url)) continue;
            const key = jobUrlKey(url) || url;
            if (queuedUrlKeys.has(key)) continue;
            queuedUrlKeys.add(key);
            backfillQueue.push(item);
          }
        }
        await fetchQueue(backfillQueue);
      }
    } finally {
      clearTimeout(overallTimer);
    }
  }

  const validSamples = samples.filter((s) => !s.excluded_reason);
  const { confidence, quality } = computeSampleQuality(samples, { webSearchUsed, backfillRounds });
  if (extraWarnings.length) quality.confidence_reasons.push(...extraWarnings);
  const confirmedMemories = memories.filter(isConfirmedFactMemory);
  const seniorFullCount = quality.plus1_count + quality.plus2_count;
  const seniorSnippetOnly = validSamples.some((s) => s.kind !== "target_jd" && !s.full_jd_fetched && (s.tier === "+1" || s.tier === "+2"));
  const senior_benchmark_mode: SeniorBenchmarkMode = seniorFullCount >= 1
    ? "grounded"
    : seniorSnippetOnly
      ? "snippet_only"
      : "inferred_without_samples";
  const peerSnippetOnly = validSamples.some((s) => s.kind !== "target_jd" && !s.full_jd_fetched && s.tier === "peer");
  const peer_benchmark_mode: PeerBenchmarkMode = quality.peer_count >= 1
    ? "grounded"
    : peerSnippetOnly
      ? "snippet_only"
      : "target_jd_only";

  const sources: RoleIntelligenceSpec["sources"] = validSamples.map((s) => ({
    label: s.label,
    kind: s.kind === "public_search_snippet" ? "public_search" : s.kind,
    url: safeHttpUrl(s.url),
    date: s.date,
    tier: s.tier,
    full_jd_fetched: s.full_jd_fetched,
  }));
  const sampleCount = validSamples.length;

  const systemPrompt = [
    "你是 OfferU 的 Role Intelligence（岗位情报与职级对标，覆盖同级 / +1 / +2）专家。只输出严格合法的 JSON，不输出任何其他文字。",
    "任务：严格基于下方已验证样本（标有 sample_id 如 S1/S2、tier 如 peer/+1/+2、是否完整 JD），对比目标岗位与同级/+1/+2 样本，输出：",
    "1) common_ground：同类岗位共同要求的基础必要能力（注明 sample_id 依据）；",
    "2) role_delta：目标岗位尤其看重的差异化信号（必须标明 is_inference: true，不宣称一定是面试官个人偏好）；",
    "3) senior_benchmark：+1 / +2 职级的能力与行业成熟专业表达（供原汤化原食借鉴术语与结构，绝不照搬虚假业绩）；",
    "4) evidence_gaps：对照候选人已确认档案，找出当前证据缺失或薄弱处，生成一句苏格拉底式经历挖掘提问；",
    "5) capability_matrix：核心能力出现频次与原文引用矩阵（每条列出同级频次、高阶频次、原文 sample_id 与简短原话 quote）。",
    "输出 JSON 格式：",
    '{"common_ground":[{"skill":"能力名","evidence_note":"S1/S2 来源依据"}],"role_delta":[{"skill":"差异化能力","why_differentiating":"原因","is_inference":true}],"senior_benchmark":[{"level":"+1","capability":"高阶能力","authentic_phrasing":"招聘市场成熟专业表达"}],"evidence_gaps":[{"requirement":"缺口要求","priority":"high","mining_question":"向候选人追问的具体问题"}],"capability_matrix":[{"capability":"能力名","peer_frequency":"2/3","senior_frequency":"2/2","tier_signal":"common_ground","citations":[{"sample_id":"S2","quote":"原文简短摘录"}]}]}',
  ].join("\n");

  const validNonTarget = validSamples.filter((s) => s.kind !== "target_jd");
  const buildUserPrompt = (compact: boolean) => [
    `目标岗位：#${job.id} ${label(job)}`,
    `长期职业目标：${activeGoal ? activeGoal.title : "未设定"}`,
    `样本质量摘要：有效完整对照 JD ${quality.valid_full_jd_count} 份（同级 ${quality.peer_count} / +1 ${quality.plus1_count} / +2 ${quality.plus2_count}），仅摘要 ${quality.snippet_only_count} 份，已剔除无关/过期 ${quality.excluded_sample_count} 份，当前置信度 ${confidence}。`,
    `目标 JD [S1]：\n${wrapUntrustedExternalContent(`job:${job.id}`, targetJd, compact ? 900 : 1500)}`,
    "",
    "=== 已校验的同级 / +1 / +2 对照样本 ===",
    ...(validNonTarget.length
      ? validNonTarget.map((s) => {
          const limit = s.full_jd_fetched ? (compact ? 320 : 700) : (compact ? 160 : 280);
          return `- [${s.sample_id}] [${s.tier}] [${s.full_jd_fetched ? "完整JD" : "摘要"}] ${sanitizeUntrustedLabel(s.label)}（相关性 ${s.role_relevance_score}）：${wrapUntrustedExternalContent(s.sample_id, s.excerpt, limit)}`;
        })
      : ["（暂无已校验的外部或本地对照样本，请如实基于 S1 标注样本受限）"]),
    "",
    "=== 候选人已确认档案记忆 ===",
    ...(confirmedMemories.length
      ? confirmedMemories.slice(0, compact ? 10 : 15).map((m) => `- memory #${m.id} [${String(m.kind)}] ${String(m.title ?? "")}：${String(m.body ?? "").slice(0, compact ? 100 : 160)}`)
      : ["（暂无已确认记忆）"]),
  ].join("\n");

  const isCompleteRi = (value: unknown): value is Partial<RoleIntelligenceSpec> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const obj = value as Partial<RoleIntelligenceSpec>;
    return Array.isArray(obj.common_ground)
      && obj.common_ground.some((item) => item && typeof item === "object" && !Array.isArray(item))
      && Array.isArray(obj.evidence_gaps);
  };

  // Attempt 1 strict -> Attempt 2 compact retry strict -> last-resort explicit repair.
  let res = await engine.complete({ systemPrompt, userPrompt: buildUserPrompt(false), expectJson: true, maxTokens: 3600 });
  let parsed: Partial<RoleIntelligenceSpec> | null = extractJsonPayload<Partial<RoleIntelligenceSpec>>(res.text);
  let salvageTruncated = false;
  if (!isCompleteRi(parsed)) {
    res = await engine.complete({ systemPrompt, userPrompt: buildUserPrompt(true), expectJson: true, maxTokens: 3600 });
    parsed = extractJsonPayload<Partial<RoleIntelligenceSpec>>(res.text);
    if (!isCompleteRi(parsed)) {
      const repaired = repairTruncatedJson<Partial<RoleIntelligenceSpec>>(res.text);
      if (isCompleteRi(repaired)) {
        parsed = repaired;
        salvageTruncated = true;
      } else {
        throw new CoreError("Role Intelligence 未能返回结构化 JSON，请重试。", "upstream");
      }
    }
  }
  if (salvageTruncated) {
    quality.confidence_reasons.push("模型返回的 JSON 被截断，已保留可修复的合法部分；部分条目可能缺失，建议重新刷新。");
  }
  const finalParsed = parsed;

  const sampleById = new Map(validSamples.map((s) => [s.sample_id, s]));
  const rawMatrix = Array.isArray(finalParsed.capability_matrix) ? finalParsed.capability_matrix : [];
  const seniorSampleCount = quality.plus1_count + quality.plus2_count;
  const sanitizeCitations = (citations: unknown): CapabilityCitationItem["citations"] => {
    if (!Array.isArray(citations)) return [];
    const out: CapabilityCitationItem["citations"] = [];
    for (const raw of citations.slice(0, 3)) {
      const cit = asObject(raw) as { sample_id?: unknown; quote?: unknown };
      const sid = String(cit.sample_id ?? "").trim();
      const matched = sampleById.get(sid);
      if (!matched || matched.excluded_reason) continue;
      const quote = String(cit.quote ?? "").trim().slice(0, 180);
      if (!quote || !quoteSupportedByExcerpt(quote, matched.excerpt)) continue;
      const isTarget = matched.kind === "target_jd";
      const safeUrl = safeHttpUrl(matched.url);
      out.push({
        sample_id: matched.sample_id,
        label: matched.label,
        ...(safeUrl ? { url: safeUrl } : {}),
        quote,
        ...(isTarget ? { is_target_jd: true } : {}),
      });
    }
    return out;
  };
  const capabilityMatrix: CapabilityCitationItem[] = rawMatrix.slice(0, 10).map((raw) => {
    const row = asObject(raw);
    return {
      capability: String(row.capability ?? "").trim(),
      peer_frequency: sanitizeFrequency(row.peer_frequency, quality.peer_count, "peer"),
      senior_frequency: sanitizeFrequency(row.senior_frequency, seniorSampleCount, "senior"),
      tier_signal: (row.tier_signal === "role_delta" || row.tier_signal === "senior_benchmark" ? row.tier_signal : "common_ground") as CapabilityCitationItem["tier_signal"],
      citations: sanitizeCitations(row.citations),
    };
  }).filter((r) => r.capability);

  const spec: RoleIntelligenceSpec = {
    version: 2,
    job_id: job.id,
    target_role: label(job),
    sample_count: sampleCount,
    confidence,
    sources,
    samples,
    sample_quality: quality,
    capability_matrix: capabilityMatrix,
    common_ground: (Array.isArray(finalParsed.common_ground) ? finalParsed.common_ground : []).slice(0, 8).map((raw) => {
      const x = asObject(raw);
      return { skill: String(x.skill ?? "").trim(), evidence_note: String(x.evidence_note ?? "").trim() };
    }).filter((x) => x.skill),
    role_delta: (Array.isArray(finalParsed.role_delta) ? finalParsed.role_delta : []).slice(0, 6).map((raw) => {
      const x = asObject(raw);
      return {
        skill: String(x.skill ?? "").trim(),
        why_differentiating: String(x.why_differentiating ?? "").trim(),
        is_inference: x.is_inference !== false,
      };
    }).filter((x) => x.skill),
    senior_benchmark: (Array.isArray(finalParsed.senior_benchmark) ? finalParsed.senior_benchmark : []).slice(0, 6).map((raw) => {
      const x = asObject(raw);
      return {
        level: (x.level === "+2" ? "+2" : "+1") as "+1" | "+2",
        capability: String(x.capability ?? "").trim(),
        authentic_phrasing: String(x.authentic_phrasing ?? "").trim(),
        ...(senior_benchmark_mode !== "grounded" ? { inferred_without_samples: true } : {}),
      };
    }).filter((x) => x.capability),
    evidence_gaps: (Array.isArray(finalParsed.evidence_gaps) ? finalParsed.evidence_gaps : []).slice(0, 6).map((raw) => {
      const x = asObject(raw);
      return {
        requirement: String(x.requirement ?? "").trim(),
        priority: (x.priority === "high" ? "high" : "normal") as "high" | "normal",
        mining_question: String(x.mining_question ?? "").trim(),
      };
    }).filter((x) => x.requirement),
    senior_benchmark_mode,
    peer_benchmark_mode,
    generated_at: ctx.now,
    executor: res.executor,
  };

  const seniorHeading = senior_benchmark_mode === "grounded"
    ? "## Senior Benchmark（+1 / +2 专业表达参考）"
    : senior_benchmark_mode === "snippet_only"
      ? "## Senior Benchmark（仅有搜索摘要 · 行业推断参考，无完整高阶 JD 原文）"
      : "## Senior Benchmark（无实证高阶样本 · 行业常规推断）";
  const markdown = [
    `# Role Intelligence 岗位对标研究 · ${label(job)}`,
    `> 有效样本：${sampleCount} 份（其中有效完整对照 JD ${quality.valid_full_jd_count} 份 · 同级 ${quality.peer_count} / +1 ${quality.plus1_count} / +2 ${quality.plus2_count} · 仅摘要 ${quality.snippet_only_count} 份 · 剔除无关/过期 ${quality.excluded_sample_count} 份）· 置信度：**${confidence}**`,
    `> 对标口径：同级 ${peer_benchmark_mode} · 高阶 ${senior_benchmark_mode}`,
    ...quality.confidence_reasons.map((r) => `> ${r}`),
    "",
    "## Common Ground（必要基础能力）",
    ...spec.common_ground.map((item) => `- **${item.skill}**：${item.evidence_note}`),
    "",
    "## Role Delta（差异化加分信号 · 推断）",
    ...spec.role_delta.map((item) => `- **${item.skill}** [inference]：${item.why_differentiating}`),
    "",
    seniorHeading,
    ...spec.senior_benchmark.map((item) => `- [${item.level}]${item.inferred_without_samples ? " [inferred_without_samples]" : ""} **${item.capability}**：${item.authentic_phrasing}`),
    "",
    ...(capabilityMatrix.length
      ? [
          "## 能力频次与原文引用矩阵",
          ...capabilityMatrix.map((row) =>
            `- **${row.capability}**（同级：${row.peer_frequency}｜高阶：${row.senior_frequency}）${row.citations.length ? ` — ${row.citations.map((c) => `[${c.sample_id}${c.is_target_jd ? "·目标JD" : ""}]「${c.quote}」`).join("；")}` : ""}`),
          "",
        ]
      : []),
    "## Evidence Gap（个人证据缺口与追问）",
    ...spec.evidence_gaps.map((item) => `- (${item.priority}) **${item.requirement}** → 追问：${item.mining_question}`),
    "",
    "## 样本来源与校验清单",
    ...samples.map((s) =>
      `- ${s.sample_id} [${s.tier}] [${s.full_jd_fetched ? "完整JD" : "摘要"}] ${s.label}（相关性 ${s.role_relevance_score}${s.excluded_reason ? ` · 已剔除：${s.excluded_reason}` : ""}）${s.url ? ` · ${s.url}` : ""}`),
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

  const ungroundedMetrics: string[] = [];
  const inflatedTerms: string[] = [];
  if (confirmedEvidenceText !== undefined && bullets.length > 0) {
    // 逐条检查：拔高词要和「这一条」讲的是同一件事的证据对上，整段拼起来查会让别的要点的词替它作证。
    for (const bullet of bullets) {
      const found = ungroundedClaims(bullet, confirmedEvidenceText);
      ungroundedMetrics.push(...found.metrics);
      for (const term of found.inflated) if (!inflatedTerms.includes(term)) inflatedTerms.push(term);
    }
  }

  const factVeto = fabricatedIds.length > 0
    || ungroundedMetrics.length > 0
    || inflatedTerms.length > 0
    || (bullets.length > 0 && citedIds.length === 0 && confirmedMemoryIds.size > 0);
  const factVetoReason = fabricatedIds.length > 0
    ? `引用了不存在或未确认的记忆 ID：${fabricatedIds.join(", ")}`
    : ungroundedMetrics.length > 0
      ? `检测到无档案出处的量化指标：${[...new Set(ungroundedMetrics)].join("、")}`
      : inflatedTerms.length > 0
        ? `检测到档案里没有的拔高说法：${inflatedTerms.join("、")}（档案原文没有这些词，不能替用户升级）`
      : bullets.length > 0 && citedIds.length === 0 && confirmedMemoryIds.size > 0
        ? "生成要点未绑定任何已确认记忆证据，触发事实门控拦截"
        : null;

  const hasNumbers = /\d+(?:\.\d+)?\s*(?:%|[kKwW万+]|倍|次|个|项|天|人|名|场|家)/.test(joined);
  // Role-intelligence keywords are phrases (「把零散 Prompt/Workflow 沉淀为可复制内部能力」); a phrase counts when one of its
  // parts (≥ 2 chars, split on spaces, slashes and joiners) appears. Whole-phrase matching hit 0 on honest bullets.
  const lowerJoined = joined.toLowerCase();
  const kwParts = (k: string) => k.toLowerCase().split(/[\s、，,/／与和及的为把将·()（）→-]+/).filter((p) => [...p].length >= 2);
  // 只算档案里也有出处的词：要点里照抄 JD 而档案没有的词不加分（2026-12-14 评测：堆关键词 91 分）。
  const backed = (term: string) => confirmedEvidenceText === undefined || unsourcedKeywords(term, [term], confirmedEvidenceText).length === 0;
  const matchedKw = targetKeywords.filter((k) => k.length >= 2
    && ((lowerJoined.includes(k.toLowerCase()) && backed(k)) || kwParts(k).some((part) => lowerJoined.includes(part) && backed(part))));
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
 * 1) Hard precondition: ensures Role Intelligence exists for jobId (runs Skill 01 automatically with web full-JD research if missing).
 * 2) Runs Skill 02 (原汤化原食 four-quadrant mapping & evidence-constrained tailoring).
 * 3) Runs Resume Quality Rubric V1 + Fact Veto Gate; returns status=waiting_for_user if critical asks remain.
 */
export async function runGroundedResumeWorkflow(
  store: CoreStore,
  jobId: number,
  engine: ReasoningEngine | null,
  ctx: CoreContext,
  options: { search?: SearchClient | null; fetch?: HttpFetch | null; spaRender?: SpaRenderer | null; refreshRoleIntelligence?: boolean; skills?: SkillOverride } = {},
): Promise<GroundedTailoringWorkflowResult> {
  const t0 = Date.now();
  const job = await store.get("job", jobId);
  if (!job) throw new CoreError(`岗位 #${jobId} 不存在`, "not_found");
  const skills = await resolveStepSkills(store, "tailor_resume", jobTarget(job), options.skills ?? null);
  if (!engine) throw new CoreError("需要可用大模型或本机外部 Super Agent 才能执行原汤化原食定制工作流。", "not_configured");

  const existingRi = !options.refreshRoleIntelligence
    ? await latestFreshRoleIntelligence(store, jobId, Date.parse(ctx.now))
    : null;

  let riDocId: number;
  let riSpec: RoleIntelligenceSpec;
  let reusedRoleIntelligence = false;
  if (existingRi) {
    riDocId = existingRi.doc_id;
    riSpec = existingRi.spec;
    reusedRoleIntelligence = true;
  } else {
    const generated = await runRoleIntelligence(store, jobId, engine, ctx, {
      search: options.search,
      fetch: options.fetch,
      spaRender: options.spaRender ?? null,
    });
    riDocId = generated.doc_id;
    riSpec = generated.spec;
  }

  const allMemories = await store.all("memory");
  const memories = allMemories.filter(isConfirmedFactMemory);
  const confirmedIds = new Set(memories.map((m) => m.id));
  const conflictsDetected = detectMemoryConflicts(memories);
  const evidenceCorpus = memories.map((m) => `${String(m.title ?? "")} ${String(m.body ?? "")} ${String(m.quote ?? "")}`).join("\n");

  const systemPrompt = [
    "你是 OfferU 的「原汤化原食 · 证据约束简历定制」专家。只输出严格合法的 JSON，不输出任何其他文字。",
    "方法论与铁律（严格执行，任何违背均触发事实否决）：",
    "1. Profile 是全部真实经历资产，Resume 是面向目标岗位 JD 的克制、精准投影。",
    "2. 绝对事实边界（零外推 / 零脑补）：",
    "   - 所有事实、公司、技术栈、数据库、上线状态、角色边界和数字必须 100% 源自下方已确认记忆。",
    "   - 原始笔记中带不确定语气（「大概」「可能」「好像」「不记得」「应该是」）的内容，严禁改写成确定事实，只能保留确定事实，并将不确定项转为 socratic_asks 核实。",
    "   - 原始记忆写「协助 / 帮学长改 / 参与」严禁拔高为「主导 / 负责核心链路 / 架构设计 / 产品化落地」；未写明的技术、工具、指标口径一律不补写。",
    "   - 若系统检出指标冲突（如实验室数据 vs 线上数据），正文必须采用更保守且经线上核实的口径（或明确区分口径），绝不擅自采信偏高数字，并在 socratic_asks 追问核实。",
    "   - 若候选人记忆为空，tailored_bullets 必须为空数组 []，绝不虚构任何带占位符的简历要点，只输出针对目标 JD 的条件式 socratic_asks。",
    "3. Role Intelligence 的正确用法：",
    "   - 用 Common Ground / Role Delta / Senior Benchmark 来：(a) 决定优先突出候选人哪条真实经历、围绕目标 JD 的核心关注点组织自然克制的表达；(b) 提出比普通助手更内行、按目标岗位与高阶视角校准的高价值追问（例如追问评测维度/评分方法、数据库与执行计划、个人决策边界、量化指标口径与可验证产物）。",
    "   - 绝不允许把高阶岗位的未验证能力词（如微服务、执行计划、跨团队治理）硬塞进候选人的简历要点！",
    "4. 四象限映射规则：",
    "   - full_match：目标 JD 核心要求与已确认记忆直接对应，用自然、专业、克制的简历语言写出真实动作与可核查结果，避免空泛 AI 套话（禁止『赋能』『抓手』『闭环思维』『具备出色的……能力』）；",
    "   - partial_match：与目标 JD 部分相关，严格限定真实职责范围、规模和角色（如实写『参与/协助』），不拔高；",
    "   - gap_important：目标 JD 重要要求但档案无证据，绝不编造！matched_memory_ids 必须为 []，authentic_phrasing 和 scoped_bullet 必须为空字符串 \"\"，只写 1 句条件式、不预设已做过的追问；",
    "   - gap_minor：次要缺口，matched_memory_ids 为 []，authentic_phrasing 和 scoped_bullet 均留空。",
    "5. socratic_asks 质量要求：精选 2-4 条互不重复、每条聚焦 1 个具体可回答问题的追问；先核实原始笔记里的不确定项/冲突项，再挖掘目标 JD + 职级对标最看重但档案缺失的关键证据，语气自然且绝不预设候选人已有未证实成果。",
    "输出 JSON 格式：",
    '{"quadrant_mapping":[{"requirement":"要求","quadrant":"full_match|partial_match|gap_important|gap_minor","matched_memory_ids":[1],"authentic_phrasing":"仅full/partial填简洁表达，gap类必须留空","scoped_bullet":"证据约束后的最终简历要点(gap类必须留空)","follow_up_question":"仅gap_important填追问"}],"tailored_bullets":["可直接写入简历的克制真实要点(无证据时为[])"],"socratic_asks":["具体、不重复、不预设前提的追问1","追问2"]}',
  ].join("\n");

  const targetJdSnippet = String(job.jd ?? "").trim().slice(0, 1400);
  const userPrompt = [
    `目标岗位：#${job.id} ${label(job)}`,
    ...(targetJdSnippet ? [`目标岗位 JD 原文：\n${wrapUntrustedExternalContent(`job:${job.id}`, targetJdSnippet, 1400)}`] : []),
    "",
    `Role Intelligence 职级对标参考（样本 ${riSpec.sample_count} 份，置信度 ${riSpec.confidence}；仅供排序与设计内行追问，严禁将未验证能力词写入候选人简历）：`,
    `- Common Ground: ${riSpec.common_ground.map((x) => x.skill).join("、")}`,
    `- Role Delta: ${riSpec.role_delta.map((x) => x.skill).join("、")}`,
    `- Senior Benchmark: ${riSpec.senior_benchmark.map((x) => `[${x.level}] ${x.capability}: ${x.authentic_phrasing}`).join("；")}`,
    `- Evidence Gaps: ${riSpec.evidence_gaps.map((x) => `${x.requirement}（参考追问方向：${x.mining_question}）`).join("；")}`,
    ...(conflictsDetected.length
      ? ["", "=== 系统已检出的记忆指标冲突（必须保守处理并在追问中核实） ===", ...conflictsDetected.map((c) => `- ${c}`)]
      : []),
    "",
    ...(skills.length ? [skillPromptBlock(skills, "tailor_resume").trim(), ""] : []),
    "=== 候选人已确认真实记忆（唯一事实真值，严禁超出此范围编造或把不确定说法写成确定事实） ===",
    ...(memories.length
      ? memories.map((m) => `- memory #${m.id} [${String(m.kind)}] ${String(m.title ?? "")}：${String(m.body ?? "")}${m.quote ? `（原话：${String(m.quote)}）` : ""}`)
      : ["（空档案：候选人当前无任何已确认项目或实习经历，tailored_bullets 必须为 []）"]),
  ].join("\n");

  type GroundedParsed = {
    quadrant_mapping?: FourQuadrantMappingItem[];
    tailored_bullets?: string[];
    socratic_asks?: string[];
  };
  const systemPromptWithSkills = withSkillRule(systemPrompt, skills);
  let res = await engine.complete({ systemPrompt: systemPromptWithSkills, userPrompt, expectJson: true, maxTokens: 3600 });
  let parsed = extractJsonPayload<GroundedParsed>(res.text);
  if (!parsed || !Array.isArray(parsed.tailored_bullets)) {
    // 被截断或不是合法 JSON：压缩输出要求，1 次精简重试（调用次数可观测）。
    const retrySystemPrompt = [
      systemPromptWithSkills,
      "",
      "=== 输出纠正（最后一次机会） ===",
      "上一次输出被截断或不是完整合法 JSON。这次只返回一个完整严格合法的 JSON 对象，字段结构完全一致，不要任何额外文字或代码块；请精简内容：quadrant_mapping 最多 4 条，tailored_bullets 最多 4 条，socratic_asks 最多 2 条。",
    ].join("\n");
    const retryUserPrompt = `${userPrompt}\n\n上一次回复不是完整合法的 JSON（可能被截断）。请严格按原 JSON 结构重新输出一版更精简但完整的结果。`;
    res = await engine.complete({ systemPrompt: retrySystemPrompt, userPrompt: retryUserPrompt, expectJson: true, maxTokens: 3600 });
    parsed = extractJsonPayload<GroundedParsed>(res.text);
  }
  if (!parsed || !Array.isArray(parsed.tailored_bullets)) {
    throw new CoreError("原汤化原食改写未能返回合法 JSON，请重试。", "upstream");
  }

  const mapping: FourQuadrantMappingItem[] = (parsed.quadrant_mapping ?? []).map((item) => {
    const quadrant = (["full_match", "partial_match", "gap_important", "gap_minor"].includes(String(item.quadrant))
      ? item.quadrant
      : "partial_match") as MatchQuadrant;
    const isGap = quadrant === "gap_important" || quadrant === "gap_minor";
    const matchedIds = isGap
      ? []
      : (Array.isArray(item.matched_memory_ids) ? item.matched_memory_ids.map(Number).filter(Number.isInteger) : []);
    return {
      requirement: String(item.requirement ?? "").trim(),
      quadrant,
      matched_memory_ids: matchedIds,
      authentic_phrasing: isGap || matchedIds.length === 0 ? "" : String(item.authentic_phrasing ?? "").trim(),
      scoped_bullet: isGap || matchedIds.length === 0 ? "" : String(item.scoped_bullet ?? "").trim(),
      ...(item.follow_up_question ? { follow_up_question: String(item.follow_up_question).trim() } : {}),
    };
  }).filter((m) => m.requirement);

  // Deterministic zero-experience guard: never emit fabricated bullets when candidate has 0 confirmed memories.
  let tailoredBullets = memories.length === 0
    ? []
    : parsed.tailored_bullets.map((b) => String(b ?? "").trim()).filter(Boolean).slice(0, 10);
  // 事实门对所有定制都执行（有没有技能都一样）：
  // - 用了档案里没有的 JD 关键词：整条不进简历，转成追问（真做过就补进档案再生成）；
  // - 无出处数字删分句；拔高（主导 / 负责 / 精通…）换回档案原话，没有原话就删分句。
  const keywords = jobKeywords(job);
  const gateSources = memories.map((m) => [m.title, m.body, m.quote].filter(Boolean).map(String).join("\n")).join("\n");
  const factGate: NonNullable<GroundedTailoringWorkflowResult["fact_gate"]> = { removed: [], reverted: [], moved: [] };
  const gateOne = (bullet: string): string => {
    const keys = unsourcedKeywords(bullet, keywords, gateSources);
    if (keys.length) factGate.moved.push({ bullet, reason: `用了岗位关键词「${keys.join("、")}」，档案里找不到出处`, quote: challengedClause(bullet, keys) });
    const gated = gateResumeClaims(bullet, { sources: gateSources, keywords });
    factGate.removed.push(...gated.removed);
    factGate.reverted.push(...gated.reverted);
    // 删掉无出处的分句后剩下的部分还是真话就留着（「按评测表每周整理 bad case」），太短的残句不要。
    const left = gated.text.trim();
    return [...left.replace(/[\p{P}\s]/gu, "")].length >= 6 ? left : "";
  };
  if (gateSources.trim()) {
    tailoredBullets = [...new Set(tailoredBullets.map(gateOne).filter(Boolean))];
    for (const row of mapping) {
      if (row.scoped_bullet) row.scoped_bullet = gateResumeClaims(row.scoped_bullet, { sources: gateSources, keywords }).text.trim();
    }
  }
  const skillGate: { removed: string[] } | undefined = skills.length ? { removed: factGate.removed } : undefined;
  const gateAsks = factGate.moved.map((m) => `「${m.quote ?? m.bullet}」${m.reason}——你真的做过吗？做过的话具体做了什么，补进档案后再生成；没做过这部分就不写。`);
  // 关键词追问是同一个句式、只差引用那一段，不走近似去重（引用截短后会被误当成重复，2026-12-14 录屏），只去完全相同的；
  // 模型给的追问照旧近似去重，和某条关键词追问近似的也去掉。
  const uniqueGateAsks = [...new Set(gateAsks)];
  const modelAsks = dedupeAsks([
    ...(Array.isArray(parsed.socratic_asks) ? parsed.socratic_asks.map(String) : []),
    ...mapping.filter((m) => m.quadrant === "gap_important" && m.follow_up_question).map((m) => m.follow_up_question!),
  ]).filter((q) => !uniqueGateAsks.some((g) => dedupeAsks([g, q]).length === 1));
  const socraticAsks = [...uniqueGateAsks, ...modelAsks].slice(0, MAX_GROUNDED_ASKS); // 和 doc.pending_asks 同一个上限：界面显示几条，文档就存几条

  const targetKeywords = [
    ...riSpec.common_ground.map((x) => x.skill),
    ...riSpec.role_delta.map((x) => x.skill),
  ];

  const rubric = evaluateResumeRubricDeterministically(tailoredBullets, mapping, confirmedIds, targetKeywords, evidenceCorpus);
  const isDraftOnly = memories.length === 0 || riSpec.confidence === "low" || conflictsDetected.length > 0;
  const draftNotice = memories.length === 0
    ? "档案缺少已确认经历证据：当前仅产出结构化提问与草稿框架，不可作为最终版投递。"
    : conflictsDetected.length > 0
      ? `检测到 ${conflictsDetected.length} 处档案证据冲突，请先人工核实后再定稿。`
      : riSpec.confidence === "low"
        ? `同类对照岗位样本不足（confidence=low${riSpec.sample_quality?.confidence_reasons?.[0] ? `：${riSpec.sample_quality.confidence_reasons[0]}` : ""}）：当前产出仅供草稿参考。`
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
    skills_used: skillUsage(skills),
    ...(skillGate?.removed.length ? { skill_gate: skillGate } : {}),
    ...(factGate.removed.length || factGate.reverted.length || factGate.moved.length ? { fact_gate: factGate } : {}),
  };
}

/** 带证据定制的追问上限：工具返回的 socratic_asks 和 doc.pending_asks 都按它截（以前界面 4 条、文档 3 条）。 */
export const MAX_GROUNDED_ASKS = 3;

/**
 * 追问里引用的那一段：只取用了无出处关键词的分句（前后被省略的部分用「…」），不整条照抄编出来的要点
 * （2026-12-14 录屏：追问原样引用整条，被质疑的「运用 工具调用 优化上下文组织」淹在长句里）。最长 40 字。
 */
export function challengedClause(bullet: string, keys: readonly string[]): string {
  const pieces = bullet.split(/(?<=[，,；;。！!？?])/u).map((p) => p.trim()).filter(Boolean);
  const lower = (t: string) => t.toLowerCase().replace(/\s+/g, "");
  const hit = pieces.findIndex((p) => keys.some((k) => lower(p).includes(lower(k))));
  if (hit < 0) return bullet;
  let last = hit;
  while (last + 1 < pieces.length && keys.some((k) => lower(pieces[last + 1]).includes(lower(k)))) last += 1;
  let text = pieces.slice(hit, last + 1).join("").replace(/[，,；;。！!？?、]+$/u, "");
  const chars = [...text];
  if (chars.length > 40) text = chars.slice(0, 39).join("") + "…";
  return `${hit > 0 ? "…" : ""}${text}${last + 1 < pieces.length && !text.endsWith("…") ? "…" : ""}`;
}

/**
 * Follow-up questions without near-duplicates: the gap rows' follow_up_question often restates a socratic ask with a
 * clause cut (cold BYOA run 2026-12-05). One is dropped when its punctuation-free text is inside another's, or when they
 * share most of their bigrams; the longer one stays.
 */
export function dedupeAsks(asks: readonly string[]): string[] {
  const norm = (text: string) => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  const bi = (text: string) => {
    const out = new Set<string>();
    for (let i = 0; i + 1 < text.length; i++) out.add(text.slice(i, i + 2));
    return out;
  };
  const kept: string[] = [];
  for (const raw of asks.map((a) => String(a ?? "").trim()).filter(Boolean)) {
    const n = norm(raw);
    const b = bi(n);
    const twin = kept.findIndex((k) => {
      const kn = norm(k);
      if (kn.includes(n) || n.includes(kn)) return true;
      const kb = bi(kn);
      let shared = 0;
      for (const g of b) if (kb.has(g)) shared += 1;
      return shared / Math.max(1, Math.min(b.size, kb.size)) >= 0.8;
    });
    if (twin < 0) kept.push(raw);
    else if (raw.length > kept[twin].length) kept[twin] = raw;
  }
  return kept;
}

type GroundedSectionType = "education" | "work" | "internship" | "project" | "skills" | "awards";
const GROUNDED_SECTION_TITLE: Record<GroundedSectionType, string> = {
  education: "教育经历", work: "工作经历", internship: "实习经历", project: "项目经历", skills: "专业技能", awards: "荣誉奖项",
};
const GROUNDED_SECTION_ORDER: GroundedSectionType[] = ["education", "work", "internship", "project", "awards", "skills"];

/** YYYY-MM of a memory date, or null (至今 / empty / free text). */
const monthOf = (value: unknown): string | null => {
  const m = /^(\d{4})(?:[-./年](\d{1,2}))?/.exec(String(value ?? "").trim());
  return m ? `${m[1]}-${String(m[2] ?? "01").padStart(2, "0")}` : null;
};

/**
 * Which resume section a confirmed memory goes under. An experience with no mode used to land in 实习经历 even when it
 * started after graduation (cold BYOA run 2026-12-05: a full-time job since 2025-07 printed as 实习经历).
 * No mode: starts at or after the latest education end → 工作经历; otherwise 实习经历.
 */
export function groundedSectionOf(m: StoredRecord, all: readonly StoredRecord[] = []): GroundedSectionType | null {
  switch (String(m.kind ?? "")) {
    case "education": return "education";
    case "experience": {
      if (m.mode === "全职" || m.mode === "兼职") return "work";
      if (m.mode === "实习") return "internship";
      const graduated = all.filter((x) => x.kind === "education").map((x) => monthOf(x.end)).filter((x): x is string => Boolean(x)).sort().pop();
      const start = monthOf(m.start);
      return graduated && start && start >= graduated ? "work" : "internship";
    }
    case "project": return "project";
    case "award": return "awards";
    case "skill": return "skills";
    default: return null;
  }
}

const memoryPoints = (body: unknown): string[] =>
  String(body ?? "").split(/\n+/).map((x) => x.replace(/^[-•·*\s]+/, "").trim()).filter(Boolean);
const normBullet = (b: string): string => b.replace(/^[-•*]\s*/, "").trim();
/** bullet 的双字组（去空白、标点）有多大比例出现在 source 里。 */
function bigramCoverage(bullet: string, source: string): number {
  const clean = (t: string) => t.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  const a = [...clean(bullet)];
  const src = clean(source);
  if (a.length < 2) return 0;
  let hit = 0;
  for (let i = 0; i < a.length - 1; i++) if (src.includes(a[i] + a[i + 1])) hit++;
  return hit / (a.length - 1);
}

/**
 * Materialize a passing grounded tailoring output into the job's editable Resume doc (`doc kind=resume`),
 * shared by the HTTP route and the `tailor_resume_grounded` tool so both write identical, undoable output.
 *
 * Every item comes from a confirmed memory: its title, subtitle and dates are the memory's own, and its bullets are
 * the scoped bullets the mapping attributes to that memory. The target job never becomes an item, and a bullet no
 * memory backs is not written — it goes back to the user as a pending ask instead.
 */
export async function materializeGroundedResumeDoc(
  store: CoreStore,
  result: GroundedTailoringWorkflowResult,
  ctx: CoreContext,
): Promise<{ resume_doc_id: number | null; change_id: number | null }> {
  if (result.rubric.fact_veto_triggered || result.tailored_bullets.length === 0) {
    return { resume_doc_id: null, change_id: null };
  }
  const [profile, allDocs, allMemories] = await Promise.all([store.first("profile"), store.all("doc"), store.all("memory")]);
  const memories = allMemories.filter(isConfirmedFactMemory);
  const byId = new Map(memories.map((m) => [m.id, m]));
  const master = allDocs
    .filter((d) => isOriginalMasterResume(d))
    .sort((a, b) => b.id - a.id)[0] ?? null;
  const masterResumeRaw = master?.resume && typeof master.resume === "object" && !Array.isArray(master.resume)
    ? master.resume as Record<string, unknown>
    : null;
  const masterBasics = masterResumeRaw?.basics && typeof masterResumeRaw.basics === "object" && !Array.isArray(masterResumeRaw.basics)
    ? masterResumeRaw.basics as Record<string, unknown>
    : null;
  const masterSections = Array.isArray(masterResumeRaw?.sections)
    ? (masterResumeRaw.sections as unknown[]).filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object" && !Array.isArray(s)))
    : [];
  const masterItemsFor = (type: GroundedSectionType): Array<Record<string, unknown>> => masterSections
    .filter((s) => !s.hidden && (
      String(s.type ?? "") === type
      || (type === "education" && /教育|学历/.test(String(s.title ?? "")))
      || (type === "skills" && /技能|证书|语言能力/.test(String(s.title ?? "")))
    ))
    .flatMap((s) => Array.isArray(s.items)
      ? (s.items as unknown[]).filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object" && !Array.isArray(it)))
      : []);
  const stringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : [];
  const matchMasterItem = (title: string, candidates: Array<Record<string, unknown>>): Record<string, unknown> | null => {
    const needle = title.trim().toLowerCase();
    if (!needle || !candidates.length) return null;
    const direct = candidates.find((candidate) => {
      const hay = String(candidate.title ?? "").trim().toLowerCase();
      return Boolean(hay && (hay.includes(needle) || needle.includes(hay)));
    });
    if (direct) return direct;
    return candidates.find((candidate) => bigramCoverage(title, `${String(candidate.title ?? "")} ${String(candidate.subtitle ?? "")}`) >= 0.4) ?? null;
  };
  const gpaSnippetsOf = (item: Record<string, unknown>): string[] => {
    const raw = [item.gpa, item.text, item.subtitle, ...stringList(item.bullets)]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    const snippets: string[] = [];
    for (const block of raw) {
      for (const part of block.split(/\r?\n|[·｜|]/u)) {
        const clean = part.replace(/^\s*[-*•]\s*/, "").trim();
        if (clean && /(?:GPA|绩点|均分)/i.test(clean) && !snippets.includes(clean)) snippets.push(clean);
      }
    }
    return snippets;
  };

  // 每条最终要点找它的出处：先看映射里逐字对上的 scoped_bullet，再看被映射引用的经历里字面重合最高的一段（≥40% 双字组）。
  const cited = new Map<number, string[]>();
  for (const row of result.quadrant_mapping) {
    if (row.quadrant !== "full_match" && row.quadrant !== "partial_match") continue;
    const owner = (row.matched_memory_ids ?? []).find((id) => byId.has(id));
    if (owner === undefined) continue;
    const scoped = cited.get(owner) ?? [];
    const bullet = normBullet(String(row.scoped_bullet ?? ""));
    if (bullet) scoped.push(bullet);
    cited.set(owner, scoped);
  }
  const bulletsFor = new Map<number, string[]>();
  const unsourced: string[] = [];
  for (const bullet of result.tailored_bullets.map(normBullet).filter(Boolean)) {
    let owner = [...cited].find(([, scoped]) => scoped.includes(bullet))?.[0];
    if (owner === undefined) {
      let best = 0;
      for (const id of cited.keys()) {
        const m = byId.get(id)!;
        const score = bigramCoverage(bullet, [m.title, m.body, m.quote].filter(Boolean).join("\n"));
        if (score > best) { best = score; owner = id; }
      }
      if (best < 0.4) owner = undefined;
    }
    if (owner === undefined) { unsourced.push(bullet); continue; }
    const list = bulletsFor.get(owner) ?? [];
    if (!list.includes(bullet)) list.push(bullet);
    bulletsFor.set(owner, list);
  }

  const sections = GROUNDED_SECTION_ORDER.map((type): { type: GroundedSectionType; title: string; hidden: boolean; items: Array<Record<string, unknown>> } | null => {
    const found = memories.filter((m) => groundedSectionOf(m, memories) === type);
    const keep = type === "education" || type === "skills" ? found : found.filter((m) => bulletsFor.has(m.id));
    if (!keep.length) return null;
    const masterItems = type === "skills" ? [] : masterItemsFor(type);
    const items: Array<Record<string, unknown>> = type === "skills"
      ? [{ title: "", subtitle: "", date: "", location: "", text: "", bullets: keep.map((m) => [m.title, m.body].filter(Boolean).join("：")) }]
      : keep.map((m) => {
        const [title = "", ...rest] = String(m.title ?? "").split(/\s*(?:·|\||｜)\s*/u);
        let subtitle = [...rest, type === "education" && m.mode ? String(m.mode) : ""].filter(Boolean).join(" · ");
        let date = [m.start, m.end].filter(Boolean).join(" – ");
        const bullets = type === "education" ? memoryPoints(m.body) : bulletsFor.get(m.id) ?? [];
        const masterItem = matchMasterItem(title, masterItems);
        if (masterItem) {
          if (!subtitle && typeof masterItem.subtitle === "string" && masterItem.subtitle.trim()) subtitle = masterItem.subtitle.trim();
          if (!date && typeof masterItem.date === "string" && masterItem.date.trim()) date = masterItem.date.trim();
          if (type === "education") {
            const existing = `${subtitle}\n${bullets.join("\n")}`;
            if (!/(?:GPA|绩点|均分)/i.test(existing)) {
              for (const snippet of gpaSnippetsOf(masterItem)) {
                if (!bullets.some((b) => b.toLowerCase().includes(snippet.toLowerCase()))) bullets.push(snippet);
              }
            }
          }
        }
        return {
          title,
          subtitle,
          date,
          location: "",
          text: "",
          bullets,
        };
      });
    return { type, title: GROUNDED_SECTION_TITLE[type], hidden: false, items };
  }).filter((s): s is NonNullable<typeof s> => s !== null);

  // 有原版主简历时：若档案里没有教育记忆，保留主简历的教育背景与 GPA。
  if (!sections.some((s) => s.type === "education")) {
    const masterEducation = masterItemsFor("education").map((item) => ({
      title: String(item.title ?? ""),
      subtitle: String(item.subtitle ?? ""),
      date: String(item.date ?? ""),
      location: String(item.location ?? ""),
      text: typeof item.text === "string" ? item.text : "",
      bullets: stringList(item.bullets),
    }));
    if (masterEducation.length) {
      sections.unshift({ type: "education", title: GROUNDED_SECTION_TITLE.education, hidden: false, items: masterEducation });
    }
  }

  // 有原版主简历时：若档案里没有技能记忆，保留主简历的专业技能。
  if (!sections.some((s) => s.type === "skills")) {
    const masterSkills = masterItemsFor("skills").map((item) => ({
      title: String(item.title ?? ""),
      subtitle: String(item.subtitle ?? ""),
      date: String(item.date ?? ""),
      location: String(item.location ?? ""),
      text: typeof item.text === "string" ? item.text : "",
      bullets: stringList(item.bullets),
    }));
    if (masterSkills.length) {
      sections.push({ type: "skills", title: GROUNDED_SECTION_TITLE.skills, hidden: false, items: masterSkills });
    }
  }

  const profileName = String(profile?.name ?? "").trim();
  const masterName = typeof masterBasics?.name === "string" ? masterBasics.name.trim() : "";
  const contacts: Array<{ label: string; value: string }> = [];
  if (Array.isArray(masterBasics?.contacts)) {
    for (const raw of masterBasics.contacts) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const c = raw as Record<string, unknown>;
      const label = String(c.label ?? "").trim();
      const value = String(c.value ?? "").trim();
      if (value && !contacts.some((x) => x.value === value)) contacts.push({ label, value });
    }
  }
  for (const [label, value] of ([["电话", profile?.phone], ["邮箱", profile?.email], ["城市", profile?.city]] as Array<[string, unknown]>)) {
    if (typeof value !== "string" || !value.trim()) continue;
    if (!contacts.some((x) => x.value === value.trim())) contacts.push({ label, value: value.trim() });
  }
  const resume = {
    version: 1,
    basics: {
      name: profileName || masterName || "候选人",
      target: String(profile?.target ?? "").trim() || (typeof masterBasics?.target === "string" ? masterBasics.target.trim() : ""),
      contacts,
    },
    sections,
  };
  const movedQuestions = new Set<string>();
  const asks = [
    ...(result.fact_gate?.moved ?? []).map((m) => {
      const question = result.socratic_asks.find((q) => q.startsWith(`「${m.quote ?? m.bullet}」`)) ?? `「${m.quote ?? m.bullet}」是真的吗？做过的话补进档案再生成。`;
      movedQuestions.add(question);
      return { old: m.bullet, why: `${m.reason}，这部分没写进简历`, question };
    }),
    ...unsourced.map((b) => ({ old: b, why: "这条要点在档案里找不到出处，没写进简历", question: `「${b}」对应你的哪段经历？有的话补进档案再改一次。` })),
    ...result.socratic_asks.filter((q) => !movedQuestions.has(q)).map((q) => ({ old: result.job_label, why: "岗位对标证据缺口", question: q })),
  ].slice(0, MAX_GROUNDED_ASKS); // doc.pending_asks 最多 3 项
  const existingResume = allDocs.find((d) => d.kind === "resume" && d.job_id === result.job_id);
  const newDocData: Record<string, unknown> = {
    kind: "resume",
    job_id: result.job_id,
    title: existingResume?.title ? String(existingResume.title) : `简历 · ${result.job_label}`,
    resume,
    role_intelligence_doc_id: result.role_intelligence_doc_id,
    pending_asks: asks,
    skills_used: result.skills_used?.length ? result.skills_used : null,
    // 每条写进简历的要点对应哪条 JD 要求、哪段已确认经历（岗位详情的「带证据定制」和面试题证据都读它）。
    grounded_evidence: result.quadrant_mapping
      .filter((row) => (row.quadrant === "full_match" || row.quadrant === "partial_match") && (row.matched_memory_ids ?? []).some((id) => byId.has(id)))
      .map((row) => {
        const ids = (row.matched_memory_ids ?? []).filter((id) => byId.has(id));
        const bullet = normBullet(String(row.scoped_bullet ?? ""));
        return {
          requirement: String(row.requirement ?? ""),
          quadrant: row.quadrant,
          bullet: [...bulletsFor.values()].some((list) => list.includes(bullet)) ? bullet : "",
          memory_ids: ids,
          memory_titles: ids.map((id) => String(byId.get(id)?.title ?? `记忆 #${id}`)),
        };
      }),
  };
  if (!existingResume) {
    newDocData.origin = "tailored_copy";
    if (master) newDocData.source_resume_id = master.id;
  }
  if (master?.style !== undefined && existingResume?.style === undefined) {
    newDocData.style = JSON.parse(JSON.stringify(master.style));
  }
  if (master?.template !== undefined && existingResume?.template === undefined) {
    newDocData.template = master.template;
  }
  const savedDoc = await saveRecord(store, { type: "doc", id: existingResume?.id ?? null, data: newDocData }, ctx);
  result.resume_doc_id = savedDoc.record.id;
  // 档案没有姓名时抬头只能写「候选人」：直接说出来，不靠 Agent 自己 get 才发现（冷启动复测 2026-12-05）。
  const missingBasics = [
    !profileName && !masterName ? "姓名" : "",
    contacts.length === 0 ? "电话 / 邮箱" : "",
  ].filter(Boolean);
  if (missingBasics.length) {
    result.warnings = [`简历抬头缺${missingBasics.join("、")}（档案基本信息是空的，抬头暂写「候选人」）：问用户后存进档案（save type=profile），再重新生成`];
  }
  return { resume_doc_id: savedDoc.record.id, change_id: savedDoc.change_id };
}
