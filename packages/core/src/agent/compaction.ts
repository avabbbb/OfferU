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

/** Provider said the request is too long for the model. */
export function isContextOverflow(error: string | undefined): boolean {
  return Boolean(error) && /context[_ ]length|maximum context|context window|too many tokens|prompt is too long|token limit|reduce the length|超出.{0,6}(长度|上下文)|上下文.{0,4}(过长|超)/i.test(String(error));
}
