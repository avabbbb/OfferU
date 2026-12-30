// 按岗位改简历（port of backend/app/core/tailor.py）：起草 → 审稿 → 修订，整个流程跑完才写一次库。
//
// 起草是一次流式调用，边写边推给前端；审稿是另一次独立的模型调用，输出 {old, new, reason, category} 修改清单，
// 修订按 old 精确替换。只有跑完才写库（一条可撤销的「Agent」改动）；超时、取消、起草出错、格式不对都不动简历。
// 事实守卫（checkResumeFacts 的 block：档案和原简历里找不到的数字）命中就不写库，只把草稿交回去。
// preview 模式（简历页用）：跑完只出 preview 事件，不写库；用户看过、点确认后由 commitTailor 再核一遍事实才写。
// 主简历（没关联岗位）不被覆盖：结果写进这个岗位的定制简历，没有就新建一份。同一份简历同时只跑一个改写。
//
// Everything runtime-specific is injected (TailorDeps): the store, the LLM, an optional streaming draft,
// and an optional page measurer (Playwright on the companion, an offscreen iframe in the browser).

import { label, MEMORY_KIND, todayIso } from "../labels";
import { streamOrChat, type LlmClient, type LlmMessage } from "../llm";
import { postingBlock } from "../research/job-eval";
import { saveRecordInTx } from "../operations";
import type { CoreContext, CoreStore, Json, StoredRecord } from "../types";
import type { HttpFetch, SearchClient, SpaRenderer } from "../tools/net";
import type { ReasoningEngine } from "../agent/autonomy";
import {
  AI_FLUFF_PATTERNS,
  formatRoleIntelligenceForTailor,
  latestFreshRoleIntelligence,
  runRoleIntelligence,
  type RoleIntelligenceSpec,
  type SeniorBenchmarkMode,
} from "../agent/role-intelligence";
import { NO_MODEL_HINT } from "../llm-runtime";
import { classifyLlmError, isFatalLlmError } from "../llm-error-kind";
import { CoreError } from "../types";
import { resumeFromMarkdown, type Resume } from "./model";
import { pyStr, truthy } from "./py";
import { resumeDocHtml, type FileSource } from "./render";
import { REVIEW_PROMPT, REVIEW_RETRY, TAILOR_PROMPT } from "./tailor-prompts";
export { REVIEW_PROMPT, REVIEW_RETRY, TAILOR_PROMPT } from "./tailor-prompts";
import { checkResumeFacts, omittedMemories, retainedFacts, type CheckLine, type DroppedFacts } from "./verify";
import { gateResumeClaims, jobKeywords, type ClaimGateResult } from "./claim-gate";
import { buildJobEvidenceLedger, validateTailoredResume, type LedgerIssue } from "../research/evidence-ledger";
import {
  jobTarget,
  resolveStepSkills,
  skillPromptBlock,
  skillUsage,
  withSkillRule,
  type SelectedSkill,
  type SkillOverride,
  type SkillUsage,
} from "../agent/user-skills";

export const ROUNDS = 1; // 2026-11-05 由 2 轮砍到 1 轮
export const CATEGORIES = ["grounding", "keyword", "depth", "length", "tone"] as const;
export const NOTE_KEYS = ["关键词", "岗位角度", "动作和结果", "语气"] as const;
export const MAX_ASKS = 3;
const ASK_KEYS = ["old", "why", "question"] as const;
const EVAL_SECTIONS = ["逐条匹配", "简历怎么改"];
const FENCE = "```";
export const NO_MODEL = NO_MODEL_HINT;
export const DEFAULT_DEADLINE_MS = 180_000; // Python: llm_timeout (60 s) × 3

export type TailorEdit = { old: string; new: string; reason: string; category: (typeof CATEGORIES)[number]; why?: string };
export type TailorAsk = { old: string; why: string; question: string };
export type TailorRound = {
  round: number; pages: number | null; applied: TailorEdit[]; skipped: TailorEdit[];
  seconds: Record<string, number>; error?: string;
};
export type TailorRoleIntelligenceSummary = {
  doc_id: number;
  reused: boolean;
  sample_count: number;
  valid_full_jd_count: number;
  confidence: "high" | "medium" | "low";
  common_ground: string[];
  role_delta: string[];
  senior_benchmark_mode?: SeniorBenchmarkMode;
  plus1_count?: number;
  plus2_count?: number;
};
export type TailorGroundedRubric = {
  ai_fluff_hits: string[];
  fact_veto_triggered: boolean;
  fact_veto_reason: string | null;
};
export type TailorChecks = {
  block: CheckLine[];
  warn: CheckLine[];
  unchecked: string;
  dropped: DroppedFacts[];
  omitted: string[];
  ledger?: LedgerIssue[];
  rubric?: TailorGroundedRubric;
  /** 有技能参与时的确定性事实门：被删掉的、没有出处的数字分句。 */
  skill_gate?: { removed: string[] };
  /** 所有定制都过的确定性事实门（claim-gate.ts）：删掉的分句、换回档案原话的拔高句。 */
  fact_gate?: TailorFactGate;
};
export type TailorFactGate = Pick<ClaimGateResult, "removed" | "reverted" | "items">;
export type TailorEvent =
  | { type: "start"; job: string }
  | { type: "research"; message: string }
  | { type: "delta"; text: string }
  | { type: "review"; round: number; pages: number | null }
  | {
    type: "done"; doc_id: number; body: string; resume: Resume; change_id: number | null; pages: number | null;
    rounds: TailorRound[]; notes: Record<string, string>; asks: TailorAsk[]; checks: TailorChecks;
    timings: Record<string, number>; grounding: TailorEdit[];
    role_intelligence?: TailorRoleIntelligenceSummary | null;
    /** 这次用到的用户技能（名字、版本、为什么选中）；没用技能时没有这个字段。 */
    skills_used?: SkillUsage[];
  }
  /**
   * preview 模式的终点：终稿和核对结果，没写库。target_doc_id 是确认后会写进的那份（null = 新建岗位定制版），
   * base_body 是它此刻的正文（确认时原样带回，用来发现期间被改过）。blocked = 事实守卫命中，不能确认写入。
   */
  | {
    type: "preview"; target_doc_id: number | null; base_body: string | null; body: string; pages: number | null;
    rounds: TailorRound[]; notes: Record<string, string>; asks: TailorAsk[]; checks: TailorChecks;
    timings: Record<string, number>; grounding: TailorEdit[]; blocked: boolean; review_only: boolean;
    role_intelligence?: TailorRoleIntelligenceSummary | null; role_intelligence_doc_id?: number | null;
    skills_used?: SkillUsage[];
  }
  /**
   * `draft`: a finished body that was not saved (the inputs changed meanwhile, or the fact guard blocked it), so the
   * page can offer it. `blocked` + `checks`: the fact guard found numbers with no source; nothing was written.
   */
  | { type: "error"; message: string; draft?: string; conflict?: boolean; blocked?: boolean; checks?: TailorChecks };

export type DraftStream = (messages: LlmMessage[], signal?: AbortSignal) => AsyncIterable<string>;

export interface TailorDeps {
  store: CoreStore;
  /** Reviews (JSON) and, without `stream`, the draft as one piece. */
  llm?: LlmClient | null;
  /** Optional web search & fetch for automatic Role Intelligence precondition. */
  search?: SearchClient | null;
  fetch?: HttpFetch | null;
  /** Companion SPA renderer fallback for JS-heavy public JD pages. */
  spaRender?: SpaRenderer | null;
  /** Optional unified reasoning engine for Role Intelligence (falls back to wrapping `llm`). */
  engine?: ReasoningEngine | null;
  /** Run Role Intelligence automatically before drafting when no fresh (<=14d) research doc exists. */
  ensureRoleIntelligence?: boolean;
  /** Streaming draft; defaults to llm.chatStream (or one llm.chat call as a single delta). */
  stream?: DraftStream | null;
  /** Pages of an A4 render of the given HTML; null/undefined or a throw = can't measure (the review is told so). */
  measure?: ((html: string) => Promise<number | null>) | null;
  files?: FileSource | null;
  deadlineMs?: number;
  actor?: string;
  /** Aborted = client gone: stop, write nothing. */
  signal?: AbortSignal;
  context?: () => CoreContext;
  /** 本次运行的技能：null / 不传 = 按岗位自动选；[] = 不用；[名字或 id] = 只用这几份。 */
  skills?: SkillOverride;
}

// ---------- prompt pieces ----------

const str = (value: unknown): string => (truthy(value) ? pyStr(value) : "");
const byId = (a: StoredRecord, b: StoredRecord) => a.id - b.id;

/** 用户确认过的记忆，按 id 排；Agent 推断、还没确认的不算，老记录没 confirmed 字段算确认过。 */
async function usable(store: CoreStore): Promise<StoredRecord[]> {
  return (await store.all("memory")).sort(byId).filter((m) => m.confirmed !== false);
}

/** 口径：kind=preference 的记忆是用户定的写法规则，单列出来让模型遵守，不当事实。 */
export async function tailorRules(store: CoreStore): Promise<string> {
  const lines = (await usable(store)).filter((m) => m.kind === "preference")
    .map((m) => [str(m.title).trim(), str(m.body).trim()].filter(Boolean).join("："));
  return lines.filter(Boolean).map((line) => `- ${line}`).join("\n");
}

const PROFILE_KEYS = ["name", "school", "major", "degree", "grad_year", "phone", "email", "city", "target", "about"];

export async function tailorFacts(store: CoreStore): Promise<string> {
  const profile = (await store.first("profile")) ?? {};
  const lines = PROFILE_KEYS.filter((key) => truthy((profile as Json)[key])).map((key) => `${key}: ${pyStr((profile as Json)[key])}`);
  for (const memory of await usable(store)) {
    if (memory.kind === "preference") continue;
    const span = [memory.start, memory.end].filter(truthy).map(pyStr).join(" – ");
    const kind = MEMORY_KIND[str(memory.kind) as keyof typeof MEMORY_KIND] ?? "其他";
    const headLine = [`[${kind}]`, memory.title, memory.mode, span].filter(truthy).map(pyStr).join(" ");
    let body = str(memory.body);
    if (truthy(memory.quote)) {
      const said = truthy(memory.said_at) ? `用户 ${pyStr(memory.said_at)} 亲口说` : "用户亲口说";
      body += `\n（${said}：${pyStr(memory.quote)}）`;
    }
    lines.push(`${headLine}\n${body}`.trim());
  }
  return lines.join("\n\n") || "（空）";
}

/** 岗位下 evaluation 文档里的「逐条匹配」「简历怎么改」两段；没有就返回空串。 */
export async function evaluationNotes(store: CoreStore, jobId: number): Promise<string> {
  const report = (await store.all("doc", jobId)).find((d) => d.kind === "evaluation");
  if (!report) return "";
  const found: string[] = [];
  for (const block of str(report.body).split(/^(?=## )/m)) {
    const headLine = block.split("\n", 1)[0].slice(3).trim();
    if (block.startsWith("## ") && EVAL_SECTIONS.includes(headLine)) found.push("### " + block.slice(3).trim());
  }
  return found.join("\n\n");
}

const cut = (text: string, n: number): string => Array.from(text).slice(0, n).join("");

function jdBlock(job: StoredRecord): string {
  const jd = str(job.jd);
  const block = postingBlock(job);
  if (!block) return `## 岗位：${label(job)}\n${cut(jd, 8000)}`;
  return `## 岗位：${label(job)}\n### 拆好的要求和关键词\n${block}\n\n### JD 原文\n${cut(jd, 4000)}`;
}

/** 最新的有效 Role Intelligence 文档（14 天内，NaN 安全，generated_at 缺失时回退 updated_at）；没有返回 null。 */
async function latestRoleIntelligence(store: CoreStore, jobId: number, nowIsoStr?: string) {
  const nowMs = nowIsoStr ? Date.parse(nowIsoStr) : Date.now();
  const fresh = await latestFreshRoleIntelligence(store, jobId, nowMs);
  return fresh ? { doc_id: fresh.doc_id, spec: fresh.spec } : null;
}

function summarizeRi(docId: number, spec: RoleIntelligenceSpec, reused: boolean): TailorRoleIntelligenceSummary {
  return {
    doc_id: docId,
    reused,
    sample_count: spec.sample_count,
    valid_full_jd_count: spec.sample_quality?.valid_full_jd_count ?? Math.max(0, spec.sample_count - 1),
    confidence: spec.confidence,
    common_ground: spec.common_ground.slice(0, 5).map((x) => x.skill),
    role_delta: spec.role_delta.slice(0, 4).map((x) => x.skill),
    ...(spec.senior_benchmark_mode ? { senior_benchmark_mode: spec.senior_benchmark_mode } : {}),
    plus1_count: spec.sample_quality?.plus1_count ?? 0,
    plus2_count: spec.sample_quality?.plus2_count ?? 0,
  };
}

function llmAsEngine(llm: LlmClient): ReasoningEngine {
  return {
    origin: "builtin_llm",
    name: llm.provider || "builtin_llm",
    model: llm.model,
    async complete(req) {
      const t0 = Date.now();
      const text = await llm.chat(
        [{ role: "system", content: req.systemPrompt }, { role: "user", content: req.userPrompt }],
        { maxTokens: req.maxTokens ?? 1800, json: Boolean(req.expectJson), throwOnError: true },
      );
      return {
        text: String(text ?? "").trim(),
        executor: llm.provider || "builtin_llm",
        origin: "builtin_llm",
        model: llm.model,
        tokens_used: Math.max(1, Math.round((req.systemPrompt.length + req.userPrompt.length + String(text ?? "").length) / 3)),
        duration_ms: Date.now() - t0,
      };
    },
  };
}

export async function tailorMessages(store: CoreStore, doc: Json, job: StoredRecord, skills: readonly SelectedSkill[] = []): Promise<LlmMessage[]> {
  const [notes, ruled, ri] = await Promise.all([
    evaluationNotes(store, job.id),
    tailorRules(store),
    latestRoleIntelligence(store, job.id),
  ]);
  const user = jdBlock(job) + "\n\n"
    + (ri ? `## Role Intelligence 岗位对标与原汤化原食指引（事实仍以档案为准）\n${formatRoleIntelligenceForTailor(ri.spec)}\n\n` : "")
    + skillPromptBlock(skills, "tailor_resume")
    + (notes ? `## 岗位评估（参考，事实仍以档案为准）\n${notes}\n\n` : "")
    + (ruled ? `## 用户的口径和偏好（必须遵守）\n${ruled}\n\n` : "")
    + `## 档案和经历（唯一的事实来源）\n${await tailorFacts(store)}\n\n`
    + `## 现在的简历\n${str(doc.body) || "（空）"}`;
  return [{ role: "system", content: withSkillRule(TAILOR_PROMPT, skills) }, { role: "user", content: user }];
}

export async function reviewMessages(store: CoreStore, doc: Json, job: StoredRecord, body: string, pages: number | null, skills: readonly SelectedSkill[] = []): Promise<LlmMessage[]> {
  const measured = pages ? `按导出 PDF 的版式量，预计 ${pages.toFixed(2)} 页` : "量不了（本机没有可用的 Chromium），篇幅只按内容判断";
  const [ruled, ri] = await Promise.all([tailorRules(store), latestRoleIntelligence(store, job.id)]);
  const user = jdBlock(job) + "\n\n"
    + (ri ? `## Role Intelligence 岗位对标参考（检查行业术语、四象限降级边界与反 AI 套话）\n${formatRoleIntelligenceForTailor(ri.spec)}\n\n` : "")
    + skillPromptBlock(skills, "tailor_resume")
    + (ruled ? `## 用户的口径和偏好（必须遵守）\n${ruled}\n\n` : "")
    + `## 档案和经历（事实来源）\n${await tailorFacts(store)}\n\n`
    + `## 原简历（事实来源）\n${str(doc.body) || "（空）"}\n\n`
    + `## 页数\n${measured}\n\n`
    + flaggedBlock(body, `${await tailorFacts(store)}\n\n${str(doc.body)}`)
    + `## 待审简历\n${body}`;
  return [{ role: "system", content: withSkillRule(REVIEW_PROMPT, skills) }, { role: "user", content: user }];
}

/** 代码先核一遍事实，把找不到出处的行交给审稿人改回有出处的写法（确定性检查只指位置，改法交给模型）。 */
export function flaggedBlock(body: string, sources: string): string {
  const { block, warn } = checkResumeFacts(body, sources);
  const lines = [...block, ...warn.filter((w) => w.kind !== "hedge")].map((c) => `- 「${c.line}」${c.detail}`);
  return lines.length ? `## 代码核对：这些行在事实来源里找不到出处，必须给 grounding edit\n${[...new Set(lines)].join("\n")}\n\n` : "";
}

// ---------- pure steps ----------

const isResumeMarkdown = (body: string): boolean => (body.startsWith("# ") || body.startsWith("#\n")) && body.includes("\n## ");

export class TailorFailure extends Error {}

/** 去掉模型偶尔包的代码块围栏；不像简历就报错，不写库。 */
export function cleanDraft(text: string): string {
  let body = text.trim();
  const fence = new RegExp(`^${FENCE}[\\w-]*\\n([\\s\\S]*?)\\n?${FENCE}$`).exec(body);
  if (fence) body = fence[1].trim();
  if (!body) throw new TailorFailure("模型没有返回内容，检查设置里的模型配置后再试。简历没动");
  if (!isResumeMarkdown(body)) throw new TailorFailure("模型返回的不是简历格式（要以 # 名字 开头、有 ## 分节）。简历没动");
  return body + "\n";
}

export type ReviewVerdict = { edits: TailorEdit[]; notes: Record<string, string>; asks: TailorAsk[] };

/** 审稿输出 → {edits, notes, asks}；不是 JSON 对象就抛 TailorFailure。category 不认识的归到 tone。 */
export function parseReview(raw: string | null | undefined): ReviewVerdict {
  const text = (raw ?? "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new TailorFailure("审稿没有返回 JSON");
  let data: unknown;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch (cause) {
    throw new TailorFailure((cause as Error).message);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new TailorFailure("审稿返回的不是 JSON 对象");
  const obj = data as Json;
  const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const isObj = (item: unknown): item is Json => typeof item === "object" && item !== null && !Array.isArray(item);
  const edits = listOf(obj.edits).filter(isObj)
    .filter((item) => typeof item.old === "string" && item.old.trim())
    .map((item): TailorEdit => ({
      old: item.old as string,
      new: str(item.new),
      reason: str(item.reason),
      category: (CATEGORIES as readonly unknown[]).includes(item.category) ? item.category as TailorEdit["category"] : "tone",
    }));
  const rawNotes = isObj(obj.notes) ? obj.notes : {};
  const notes = Object.fromEntries(NOTE_KEYS.map((key) => [key, str(rawNotes[key]) || "无"]));
  const asks = listOf(obj.asks).filter(isObj)
    .map((item) => Object.fromEntries(ASK_KEYS.map((key) => [key, str(item[key]).trim()])) as TailorAsk)
    .filter((ask) => ask.old && ask.question);
  return { edits, notes, asks };
}

const count = (body: string, needle: string): number => (needle ? body.split(needle).length - 1 : body.length + 1);

/** 只留终稿里一字不差、只出现一次的句子，去重，最多 MAX_ASKS 条。 */
export function pickAsks(asks: TailorAsk[], body: string): TailorAsk[] {
  const seen = new Set<string>();
  const out: TailorAsk[] = [];
  for (const ask of asks) {
    if (seen.has(ask.old) || count(body, ask.old) !== 1) continue;
    seen.add(ask.old);
    out.push(ask);
  }
  return out.slice(0, MAX_ASKS);
}

/** 按 old 精确替换，按顺序一条条来；old 找不到或出现不止一次就跳过并写明原因。 */
export function applyEdits(body: string, edits: TailorEdit[]): { body: string; applied: TailorEdit[]; skipped: TailorEdit[] } {
  const applied: TailorEdit[] = [];
  const skipped: TailorEdit[] = [];
  let text = body;
  for (const edit of edits) {
    const n = count(text, edit.old);
    if (n !== 1) {
      skipped.push({ ...edit, why: n === 0 ? "原文里找不到" : `原文出现 ${n} 次，不唯一` });
      continue;
    }
    const at = text.indexOf(edit.old);
    text = text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
    applied.push(edit);
  }
  return { body: text.replace(/\n{3,}/g, "\n\n").trim() + "\n", applied, skipped };
}

/** 审稿一次：没返回或不是 JSON，就带上原回复再要一次；第二次还不行才失败。 */
export async function review(complete: (messages: LlmMessage[]) => Promise<string | null>, messages: LlmMessage[]): Promise<ReviewVerdict> {
  const parse = (raw: string | null): ReviewVerdict => {
    if (raw === null || !raw.trim()) throw new TailorFailure("审稿调用没有返回内容（网关报错或超时，详见后端日志）");
    return parseReview(raw);
  };
  const raw = await complete(messages);
  try {
    return parse(raw);
  } catch (first) {
    if (!(first instanceof TailorFailure)) throw first;
    const retry: LlmMessage[] = [...messages, ...(raw && raw.trim() ? [{ role: "assistant" as const, content: raw }] : []),
      { role: "user", content: REVIEW_RETRY }];
    try {
      return parse(await complete(retry));
    } catch (second) {
      if (!(second instanceof TailorFailure)) throw second;
      throw new TailorFailure(`${second.message}（已重试一次）`);
    }
  }
}

// ---------- the run ----------

class Timeout extends Error {}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Timeout()), ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

const running = new WeakMap<CoreStore, Set<number>>();
// Role Intelligence 失败的岗位（store → job id → 时间）：10 分钟内不再整套重跑（5 次搜索 + 抓页 + 一次模型）。
const RI_RETRY_MS = 10 * 60_000;
const riFailed = new WeakMap<CoreStore, Map<number, number>>();
const riFailedRecently = (store: CoreStore, jobId: number): boolean => {
  const at = riFailed.get(store)?.get(jobId);
  return at !== undefined && Date.now() - at < RI_RETRY_MS;
};
const markRiFailed = (store: CoreStore, jobId: number): void => {
  let map = riFailed.get(store);
  if (!map) riFailed.set(store, (map = new Map()));
  map.set(jobId, Date.now());
};

/** 事实守卫拦下时给人看的一句话。 */
export function blockedMessage(block: CheckLine[]): string {
  const first = block[0];
  const more = block.length > 1 ? `等 ${block.length} 处` : "";
  return `事实守卫拦下了：「${first?.line ?? ""}」${first?.detail ?? ""}${more}。没有写进简历——改掉这些数字，或先把真实数据补进档案再改写`;
}
const busy = (store: CoreStore): Set<number> => {
  let set = running.get(store);
  if (!set) running.set(store, (set = new Set()));
  return set;
};

const seconds = (ms: number): string => String(Math.round(ms / 10) / 100).replace(/\.0+$/, "");
const since = (mark: number): number => Math.round((Date.now() - mark) / 10) / 100;

/** 写到哪份简历：本身就是岗位简历就原地改；主简历就写进这个岗位已有的定制简历，没有就新建，主简历不动。 */
async function target(store: CoreStore, doc: StoredRecord, job: StoredRecord): Promise<[number | undefined, Json]> {
  if (doc.job_id) return [doc.id, {}];
  const existing = (await store.all("doc", job.id)).sort((a, b) => b.id - a.id).find((d) => d.kind === "resume");
  if (existing) return [existing.id, {}];
  const fresh: Json = {
    kind: "resume",
    job_id: job.id,
    title: `${str(doc.title) || "简历"} · ${label(job)}`,
    source_resume_id: doc.id,
    origin: "tailored_copy",
  };
  if (truthy(doc.style)) fresh.style = doc.style;
  return [undefined, fresh];
}

async function measureBody(deps: TailorDeps, body: string, doc: Json): Promise<number | null> {
  if (!deps.measure) return null;
  try {
    const record: Json = { body, resume: resumeFromMarkdown(body), style: doc.style, template: doc.template, title: doc.title };
    const pages = await deps.measure(await resumeDocHtml(deps.store, record, deps.files));
    return typeof pages === "number" && Number.isFinite(pages) ? pages : null;
  } catch {
    return null; // 量不了不影响改写，审稿 prompt 里会写明
  }
}

/**
 * 覆盖正文后，岗位证据卡（grounded_evidence）里已经不在简历里的要点清空 bullet（前端只显示有 bullet 的行），
 * 要求和出处映射留着；没有证据卡的简历原样不动。
 */
export function pruneGroundedEvidence(rows: unknown, body: string): Json[] | undefined {
  if (!Array.isArray(rows)) return undefined;
  // 比对前去掉列表符号、加粗、空白和全部标点；要点末尾「；身份：团队成员」这类注记正文里本来就不写，也去掉
  // （2026-12-14 录屏：校级三等奖那条还在简历里，只因带身份后缀被清掉，证据卡 3 → 2）。
  const flat = (text: string) => text
    .replace(/^\s*(?:[-+*•·]|\d+[、.)）])\s*/u, "")
    .replace(/\*\*/g, "")
    .replace(/[；;，,。]\s*(?:身份|角色|职务|担任)\s*[:：][^；;。\n]*[。]?\s*$/u, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .toLowerCase();
  const lines = body.split("\n").map(flat).filter(Boolean);
  return rows.map((row) => {
    const r = (row && typeof row === "object" ? row : {}) as Json;
    const bullet = flat(str(r.bullet));
    return bullet && lines.some((line) => line.includes(bullet)) ? r : { ...r, bullet: "" };
  });
}

function defaultContext(actor: string): CoreContext {
  const now = new Date();
  return { actor, now: now.toISOString(), today: todayIso(now) };
}

/**
 * 事件：start → delta…（起草）→ review…（每轮审稿开始）→ done（已保存）；任何一步失败是 error，之后不再有事件。
 * 审稿某一轮出错或超时只停在那一轮，写进 done 的 rounds，初稿和已修订的部分照常保存。
 * reviewOnly：不重新起草，拿这个岗位已有的定制简历直接审稿，没有 delta 事件。
 */
export async function* runTailor(deps: TailorDeps, docId: number, jobId?: number | null, options: { reviewOnly?: boolean; preview?: boolean } = {}): AsyncGenerator<TailorEvent> {
  const { store } = deps;
  const reviewOnly = Boolean(options.reviewOnly);
  const preview = Boolean(options.preview);
  const actor = deps.actor ?? "Agent";
  const doc = await store.get("doc", Number(docId));
  if (!doc || doc.kind !== "resume") {
    yield { type: "error", message: `简历 #${docId} 不存在` };
    return;
  }
  const wanted = Number(jobId || doc.job_id || 0);
  const job = wanted ? await store.get("job", wanted) : null;
  if (!job) {
    yield { type: "error", message: "先给这份简历选一个岗位" };
    return;
  }
  if (!str(job.jd).trim()) {
    yield { type: "error", message: `「${label(job)}」还没有 JD，先在岗位页贴上` };
    return;
  }
  let skills: SelectedSkill[];
  try {
    skills = await resolveStepSkills(store, "tailor_resume", jobTarget(job), deps.skills ?? null);
  } catch (cause) {
    yield { type: "error", message: cause instanceof Error ? cause.message : String(cause) };
    return;
  }
  const locks = busy(store);
  // 锁的是输出（这个岗位的定制简历），不是输入：同一份主简历可以同时给不同岗位改写，
  // 两个请求指向同一岗位才互相挡。检查和占位之间没有 await，并发请求不会一起通过。
  if (locks.has(job.id)) {
    yield { type: "error", message: "这个岗位的定制简历正在改写，等它写完或取消" };
    return;
  }
  locks.add(job.id);
  try {
    let base: StoredRecord | null = null;
    let stream: DraftStream | null = deps.stream ?? null;
    if (reviewOnly) {
      const [baseId] = await target(store, doc, job);
      base = baseId !== undefined ? await store.get("doc", baseId) : null;
      if (!base || !str(base.body).trim()) {
        yield { type: "error", message: "这个岗位还没有定制简历，先完整改写一次" };
        return;
      }
      const replay = base.body as string;
      stream = async function* () { yield replay; };
    }
    const llm = deps.llm ?? null;
    if (!stream) {
      if (!llm) {
        yield { type: "error", message: NO_MODEL };
        return;
      }
      stream = (messages, signal) => streamOrChat(llm, messages, { temperature: 0.3, maxTokens: 4096, signal });
    }
    const complete = (messages: LlmMessage[]): Promise<string | null> => {
      if (!llm) return Promise.resolve(null);
      return llm.chat(messages, { temperature: 0.2, json: true, maxTokens: 4096, signal: deps.signal });
    };
    const deadline = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const aborted = () => Boolean(deps.signal?.aborted);

    // Versions this run reads: the JD it tailors to and the target resume it will overwrite.
    // Checked again inside the save transaction (optimistic concurrency, the model runs outside it).
    const jdAtStart = str(job.jd);
    const [targetAtStartId] = await target(store, doc, job);
    const targetAtStart = targetAtStartId !== undefined ? await store.get("doc", targetAtStartId) : null;
    const targetBodyAtStart = targetAtStart ? str(targetAtStart.body) : null;
    yield { type: "start", job: label(job) };
    const started = Date.now();
    const timings: Record<string, number> = {};
    const ctxNow = deps.context ? deps.context() : defaultContext(actor);

    // Unified Official Pipeline Step 0: Ensure Role Intelligence exists before drafting (14d cache).
    let activeRi = await latestRoleIntelligence(store, job.id, ctxNow.now);
    let riReused = Boolean(activeRi);
    if (!activeRi && !reviewOnly && deps.ensureRoleIntelligence && !riFailedRecently(store, job.id)) {
      const riEngine = deps.engine ?? (llm ? llmAsEngine(llm) : null);
      if (riEngine) {
        const externalRiOwningByok = Boolean(deps.engine) && riEngine.origin === "external_agent" && Boolean(llm);
        yield { type: "research", message: "正在执行 Role Intelligence 岗位对标研究（同级 / +1 / +2）…" };
        const riStart = Date.now();
        try {
          const generated = await runRoleIntelligence(store, job.id, riEngine, ctxNow, {
            search: deps.search ?? null,
            fetch: deps.fetch ?? null,
            spaRender: deps.spaRender ?? null,
          });
          activeRi = { doc_id: generated.doc_id, spec: generated.spec };
          riReused = false;
        } catch (cause) {
          if (aborted()) return;
          // 外部 CLI 挂了（401 / 退出码 1…）但 BYOK 模型可用：降级跳过 RI，继续用 BYOK 起草和审稿。
          if (isFatalLlmError(cause) && !externalRiOwningByok) {
            // Key 无效 / 没配好：起草也一样会失败，立刻停，不再发起草请求。
            yield { type: "error", message: `${classifyLlmError(cause).detail}。简历没动` };
            return;
          }
          // 其他失败（限流、搜索没结果、模型没给 JSON）：照常按 JD 和评估起草；10 分钟内不再整套重跑。
          markRiFailed(store, job.id);
        }
        timings.role_intelligence = since(riStart);
        if (aborted()) return;
      }
    }

    // 核对来源里的原简历；只审稿且审的就是这份时不算
    const origin = reviewOnly && base && base.id === doc.id ? "" : str(doc.body);
    const parts: string[] = [];
    const iterator = stream(await tailorMessages(store, doc, job, skills), deps.signal)[Symbol.asyncIterator]();
    const stop = started + deadline;
    try {
      for (;;) {
        const left = stop - Date.now();
        if (left <= 0) throw new Timeout();
        const next = await withDeadline(iterator.next(), left);
        if (next.done) break;
        parts.push(next.value);
        if (!reviewOnly) yield { type: "delta", text: next.value };
        if (aborted()) return;
      }
    } catch (cause) {
      void iterator.return?.();
      if (cause instanceof Timeout) {
        yield { type: "error", message: `超过 ${seconds(deadline)} 秒没写完，已停下。简历没动` };
        return;
      }
      if (aborted()) return;
      yield { type: "error", message: cause instanceof Error ? cause.message : String(cause) };
      return;
    }
    timings.draft = since(started);
    let body: string;
    try {
      body = cleanDraft(parts.join(""));
    } catch (cause) {
      yield { type: "error", message: (cause as Error).message };
      return;
    }

    const rounds: TailorRound[] = [];
    let notes: Record<string, string> = Object.fromEntries(NOTE_KEYS.map((key) => [key, "无"]));
    let asks: TailorAsk[] = [];
    for (let number = 1; number <= ROUNDS; number += 1) {
      let mark = Date.now();
      const pages = await measureBody(deps, body, doc);
      const spent: Record<string, number> = { measure: since(mark) };
      yield { type: "review", round: number, pages };
      if (aborted()) return;
      const entry: TailorRound = { round: number, pages, applied: [], skipped: [], seconds: spent };
      rounds.push(entry);
      mark = Date.now();
      let calls = 0;
      let verdict: ReviewVerdict;
      try {
        verdict = await withDeadline(review((msgs) => { calls += 1; return complete(msgs); },
          await reviewMessages(store, doc, job, body, pages, skills)), deadline);
      } catch (cause) {
        if (cause instanceof Timeout) entry.error = `超过 ${seconds(deadline)} 秒没审完`;
        else if (cause instanceof TailorFailure) entry.error = cause.message;
        else throw cause;
        break;
      } finally {
        Object.assign(spent, { review: since(mark), calls });
      }
      if (aborted()) return;
      notes = verdict.notes;
      if (number === 1) asks = verdict.asks;
      const revised = applyEdits(body, verdict.edits);
      let { applied, skipped } = revised;
      if (applied.length && !isResumeMarkdown(revised.body)) {
        skipped = [...applied.map((edit) => ({ ...edit, why: "改完不像简历了，这一轮整轮作废" })), ...skipped];
        applied = [];
      }
      entry.applied = applied;
      entry.skipped = skipped;
      if (!applied.length) break;
      body = revised.body;
    }

    asks = pickAsks(asks, body);
    // Merge Role Intelligence evidence_gaps as Socratic asks when room remains (never exceeding MAX_ASKS)
    if (!reviewOnly && activeRi && asks.length < MAX_ASKS) {
      const existingQs = new Set(asks.map((a) => a.question));
      for (const gap of activeRi.spec.evidence_gaps) {
        if (asks.length >= MAX_ASKS) break;
        if (!gap.mining_question || existingQs.has(gap.mining_question)) continue;
        existingQs.add(gap.mining_question);
        asks.push({
          old: gap.requirement,
          why: `岗位对标缺口（${gap.priority === "high" ? "高优先级" : "常规"}）`,
          question: gap.mining_question,
        });
      }
    }
    let mark = Date.now();
    const sources = ((await tailorFacts(store)) + "\n\n" + origin).trim();
    const memories = await store.all("memory");
    // 事实门对所有定制都执行（有没有技能都一样）：无出处数字 / JD 关键词删分句，拔高换回档案原话。
    const gated = gateResumeClaims(body, { sources, keep: str(doc.body), keywords: jobKeywords(job) });
    if (gated.items.length) body = gated.text.trim() + "\n";
    const factGate: TailorFactGate | null = gated.items.length
      ? { removed: gated.removed, reverted: gated.reverted, items: gated.items }
      : null;
    // 技能参与时照旧给 skill_gate（删掉的分句），前端和 Agent 已经在读它。
    const skillGate: { removed: string[] } | null = skills.length ? { removed: gated.removed } : null;
    const factChecks = checkResumeFacts(body, sources);
    const aiFluffHits = AI_FLUFF_PATTERNS.filter((phrase) => body.includes(phrase));
    const includeRubric = Boolean(activeRi || aiFluffHits.length > 0 || factChecks.block.length > 0);
    const checks: TailorChecks = {
      ...factChecks,
      ...(skillGate ? { skill_gate: skillGate } : {}),
      ...(factGate ? { fact_gate: factGate } : {}),
      dropped: retainedFacts(body, memories),
      omitted: omittedMemories(body, memories),
      ...(includeRubric ? {
        rubric: {
          ai_fluff_hits: aiFluffHits,
          fact_veto_triggered: factChecks.block.length > 0,
          fact_veto_reason: factChecks.block[0] ? `「${factChecks.block[0].line}」${factChecks.block[0].detail}` : null,
        },
      } : {}),
    };
    // Evidence ledger (research/evidence-ledger.ts): new claims need confirmed evidence, confirmed facts stay,
    // model scores are not achievements, the evaluation matches the current JD. Advisory, like the checks above.
    const ledger = await buildJobEvidenceLedger(store, job.id);
    if (ledger) checks.ledger = await validateTailoredResume({ ledger, job, before: str(doc.body), after: body, memories });
    timings.verify = since(mark);
    if (aborted()) return; // 客户端断开 = 取消，不写库
    const grounding = rounds.flatMap((entry) => entry.applied.filter((edit) => edit.category === "grounding"));
    if (preview) {
      // 先预览后确认：这里一个字都不写，确认时 commitTailor 再核一遍事实、比对 base_body。
      const pages = await measureBody(deps, body, doc);
      timings.total = since(started);
      yield {
        type: "preview", target_doc_id: targetAtStartId ?? null, base_body: targetBodyAtStart, body, pages,
        rounds, notes, asks: reviewOnly ? [] : asks, checks, timings, grounding, blocked: checks.block.length > 0, review_only: reviewOnly,
        ...(activeRi ? { role_intelligence: summarizeRi(activeRi.doc_id, activeRi.spec, riReused), role_intelligence_doc_id: activeRi.doc_id } : {}),
        ...(skills.length ? { skills_used: skillUsage(skills) } : {}),
      };
      return;
    }
    if (checks.block.length) {
      yield { type: "error", message: blockedMessage(checks.block), draft: body, blocked: true, checks };
      return;
    }
    mark = Date.now();
    const ctx = deps.context ? deps.context() : defaultContext(actor);
    const saved = await store.transaction(async () => {
      const freshJob = await store.get("job", job.id);
      if (!freshJob || str(freshJob.jd) !== jdAtStart) return { conflict: "生成期间这个岗位的 JD 改过了，本次结果没有保存（它是按旧 JD 写的）" };
      const [targetId, extra] = await target(store, doc, job);
      const current = targetId !== undefined ? await store.get("doc", targetId) : null;
      if ((targetBodyAtStart ?? null) !== (current ? str(current.body) : null)) {
        return { conflict: "生成期间这份定制简历被改过了，本次结果没有覆盖它" };
      }
      return { result: await saveRecordInTx(store, {
        type: "doc",
        id: targetId ?? null,
        data: {
          ...extra,
          body,
          pending_asks: reviewOnly ? null : asks,
          skills_used: skills.length ? skillUsage(skills) : null,
          ...(current && Array.isArray(current.grounded_evidence) ? { grounded_evidence: pruneGroundedEvidence(current.grounded_evidence, body) } : {}),
          ...(activeRi ? { role_intelligence_doc_id: activeRi.doc_id } : {}),
        },
      }, { ...ctx, actor }) };
    });
    if ("conflict" in saved) {
      yield { type: "error", message: `${saved.conflict}；草稿在 draft 里，可以对照后手动采用或重新改写`, draft: body, conflict: true };
      return;
    }
    const result = saved.result;
    const record = result.record;
    timings.save = since(mark);
    mark = Date.now();
    const pages = await measureBody(deps, str(record.body), record);
    timings.final_measure = since(mark);
    timings.total = since(started);
    yield {
      type: "done", doc_id: record.id, body: str(record.body), resume: record.resume as Resume, change_id: result.change_id, pages,
      rounds, notes, asks, checks, timings,
      grounding,
      ...(activeRi ? { role_intelligence: summarizeRi(activeRi.doc_id, activeRi.spec, riReused) } : {}),
      ...(skills.length ? { skills_used: skillUsage(skills) } : {}),
    };
  } finally {
    locks.delete(job.id);
  }
}

export type TailorCommitInput = {
  doc_id: number;
  job_id?: number | null;
  /** preview 事件里的终稿（用户确认的就是这一份）。 */
  body: string;
  /** preview 事件里的 base_body：目标简历在预览那一刻的正文，null = 当时还没有定制版。 */
  base_body: string | null;
  review_only?: boolean;
  asks?: TailorAsk[];
  skills_used?: SkillUsage[] | null;
  role_intelligence_doc_id?: number | null;
};

/**
 * 用户在预览上点「确认写入」：再核一遍事实（守卫命中照样拒绝），目标简历在预览之后被改过就拒绝（不覆盖手工改动），
 * 都过了才写一条可撤销的改动。写到哪份和 runTailor 一样：岗位简历原地改，主简历写进这个岗位的定制版。
 */
export async function commitTailor(store: CoreStore, input: TailorCommitInput, ctx: CoreContext): Promise<{
  doc_id: number; change_id: number | null; body: string; resume: Resume;
}> {
  const doc = await store.get("doc", Number(input.doc_id));
  if (!doc || doc.kind !== "resume") throw new CoreError(`简历 #${input.doc_id} 不存在`, "not_found");
  const wanted = Number(input.job_id || doc.job_id || 0);
  const job = wanted ? await store.get("job", wanted) : null;
  if (!job) throw new CoreError("先给这份简历选一个岗位", "invalid");
  let body: string;
  try {
    body = cleanDraft(String(input.body ?? ""));
  } catch (cause) {
    throw new CoreError((cause as Error).message, "invalid");
  }
  const reviewOnly = Boolean(input.review_only);
  return store.transaction(async () => {
    const [targetId, extra] = await target(store, doc, job);
    const current = targetId !== undefined ? await store.get("doc", targetId) : null;
    if ((input.base_body ?? null) !== (current ? str(current.body) : null)) {
      throw new CoreError("预览之后这份定制简历又被改过了，没有覆盖它；重新改写一次再确认", "conflict");
    }
    const origin = reviewOnly && targetId === doc.id ? "" : str(doc.body);
    const sources = ((await tailorFacts(store)) + "\n\n" + origin).trim();
    const facts = checkResumeFacts(body, sources);
    if (facts.block.length) throw new CoreError(blockedMessage(facts.block), "invalid");
    const result = await saveRecordInTx(store, {
      type: "doc",
      id: targetId ?? null,
      data: {
        ...extra,
        body,
        pending_asks: reviewOnly ? null : (input.asks ?? []).slice(0, MAX_ASKS),
        ...(current && Array.isArray(current.grounded_evidence) ? { grounded_evidence: pruneGroundedEvidence(current.grounded_evidence, body) } : {}),
        skills_used: input.skills_used?.length ? input.skills_used : null,
        ...(input.role_intelligence_doc_id ? { role_intelligence_doc_id: input.role_intelligence_doc_id } : {}),
      },
    }, ctx);
    return { doc_id: result.record.id, change_id: result.change_id, body: str(result.record.body), resume: result.record.resume as Resume };
  });
}
