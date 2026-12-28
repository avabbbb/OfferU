// Cursor-Style Grounded Resume Diff & Peer/+1/+2 Role Intelligence Engine.
// Pure TypeScript — zero node:*, zero DOM, zero React.
//
// First Principles:
//   1. Never force binary "accept all or throw away" rewrites: emit surgical bullet-by-bullet hunks.
//   2. Every tailored metric or claim MUST carry clickable Provenance Citations pointing to the
//      exact confirmed career memory (memory_id + verbatim quote). Zero hallucinated numbers!
//   3. Missing JD skills with no confirmed evidence are NEVER fabricated into bullets; they surface
//      honestly in `role_intelligence.evidence_gaps` with Socratic questions.
//   4. Applying accepted hunks writes through `saveRecord` with a real undoable `change_id`.

import { label } from "../labels";
import { saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import { checkResumeFacts } from "../resume/verify";
import { AI_FLUFF_PATTERNS, isConfirmedFactMemory, latestFreshRoleIntelligence, type PeerBenchmarkMode, type SeniorBenchmarkMode } from "./role-intelligence";

export interface ProvenanceCitation {
  memory_id: number;
  title: string;
  kind: string;
  quote: string;
  verified: true;
}

export interface ResumeDiffHunk {
  id: string;
  section_id: string;
  section_title: string;
  item_id: string;
  item_title: string;
  bullet_index: number;
  before_text: string;
  after_text: string;
  quadrant: "full_match" | "partial_match" | "gap_important";
  quadrant_label: string;
  why_changed: string;
  jd_keywords_hit: string[];
  citations: ProvenanceCitation[];
  fact_gate: {
    passed: boolean;
    factuality_score: number;
    blocked_claims: string[];
    ai_fluff_removed: string[];
  };
  score_gain: number;
}

export interface RoleIntelBriefCard {
  common_ground: Array<{ skill: string; why: string }>;
  senior_plus_one: Array<{ level: "+1" | "+2"; capability: string; phrasing: string; inferred_without_samples?: boolean }>;
  evidence_gaps: Array<{ requirement: string; honest_question: string }>;
  source_mode?: "verified_ri" | "heuristic_fallback";
  sample_count?: number;
  valid_full_jd_count?: number;
  confidence?: "high" | "medium" | "low";
  senior_benchmark_mode?: SeniorBenchmarkMode;
  peer_benchmark_mode?: PeerBenchmarkMode;
  doc_id?: number;
  citations?: Array<{ sample_id: string; label: string; url?: string; quote: string; is_target_jd?: boolean }>;
  role_delta?: Array<{ skill: string; why_differentiating: string; is_inference: boolean }>;
}

/**
 * Resolve the truthful Role Intelligence card for a job: prefer the newest fresh (<= 14 days)
 * Role Intelligence doc via latestFreshRoleIntelligence() (NaN-safe, falls back to updated_at),
 * else return the caller's heuristic fallback explicitly tagged heuristic_fallback.
 */
export async function resolveRoleIntelligenceCard(
  store: CoreStore,
  job: StoredRecord,
  fallback: RoleIntelBriefCard,
  nowMs: number = Date.now(),
): Promise<RoleIntelBriefCard> {
  const fresh = job.id ? await latestFreshRoleIntelligence(store, job.id, nowMs) : null;
  if (!fresh) return { ...fallback, source_mode: "heuristic_fallback" };
  const spec = fresh.spec;
  const citations = (spec.capability_matrix ?? []).flatMap((row) => row.citations ?? []).slice(0, 8);
  return {
    common_ground: (spec.common_ground ?? []).map((item) => ({ skill: item.skill, why: item.evidence_note })),
    senior_plus_one: (spec.senior_benchmark ?? []).map((item) => ({
      level: item.level,
      capability: item.capability,
      phrasing: item.authentic_phrasing,
      ...(item.inferred_without_samples ? { inferred_without_samples: true } : {}),
    })),
    evidence_gaps: (spec.evidence_gaps ?? []).map((gap) => ({ requirement: gap.requirement, honest_question: gap.mining_question })),
    source_mode: "verified_ri",
    sample_count: spec.sample_count,
    valid_full_jd_count: spec.sample_quality?.valid_full_jd_count ?? Math.max(0, spec.sample_count - 1),
    confidence: spec.confidence,
    ...(spec.senior_benchmark_mode ? { senior_benchmark_mode: spec.senior_benchmark_mode } : {}),
    ...(spec.peer_benchmark_mode ? { peer_benchmark_mode: spec.peer_benchmark_mode } : {}),
    doc_id: fresh.doc_id,
    ...(citations.length ? { citations } : {}),
    ...(spec.role_delta?.length ? { role_delta: spec.role_delta.map((item) => ({ ...item })) } : {}),
  };
}

export interface ResumeDiffPreviewResult {
  doc_id: number;
  job_id: number;
  job_label: string;
  company: string;
  role_title: string;
  score_before: number;
  score_after_all: number;
  tokens_used: 0;
  elapsed_ms: number;
  factuality_summary: {
    passed: boolean;
    total_hunks: number;
    cited_hunks: number;
    blocked_hallucinations: number;
    ai_fluff_cleaned: number;
    /** 生成的候选改写里过了事实核对（checkResumeFacts，只拿这条原句和它引用的记忆当出处）的占比，0–100；没有候选时为 null。 */
    factuality_score: number | null;
    /** 参与核对的候选改写条数（含被拦下的）。 */
    checked_hunks: number;
  };
  role_intelligence: RoleIntelBriefCard;
  hunks: ResumeDiffHunk[];
}

interface RawResumeItem {
  id?: string;
  title?: string;
  subtitle?: string;
  date?: string;
  location?: string;
  bullets?: string[];
  text?: string;
}

interface RawResumeSection {
  id?: string;
  type?: string;
  title?: string;
  hidden?: boolean;
  items?: RawResumeItem[];
}

interface RawResume {
  version?: number;
  basics?: Record<string, unknown>;
  sections?: RawResumeSection[];
}

const JD_SKILL_CATALOG: Array<{ pattern: RegExp; name: string; peerWhy: string; plusOne: string; phrasing: string }> = [
  {
    pattern: /agent|智能体|工具链|编排|mcp/i,
    name: "AI Agent 工具链与编排",
    peerWhy: "能把大模型工具调用、状态恢复与多步任务跑通落地",
    plusOne: "强调工具网关稳定性、低延迟与可观测回滚机制",
    phrasing: "主导 Agent 工具链架构改造并量化延迟/成本收益",
  },
  {
    pattern: /kv|缓存|上下文|压缩|context|首字|延迟|性能|token\s*成本/i,
    name: "上下文压缩与 KV 缓存优化",
    peerWhy: "理解长上下文成本与首字延迟瓶颈",
    plusOne: "能用前缀复用、可逆折叠与真实 P95 指标证明工程深度",
    phrasing: "引入前缀复用与可逆上下文折叠，压降首字延迟与 Token 开销",
  },
  {
    pattern: /评测|eval|benchmark|幻觉|质量|门控|事实核验|准确率|bad\s*case/i,
    name: "评测基准与零编造质量门控",
    peerWhy: "上线 AI 功能前能用回归集量化效果而非凭感觉",
    plusOne: "建立可复现回归集 + 硬事实拦截门控，把风险压到可审计水平",
    phrasing: "搭建多场景回归评测与事实核验门控，将无依据编造率降至 0%",
  },
  {
    pattern: /高并发|分布式|微服务|redis|热点\s*key|qps|中间件|高可用|服务端|后端|后台|数据库|mysql|kafka|接口|存储/i,
    name: "高并发服务端与缓存架构",
    peerWhy: "具备扎实后端开发与流量峰值排障基本功",
    plusOne: "不仅实现接口，能说清缓存击穿/热点 Key 拆分与 SLA 兜底方案",
    phrasing: "设计高可用服务端与热点治理方案，保障峰值吞吐稳定",
  },
  {
    pattern: /\b(?:go|golang|python|typescript|java|rust|c\+\+)\b/i,
    name: "核心语言与工程交付",
    peerWhy: "贴合团队主技术栈，能快速上手生产代码库",
    plusOne: "结合类型安全、契约测试与端到端交付展现资深工程习惯",
    phrasing: "基于核心技术栈完成端到端生产交付并覆盖契约测试",
  },
  {
    pattern: /rag|检索|向量|召回|知识库|分块/i,
    name: "知识库维护与检索召回（RAG）",
    peerWhy: "理解知识库分层、分块召回排序与防幻觉校验流程",
    plusOne: "以真实召回率与 Bad Case 评测为先，持续降低答非所问与幻觉",
    phrasing: "围绕真实 Bad Case 评测优化知识库结构与检索召回策略",
  },
  {
    pattern: /小红书|社区|创作者|内容生态|内容运营|内容策略|舆情|粉丝|活动策划|策略运营|运营/i,
    name: "社区生态与内容策略运营",
    peerWhy: "能把社区内容信号、创作者反馈与用户活动转化为可落地的运营策略",
    plusOne: "建立内容选题、创作者激励与舆情响应的闭环 SOP，并用数据复盘验证效果",
    phrasing: "围绕社区内容生态与创作者运营沉淀可复用 SOP，并量化曝光/互动增长",
  },
  {
    pattern: /ooc|人设|玩家|游戏|二次元|世界观|角色设定|galgame/i,
    name: "玩家生态与 OOC 人设世界观治理",
    peerWhy: "理解玩家生态语境、角色设定边界与 OOC 风险控制",
    plusOne: "建立角色设定审校与防 OOC 边界规则，兼顾二创活跃度与世界观一致性",
    phrasing: "搭建玩家反馈聚类与防 OOC 审校流程，降低设定冲突与舆情风险",
  },
  {
    pattern: /产品|需求|prd|竞品|用户研究|立项|workflow|sop|规划|提效|交付|跨团队/i,
    name: "产品规划与跨团队提效闭环",
    peerWhy: "能独立拉通业务痛点、SOP 沉淀与研发/算法协同落地",
    plusOne: "以端到端交付周期与真实采纳率验证产品/流程价值",
    phrasing: "沉淀标准化 SOP 并拉通跨团队实现交付周期成倍提效",
  },
  {
    pattern: /数据分析|指标体系|数据复盘|看板|a\/b|ab\s*测试|实验设计|留存|转化率/i,
    name: "数据分析与实验复盘",
    peerWhy: "能围绕业务指标做数据拆解、看板监控与 A/B 实验复盘",
    plusOne: "能从口径治理、实验设计与归因分析给出可验证的增长建议",
    phrasing: "搭建核心指标看板与 A/B 实验复盘机制，用数据定位增长机会",
  },
  {
    pattern: /市场营销|品牌|投放|广告|seo|sem|获客|渠道/i,
    name: "市场增长与品牌投放",
    peerWhy: "理解获客漏斗、渠道投放与品牌内容传播",
    plusOne: "能用投放 ROI 与转化归因持续优化渠道组合和品牌声量",
    phrasing: "围绕目标客群制定投放与内容增长方案，并量化 ROI 提升",
  },
  {
    pattern: /金融|投研|风控|量化|估值|财务|审计|合规/i,
    name: "金融分析、风控与合规",
    peerWhy: "具备财务/业务分析基础与风险合规意识",
    plusOne: "能把数据模型、风险指标与合规审查落到可审计的业务流程",
    phrasing: "搭建财务/风控指标分析与合规审查流程，提升决策与审计效率",
  },
  {
    pattern: /设计|交互|视觉|ux|ui|figma|原型/i,
    name: "交互设计与视觉表达",
    peerWhy: "能把用户需求转化为清晰的信息架构、原型与视觉方案",
    plusOne: "以可用性测试与设计系统沉淀平衡体验、效率与一致性",
    phrasing: "主导信息架构与原型设计，并通过可用性测试验证体验提升",
  },
  {
    pattern: /嵌入式|硬件|芯片|电路|fpga|单片机|固件/i,
    name: "嵌入式与硬件系统工程",
    peerWhy: "理解软硬件协同、接口协议与功耗/稳定性约束",
    plusOne: "能完成驱动、固件与硬件联调并量化稳定性/功耗收益",
    phrasing: "完成嵌入式软硬件联调与性能/功耗优化并沉淀测试规范",
  },
  {
    pattern: /测试|qa|用例|自动化测试|回归测试|缺陷/i,
    name: "质量保障与自动化测试",
    peerWhy: "具备用例设计、回归验证与缺陷跟踪的基本功",
    plusOne: "建立分层自动化与质量门禁，用量化指标降低线上缺陷率",
    phrasing: "搭建分层自动化测试与质量门禁，持续压降漏测和线上缺陷",
  },
  {
    pattern: /销售|商务|客户成功|大客户|\bbd\b/i,
    name: "客户开拓与商务成单",
    peerWhy: "理解客户需求挖掘、方案沟通与成单推进",
    plusOne: "能用量化 pipeline 管理与客户成功指标沉淀可复制打法",
    phrasing: "负责重点客户需求挖掘与方案推进，量化续约/成单转化提升",
  },
  {
    pattern: /招聘|人力资源|\bhr\b|培训|组织发展|绩效/i,
    name: "人才招聘与组织发展",
    peerWhy: "理解岗位画像、招聘流程与候选人体验",
    plusOne: "能用漏斗数据与人才盘点优化招聘效率和员工成长机制",
    phrasing: "优化招聘漏斗与人才培养流程，量化到岗周期与留存改善",
  },
  {
    pattern: /教育|教研|课程|讲师|教学/i,
    name: "课程教研与教学交付",
    peerWhy: "能把知识体系拆解为可交付的课程与练习",
    plusOne: "以学习效果评测和学员反馈迭代课程内容与教学 SOP",
    phrasing: "搭建课程教研与学习效果评估体系，持续提升完课与满意度",
  },
  {
    pattern: /供应链|物流|采购|仓储|库存/i,
    name: "供应链与履约优化",
    peerWhy: "理解采购、库存与履约时效的协同关系",
    plusOne: "能用数据看板与 SOP 优化库存周转和履约成本",
    phrasing: "优化供应链排程与库存周转机制，量化履约时效与成本改善",
  },
  {
    pattern: /医疗|临床|生物|制药|药物|医学/i,
    name: "医疗健康与生命科学",
    peerWhy: "理解临床/研发流程与医疗数据合规要求",
    plusOne: "能结合真实临床或实验数据形成可验证的研究/产品结论",
    phrasing: "围绕真实临床/实验数据推进研究与流程优化，并量化关键指标",
  },
  {
    pattern: /法务|法律|合同|知识产权/i,
    name: "法务合规与合同风险",
    peerWhy: "具备合同审查、法律检索与风险识别基础",
    plusOne: "能沉淀条款审查清单与合规流程，量化风险拦截与效率提升",
    phrasing: "建立合同审查与合规风险清单，提升法务支持效率并降低风险",
  },
];

const WEAK_PHRASE_RE = /负责日常(?:功能|接口)?开发|参与了?部分|做了部分|完成了日常|赋能|抓手|闭环思维|深度理解/g;
const METRIC_RE = /(?<![A-Za-z0-9.])\d+(?:\.\d+)?\s*(?:%|倍|x|×|ms|s|天|小时|分钟|周|个月|月|年|人|名|个|次|家|套|篇|场|份|条|万|千|亿|k|K|\+)/g;
const STRUCTURED_HEAD_RE = /^\*{0,2}[^：:\n]{2,28}\*{0,2}[：:]/;

function cleanWeakPhrases(text: string): string {
  return text
    // 不升级程度：「参与了部分」只去掉「了」，不改成「负责推进」（2026-12-14 评测：参与→负责是拔高）。
    .replace(/参与了部分|做了部分/g, "参与部分")
    .replace(/负责日常(?:功能|接口)?开发|完成了日常/g, "负责落地")
    .replace(/赋能(?=工作|业务|团队|场景)/g, "落地")
    .replace(/赋能/g, "支持")
    .replace(/抓手|闭环思维|深度理解/g, "落地");
}

/** JD 真正命中的能力目录项；一个都没命中就是空，不拿目录前几项充数（否则会把 JD 里没有的标签写进简历）。 */
function extractMatchedCatalog(jdText: string) {
  return JD_SKILL_CATALOG.filter((item) => item.pattern.test(jdText));
}

function tokensOf(text: string): Set<string> {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();

  for (const part of lower.split(/[\s,，。、/|()（）[\]【】:：\-·]+/)) {
    if (part.length >= 2) tokens.add(part);
  }
  // Extract English words and Chinese 2-character bigrams so unspaced Chinese clauses match accurately.
  for (const m of lower.matchAll(/[a-z0-9+#.]{2,}/g)) {
    tokens.add(m[0]);
  }
  const cjkChunks = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const chunk of cjkChunks) {
    for (let i = 0; i < chunk.length - 1; i += 1) {
      tokens.add(chunk.slice(i, i + 2));
    }
  }
  return tokens;
}

function overlapScore(a: string, b: string): number {
  const haystack = b.toLowerCase();
  let score = 0;
  for (const t of tokensOf(a)) {
    if (haystack.includes(t)) score += 1;
  }
  return score;
}

function textCoverage(query: string, haystack: string): number {
  const tokens = tokensOf(query);
  if (tokens.size === 0) return 0;
  const hay = haystack.toLowerCase();
  let hit = 0;
  for (const t of tokens) {
    if (hay.includes(t)) hit += 1;
  }
  return hit / tokens.size;
}

function jdCoverage(catalog: typeof JD_SKILL_CATALOG, jdText: string, corpus: string): number {
  const lexical = textCoverage(jdText, corpus);
  if (catalog.length === 0) return lexical;
  const matched = catalog.filter((item) => item.pattern.test(corpus)).length;
  return (matched / catalog.length) * 0.65 + lexical * 0.35;
}

function resumeCorpus(raw: RawResume | null, replacements?: Map<string, string>): string {
  if (!raw) return "";
  const out: string[] = [];
  const basics = (raw.basics && typeof raw.basics === "object" ? raw.basics : {}) as Record<string, unknown>;
  for (const key of ["name", "target"]) {
    if (typeof basics[key] === "string" && basics[key]) out.push(String(basics[key]));
  }
  const contacts = basics.contacts;
  if (Array.isArray(contacts)) {
    for (const contact of contacts) {
      if (!contact || typeof contact !== "object") continue;
      const c = contact as Record<string, unknown>;
      out.push(String(c.label ?? ""), String(c.value ?? ""));
    }
  }
  for (const sec of raw.sections ?? []) {
    if (sec.hidden) continue;
    out.push(String(sec.title ?? ""));
    const secId = String(sec.id ?? "sec");
    for (const item of sec.items ?? []) {
      const itemId = String(item.id ?? "item");
      out.push(String(item.title ?? ""), String(item.subtitle ?? ""), String(item.date ?? ""), String(item.text ?? ""));
      const bullets = Array.isArray(item.bullets) ? item.bullets : [];
      for (let bIdx = 0; bIdx < bullets.length; bIdx += 1) {
        const before = String(bullets[bIdx] ?? "").trim();
        const key = `${secId}|${itemId}|${bIdx}|${before}`;
        out.push(replacements?.get(key) ?? before);
      }
    }
  }
  return out.join("\n");
}

function extractMetrics(text: string): string[] {
  return [...new Set([...text.matchAll(METRIC_RE)].map((m) => m[0]))];
}

function shortQuote(text: string, limit = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

/**
 * Extract the single best-matching concise clause from a potentially multi-bullet career memory
 * so a 5-bullet experience record never dumps all 5 lines into one resume bullet.
 */
/** 去掉句尾紧跟的「使用 / 采用 / 借助…」工具方法旁白（无量化结果时），让改写要点只保留可核对的结果句。 */
function trimMethodAside(sentence: string): string {
  const trimmed = sentence.trim();
  const match = /^(.*?)([。！？；]?)$/u.exec(trimmed);
  const body = match?.[1] ?? trimmed;
  const ending = match?.[2] ?? "";
  const clauses = body.split(/[，,]/).map((part) => part.trim()).filter(Boolean);
  if (clauses.length <= 1) return trimmed;
  while (clauses.length > 1) {
    const last = clauses[clauses.length - 1];
    if (/^(?:使用|采用|借助|利用)/u.test(last) && extractMetrics(last).length === 0) clauses.pop();
    else break;
  }
  return `${clauses.join("，")}${ending}`;
}

/**
 * Extract the single best-matching concise clause from a potentially multi-bullet career memory
 * so a 5-bullet experience record never dumps all 5 lines into one resume bullet.
 * 多行记忆先挑最匹配的一行；同一行里的多句再按「与原句重合度 + JD 相关 + 含真实指标」挑一句，避免整段照搬。
 */
function pickBestMemoryClause(memBody: string, beforeText: string, jdText: string): string {
  const rawLines = memBody
    .split(/\r?\n+/)
    .map((line) => line.replace(/^\s*(?:[-*•+]|\d+[.)、])\s*/, "").trim())
    .filter((line) => line.length >= 6);
  if (!rawLines.length) return memBody.replace(/\s+/g, " ").trim();
  const score = (unit: string) =>
    overlapScore(beforeText, unit) * 3 + overlapScore(jdText, unit) + (extractMetrics(unit).length > 0 ? 2 : 0);
  let bestLine = rawLines[0];
  let bestLineScore = -1;
  for (const line of rawLines) {
    const lineScore = score(line);
    if (lineScore > bestLineScore) {
      bestLineScore = lineScore;
      bestLine = line;
    }
  }
  const normalizedLine = bestLine.replace(/\s+/g, " ").trim();
  const sentences = (normalizedLine.match(/[^。！？；]+[。！？；]?/gu) ?? [normalizedLine]).map((s) => s.trim()).filter(Boolean);
  if (sentences.length <= 1) return trimMethodAside(normalizedLine);
  let bestSentence = sentences[0];
  let bestSentenceScore = -1;
  for (const sentence of sentences) {
    const sentenceScore = score(sentence);
    if (sentenceScore > bestSentenceScore) {
      bestSentenceScore = sentenceScore;
      bestSentence = sentence;
    }
  }
  return trimMethodAside(bestSentence);
}

/**
 * Build surgical Cursor-style bullet-by-bullet Red/Green Diff hunks + Peer/+1/+2 Role Intelligence
 * strictly grounded in the user's confirmed career memories (zero LLM call required, 0 hallucination).
 */
export async function buildGroundedResumeDiff(
  store: CoreStore,
  input: { docId: number; jobId: number },
): Promise<ResumeDiffPreviewResult> {
  const t0 = Date.now();
  const [doc, job, allMemories] = await Promise.all([
    store.get("doc", input.docId),
    store.get("job", input.jobId),
    store.all("memory"),
  ]);

  if (!doc || doc.kind !== "resume") {
    throw new CoreError(`找不到简历文档 #${input.docId}`, "not_found");
  }
  if (!job) {
    throw new CoreError(`找不到岗位 #${input.jobId}`, "not_found");
  }

  const company = String(job.company ?? "目标公司").trim();
  const roleTitle = String(job.title ?? "目标岗位").trim();
  const jobLabel = label(job);
  const jdText = `${company} ${roleTitle} ${String(job.jd ?? "")} ${Array.isArray(job.tags) ? job.tags.join(" ") : ""}`;

  const confirmedFacts = allMemories.filter(isConfirmedFactMemory);
  const jdCatalog = extractMatchedCatalog(jdText);

  // Build Role Intelligence (Common Ground + +1/+2 Senior Benchmark + Honest Evidence Gaps)
  const commonGround = jdCatalog.slice(0, 3).map((item) => ({
    skill: item.name,
    why: item.peerWhy,
  }));
  const seniorPlusOne: RoleIntelBriefCard["senior_plus_one"] = jdCatalog.slice(0, 2).map((item, idx) => ({
    level: idx === 0 ? "+1" : "+2",
    capability: item.plusOne,
    phrasing: item.phrasing,
  }));

  const factCorpus = confirmedFacts.map((m) => `${String(m.title ?? "")} ${String(m.body ?? "")}`).join(" ");
  const evidenceGaps: RoleIntelBriefCard["evidence_gaps"] = [];
  for (const item of jdCatalog) {
    if (!item.pattern.test(factCorpus)) {
      evidenceGaps.push({
        requirement: item.name,
        honest_question: `你档案里暂未记录「${item.name}」的真实项目数据——做过相关实验或课程项目吗？有的话先补进档案，绝不直接胡编进简历。`,
      });
    }
  }
  // 只按 JD 实际命中目录诚实地列缺口；没有缺口就留空，不塞跨领域兜底文案。
  const heuristicCard: RoleIntelBriefCard = {
    common_ground: commonGround,
    senior_plus_one: seniorPlusOne,
    evidence_gaps: evidenceGaps.slice(0, 2),
    source_mode: "heuristic_fallback",
  };
  const roleIntelCard = await resolveRoleIntelligenceCard(store, job, heuristicCard);
  // Extract editable bullets from doc.resume (or fallback to doc.body lines)
  const rawResume = (doc.resume && typeof doc.resume === "object" ? doc.resume : null) as RawResume | null;
  const sections = Array.isArray(rawResume?.sections) ? rawResume!.sections! : [];

  interface HunkCandidate {
    hunk: ResumeDiffHunk;
    relevance: number;
    catalogHits: number;
    order: number;
  }
  const candidates: HunkCandidate[] = [];
  let candidateOrder = 0;
  const usedMemoryIds = new Set<number>();
  const usedAfterTexts = new Set<string>();
  let fluffTotal = 0;
  let checkedHunks = 0;
  let blockedClaims = 0;

  for (const sec of sections) {
    if (sec.hidden) continue;
    const secId = String(sec.id ?? "sec");
    const secTitle = String(sec.title ?? "核心经历");
    const secType = String(sec.type ?? "");
    if (!["project", "internship", "work", "custom"].includes(secType)) continue;

    for (const item of sec.items ?? []) {
      const itemId = String(item.id ?? "item");
      const itemTitle = String(item.title ?? secTitle);
      const bullets = Array.isArray(item.bullets) ? item.bullets : [];

      for (let bIdx = 0; bIdx < bullets.length; bIdx += 1) {
        const beforeText = String(bullets[bIdx] ?? "").trim();
        if (!beforeText) continue;

        // Match the strongest confirmed career memory backing this specific bullet.
        // Weight bullet-level keywords 3x over shared project title and strongly prefer
        // unused memories so sibling bullets under one project NEVER duplicate rewrites.
        let bestMem: StoredRecord | null = null;
        let bestScore = -1;
        let bestBulletOverlap = 0;
        const itemContext = `${itemTitle} ${String(item.subtitle ?? "")}`;
        for (const mem of confirmedFacts) {
          if (String(mem.kind ?? "") === "preference") continue;
          const memText = `${String(mem.title ?? "")} ${String(mem.body ?? "")} ${Array.isArray(mem.tags) ? mem.tags.join(" ") : ""}`;
          // 不跨经历挪事实：记忆有标题时，标题要和这段经历（item 标题 / 副标题）对得上，才算这段经历的出处。
          const memTitle = String(mem.title ?? "").trim();
          if (memTitle && overlapScore(itemContext, memTitle) === 0 && overlapScore(memTitle, itemContext) === 0) continue;
          const bulletOverlap = overlapScore(beforeText, memText);
          const itemOverlap = overlapScore(itemContext, memText);
          const jdBonus = overlapScore(jdText, memText) > 0 ? 1 : 0;
          const unusedBonus = !usedMemoryIds.has(mem.id) && (bulletOverlap > 0 || itemOverlap > 0) ? 5 : 0;
          const sc = bulletOverlap * 4 + itemOverlap + jdBonus + unusedBonus;
          if (sc > bestScore && (bulletOverlap > 0 || itemOverlap > 0)) {
            bestScore = sc;
            bestBulletOverlap = bulletOverlap;
            bestMem = mem;
          }
        }
        const alreadyQuantifiedStructured = extractMetrics(beforeText).length > 0 && STRUCTURED_HEAD_RE.test(beforeText);
        // Detect weak phrases / AI fluff to clean
        const removedFluff = [
          ...AI_FLUFF_PATTERNS.filter((p) => beforeText.includes(p)),
          ...[...beforeText.matchAll(WEAK_PHRASE_RE)].map((m) => m[0]),
        ];
        const uniqueFluff = [...new Set(removedFluff)];
        fluffTotal += uniqueFluff.length;

        // If a bullet is already cleanly structured with verified metrics and zero weak fluff,
        // respect the author's original phrasing — never overwrite or stamp robotic prefixes!
        if (alreadyQuantifiedStructured && uniqueFluff.length === 0) {
          continue;
        }
        if (alreadyQuantifiedStructured && bestBulletOverlap === 0) {
          bestMem = null;
        }
        // 找不到和这条要点、这段经历有重叠的记忆就不引用任何记忆：绝不拿别的经历的数字来顶。

        let afterText = beforeText;
        const citations: ProvenanceCitation[] = [];
        let quadrant: ResumeDiffHunk["quadrant"] = "partial_match";
        let quadrantLabel = "对齐 JD + 强化结果";
        let whyChanged = "";
        let scoreGain = 5;

        if (bestMem) {
          const memBody = String(bestMem.body ?? "").trim();
          const focusedClause = pickBestMemoryClause(memBody, beforeText, jdText);
          const memTitle = String(bestMem.title ?? "已确认经历").trim();
          const memMetrics = extractMetrics(focusedClause);
          const beforeMetrics = extractMetrics(beforeText);
          const missingMetrics = memMetrics.filter((m) => !beforeMetrics.includes(m));
          const alreadyUsedMem = usedMemoryIds.has(bestMem.id);

          citations.push({
            memory_id: bestMem.id,
            title: memTitle,
            kind: String(bestMem.kind ?? "project"),
            quote: shortQuote(focusedClause, 140),
            verified: true,
          });

          const cleanedMem = focusedClause.replace(/^在[^，,]+中/, "").trim();
          const hasStructuredHead = STRUCTURED_HEAD_RE.test(beforeText);
          // 不给要点加「**JD 能力名**：」前缀：那是 JD 目录里的词，不是用户做过的事（2026-12-14 评测：「评测基准与零编造质量门控：」）。
          const candidateFull = cleanedMem;

          const clauseOverlap = overlapScore(beforeText, cleanedMem);
          if (
            cleanedMem
            && !usedAfterTexts.has(candidateFull)
            && (
              (!alreadyUsedMem && (missingMetrics.length > 0 || uniqueFluff.length > 0 || beforeText.length < cleanedMem.length * 0.7))
              // 同一条经历的另一句若和这条要点的原句高度重合（例如技术细节句），也允许各自成为独立候选，不重复同一句。
              || (alreadyUsedMem && clauseOverlap >= 3)
            )
          ) {
            // Craft grounded, sharp bullet strictly from confirmed memory text — ZERO invented numbers!
            afterText = candidateFull;
            quadrant = "full_match";
            quadrantLabel = missingMetrics.length > 0 ? "高度匹配 · 补齐真实指标" : "高度匹配 · 精准对齐 JD";
            whyChanged = missingMetrics.length > 0
              ? `原句漏掉了你档案里已确认的硬核数据（${missingMetrics.slice(0, 3).join("、")}），直接对齐 ${company} +1 标尺。`
              : `用档案记忆 #${bestMem.id} 的真实闭环表述替换泛泛措辞，直击 ${company} 岗位关键词。`;
            scoreGain = missingMetrics.length > 0 ? 8 : 6;
          } else if (uniqueFluff.length > 0) {
            // Only rewrite already-quantified bullets when genuine weak/fluff phrasing exists (avoid robotic repeated prefixes!)
            afterText = cleanWeakPhrases(beforeText);
            quadrant = "partial_match";
            quadrantLabel = "去空泛词 · 更紧贴 JD";
            whyChanged = `去除空泛套话（${uniqueFluff.join("、")}），保留原句已验证指标，避免机械改写。`;
            scoreGain = 4;
          } else {
            // Bullet already has clean structure, hard metrics, and zero fluff — skip emitting noisy mechanical rewrites
            if (beforeMetrics.length > 0 && hasStructuredHead) {
              usedMemoryIds.add(bestMem.id);
              continue;
            }
            // 原句已经干净：只去空泛词，不再贴「**能力名**：」前缀或「（对齐 X 标准）」后缀；没东西可改就不出这条。
            afterText = cleanWeakPhrases(beforeText);
            quadrant = "partial_match";
            quadrantLabel = "精准对齐 JD 关键词";
            scoreGain = 5;
          }
          usedMemoryIds.add(bestMem.id);
        } else {
          // No matching confirmed memory: if bullet is already cleanly structured with verified metrics and no fluff, leave it untouched!
          if (extractMetrics(beforeText).length > 0 && STRUCTURED_HEAD_RE.test(beforeText) && uniqueFluff.length === 0) {
            continue;
          }
          // Otherwise sharpen wording honestly WITHOUT adding any fabricated number. 提示只放 why_changed，不写进简历要点。
          afterText = cleanWeakPhrases(beforeText);
          quadrant = "gap_important";
          quadrantLabel = "待补充量化证据";
          whyChanged = "去除了泛泛套话；档案里暂缺这条的量化结果，建议在档案补充，系统绝不代编数字。";
          scoreGain = 3;
        }

        if (afterText === beforeText || usedAfterTexts.has(afterText)) continue;
        usedAfterTexts.add(afterText);

        // 真的跑一遍事实核对：出处只有这条原句和它引用的记忆，别处的数字不算。没过就不出这条改写。
        const hunkSources = [beforeText, ...citations.map((c) => {
          const mem = confirmedFacts.find((m) => m.id === c.memory_id);
          return mem ? `${String(mem.title ?? "")}\n${String(mem.body ?? "")}` : c.quote;
        })].join("\n");
        const gate = checkResumeFacts(afterText, hunkSources);
        checkedHunks += 1;
        if (gate.block.length) {
          blockedClaims += 1;
          continue;
        }

        // 按真正要写进简历的句子（原句 + 改写）判断 JD 能力命中，不把同一段记忆里别的句子或经历抬头里的领域词算成命中。
        const combinedCtx = `${beforeText} ${afterText}`;
        const matchedSkills = jdCatalog.filter((c) => c.pattern.test(combinedCtx)).map((c) => c.name);
        const topSkill = matchedSkills[0] ?? null;
        if (!whyChanged) {
          whyChanged = `对齐「${company} · ${roleTitle}」核心诉求${topSkill ? `（${topSkill}）` : ""}，去除空泛描述并突出可验证成果。`;
        }

        const relevance = overlapScore(jdText, combinedCtx) + overlapScore(jdText, afterText) * 0.5 + matchedSkills.length * 6;
        candidates.push({
          hunk: {
            id: `hunk-${secId}-${itemId}-${bIdx}`,
            section_id: secId,
            section_title: secTitle,
            item_id: itemId,
            item_title: itemTitle,
            bullet_index: bIdx,
            before_text: beforeText,
            after_text: afterText,
            quadrant,
            quadrant_label: quadrantLabel,
            why_changed: whyChanged,
            jd_keywords_hit: matchedSkills.length > 0 ? matchedSkills.slice(0, 3) : (topSkill ? [topSkill] : []),
            citations,
            fact_gate: {
              passed: true,
              factuality_score: 100,
              blocked_claims: [],
              ai_fluff_removed: uniqueFluff,
            },
            score_gain: scoreGain,
          },
          relevance,
          catalogHits: matchedSkills.length,
          order: candidateOrder++,
        });
      }
    }
  }

  // 所有候选要点先按目标 JD 相关度打分，再挑每个岗位自己的 Top hunks；有关键能力命中的优先，避免跨领域串岗。
  const rank = (a: HunkCandidate, b: HunkCandidate) => b.relevance - a.relevance || a.order - b.order;
  const catalogMatched = jdCatalog.length > 0 ? candidates.filter((c) => c.catalogHits > 0) : [];
  const pool = catalogMatched.length > 0 ? catalogMatched : candidates;
  const selected = [...pool].sort(rank).slice(0, 4);
  if (selected.length < 2) {
    for (const candidate of [...candidates].sort(rank)) {
      if (selected.length >= 2) break;
      if (!selected.includes(candidate)) selected.push(candidate);
    }
  }
  const hunks: ResumeDiffHunk[] = selected.map((c) => c.hunk);

  const totalGain = hunks.reduce((s, h) => s + h.score_gain, 0);
  const afterMap = new Map<string, string>();
  for (const hunk of hunks) afterMap.set(`${hunk.section_id}|${hunk.item_id}|${hunk.bullet_index}|${hunk.before_text.trim()}`, hunk.after_text);
  const coverageBefore = jdCoverage(jdCatalog, jdText, resumeCorpus(rawResume));
  const coverageAfter = jdCoverage(jdCatalog, jdText, resumeCorpus(rawResume, afterMap));
  const baseScore = Math.max(32, Math.min(88, Math.round(42 + 40 * coverageBefore)));
  const scoreAfterAll = Math.max(baseScore + 1, Math.min(98, Math.round(46 + 42 * coverageAfter + Math.min(12, totalGain * 0.25))));

  return {
    doc_id: doc.id,
    job_id: job.id,
    job_label: jobLabel,
    company,
    role_title: roleTitle,
    score_before: baseScore,
    score_after_all: scoreAfterAll,
    tokens_used: 0,
    elapsed_ms: Math.max(1, Date.now() - t0),
    factuality_summary: {
      passed: blockedClaims === 0,
      total_hunks: hunks.length,
      cited_hunks: hunks.filter((h) => h.citations.length > 0).length,
      blocked_hallucinations: blockedClaims,
      ai_fluff_cleaned: fluffTotal,
      factuality_score: checkedHunks ? Math.round(((checkedHunks - blockedClaims) / checkedHunks) * 100) : null,
      checked_hunks: checkedHunks,
    },
    role_intelligence: roleIntelCard,
    hunks,
  };
}

type DiffEdit = { section_id: string; item_id: string; bullet_index: number; after_text: string; before_text?: string };

/**
 * 把一组改写落到一份 resume 上：按 (section_id, item_id) 找条目，再按 before_text 找原句（下标只用来在同一句出现多次时挑最近的）。
 * 没给 before_text 的老调用方退回按下标，但下标处的原句和 before_text 对不上时一律跳过——绝不改到另一句上。
 * 在 section/item id 对不上的文档里（比如按 Markdown 重新解析过的定制版），退回全局找唯一一条同样的原句。
 */
function applyEditsTo(raw: RawResume, edits: DiffEdit[]): { applied: number; missed: DiffEdit[] } {
  let applied = 0;
  const missed: DiffEdit[] = [];
  const sections = raw.sections ?? [];
  for (const edit of edits) {
    const nextText = String(edit.after_text ?? "").trim();
    if (!nextText) continue;
    const before = typeof edit.before_text === "string" ? edit.before_text.trim() : null;
    const item = sections.find((s) => String(s.id ?? "") === edit.section_id)?.items?.find((it) => String(it.id ?? "") === edit.item_id);
    let bullets: string[] | null = item && Array.isArray(item.bullets) ? item.bullets : null;
    let at = -1;
    if (bullets && before === null) {
      at = edit.bullet_index >= 0 && edit.bullet_index < bullets.length ? edit.bullet_index : -1;
    } else if (bullets && before !== null) {
      const hits = bullets.map((b, i) => (String(b ?? "").trim() === before ? i : -1)).filter((i) => i >= 0);
      at = hits.length ? hits.reduce((best, i) => (Math.abs(i - edit.bullet_index) < Math.abs(best - edit.bullet_index) ? i : best)) : -1;
    }
    if (at < 0 && before !== null) {
      const everywhere: Array<[string[], number]> = [];
      for (const sec of sections) for (const it of sec.items ?? []) {
        (it.bullets ?? []).forEach((b, i) => { if (String(b ?? "").trim() === before) everywhere.push([it.bullets!, i]); });
      }
      if (everywhere.length === 1) [bullets, at] = everywhere[0];
    }
    if (!bullets || at < 0) {
      missed.push(edit);
      continue;
    }
    if (String(bullets[at] ?? "").trim() !== nextText) {
      bullets[at] = nextText;
      applied += 1;
    }
  }
  return { applied, missed };
}

const cloneResume = (value: unknown): RawResume | null =>
  (value && typeof value === "object" ? JSON.parse(JSON.stringify(value)) : null) as RawResume | null;

/**
 * Surgically apply accepted Cursor-style Diff hunks into a resume doc,
 * protecting original master resumes (`!doc.job_id`) by cloning into a job-tailored copy
 * whenever `jobId` is provided and `preserveOriginal !== false`.
 * 这个岗位已经有定制版时，改写落在定制版自己的内容上（按原句定位），绝不拿主简历整份覆盖它。
 */
export async function applyGroundedResumeDiff(
  store: CoreStore,
  input: {
    docId: number;
    edits: DiffEdit[];
    jobId?: number | null;
    preserveOriginal?: boolean;
  },
  ctx: CoreContext,
): Promise<{
  doc_id: number;
  source_doc_id: number;
  cloned: boolean;
  applied_count: number;
  change_id: number | null;
  resume: RawResume;
  /** 定位不到原句、没写进去的改写条数（原句已经被改过或删掉）。 */
  skipped_count: number;
}> {
  const doc = await store.get("doc", input.docId);
  if (!doc || doc.kind !== "resume") {
    throw new CoreError(`找不到简历文档 #${input.docId}`, "not_found");
  }
  const own = cloneResume(doc.resume);
  if (!own || !Array.isArray(own.sections)) {
    throw new CoreError("该简历暂未结构化，请先在编辑区添加一个模块后再应用 Diff", "invalid");
  }

  const targetJobId = typeof input.jobId === "number" && input.jobId > 0 ? input.jobId : null;
  const shouldCloneOriginal = !doc.job_id && targetJobId !== null && input.preserveOriginal !== false;
  const existingJobDoc = shouldCloneOriginal
    ? (await store.all("doc")).filter((d) => d.kind === "resume" && d.job_id === targetJobId).sort((a, b) => b.id - a.id)[0] ?? null
    : null;
  const existingResume = existingJobDoc ? cloneResume(existingJobDoc.resume) : null;
  // 写到哪份：已有定制版 → 定制版自己的内容；否则主简历的副本（新建定制版）或这份简历本身。
  const raw = existingResume && Array.isArray(existingResume.sections) ? existingResume : own;
  if (existingJobDoc && raw === own) {
    throw new CoreError("这个岗位的定制版还没有结构化内容，没法逐句应用；打开定制版后再对照一次", "conflict");
  }
  const { applied, missed } = applyEditsTo(raw, input.edits);
  if (applied === 0) {
    throw missed.length
      ? new CoreError(existingJobDoc
        ? "这个岗位的定制版里已经没有这句原话（定制版改写或手改过），没有覆盖它；打开定制版再对照一次"
        : "要改的原句已经变了（被改过或删掉），没有写入；重新对照一次再采纳", "conflict")
      : new CoreError("没有需要写入的新改动（可能已经应用过了）", "invalid");
  }

  if (shouldCloneOriginal) {
    const job = await store.get("job", targetJobId);
    const jobTag = job ? label(job) : `岗位 #${targetJobId}`;
    const baseTitle = String(doc.title ?? "原版简历").trim() || "原版简历";
    const data: Record<string, unknown> = existingJobDoc
      ? { resume: raw as unknown as Record<string, unknown> }
      : {
        kind: "resume",
        job_id: targetJobId,
        title: `${baseTitle} · ${jobTag}定制版`,
        resume: raw as unknown as Record<string, unknown>,
        source_resume_id: doc.id,
        origin: "tailored_copy",
        ...(doc.style !== undefined ? { style: JSON.parse(JSON.stringify(doc.style)) } : {}),
        ...(doc.template !== undefined ? { template: doc.template } : {}),
      };
    const saved = await saveRecord(store, { type: "doc", id: existingJobDoc?.id ?? null, data }, ctx);
    return {
      doc_id: saved.record.id,
      source_doc_id: doc.id,
      cloned: true,
      applied_count: applied,
      change_id: saved.change_id,
      resume: raw,
      skipped_count: missed.length,
    };
  }

  const saved = await saveRecord(
    store,
    { type: "doc", id: doc.id, data: { resume: raw as unknown as Record<string, unknown> } },
    ctx,
  );
  return {
    doc_id: saved.record.id,
    source_doc_id: doc.id,
    cloned: false,
    applied_count: applied,
    change_id: saved.change_id,
    resume: raw,
    skipped_count: missed.length,
  };
}
