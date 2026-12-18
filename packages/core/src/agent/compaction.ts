// Context compaction for one Agent Run (idea from Flovart
// services/agentCompaction.ts: window, reserve, keep-recent, one aggressive
// retry on overflow), done deterministically without a model call.
//
// What it keeps: the user's goal, every message's role / tool_call pairing
// (providers reject orphaned tool results), the recent turns verbatim, and in
// older tool results the references the Agent works from — record ids, job
// ids, doc ids, change ids, confirmed career evidence (memory title / body /
// quote), errors, unfinished markers (remaining, asks, input requests).
// What it drops: raw page bodies, search snippets, long JD / resume text in
// old results — all can be read again with get / fetch_page.

import type { ChatMessage } from "../llm";
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "../llm-context";

export interface CompactionPolicy {
  /** Model context window, tokens. */
  windowTokens: number;
  /** Kept free for the reply and tool calls. */
  reserveTokens: number;
  /** The newest messages up to this many tokens stay verbatim. */
  keepRecentTokens: number;
}

/** Reserve and keep-recent as shares of the window (the old 64k / 8k / 16k ratios). */
export const COMPACTION_RESERVE_RATIO = 0.125;
export const COMPACTION_KEEP_RECENT_RATIO = 0.25;

/**
 * Policy for a window: compaction starts at window − 12.5% (reserve for the
 * reply and tool calls) and keeps the newest 25% of the window verbatim, so
 * the trigger scales with the model's window (256K → 229,376; 128K → 114,688).
 */
export function compactionPolicyFor(windowTokens: number): CompactionPolicy {
  const window = Math.max(1, Math.trunc(windowTokens));
  return {
    windowTokens: window,
    reserveTokens: Math.round(window * COMPACTION_RESERVE_RATIO),
    keepRecentTokens: Math.round(window * COMPACTION_KEEP_RECENT_RATIO),
  };
}

/** Default: the 256K window (llm-context DEFAULT_CONTEXT_WINDOW_TOKENS). */
export const DEFAULT_COMPACTION: CompactionPolicy = compactionPolicyFor(DEFAULT_CONTEXT_WINDOW_TOKENS);

/** Rough token count: ~4 ASCII chars per token, ~0.7 token per CJK / other char (zero-alloc loop). */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 128) ascii += 1;
    else {
      // Skip low surrogate of astral pair so count matches codepoint iteration.
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      }
      other += 1;
    }
  }
  return Math.ceil(ascii / 4 + other * 0.7);
}

function messageText(message: ChatMessage): string {
  const content = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((part) => (part.type === "text" ? part.text : "[图片]")).join("")
      : "";
  return content + (message.tool_calls ? JSON.stringify(message.tool_calls) : "");
}

export function estimateMessages(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(messageText(message)) + 4, 0);
}

/** Keys whose values are references or evidence: always kept (strings shortened). */
const KEEP_KEYS = new Set([
  "ok", "error", "code", "message", "retryable", "suggestedAction", "errors",
  "id", "type", "kind", "job_id", "doc_id", "resume_id", "change_id", "change_ids", "ids", "record_id",
  "company", "title", "status", "stage", "url", "source", "source_url", "confirmed", "mode",
  "quote", "said_at", "start", "end", "score", "reasons",
  "remaining", "asks", "input_request", "requires_input", "terminate", "created", "deleted", "path", "at", "done",
]);
/** Raw bodies: dropped from old results (they can be fetched again). */
const RAW_KEYS = new Set(["text", "html", "content", "markdown", "snippet", "snippets", "results", "jd", "posting", "body", "resume", "raw", "items"]);

const short = (value: string, limit: number) => (value.length > limit ? `${value.slice(0, limit)}…[省略 ${value.length - limit} 字]` : value);

/** Memory records that are the user's confirmed evidence keep their body. */
function isConfirmedEvidence(node: Record<string, unknown>): boolean {
  return node.confirmed === true && (node.type === "memory" || typeof node.kind === "string") && typeof node.body === "string";
}

function digest(value: unknown, limit: number, depth = 0): unknown {
  if (typeof value === "string") return short(value, limit);
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => digest(item, limit, depth + 1));
    return value.length > 20 ? [...items, `…另有 ${value.length - 20} 项`] : items;
  }
  if (!value || typeof value !== "object") return value;
  const node = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const evidence = isConfirmedEvidence(node);
  for (const [key, item] of Object.entries(node)) {
    if (evidence && key === "body") out[key] = short(String(item), Math.max(limit, 600));
    else if (KEEP_KEYS.has(key)) out[key] = digest(item, limit, depth + 1);
    else if (RAW_KEYS.has(key)) {
      if (Array.isArray(item) && depth < 3) out[key] = digest(item, limit, depth + 1);
      else if (typeof item === "string" && item.length > limit) out[key] = `[已压缩：原文 ${item.length} 字，需要时重新 get / fetch_page]`;
      else out[key] = digest(item, limit, depth + 1);
    } else if (item && typeof item === "object") out[key] = digest(item, limit, depth + 1);
    else if (typeof item !== "string") out[key] = item;
    else if (item.length <= limit) out[key] = item;
  }
  return out;
}

/** Shrink one old tool result; keeps it valid JSON when it was JSON. */
export function compactToolResult(text: string, limit = 160): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return short(text, limit * 2);
  try {
    return JSON.stringify(digest(JSON.parse(trimmed), limit));
  } catch {
    return short(text, limit * 2);
  }
}

/** References the Agent should not lose, collected from the whole session. */
export function referenceLedger(messages: readonly ChatMessage[]): string {
  const refs = { job: new Set<number>(), doc: new Set<number>(), memory: new Set<number>(), confirmed: new Set<number>(), change: new Set<number>() };
  const pending: string[] = [];
  const visit = (value: unknown, parentType?: string) => {
    if (Array.isArray(value)) return value.forEach((item) => visit(item, parentType));
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    const type = typeof node.type === "string" ? node.type : parentType;
    if (typeof node.id === "number" && (type === "job" || type === "doc" || type === "memory")) refs[type].add(node.id);
    if (typeof node.id === "number" && type === "memory" && node.confirmed === true) refs.confirmed.add(node.id);
    if (typeof node.job_id === "number") refs.job.add(node.job_id);
    if (typeof node.doc_id === "number") refs.doc.add(node.doc_id);
    if (typeof node.change_id === "number") refs.change.add(node.change_id);
    if (Array.isArray(node.change_ids)) node.change_ids.forEach((id) => typeof id === "number" && refs.change.add(id));
    if (typeof node.remaining === "number" && node.remaining > 0) pending.push(`还有 ${node.remaining} 个岗位没评估（再调 evaluate_jobs）`);
    if (Array.isArray(node.asks) && node.asks.length) pending.push(`有 ${node.asks.length} 句 asks 待问用户`);
    for (const [key, item] of Object.entries(node)) {
      if (key === "jobs" || key === "job") visit(item, "job");
      else if (key === "docs" || key === "doc") visit(item, "doc");
      else if (key === "memories" || key === "memory") visit(item, "memory");
      else visit(item, type);
    }
  };
  for (const message of messages) {
    if (message.role !== "tool" || typeof message.content !== "string") continue;
    try {
      visit(JSON.parse(message.content));
    } catch { /* not JSON */ }
  }
  const list = (label: string, ids: Set<number>) => (ids.size ? `${label} ${[...ids].sort((a, b) => a - b).slice(0, 40).map((id) => `#${id}`).join(" ")}` : "");
  const lines = [list("岗位", refs.job), list("文档", refs.doc), list("记忆", refs.memory), list("已确认的证据（记忆）", refs.confirmed), list("本轮改动", refs.change)].filter(Boolean);
  return [
    "较早的工具结果已压缩（网页正文、长 JD / 简历原文已去掉，需要时重新 get / fetch_page；不要据此认为已做的事没做）。",
    lines.length ? `保留的引用：${lines.join("；")}` : "",
    pending.length ? `未完成：${[...new Set(pending)].join("；")}` : "",
  ].filter(Boolean).join("\n");
}

export interface CompactionResult {
  messages: ChatMessage[];
  compacted: boolean;
  before: number;
  after: number;
  /** Tool results shrunk. */
  shrunk: number;
  /** Older pure-prose turns folded into the Working Memory Digest. */
  foldedProse: number;
  ledger: string;
}

export type ProviderCacheFamily = "deepseek" | "anthropic" | "openai" | "generic";

export interface ProviderCacheProfile {
  family: ProviderCacheFamily;
  /** Relative input cost for newly written cache tokens (e.g. Anthropic 1.25x, DeepSeek 1.0x free implicit write). */
  writeMultiplier: number;
  /** Relative input cost for KV cache hits (e.g. Anthropic/DeepSeek 0.10x, OpenAI 0.25x). */
  readMultiplier: number;
  /** Minimum prefix tokens required before provider activates KV caching. */
  minCacheableTokens: number;
  /** Anthropic-style `clear_at_least` threshold before triggering proactive tool-result clearing. */
  clearAtLeastTokens: number;
}

export const PROVIDER_CACHE_PROFILES: Record<ProviderCacheFamily, ProviderCacheProfile> = {
  deepseek: {
    family: "deepseek",
    writeMultiplier: 1.0,
    readMultiplier: 0.1,
    minCacheableTokens: 64,
    clearAtLeastTokens: 1_200,
  },
  anthropic: {
    family: "anthropic",
    writeMultiplier: 1.25,
    readMultiplier: 0.1,
    minCacheableTokens: 1_024,
    clearAtLeastTokens: 2_800,
  },
  openai: {
    family: "openai",
    writeMultiplier: 1.25,
    readMultiplier: 0.25,
    minCacheableTokens: 1_024,
    clearAtLeastTokens: 2_400,
  },
  generic: {
    family: "generic",
    writeMultiplier: 1.0,
    readMultiplier: 0.5,
    minCacheableTokens: 1_024,
    clearAtLeastTokens: 2_000,
  },
};

export function resolveProviderCacheProfile(modelOrProvider?: string | null): ProviderCacheProfile {
  const clean = String(modelOrProvider ?? "").trim().toLowerCase();
  if (!clean) return PROVIDER_CACHE_PROFILES.generic;
  if (/deepseek|\br1\b|deepseek-v/.test(clean)) return PROVIDER_CACHE_PROFILES.deepseek;
  if (/claude|anthropic|sonnet|opus|haiku/.test(clean)) return PROVIDER_CACHE_PROFILES.anthropic;
  if (/openai|\bgpt-|\bo1\b|\bo3\b|\bo4\b/.test(clean)) return PROVIDER_CACHE_PROFILES.openai;
  return PROVIDER_CACHE_PROFILES.generic;
}

export type CacheCompactionMode =
  | "none"
  | "cache_preserved_hold"
  | "cache_aware_tool_clear"
  | "window_compaction"
  | "aggressive_overflow";

export interface CacheAwareCompactionOptions {
  policy?: CompactionPolicy;
  aggressive?: boolean;
  /** Model id or provider name used to select KV cache write/read economics. */
  modelOrProvider?: string | null;
  /** Expected remaining turns in the current agent run (used for break-even calculation). */
  remainingTurns?: number;
  /** Override `clear_at_least` minimum clearable tokens threshold. */
  clearAtLeastTokens?: number;
  /** Context-rot token threshold above which stale raw tool payloads incur extra urgency. */
  contextRotThresholdTokens?: number;
}

export interface CacheAwareCompactionResult extends CompactionResult {
  mode: CacheCompactionMode;
  providerFamily: ProviderCacheFamily;
  /** True when the byte-for-byte conversation prefix remained untouched for KV cache reuse. */
  prefixPreserved: boolean;
  /** Always true: ledger is never appended onto systemPrompt (keeps static system KV prefix hot). */
  systemPrefixImmutable: true;
  /** Earliest message index modified, or -1 if prefix was preserved verbatim. */
  firstModifiedIndex: number;
  /** Tokens freed per subsequent turn by clearing stale payloads. */
  savedTokensPerTurn: number;
  /** Suffix tokens invalidated by rewriting from `firstModifiedIndex` onward. */
  invalidatedSuffixTokens: number;
  /** Positive means proactive clearing beats KV cache write surcharge over remaining turns. */
  estimatedNetCostDeltaTokens: number;
  reason: string;
}

export interface ToolRetentionScore {
  /** 1.0 = protected (confirmed evidence / errors / pending asks); < 0.5 = safe to evict raw body. */
  utility: number;
  origTokens: number;
  compactedTokens: number;
  clearableTokens: number;
  compacted: string;
  protectedEvidence: boolean;
}

function containsProtectedEvidence(value: unknown, depth = 0): boolean {
  if (depth > 5 || !value) return false;
  if (Array.isArray(value)) return value.some((item) => containsProtectedEvidence(item, depth + 1));
  if (typeof value !== "object") return false;
  const node = value as Record<string, unknown>;
  if (isConfirmedEvidence(node)) return true;
  if (node.ok === false || node.error || node.requires_input === true) return true;
  if (Array.isArray(node.asks) && node.asks.length > 0) return true;
  if (typeof node.remaining === "number" && node.remaining > 0) return true;
  for (const [key, item] of Object.entries(node)) {
    if (key === "memory" || key === "memories" || key === "evidence" || key === "record") {
      if (containsProtectedEvidence(item, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Rate-Distortion utility scoring for an older tool message (arXiv 2026 Rate-Distortion Memory Compaction):
 * Protects confirmed career evidence, errors, and open asks (utility = 1.0), while flagging
 * large re-fetchable raw payloads (HTML pages, search snippets, long JDs) for low-loss eviction.
 */
export function scoreToolResultUtility(content: string, limit = 160): ToolRetentionScore {
  const origTokens = estimateTokens(content);
  const trimmed = content.trim();
  let protectedEvidence = false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      protectedEvidence = containsProtectedEvidence(JSON.parse(trimmed));
    } catch {
      protectedEvidence = false;
    }
  }
  const compacted = compactToolResult(content, limit);
  const compactedTokens = estimateTokens(compacted);
  const clearableTokens = Math.max(0, origTokens - compactedTokens);
  if (protectedEvidence) {
    return { utility: 1.0, origTokens, compactedTokens, clearableTokens: 0, compacted: content, protectedEvidence: true };
  }
  if (clearableTokens < 300) {
    return { utility: 0.85, origTokens, compactedTokens, clearableTokens, compacted, protectedEvidence: false };
  }
  // Compression ratio drives rate-distortion priority: high compression ratio = mostly raw re-fetchable bulk.
  const ratio = compactedTokens / Math.max(1, origTokens);
  const utility = Number(Math.max(0.1, Math.min(0.6, ratio * 0.85)).toFixed(3));
  return { utility, origTokens, compactedTokens, clearableTokens, compacted, protectedEvidence: false };
}

const DECISION_OR_PREF_RE = /决定|优先|不要|避免|禁止|目标|改投|选择|以后|统一|确定|偏好|要求|不写|突出|强调/;
const RECORD_REF_RE = /#\d+/g;
const METRIC_RE = /\d+(?:\.\d+)?%|\d+(?:\.\d+)?\s*(?:万|千|倍|个|天|周|月|年|人|ms|qps|k\b|w\b)/gi;

/**
 * Deterministic zero-cost Working Memory Digest for long plain-text conversations
 * where tool pruning alone cannot shrink the context window. Extracts explicit
 * user decisions/preferences, record #id refs, numeric evidence, and open questions.
 */
export function summarizeOlderProse(dropped: readonly ChatMessage[]): string {
  if (!dropped.length) return "";
  const decisions: string[] = [];
  const openQuestions: string[] = [];
  const refs = new Set<string>();
  const metrics = new Set<string>();

  for (const msg of dropped) {
    const raw = messageText(msg).trim();
    if (!raw) continue;
    for (const m of raw.matchAll(RECORD_REF_RE)) refs.add(m[0]);
    for (const m of raw.matchAll(METRIC_RE)) metrics.add(m[0]);
    const sentences = raw.split(/[\n。！？!?]+/).map((s) => s.trim()).filter((s) => s.length >= 6);
    for (const sentence of sentences) {
      if (DECISION_OR_PREF_RE.test(sentence) && decisions.length < 6) {
        const clipped = short(sentence, 90);
        if (!decisions.includes(clipped)) decisions.push(clipped);
      }
    }
    if (msg.role === "user" && /[？?]$/.test(raw) && openQuestions.length < 3) {
      openQuestions.push(short(raw, 80));
    }
  }

  const lines: string[] = [`已将较早 ${dropped.length} 条纯文本对话折叠为工作记忆摘要（近期原文未改动）：`];
  if (decisions.length) lines.push(`- 关键目标 / 偏好与决策：${decisions.join("；")}`);
  if (refs.size) lines.push(`- 提及记录引用：${[...refs].slice(0, 20).join(" ")}`);
  if (metrics.size) lines.push(`- 提及关键数字：${[...metrics].slice(0, 12).join("、")}`);
  if (openQuestions.length) lines.push(`- 较早提问线索：${openQuestions.join("；")}`);
  return lines.join("\n");
}

function isFoldableProseMessage(message: ChatMessage): boolean {
  if (message.role === "tool") return false;
  if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) return false;
  return message.role === "user" || message.role === "assistant";
}

/**
 * Compact when `fixedTokens` (system prompt + tool specs) + session exceeds
 * window − reserve. Hybrid strategy:
 *  1) Deterministic tool-result pruning (keeps record IDs, confirmed evidence, errors; drops raw HTML/JDs).
 *  2) Rolling prose folding when long plain-text discussions still exceed budget (preserves index 0,
 *     all tool_calls ↔ tool pairings, recent 25% verbatim turns, and user→assistant role alternation).
 * `aggressive` (after a provider overflow error) keeps half as much recent context and shortens harder.
 */
export function compactSession(messages: readonly ChatMessage[], fixedTokens: number, policy: CompactionPolicy = DEFAULT_COMPACTION, aggressive = false): CompactionResult {
  const before = fixedTokens + estimateMessages(messages);
  const budget = policy.windowTokens - policy.reserveTokens;
  if (!aggressive && before <= budget) return { messages: [...messages], compacted: false, before, after: before, shrunk: 0, foldedProse: 0, ledger: "" };

  const keepRecent = aggressive ? Math.floor(policy.keepRecentTokens / 2) : policy.keepRecentTokens;
  // Messages from `boundary` on stay verbatim (walk back from the end).
  let boundary = messages.length;
  let recent = 0;
  while (boundary > 1) {
    const cost = estimateMessages([messages[boundary - 1]]);
    if (recent + cost > keepRecent) break;
    recent += cost;
    boundary -= 1;
  }
  // Never split an assistant tool_calls message from its tool results.
  while (boundary < messages.length && messages[boundary].role === "tool") boundary += 1;

  let shrunk = 0;
  const pass = (limit: number, from: readonly ChatMessage[]) => from.map((message, index) => {
    if (index === 0 || index >= boundary) return message;
    if (message.role === "tool" && typeof message.content === "string") {
      const next = compactToolResult(message.content, limit);
      if (next.length < message.content.length) shrunk += 1;
      return { ...message, content: next };
    }
    if (message.role === "assistant" && typeof message.content === "string" && message.content.length > limit * 4) {
      return { ...message, content: short(message.content, limit * 4) };
    }
    if (message.role === "user" && Array.isArray(message.content)) {
      // Old images: keep the words, drop the pixels.
      return { ...message, content: message.content.map((part) => (part.type === "image_url" ? { type: "text" as const, text: "[较早的图片已省略]" } : part)) };
    }
    return message;
  });
  let next = pass(aggressive ? 80 : 160, messages);
  if (fixedTokens + estimateMessages(next) > budget) {
    shrunk = 0;
    next = pass(60, next);
  }

  // Hybrid Pass 3: fold older pure-prose turns when long text discussions remain over budget
  // (or aggressive overflow retry), never touching index 0, tool batches, or recent verbatim tail.
  let foldedProse = 0;
  let proseDigest = "";
  const olderIndices: number[] = [];
  for (let i = 1; i < boundary; i += 1) {
    if (isFoldableProseMessage(next[i])) olderIndices.push(i);
  }
  // Only fold older pure-prose turns when the session STILL exceeds the model window budget
  // (or on aggressive overflow retry) — never force-compress every N turns when plenty of window remains.
  const shouldFoldProse = olderIndices.length >= (aggressive ? 2 : 4)
    && (fixedTokens + estimateMessages(next) > budget || aggressive);

  if (shouldFoldProse) {
    const dropSet = new Set(olderIndices);
    const dropped = olderIndices.map((idx) => messages[idx]);
    proseDigest = summarizeOlderProse(dropped);
    foldedProse = dropped.length;
    const rebuilt: ChatMessage[] = [];
    for (let i = 0; i < next.length; i += 1) {
      if (dropSet.has(i)) continue;
      const msg = next[i];
      // Preserve clean user → assistant → user alternation when pure-prose pairs are folded out.
      if (rebuilt.length > 0 && rebuilt[rebuilt.length - 1].role === "user" && msg.role === "user") {
        rebuilt.push({ role: "assistant", content: "[较早多轮讨论已折叠进工作记忆摘要，继续处理当前问题。]" });
      }
      rebuilt.push(msg);
    }
    next = rebuilt;
  }

  const baseLedger = referenceLedger(messages);
  const ledger = [baseLedger, proseDigest].filter(Boolean).join("\n");
  return { messages: next, compacted: true, before, after: fixedTokens + estimateMessages(next), shrunk, foldedProse, ledger };
}

/** Optional async hybrid compaction: runs deterministic compaction, then refines prose digest via an LLM summarizer if provided. */
export async function compactSessionHybrid(
  messages: readonly ChatMessage[],
  fixedTokens: number,
  options: {
    policy?: CompactionPolicy;
    aggressive?: boolean;
    summarizeProse?: (dropped: readonly ChatMessage[], fallbackDigest: string) => Promise<string | null>;
  } = {},
): Promise<CompactionResult> {
  const result = compactSession(messages, fixedTokens, options.policy ?? DEFAULT_COMPACTION, Boolean(options.aggressive));
  if (!result.compacted || result.foldedProse === 0 || !options.summarizeProse) return result;
  const dropped = messages.filter((msg, idx) => idx > 0 && isFoldableProseMessage(msg) && !result.messages.includes(msg));
  if (!dropped.length) return result;
  try {
    const refined = (await options.summarizeProse(dropped, result.ledger))?.trim();
    if (refined) {
      return { ...result, ledger: [referenceLedger(messages), `工作记忆摘要：\n${refined}`].filter(Boolean).join("\n") };
    }
  } catch {
    // Keep deterministic digest on summarizer failure.
  }
  return result;
}

/**
 * Prefix-Preserving Cache-Aware Compaction (Anthropic Prompt Caching + Tool Result Clearing
 * + arXiv 2026 Rate-Distortion Memory Compaction):
 *  - Never mutates systemPrompt (immutable KV prefix from token 0).
 *  - Below window budget, evaluates whether proactively clearing heavy re-fetchable tool results
 *    yields positive net token-cost savings after paying the provider's KV cache rewrite surcharge.
 *  - When rewrite surcharge exceeds future savings, intentionally HOLDS the byte-for-byte prefix
 *    (`cache_preserved_hold`) to protect 90%+ provider KV cache hit rates.
 */
export function compactSessionCacheAware(
  messages: readonly ChatMessage[],
  fixedTokens: number,
  options: CacheAwareCompactionOptions = {},
): CacheAwareCompactionResult {
  const policy = options.policy ?? DEFAULT_COMPACTION;
  const aggressive = Boolean(options.aggressive);
  const profile = resolveProviderCacheProfile(options.modelOrProvider);
  const remainingTurns = Math.max(1, Math.min(10, Math.trunc(options.remainingTurns ?? 4)));
  const clearAtLeast = Math.max(400, Math.trunc(options.clearAtLeastTokens ?? profile.clearAtLeastTokens));
  const rotThreshold = Math.max(8_000, Math.trunc(options.contextRotThresholdTokens ?? Math.min(36_000, Math.round(policy.windowTokens * 0.35))));

  const before = fixedTokens + estimateMessages(messages);
  const budget = policy.windowTokens - policy.reserveTokens;

  // Hard overflow / window pressure path: delegate to deterministic full compaction.
  if (aggressive || before > budget) {
    const base = compactSession(messages, fixedTokens, policy, aggressive);
    let firstModified = -1;
    const minLen = Math.min(messages.length, base.messages.length);
    for (let i = 0; i < minLen; i += 1) {
      if (messages[i] !== base.messages[i]) {
        firstModified = i;
        break;
      }
    }
    if (firstModified === -1 && messages.length !== base.messages.length) firstModified = minLen;
    const invalidatedSuffix = firstModified >= 0 ? estimateMessages(messages.slice(firstModified)) : 0;
    const saved = Math.max(0, base.before - base.after);
    const writePenalty = invalidatedSuffix * Math.max(0, profile.writeMultiplier - profile.readMultiplier);
    const netDelta = Math.round(saved * remainingTurns * profile.readMultiplier - writePenalty);
    return {
      ...base,
      mode: aggressive ? "aggressive_overflow" : "window_compaction",
      providerFamily: profile.family,
      prefixPreserved: !base.compacted,
      systemPrefixImmutable: true,
      firstModifiedIndex: firstModified,
      savedTokensPerTurn: saved,
      invalidatedSuffixTokens: invalidatedSuffix,
      estimatedNetCostDeltaTokens: netDelta,
      reason: aggressive ? "provider_overflow_retry" : "window_budget_exceeded",
    };
  }

  // Proactive Rate-Distortion Tool Clearing check (while staying strictly prefix-aware).
  // Protect the newest ~2 turns / recent reasoning (~3.2k tokens), while evaluating older raw payloads
  // (stale HTML scrapes, long search dumps) through the provider KV break-even gate.
  let boundary = messages.length;
  let recent = 0;
  const recentProtect = Math.min(policy.keepRecentTokens, 3_200);
  while (boundary > 1) {
    const cost = estimateMessages([messages[boundary - 1]]);
    if ((recent + cost > recentProtect && messages.length - boundary >= 2) || messages.length - boundary >= 4) break;
    recent += cost;
    boundary -= 1;
  }
  while (boundary < messages.length && messages[boundary].role === "tool") boundary += 1;

  const candidates: Array<{ index: number; score: ToolRetentionScore }> = [];
  for (let i = 1; i < boundary; i += 1) {
    const msg = messages[i];
    if (msg.role !== "tool" || typeof msg.content !== "string") continue;
    const score = scoreToolResultUtility(msg.content, 160);
    if (!score.protectedEvidence && score.utility < 0.5 && score.clearableTokens >= 400) {
      candidates.push({ index: i, score });
    }
  }

  if (!candidates.length) {
    return {
      messages: [...messages],
      compacted: false,
      before,
      after: before,
      shrunk: 0,
      foldedProse: 0,
      ledger: "",
      mode: "none",
      providerFamily: profile.family,
      prefixPreserved: true,
      systemPrefixImmutable: true,
      firstModifiedIndex: -1,
      savedTokensPerTurn: 0,
      invalidatedSuffixTokens: 0,
      estimatedNetCostDeltaTokens: 0,
      reason: "no_stale_bulk_tool_results",
    };
  }

  // Evaluate clearing the lowest-utility stale tool outputs in batch.
  const firstModifiedIndex = candidates[0].index;
  const totalSaved = candidates.reduce((sum, item) => sum + item.score.clearableTokens, 0);
  const invalidatedSuffixTokens = estimateMessages(messages.slice(firstModifiedIndex));
  const futureReadSavings = totalSaved * remainingTurns * profile.readMultiplier;
  // Extra value when context crosses the rot threshold (stale HTML drags recall quality).
  const rotBonus = before > rotThreshold ? totalSaved * 0.25 : 0;
  // Rewriting the suffix costs (writeMultiplier) once on the remaining un-evicted suffix tokens vs readMultiplier if kept.
  const survivingSuffixTokens = Math.max(0, invalidatedSuffixTokens - totalSaved);
  const rewritePenalty = survivingSuffixTokens * Math.max(0, profile.writeMultiplier - profile.readMultiplier);
  const estimatedNetCostDeltaTokens = Math.round(futureReadSavings + rotBonus - rewritePenalty);

  const meetsClearAtLeast = totalSaved >= clearAtLeast;
  const economicallyPositive = estimatedNetCostDeltaTokens > 0 || before > rotThreshold * 1.4;

  if (!meetsClearAtLeast || !economicallyPositive) {
    return {
      messages: [...messages],
      compacted: false,
      before,
      after: before,
      shrunk: 0,
      foldedProse: 0,
      ledger: "",
      mode: "cache_preserved_hold",
      providerFamily: profile.family,
      prefixPreserved: true,
      systemPrefixImmutable: true,
      firstModifiedIndex: -1,
      savedTokensPerTurn: totalSaved,
      invalidatedSuffixTokens,
      estimatedNetCostDeltaTokens,
      reason: !meetsClearAtLeast
        ? `below_clear_at_least(${totalSaved}<${clearAtLeast})`
        : `kv_write_penalty_exceeds_savings(${estimatedNetCostDeltaTokens}<=0)`,
    };
  }

  const byIndex = new Map(candidates.map((c) => [c.index, c.score.compacted]));
  const next = messages.map((msg, idx) => (byIndex.has(idx) ? { ...msg, content: byIndex.get(idx)! } : msg));
  const after = fixedTokens + estimateMessages(next);
  const ledger = referenceLedger(messages);

  return {
    messages: next,
    compacted: true,
    before,
    after,
    shrunk: candidates.length,
    foldedProse: 0,
    ledger,
    mode: "cache_aware_tool_clear",
    providerFamily: profile.family,
    prefixPreserved: false,
    systemPrefixImmutable: true,
    firstModifiedIndex,
    savedTokensPerTurn: Math.max(0, before - after),
    invalidatedSuffixTokens,
    estimatedNetCostDeltaTokens,
    reason: `rate_distortion_clear_net_positive(+${estimatedNetCostDeltaTokens}tok_eq)`,
  };
}

/** Inject a compaction ledger into the message list WITHOUT mutating the static systemPrompt prefix. */
export function attachLedgerWithoutMutatingSystem(messages: readonly ChatMessage[], ledger: string): ChatMessage[] {
  const clean = ledger.trim();
  if (!clean) return [...messages];
  const note = `[OfferU 工作记忆台账 · 静态系统前缀保持不变以命中 KV Cache]\n${clean}`;
  // Place right after index 0 (initial user goal) if safe, or prepend as a non-system user context note
  // only when needed, preserving role alternation and tool_calls pairing.
  const out = [...messages];
  // Find the earliest safe insertion index >= 1 that is NOT right before a tool result.
  let insertAt = 1;
  while (insertAt < out.length && out[insertAt].role === "tool") insertAt += 1;
  // Avoid duplicating an already-injected ledger note on consecutive turns.
  const existingIdx = out.findIndex(
    (m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("[OfferU 工作记忆台账"),
  );
  if (existingIdx >= 0) {
    out[existingIdx] = { role: "user", content: note };
    return out;
  }
  if (insertAt < out.length && out[insertAt].role === "user" && typeof out[insertAt].content === "string") {
    out[insertAt] = { ...out[insertAt], content: `${note}\n\n${out[insertAt].content}` };
    return out;
  }
  out.splice(Math.min(insertAt, out.length), 0, { role: "user", content: note });
  return out;
}

/** Provider said the request is too long for the model. */
export function isContextOverflow(error: string | undefined): boolean {
  return Boolean(error) && /context[_ ]length|maximum context|context window|too many tokens|prompt is too long|token limit|reduce the length|超出.{0,6}(长度|上下文)|上下文.{0,4}(过长|超)/i.test(String(error));
}

// ---------------------------------------------------------------------------
// ReCAP Persistent Context Dependency Graph (arXiv:2609.40118) +
// Rate-Distortion Reversible Compaction Telemetry (arXiv:2607.08032).
// Pure deterministic TypeScript — zero extra model calls.
// ---------------------------------------------------------------------------

export interface ContextGraphNode {
  id: string;
  kind: "turn" | "entity" | "evidence" | "handle";
  label: string;
  tokens: number;
  compactedTokens: number;
  shielded: boolean;
  importance: number;
  turnIndex: number;
  restorableRef?: string;
}

export interface ContextGraphEdge {
  from: string;
  to: string;
  relation: "cites" | "depends_on" | "evicted_handle";
}

export interface ReCapRestorableHandle {
  turnIndex: number;
  refSummary: string;
  originalTokens: number;
  compactedTokens: number;
  savedTokens: number;
  importance: number;
}

export interface ReCapContextGraph {
  nodes: ContextGraphNode[];
  edges: ContextGraphEdge[];
  totalTokens: number;
  retainedTokens: number;
  effectiveBilledTokens: number;
  shieldedEvidenceCount: number;
  reversibleHandlesCount: number;
  compressionRatio: number;
  estimatedSavingsPct: number;
  queryTokensMatched: number;
  restorableHandles: ReCapRestorableHandle[];
}

function tokenizeQueryHint(hint: string): string[] {
  return [...new Set(
    hint
      .toLowerCase()
      .split(/[\s,，。、/|()（）[\]【】:：;；!?！？]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2),
  )];
}

/**
 * Build a lightweight ReCAP-style Context Dependency Graph over an agent session.
 * Links turns to referenced OfferU entities (jobs/docs/memories/changes), places an
 * inviolable retention shield (importance = 1.0) on confirmed career evidence & errors,
 * and quantifies reversible rate-distortion savings without calling an LLM.
 */
export function buildReCapContextGraph(
  messages: readonly ChatMessage[],
  options: {
    queryHint?: string;
    modelOrProvider?: string | null;
    prefixHitRate?: number;
  } = {},
): ReCapContextGraph {
  const profile = resolveProviderCacheProfile(options.modelOrProvider);
  const queryTerms = tokenizeQueryHint(options.queryHint ?? "");
  const prefixHitRate = Math.max(0, Math.min(0.98, options.prefixHitRate ?? 0.88));

  const nodes: ContextGraphNode[] = [];
  const edges: ContextGraphEdge[] = [];
  const entityMap = new Map<string, ContextGraphNode>();
  const restorableHandles: ReCapRestorableHandle[] = [];

  let totalTokens = 0;
  let retainedTokens = 0;
  let shieldedEvidenceCount = 0;
  let queryTokensMatched = 0;

  const ensureEntity = (id: string, label: string, shielded: boolean, turnIndex: number): ContextGraphNode => {
    const existing = entityMap.get(id);
    if (existing) {
      if (shielded && !existing.shielded) {
        existing.shielded = true;
        existing.kind = "evidence";
        existing.importance = 1;
        shieldedEvidenceCount += 1;
      }
      return existing;
    }
    const node: ContextGraphNode = {
      id,
      kind: shielded ? "evidence" : "entity",
      label,
      tokens: 24,
      compactedTokens: 24,
      shielded,
      importance: shielded ? 1 : 0.72,
      turnIndex,
    };
    if (shielded) shieldedEvidenceCount += 1;
    entityMap.set(id, node);
    nodes.push(node);
    return node;
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    const rawText = messageText(msg);
    const origTok = Math.max(1, estimateTokens(rawText) + 4);
    totalTokens += origTok;

    const lower = rawText.toLowerCase();
    let matchedHere = 0;
    for (const term of queryTerms) {
      if (lower.includes(term)) matchedHere += 1;
    }
    queryTokensMatched += matchedHere;

    const turnId = `turn:${i}`;
    const isRecent = i >= Math.max(1, messages.length - 3);

    if (msg.role === "tool" && typeof msg.content === "string") {
      const score = scoreToolResultUtility(msg.content, 160);
      const isFoldable = !isRecent && !score.protectedEvidence && score.utility < 0.55 && score.clearableTokens >= 120;
      const effTokens = isFoldable ? score.compactedTokens : origTok;
      retainedTokens += effTokens;

      const importance = score.protectedEvidence
        ? 1.0
        : Math.min(0.98, Number((score.utility + (isRecent ? 0.35 : 0) + Math.min(0.25, matchedHere * 0.08)).toFixed(2)));

      const turnNode: ContextGraphNode = {
        id: turnId,
        kind: isFoldable ? "handle" : score.protectedEvidence ? "evidence" : "turn",
        label: isFoldable ? `可逆折叠工具结果 #${i}` : `工具结果 #${i}`,
        tokens: origTok,
        compactedTokens: effTokens,
        shielded: score.protectedEvidence,
        importance,
        turnIndex: i,
        restorableRef: isFoldable ? "re-fetch via get / fetch_page" : undefined,
      };
      nodes.push(turnNode);

      if (isFoldable) {
        restorableHandles.push({
          turnIndex: i,
          refSummary: short(score.compacted, 110),
          originalTokens: origTok,
          compactedTokens: effTokens,
          savedTokens: Math.max(0, origTok - effTokens),
          importance,
        });
      }

      try {
        const parsed = JSON.parse(msg.content) as unknown;
        const linkEntities = (val: unknown, parentType?: string, depth = 0): void => {
          if (depth > 4 || !val) return;
          if (Array.isArray(val)) {
            val.slice(0, 15).forEach((item) => linkEntities(item, parentType, depth + 1));
            return;
          }
          if (typeof val !== "object") return;
          const obj = val as Record<string, unknown>;
          const type = typeof obj.type === "string" ? obj.type : parentType;
          const shielded = isConfirmedEvidence(obj);
          if (typeof obj.id === "number" && (type === "job" || type === "doc" || type === "memory")) {
            const eid = `${type}:${obj.id}`;
            const elabel = typeof obj.title === "string" && obj.title
              ? `${type}#${obj.id} ${short(obj.title, 28)}`
              : `${type}#${obj.id}`;
            ensureEntity(eid, elabel, shielded, i);
            edges.push({ from: turnId, to: eid, relation: isFoldable ? "evicted_handle" : "cites" });
          }
          if (typeof obj.job_id === "number") {
            const eid = `job:${obj.job_id}`;
            ensureEntity(eid, `job#${obj.job_id}`, false, i);
            edges.push({ from: turnId, to: eid, relation: "depends_on" });
          }
          if (typeof obj.doc_id === "number") {
            const eid = `doc:${obj.doc_id}`;
            ensureEntity(eid, `doc#${obj.doc_id}`, false, i);
            edges.push({ from: turnId, to: eid, relation: "depends_on" });
          }
          for (const [k, v] of Object.entries(obj)) {
            if (k === "jobs" || k === "job") linkEntities(v, "job", depth + 1);
            else if (k === "docs" || k === "doc") linkEntities(v, "doc", depth + 1);
            else if (k === "memories" || k === "memory") linkEntities(v, "memory", depth + 1);
            else if (v && typeof v === "object") linkEntities(v, type, depth + 1);
          }
        };
        linkEntities(parsed);
      } catch {
        // non-JSON tool result: already captured as turn/handle node
      }
      continue;
    }

    retainedTokens += origTok;
    nodes.push({
      id: turnId,
      kind: "turn",
      label: `${msg.role}#${i}`,
      tokens: origTok,
      compactedTokens: origTok,
      shielded: i === 0 || isRecent,
      importance: i === 0 ? 1 : isRecent ? 0.92 : Math.min(0.85, 0.45 + matchedHere * 0.12),
      turnIndex: i,
    });
  }

  // Account for KV prefix cache reuse (cached prefix pays readMultiplier, uncached tail pays 1.0x).
  const cachedPortion = retainedTokens * prefixHitRate;
  const uncachedPortion = Math.max(0, retainedTokens - cachedPortion);
  const effectiveBilledTokens = Math.max(
    1,
    Math.round(cachedPortion * profile.readMultiplier + uncachedPortion),
  );
  const safeTotal = Math.max(1, totalTokens);
  const compressionRatio = Number((safeTotal / effectiveBilledTokens).toFixed(2));
  const estimatedSavingsPct = Math.max(0, Math.min(96, Math.round((1 - effectiveBilledTokens / safeTotal) * 100)));

  return {
    nodes,
    edges,
    totalTokens,
    retainedTokens,
    effectiveBilledTokens,
    shieldedEvidenceCount,
    reversibleHandlesCount: restorableHandles.length,
    compressionRatio,
    estimatedSavingsPct,
    queryTokensMatched,
    restorableHandles,
  };
}

// ---------------------------------------------------------------------------
// 主动压缩（2026-12-18）：Agent 调 compact_context、或用户点用量环时用。
// 不看窗口阈值（阈值兜底走 compactSessionCacheAware），按「保留最近几轮原文」切：
//   - 第 0 条（用户最初的目标）、每一条用户消息（含用户确认过的决定）原样保留；
//   - 最近 keepRecentTurns 轮（从倒数第 N 条用户消息起）原样保留；
//   - 更早的工具结果：事实门证据（已确认记忆原文）、报错、待回答的追问 / requires_input、未做完的标记原样保留，
//     其余按 compactToolResult 去掉网页正文、长 JD / 简历原文（引用 id、链接留着，需要时重新 get / fetch_page）；
//   - 更早的长段 Agent 文字截短；旧图片换成一句占位。
// 不删消息、不拆 tool_calls 配对，所以 provider 不会因为孤立的 tool 结果拒绝请求。
// ---------------------------------------------------------------------------

export interface ForcedCompactionOptions {
  policy?: CompactionPolicy;
  /** 最近几轮原样保留（一轮 = 一条用户消息及其后的回复与工具调用），1–6，默认 2。 */
  keepRecentTurns?: number;
  /** 这次压缩要特别留意的内容（写进台账，模型下一轮能看到）。 */
  focus?: string;
}

export const DEFAULT_KEEP_RECENT_TURNS = 2;

export function compactSessionForced(messages: readonly ChatMessage[], fixedTokens: number, options: ForcedCompactionOptions = {}): CompactionResult {
  const before = fixedTokens + estimateMessages(messages);
  const keepTurns = Math.min(6, Math.max(1, Math.trunc(Number(options.keepRecentTurns) || DEFAULT_KEEP_RECENT_TURNS)));
  const focus = String(options.focus || "").replace(/\s+/g, " ").trim().slice(0, 300);
  // 从末尾往前数用户消息，第 keepTurns 条用户消息处就是原文保留区的起点。
  let boundary = messages.length;
  let seen = 0;
  for (let i = messages.length - 1; i >= 1; i -= 1) {
    if (messages[i].role === "user") {
      seen += 1;
      boundary = i;
      if (seen >= keepTurns) break;
    }
  }
  if (seen < keepTurns) boundary = 1; // 对话还没那么多轮：全部原样保留。
  let shrunk = 0;
  const next = messages.map((message, index): ChatMessage => {
    if (index === 0 || index >= boundary || message.role === "user" && typeof message.content === "string") return message;
    if (message.role === "tool" && typeof message.content === "string") {
      const score = scoreToolResultUtility(message.content, 160);
      if (score.protectedEvidence || score.compacted.length >= message.content.length) return message;
      shrunk += 1;
      return { ...message, content: score.compacted };
    }
    if (message.role === "assistant" && typeof message.content === "string" && message.content.length > 640) {
      shrunk += 1;
      return { ...message, content: short(message.content, 640) };
    }
    if (message.role === "user" && Array.isArray(message.content)) {
      return { ...message, content: message.content.map((part) => (part.type === "image_url" ? { type: "text" as const, text: "[较早的图片已省略]" } : part)) };
    }
    return message;
  });
  const after = fixedTokens + estimateMessages(next);
  if (after >= before) return { messages: [...messages], compacted: false, before, after: before, shrunk: 0, foldedProse: 0, ledger: "" };
  const ledger = [
    referenceLedger(messages),
    `最近 ${keepTurns} 轮对话和你说过的每一句话都保留原文；已确认的证据、待回答的追问原样保留。`,
    focus ? `这次压缩特别保留的重点：${focus}` : "",
  ].filter(Boolean).join("\n");
  return { messages: next, compacted: true, before, after, shrunk, foldedProse: 0, ledger };
}
