// The embedded Agent host: one governed Run per user turn. Port of
// backend/app/services/embedded_agent_host.py + embedded_agent_worker.py and
// the conversation bookkeeping of routes/main_agent.py (start_runtime_run /
// stream_runtime_run). Event names, payload fields and the durable /
// non-durable split match Python so the frontend stream code is unchanged.
//
// Runtime-agnostic: LLM, tools, prompt and storage are injected.

import { LruCache } from "../concurrency";
import { CoreError, type CoreStore, type Json } from "../types";
import type { ChatContentPart, ChatMessage, LlmClient } from "../llm";
import { sanitizeLlmError } from "../llm";
import { classifyLlmError } from "../llm-error-kind";
import { runAgentLoop, type CompactionRequest, type LoopEvent } from "./loop";
import type { AgentTool, AgentToolResult } from "./tools";
import { buildApprovalPreview, checkApprovalFreshness, classifyHighRisk, needsApproval } from "./approval";
import { isConfirmableFactMemory } from "./role-intelligence";
import { reconcileApprovalExecEntries, reconcileToolBatch } from "./reconcile";
import { delegateTool } from "./subagent";
import { compactionPolicyFor, estimateMessages, type CompactionPolicy } from "./compaction";
import { DEFAULT_CONTEXT_WINDOW_TOKENS, resolveContextWindow } from "../llm-context";
import type { StreamGuardPolicy } from "./stream-guard";
import { MAX_STEPS, permissionRules } from "./prompt";
import { globalPromptCache, type CompiledPrompt } from "./prompt-cache";
import { CanvasAgentScheduler, MAX_CONCURRENT_AGENT_RUNS, RunEventBus } from "./concurrency";
import {
  applyPermissionMode,
  DEFAULT_PERMISSION_MODE,
  isPermissionMode,
  isReadOnlyCall,
  resolveRunPermissionMode,
  sandboxFromPermissionMode,
  type PermissionMode,
  type SandboxMode,
} from "./sandbox";
import {
  AgentConversations,
  AgentRunState,
  cleanConversationCards,
  latestConversationPermissionMode,
  TERMINAL_STATUSES,
  canonicalJsonDigest,
  randomHex,
  redactSecrets,
  validateInputAnswer,
  type AgentInputRequest,
  type AgentRun,
  type AgentRunEvent,
  type ApprovalBatchCall,
  type ApprovalCardItem,
  type ConversationCardRef,
  type ConversationEntry,
} from "./run-state";
import type { ReasoningEffort } from "../llm-reasoning";
import type { RawRunEvent } from "./events";
import { classifyToolError, unknownToolFailure } from "../tools/preflight";

export const PROTOCOL_VERSION = "offeru.ts-agent.v1";
export const RUNTIME_ID = "ts_agent";
const SKILL_ID = "offeru";
/** Default context window (256K); per model it is capped at the model's known limit (llm-context.ts). */
export const CONTEXT_WINDOW_TOKENS = DEFAULT_CONTEXT_WINDOW_TOKENS;
export const CONTEXT_RESERVE_TOKENS = compactionPolicyFor(CONTEXT_WINDOW_TOKENS).reserveTokens;
export const CONTEXT_KEEP_RECENT_TOKENS = compactionPolicyFor(CONTEXT_WINDOW_TOKENS).keepRecentTokens;
const DELTA_FLUSH_CHARS = 512;

function mailConfirmationOf(message: ChatMessage): Json | null {
  if (message.role !== "tool" || message.name !== "mail" || typeof message.content !== "string") return null;
  try {
    const parsed = JSON.parse(message.content) as Record<string, unknown>;
    if (parsed?.status === "needs_confirmation" && typeof parsed.doc_id === "number" && Number.isInteger(parsed.doc_id)) {
      return {
        doc_id: parsed.doc_id,
        job_id: typeof parsed.job_id === "number" ? parsed.job_id : null,
        account: typeof parsed.account === "string" ? parsed.account : "",
        to: Array.isArray(parsed.to) ? parsed.to : [],
        cc: Array.isArray(parsed.cc) ? parsed.cc : [],
        subject: typeof parsed.subject === "string" ? parsed.subject : "",
        attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
      };
    }
  } catch {
    // Not a structured mail result.
  }
  return null;
}

/** Every mail send that stopped at the user gate this run, in order, one card per draft (the latest result per doc_id wins). */
export function mailConfirmationsFromMessages(messages: readonly ChatMessage[]): Json[] {
  const byDoc = new Map<number, Json>();
  for (const message of messages) {
    const card = mailConfirmationOf(message) as { doc_id: number; tool_call_id?: string } | null;
    if (!card) continue;
    byDoc.delete(card.doc_id);
    byDoc.set(card.doc_id, { ...card, tool_call_id: message.tool_call_id ?? null });
  }
  return [...byDoc.values()];
}

/** A mail send that stopped at the user gate; the chat renders it as an inline confirmation card. Latest one only (legacy single-card field). */
export function mailConfirmationFromMessages(messages: readonly ChatMessage[]): Json | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const card = mailConfirmationOf(messages[i]);
    if (card) return card;
  }
  return null;
}

function parsedToolResult(message: ChatMessage): Record<string, unknown> | null {
  if (message.role !== "tool" || typeof message.content !== "string" || !message.content.trim()) return null;
  try {
    const parsed = JSON.parse(message.content) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Inline confirmation cards this turn's tool results produced, in order, one per entity
 * (the latest result for a doc / memory wins). Only ids are kept; the card reads the
 * authoritative record. Email drafts: draft_email / mail(draft) / mail(send) gate results.
 * Pending memories: save(memory, confirmed=false) and debrief_interview candidate facts.
 */
export function conversationCardsFromMessages(messages: readonly ChatMessage[]): ConversationCardRef[] {
  const cards = new Map<string, ConversationCardRef>();
  const add = (card: ConversationCardRef) => {
    const key = card.kind === "email_draft" ? `email_draft:${card.doc_id}` : `memory_confirm:${card.memory_id}`;
    cards.delete(key);
    cards.set(key, card);
  };
  for (const message of messages) {
    const payload = parsedToolResult(message);
    if (!payload) continue;
    const tool = String(message.name || "");
    if (tool === "draft_email" || tool === "mail") {
      const docId = Number(payload.doc_id);
      if (Number.isInteger(docId) && docId > 0) {
        add({ kind: "email_draft", doc_id: docId, job_id: typeof payload.job_id === "number" ? payload.job_id : null });
      }
    }
    if (tool === "save") {
      const record = payload.record && typeof payload.record === "object" && !Array.isArray(payload.record)
        ? payload.record as Record<string, unknown>
        : null;
      const memoryId = Number(record?.id);
      if (record?.type === "memory" && record.confirmed === false && isConfirmableFactMemory(record) && Number.isInteger(memoryId) && memoryId > 0) {
        add({ kind: "memory_confirm", memory_id: memoryId });
      }
    }
    if (tool === "debrief_interview" && Array.isArray(payload.proposed_fact_memory_ids)) {
      for (const raw of payload.proposed_fact_memory_ids) {
        const memoryId = Number(raw);
        if (Number.isInteger(memoryId) && memoryId > 0) add({ kind: "memory_confirm", memory_id: memoryId });
      }
    }
  }
  return [...cards.values()];
}

/** Merge card lists in order, deduped by entity; the later list wins for the same entity. */
export function mergeConversationCards(...lists: ReadonlyArray<readonly ConversationCardRef[]>): ConversationCardRef[] {
  const merged = new Map<string, ConversationCardRef>();
  for (const list of lists) {
    for (const card of list) {
      const key = card.kind === "email_draft" ? `email_draft:${card.doc_id}` : `memory_confirm:${card.memory_id}`;
      merged.delete(key);
      merged.set(key, card);
    }
  }
  return [...merged.values()];
}

/** Cards produced by tool calls the approval batch actually executed (denied / stale / aborted ones never count). */
function cardsFromApprovalResults(results: ReadonlyArray<Record<string, unknown>>): ConversationCardRef[] {
  const messages: ChatMessage[] = [];
  for (const item of results) {
    if (item.status !== "executed" || typeof item.tool !== "string" || typeof item.tool_call_id !== "string" || item.result === undefined) continue;
    messages.push({ role: "tool", name: item.tool, tool_call_id: item.tool_call_id, content: JSON.stringify(item.result) });
  }
  return conversationCardsFromMessages(messages);
}

export interface RunOptions {
  llm_config_id?: string;
  /** Model id inside that service; "" = the service's configured model. */
  model?: string;
  reasoning_effort?: ReasoningEffort;
  approval_mode?: "auto" | "ask";
  /** 三档权限：read_only（只读）/ edit（可修改，默认）/ full（完全权限）。 */
  initial_permission_mode?: PermissionMode;
  /** 兼容旧字段：read_only 映射为 permission_mode="read_only"；显式 initial_permission_mode 优先。 */
  sandbox?: SandboxMode;
  max_steps?: number;
  journey_id?: string;
}

export interface ResolvedLlm {
  client: LlmClient;
  metadata: { provider: string; model: string; source: string };
}

export interface PreparedAttachments {
  /** Text the model reads (documents inlined). */
  modelMessage: string;
  /** Text stored in the conversation. */
  historyMessage: string;
  attachments: Array<{ id: string; name: string; kind: "image" | "document" }>;
  /** data: URLs of images for vision models. */
  images: string[];
}

export interface AgentHostDeps {
  /** CoreStore is required for DB-authoritative approval previews and freshness checks. */
  store?: CoreStore;
  state: AgentRunState;
  conversations: AgentConversations;
  resolveLlm(options: RunOptions): Promise<ResolvedLlm>;
  /** Core tools bound to the Agent actor. */
  tools(): AgentTool[];
  /**
   * Change ids a tool call of this run committed (ChangeRow.op "<run>:<call>"). Used on resume to
   * close a tool batch the process died in. Absent: every unanswered call counts as not executed.
   */
  committedChanges?: (runId: string, callId: string) => Promise<number[]>;
  /** Offer delegate_research (read-only sub-agents) to the model. Default true. */
  subagents?: boolean;
  /** `texts`: the user's message + recent conversation, for auto-loading matching skills. */
  systemPrompt(options: { maxSteps: number; texts?: string[]; conversationId?: string; permissionMode?: PermissionMode }): Promise<string>;
  /** Optional compiled prompt with KV-cache breakpoints & routing key (prompt-cache.ts). */
  systemPromptCompiled?(options: { maxSteps: number; texts?: string[]; conversationId?: string; permissionMode?: PermissionMode }): Promise<CompiledPrompt>;
  /** Read uploaded attachments; absent means attachments are unsupported here. */
  prepareAttachments?(message: string, ids: string[]): Promise<PreparedAttachments>;
  /** User decisions on queued actions the Agent has not heard about (action_gate.take_decisions_for_agent). */
  takeDecisions?(runId: string, conversationId: string): Promise<string>;
  /**
   * Run admission limit: a number, or read per admission (settings: max_concurrent_agent_runs).
   * New runs, resumes and answer continuations all count against it.
   */
  maxConcurrentRuns?: number | (() => number | Promise<number>);
  /** Override the stream timeouts / retries (tests); default stream-guard DEFAULT_STREAM_GUARD. */
  streamGuard?: StreamGuardPolicy | false;
  /** Override context compaction (tests); default compactionPolicyFor(contextWindow(...)). */
  compaction?: CompactionPolicy | false;
  /**
   * Context window for this run's model (config: per-service / global, capped at the model's
   * known limit). Absent: resolveContextWindow({ model }) — 256K capped at the model limit.
   */
  contextWindow?(llm: ResolvedLlm, options: RunOptions): number | Promise<number>;
  /** Default tool-step budget when the request gives none (config agent_max_steps); absent = MAX_STEPS. */
  defaultMaxSteps?(): number | undefined | Promise<number | undefined>;
  /** Global default permission mode for brand-new conversations; absent = DEFAULT_PERMISSION_MODE ("edit"). */
  defaultPermissionMode?(): PermissionMode | undefined | Promise<PermissionMode | undefined>;
}

export type StreamListener = (event: RawRunEvent) => void | Promise<void>;

export interface RunResult {
  ok: boolean;
  run: AgentRun;
  assistant_message: string;
  pending_actions: Json[];
  input_request?: AgentInputRequest | null;
  errors?: string[];
  /** 失败时的结构化分类（llm-error-kind）：前端按它给文案。 */
  error_kind?: string;
  conversation_id?: string;
  conversation_title?: string;
  /** Inline confirmation cards produced by this turn (email drafts / pending memories). */
  cards?: ConversationCardRef[];
  [key: string]: unknown;
}

interface ActiveRun {
  controller: AbortController;
  steering: ChatMessage[];
  steeredPrompts: string[];
  promptActive: boolean;
  loopEnded: boolean;
  conversationId: string;
  steerClosed: boolean;
  pendingSteerWrites: Set<Promise<unknown>>;
  /** The conversation's permission mode right now; a user switch mid-run updates it, the loop reads it per tool call. */
  permissionMode: PermissionMode;
  /** 用户点用量环排进来的压缩请求：循环在下一步采样前取走（trigger=user）。 */
  compactionRequest: CompactionRequest | null;
}

const PERMISSION_LABEL: Record<PermissionMode, string> = { read_only: "只读", edit: "可修改", full: "完全权限" };

/** Told to the model at the next turn after the user switches permission mode mid-run. */
function permissionSwitchNote(from: PermissionMode, to: PermissionMode): ChatMessage {
  return {
    role: "user",
    content: `[权限变更] 用户刚把这个对话的权限从「${PERMISSION_LABEL[from]}」切到「${PERMISSION_LABEL[to]}」，从下一次工具调用起按新档位执行，系统提示里关于旧档位的说明以这条为准：\n${permissionRules(to)}`
      + "已经在确认卡上等用户处理的操作不会因为切档自动执行，仍由用户在卡上决定。",
  };
}

/** A reserved run slot: taken synchronously before any await, released once (idempotent). */
export interface AdmissionTicket {
  /** The run is now in `active` (counted there): drop the reservation, keep the resume guard. */
  activate(): void;
  release(): void;
}

export { MAX_CONCURRENT_AGENT_RUNS } from "./concurrency";

const clampRuns = (value: unknown): number => Math.min(MAX_CONCURRENT_AGENT_RUNS, Math.max(1, Math.trunc(Number(value)) || 3));
const DEFAULT_EXIT_CRITERIA: readonly string[] = Object.freeze([
  "the user goal is answered from tool results",
  "every irreversible write is either confirmed by the user or visibly waiting",
]);
const SKILL_SNAPSHOT_FROZEN: Json = Object.freeze({ id: SKILL_ID, name: "OfferU" });
const RUNTIME_TAG_FROZEN = Object.freeze({ runtime: RUNTIME_ID, provider_id: "embedded" });

/** Same heuristics as embedded_agent_host._announces_next_step / _dangling_reference. */
export function announcesNextStep(text: string): boolean {
  const tail = text.trim().split("\n").at(-1) ?? "";
  if (tail.includes("你") || tail.includes("建议")) return false;
  return /(接下来|下一步|然后|稍后|随后)[^。？?]{0,30}(会|再|就|先|去|开始|评估|写|生成|准备)/.test(tail);
}

export function danglingReference(text: string): boolean {
  const tail = (text.trim().split("\n").at(-1) ?? "").trim();
  return /(\b(is|are)\s+(as\s+follows|below)|\bbelow\s*:|如下|见下[文方]?|以下[^。？?]{0,20}[：:])\s*[。.：:]?\s*$/i.test(tail);
}

export function promptWithContext(goal: string, contextMessages: Array<{ role: string; content: string }> | undefined): string {
  const rows: string[] = [];
  for (const item of (contextMessages || []).slice(-12)) {
    const role = String(item.role || "").trim();
    const content = String(item.content || "").trim();
    if ((role !== "user" && role !== "assistant") || !content) continue;
    rows.push(`${role}: ${content.slice(0, 2000)}`);
  }
  if (!rows.length) return goal;
  return "Prior task conversation (context only; Operation results remain the source "
    + `of truth):\n${rows.join("\n").slice(0, 10_000)}\n\nCurrent user request:\n${goal}`;
}

/**
 * 每轮结束时的上下文用量（前端用量环读它）。窗口和压缩线用这次 Run 真实的（按模型 / 设置算出的）窗口，
 * 不是固定 256K；没有服务端 usage 时按和压缩同一口径估算：系统提示词 + 工具说明 + 消息（中文按 0.7 token / 字）。
 */
function contextUsage(event: Extract<LoopEvent, { type: "turn_end" }>, contextWindow = CONTEXT_WINDOW_TOKENS): Json | null {
  const window = event.windowTokens ?? contextWindow;
  const compactAt = event.compactAt ?? window - compactionPolicyFor(window).reserveTokens;
  const usage = event.usage;
  if (usage && (usage.input_tokens > 0 || usage.output_tokens > 0) && !usage.estimated) {
    return { used: usage.input_tokens + usage.output_tokens, window, compact_at: compactAt, estimated: false };
  }
  if (event.failed) return null;
  const used = Math.max(1, (event.fixedTokens ?? 0) + estimateMessages(event.messages));
  return { used, window, compact_at: compactAt, estimated: true };
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw new CoreError("Run 已由使用者取消。", "conflict");
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CoreError("Run 已由使用者取消。", "conflict"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function buildAskContinuationMessage(request: AgentInputRequest, effective: Json, goal: string): string {
  return "The user answered your earlier question (persisted answer, the only "
    + "authoritative content). Continue the original goal; do not ask the "
    + "same question again.\n"
    + (effective.skipped ? "The user skipped this question: proceed with the most reasonable default and state that assumption briefly.\n" : "")
    + JSON.stringify({ question: request.question, answer: effective })
    + "\nOriginal goal:\n" + goal;
}

function buildApprovalRedirectMessage(request: AgentInputRequest, freeText: string, goal: string): string {
  const skippedItems = request.approval_batch?.length
    ? request.approval_batch.map((item) => ({ tool_call_id: item.tool_call_id, tool: item.tool, status: "not_executed_user_redirected" }))
    : (request.approval ?? []).map((item) => ({ tool_call_id: item.tool_call_id, tool: item.tool, status: "not_executed_user_redirected" }));
  return [
    "用户在确认卡选择了「其他」并给出新指示。此前等待确认和因顺序挂起的工具调用（上一轮占位结果仅作挂起标记）全部未执行，不要以为它们已完成；同批里的只读调用当时已执行，结果在上一轮。请基于用户新指示继续：",
    `用户新指示：${freeText}`,
    `未执行批次明细：${JSON.stringify(skippedItems)}`,
    `Original goal:\n${goal}`,
  ].join("\n");
}

function buildApprovalBatchMessage(requestId: string, results: unknown[], goal: string): string {
  return [
    "用户已处理确认卡，宿主已按原批次顺序完成待确认调用的处理。以下真实执行结果取代上一轮对应的占位结果（pending_approval）；不要重复执行已成功的调用，也不要把拒绝或未执行的调用当成已完成：",
    JSON.stringify({ request_id: requestId, batch_results: results }),
    `Original goal:\n${goal}`,
  ].join("\n");
}

function entryToChatMessage(entry: ConversationEntry): ChatMessage | null {
  if (entry.kind !== "message" || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return null;
  const raw = entry.data as Record<string, unknown>;
  const role = raw.role;
  if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "system") return null;
  const msg: ChatMessage = {
    role,
    content: raw.content === null || typeof raw.content === "string" || Array.isArray(raw.content)
      ? raw.content as ChatMessage["content"]
      : String(raw.content ?? ""),
  };
  if (Array.isArray(raw.tool_calls) && raw.tool_calls.length) {
    msg.tool_calls = raw.tool_calls as ChatMessage["tool_calls"];
  }
  if (typeof raw.tool_call_id === "string" && raw.tool_call_id) {
    msg.tool_call_id = raw.tool_call_id;
  }
  if (typeof raw.name === "string" && raw.name) {
    msg.name = raw.name;
  }
  return msg;
}

type PermissionPersistSource = "legacy_migration" | "initial" | "sandbox_compat" | "global_default" | "default";

function decideNewConversationPermissionMode(input: {
  persistedMode: PermissionMode | null;
  hasLegacyHistory: boolean;
  explicitMode?: unknown;
  explicitSandbox?: unknown;
  globalDefault?: unknown;
}): { mode: PermissionMode; persistSource?: PermissionPersistSource } {
  if (input.persistedMode) {
    return { mode: input.persistedMode };
  }
  if (input.hasLegacyHistory) {
    return { mode: DEFAULT_PERMISSION_MODE, persistSource: "legacy_migration" };
  }
  if (isPermissionMode(input.explicitMode)) {
    return { mode: input.explicitMode, persistSource: "initial" };
  }
  if (input.explicitSandbox === "read_only") {
    return { mode: "read_only", persistSource: "sandbox_compat" };
  }
  if (isPermissionMode(input.globalDefault)) {
    return { mode: input.globalDefault, persistSource: "global_default" };
  }
  return { mode: DEFAULT_PERMISSION_MODE, persistSource: "default" };
}

/**
 * Repair any open assistant(tool_calls) batches anywhere in a conversation history
 * (both mid-history before user messages and at the tail) so providers never reject
 * missing tool_call_id pairs.
 */
async function reconcileHistoryToolBatches(
  messages: ChatMessage[],
  committedChanges: (callId: string) => Promise<number[]>,
): Promise<{ messages: ChatMessage[]; tailExtra: ChatMessage[] }> {
  const out: ChatMessage[] = [];
  const tailExtra: ChatMessage[] = [];
  let index = 0;
  while (index < messages.length) {
    const msg = messages[index];
    out.push(msg);
    index += 1;
    if (msg.role !== "assistant" || !msg.tool_calls?.length) continue;

    const answered = new Set<string>();
    let toolCount = 0;
    while (index < messages.length && messages[index].role === "tool") {
      const toolMsg = messages[index];
      if (toolMsg.tool_call_id) answered.add(toolMsg.tool_call_id);
      out.push(toolMsg);
      toolCount += 1;
      index += 1;
    }

    const missing = msg.tool_calls.filter((call) => !answered.has(call.id));
    if (!missing.length) continue;
    const isTail = index === messages.length;
    const repaired = await reconcileToolBatch([msg, ...out.slice(out.length - toolCount)], committedChanges);
    const synthesized = repaired.messages.slice(1 + toolCount);
    for (const extra of synthesized) {
      out.push(extra);
      if (isTail) tailExtra.push(extra);
    }
  }
  return { messages: out, tailExtra };
}

const REQUEST_USER_INPUT_SCHEMA = {
  type: "object",
  properties: {
    question: { type: "string", minLength: 1 },
    reason: { type: "string" },
    options: {
      type: "array",
      items: {
        type: "object",
        properties: {
          option_id: { type: "string" },
          label: { type: "string" },
          description: { type: "string" },
          recommended: { type: "boolean" },
        },
        required: ["option_id", "label"],
        additionalProperties: false,
      },
    },
    allow_free_text: { type: "boolean" },
    selection_mode: { type: "string", enum: ["single", "multiple"] },
    min_selections: { type: "integer", minimum: 0 },
    max_selections: { type: "integer", minimum: 0 },
    allow_skip: { type: "boolean" },
  },
  required: ["question"],
  additionalProperties: false,
};

const REQUEST_USER_INPUT_DESCRIPTION = "向用户提出一个结构化问题（Ask）。仅当缺少的用户偏好或取舍"
  + "决定无法从现有数据推断时使用；绝不能用来请求批准受保护"
  + "变更或代替用户做决定。调用后本轮立即结束。"
  + "互斥选项用 selection_mode=single（默认）；只有可同时成立的"
  + "选项才用 multiple。最可能的选项标 recommended=true。";

const RUN_OPTION_KEYS = ["llm_config_id", "model", "reasoning_effort", "max_steps", "approval_mode"] as const;
/** Routes send "" / 0 for "not chosen"; those never override what the Run started with. */
const isSetOption = (value: unknown): boolean => value !== undefined && value !== null && value !== "" && value !== 0;

/** The Run-level choices a continuation must keep (stored as llm_runtime.run_options). */
function pickRunOptions(options: RunOptions): Json {
  const picked: Json = {};
  for (const key of RUN_OPTION_KEYS) {
    const value = options[key];
    if (isSetOption(value)) picked[key] = value;
  }
  return picked;
}

function withRunOptions(llmRuntime: Json | undefined, explicit: RunOptions | undefined): RunOptions {
  const stored = isPlainObject(llmRuntime?.run_options) ? llmRuntime.run_options : {};
  const merged: RunOptions = { ...(stored as RunOptions) };
  // Runs that predate run_options still kept their effective step budget in llm_runtime.max_steps.
  if (merged.max_steps === undefined && typeof llmRuntime?.max_steps === "number") merged.max_steps = llmRuntime.max_steps;
  for (const [key, value] of Object.entries(explicit || {})) {
    if (isSetOption(value)) (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

export class AgentHost {
  private readonly active = new Map<string, ActiveRun>();
  private readonly continuationLocks = new Map<string, Promise<unknown>>();
  /** Slots reserved by admit() whose run is not in `active` yet (record still being created). */
  private readonly admitting = new Set<symbol>();
  /** Runs being resumed / continued right now (reserved or active), so one run never runs twice. */
  private readonly resuming = new Set<string>();
  /** Conversations with a turn in flight and their exact lifecycle phase (prevents post-loop steer drops). */
  private readonly conversationPhase = new Map<string, "admitting" | "running" | "finalizing">();
  /** Maps an active conversationId -> its active runId for seamless Hark-style steer-on-send. */
  private readonly activeRunByConversation = new Map<string, string>();
  /** Pre-dispatch coalescing buffer: steers sent during admit/prepare before activeRun registers. */
  private readonly pendingSteersByConversation = new Map<string, string[]>();
  /** Controllers for turns that are still admitting/preparing, so conversation abort also covers pre-run.created. */
  private readonly conversationAbortControllers = new Map<string, AbortController>();
  /** Hark-style client idempotency key deduplication (5 min TTL, bounded to 256 entries) + in-flight singleflight. */
  private readonly idempotencyCache = new LruCache<string, RunResult>({ maxEntries: 256, ttlMs: 5 * 60_000 });
  private readonly idempotencyInFlight = new Map<string, Promise<RunResult>>();
  /** Shared cached tool sets per permission mode (edit and full share the writable sandbox but not the master-resume overwrite allowance). */
  private readonly cachedSandboxTools = new Map<PermissionMode, { tools: AgentTool[]; describe: Map<string, string>; activeToolNames: readonly string[] }>();

  private toolSetFor(mode: PermissionMode): { tools: AgentTool[]; describe: Map<string, string>; activeToolNames: readonly string[] } {
    let set = this.cachedSandboxTools.get(mode);
    if (!set) {
      const baseTools = mode === "full"
        ? this.deps.tools().map((tool) => ({
          ...tool,
          execute: (args: Record<string, unknown>, context: Parameters<AgentTool["execute"]>[1]) =>
            tool.execute(args, { ...context, allowMasterResumeOverwrite: true }),
        }))
        : this.deps.tools();
      const builtTools = applyPermissionMode(baseTools, mode);
      const names = [...builtTools.map((tool) => tool.name), ...(this.deps.subagents === false ? [] : ["delegate_research"]), "request_user_input"];
      set = { tools: builtTools, describe: new Map(builtTools.map((tool) => [tool.name, tool.description])), activeToolNames: Object.freeze(names) };
      this.cachedSandboxTools.set(mode, set);
    }
    return set;
  }
  /** Sub-millisecond Pub/Sub event bus for SSE followers (replaces 250ms polling). */
  readonly eventBus = new RunEventBus();
  /** High-concurrency 100-agent Canvas orchestrator (Vegas/AIMD + DRR + SingleFlight). */
  readonly canvasScheduler = new CanvasAgentScheduler(100);
  private lastLimit = 3;

  constructor(private readonly deps: AgentHostDeps) {}

  get state(): AgentRunState { return this.deps.state; }
  get conversations(): AgentConversations { return this.deps.conversations; }

  activeRunIds(): string[] { return [...this.active.keys()]; }

  /** The admission limit last read (status display); admit() reads it fresh. */
  maxConcurrentRuns(): number {
    const configured = this.deps.maxConcurrentRuns;
    return typeof configured === "function" ? this.lastLimit : clampRuns(configured ?? 3);
  }

  private async readLimit(): Promise<number> {
    const configured = this.deps.maxConcurrentRuns;
    if (typeof configured !== "function") return clampRuns(configured ?? 3);
    try {
      this.lastLimit = clampRuns(await configured());
    } catch {
      // settings unreadable: keep the last known limit
    }
    return this.lastLimit;
  }

  /**
   * Reserve a run slot. The limit is read first (may await); the check and the reservation then
   * happen in one synchronous step, so concurrent requests cannot all pass the check before any
   * of them is counted. New runs, resumes and answer continuations share this gate.
   */
  async admit(resumeRunId = ""): Promise<AdmissionTicket> {
    const limit = await this.readLimit();
    if (resumeRunId && (this.active.has(resumeRunId) || this.resuming.has(resumeRunId))) {
      throw new CoreError("这个对话已经有一轮在运行，等它结束再继续", "conflict");
    }
    if (this.active.size + this.admitting.size >= limit) {
      throw new CoreError(`已达到最大并发数 ${limit}，请等待其他任务完成或在设置中调高。`, "conflict");
    }
    const slot = Symbol("run-slot");
    this.admitting.add(slot);
    if (resumeRunId) this.resuming.add(resumeRunId);
    let released = false;
    return {
      activate: () => { this.admitting.delete(slot); },
      release: () => {
        if (released) return;
        released = true;
        this.admitting.delete(slot);
        if (resumeRunId) this.resuming.delete(resumeRunId);
      },
    };
  }

  /** Throwing pre-check used by the SSE route before it writes a 200 response. */
  assertConversationAvailable(conversationId: string | null | undefined): void {
    const id = conversationId ? String(conversationId).trim() : "";
    if (id && this.conversationPhase.has(id)) {
      throw new CoreError("这个对话还有一轮在运行：可以插话引导当前这轮、排队发下一条，或开一个新对话。", "conflict");
    }
  }

  /**
   * Read-only busy probe for the background notifier. A turn is in flight when
   * this process has a phase, or when the latest run waits for approval/Ask.
   */
  async isConversationBusy(conversationId: string): Promise<boolean> {
    const id = String(conversationId || "").trim();
    if (!id) return false;
    if (this.conversationPhase.has(id)) return true;
    const [latest] = await this.state.listRuns({ conversation_id: id, limit: 1 });
    if (!latest) return false;
    return (await this.state.pendingInputRequests(latest.id)).length > 0;
  }

  /** GET /api/agent/runtime — EmbeddedAgentRuntimeProvider.status(). */
  status(): Json {
    return {
      provider_id: "embedded",
      runtime: RUNTIME_ID,
      status: "ready",
      available: true,
      authenticated: null,
      blocked: false,
      version: "offeru-ts-agent",
      protocol_version: "offeru.agent-runtime.v1",
      capabilities: { stream: true, resume: true, approval: true, live_web_search: false },
      kernel: "ts",
      session_scope: "one_session_per_agent_run",
      active_runs: this.active.size,
      admitting_runs: this.admitting.size,
      max_concurrent_runs: this.maxConcurrentRuns(),
      features: { persistent_sessions: true, compaction: true, steer: true, mid_turn_steer: true, idempotency: true, follow_up: true, registry_tools_only: true, prompt_cache: true, canvas_100_agents: true },
      prompt_cache: globalPromptCache.stats() as unknown as Json,
      canvas_scheduler: this.canvasScheduler.metrics() as unknown as Json,
    };
  }

  /**
   * One conversation turn (routes/main_agent.py start_runtime_run / stream_runtime_run):
   * save the user message, run, append the assistant reply to the latest
   * conversation copy, and tag the result with the conversation id / title.
   */
  private async requireExistingConversation(conversationId: string): Promise<{ id: string; entries: ConversationEntry[] }> {
    const id = String(conversationId || "").trim();
    if (!id) throw new CoreError("Conversation not found", "not_found");
    const [conversation, entries] = await Promise.all([
      this.conversations.get(id),
      this.deps.state.store.listConversationEntries(id),
    ]);
    if (!conversation && entries.length === 0) {
      throw new CoreError("Conversation not found", "not_found");
    }
    return { id, entries };
  }

  async getConversationPermissionMode(conversationId: string): Promise<{
    conversation_id: string;
    permission_mode: PermissionMode;
    persisted: boolean;
  }> {
    const { id, entries } = await this.requireExistingConversation(conversationId);
    const latest = latestConversationPermissionMode(entries);
    if (latest !== null) {
      return { conversation_id: id, permission_mode: latest, persisted: true };
    }
    return { conversation_id: id, permission_mode: DEFAULT_PERMISSION_MODE, persisted: false };
  }

  async setConversationPermissionMode(conversationId: string, mode: unknown): Promise<{
    ok: true;
    conversation_id: string;
    permission_mode: PermissionMode;
    persisted: true;
  }> {
    if (!isPermissionMode(mode)) {
      throw new CoreError("permission_mode 只能是 read_only / edit / full", "invalid");
    }
    const { id } = await this.requireExistingConversation(conversationId);
    await this.deps.state.store.appendConversationEntry(id, {
      kind: "permission_mode",
      data: { mode, source: "user_switch" },
    });
    const runId = this.activeRunByConversation.get(id);
    const active = runId ? this.active.get(runId) : undefined;
    if (runId && active && active.permissionMode !== mode) {
      const from = active.permissionMode;
      active.permissionMode = mode;
      await this.deps.state.appendEvent(runId, "runtime.permission_changed", { from, to: mode });
    }
    return { ok: true, conversation_id: id, permission_mode: mode, persisted: true };
  }

  async conversationTurn(input: {
    message: string;
    conversation_id?: string | null;
    task_id?: string | null;
    run_id?: string | null;
    attachments?: string[];
    options?: RunOptions;
    listener?: StreamListener;
    /** Hark-style: if this conversation already has an active run, seamlessly steer/coalesce instead of 409. */
    steer_if_busy?: boolean;
    /** Hark-style client idempotency key: deduplicates accidental double-submits / retries within 5 min. */
    idempotency_key?: string | null;
  }): Promise<RunResult> {
    const idempotencyKey = typeof input.idempotency_key === "string" ? input.idempotency_key.trim().slice(0, 128) : "";
    if (idempotencyKey) {
      const hit = this.idempotencyCache.get(idempotencyKey);
      if (hit) return { ...hit, deduplicated: true };
      const inflight = this.idempotencyInFlight.get(idempotencyKey);
      if (inflight) {
        const res = await inflight;
        return { ...res, deduplicated: true };
      }
    }

    const executeTurn = async (): Promise<RunResult> => {
      // One turn per conversation: a second request would read the same history and its reply
      // could land out of order. Checked and claimed synchronously; when `steer_if_busy` is enabled
      // (Hark-style unlocked composer), seamlessly steer/coalesce into the active run instead of 409!
      const claimed = input.conversation_id ? String(input.conversation_id) : "";
      const existingPhase = claimed ? this.conversationPhase.get(claimed) : undefined;
      if (claimed && existingPhase) {
        if (input.steer_if_busy) {
          const steerText = String(input.message || "").trim().slice(0, 4000);
          if (!steerText) throw new CoreError("引导消息不能为空。", "invalid");
          if (existingPhase === "running") {
            const activeRunId = this.activeRunByConversation.get(claimed);
            if (activeRunId) {
              const steered = await this.steerRun(activeRunId, steerText);
              if (steered.disposition === "steered") {
                const updatedConv = await this.conversations.append(claimed, { role: "user", content: steerText, steered: true });
                const steerResult: RunResult = {
                  ok: true,
                  steered: true,
                  disposition: "steered",
                  run: steered.run as AgentRun,
                  assistant_message: "",
                  pending_actions: [],
                  conversation_id: updatedConv.id,
                  conversation_title: updatedConv.title,
                };
                if (idempotencyKey) this.idempotencyCache.set(idempotencyKey, steerResult);
                return steerResult;
              }
            }
          }
          if (existingPhase === "admitting") {
            // Pre-dispatch coalescing window (run is still inside admit/prepare): buffer steer so admittedRun absorbs it immediately!
            const buf = this.pendingSteersByConversation.get(claimed) ?? [];
            buf.push(steerText);
            this.pendingSteersByConversation.set(claimed, buf);
            const updatedConv = await this.conversations.append(claimed, { role: "user", content: steerText, steered: true });
            const coalescedResult: RunResult = {
              ok: true,
              steered: true,
              disposition: "coalesced",
              run: { id: "", conversation_id: claimed, status: "executing" } as unknown as AgentRun,
              assistant_message: "",
              pending_actions: [],
              conversation_id: updatedConv.id,
              conversation_title: updatedConv.title,
            };
            if (idempotencyKey) this.idempotencyCache.set(idempotencyKey, coalescedResult);
            return coalescedResult;
          }
          // Phase is "finalizing" or the run already exited its loop: NEVER drop the message silently!
          return {
            ok: true,
            steered: false,
            disposition: "not_running",
            run: { id: this.activeRunByConversation.get(claimed) || "", conversation_id: claimed, status: "completed" } as unknown as AgentRun,
            assistant_message: "",
            pending_actions: [],
            conversation_id: claimed,
          };
        }
        throw new CoreError("这个对话还有一轮在运行：可以插话引导当前这轮、排队发下一条，或开一个新对话。", "conflict");
      }
      const abortController = claimed ? new AbortController() : null;
      if (claimed && abortController) this.conversationAbortControllers.set(claimed, abortController);
      let ticket: AdmissionTicket | null = null;
      let conversationId = claimed;
      try {
        if (claimed) { this.conversationPhase.set(claimed, "admitting"); }
        // Admit before writing anything, so a refused turn leaves no orphan user message.
        ticket = await this.admit();
        if (abortController?.signal.aborted) throw new CoreError("Run 已由使用者取消。", "conflict");
        const prepared = await raceAbort(this.prepare(input.message, input.attachments || []), abortController?.signal);
        if (abortController?.signal.aborted) throw new CoreError("Run 已由使用者取消。", "conflict");

        // A message sent while the last Run waits for approval/Ask becomes the card's "other"
        // answer and continues that same Run, never a new Run and never a second user message.
        if (claimed && prepared.modelMessage.trim()) {
          const [latestRun] = await this.state.listRuns({ conversation_id: claimed, limit: 1 });
          if (latestRun && latestRun.status !== "cancelled" && latestRun.status !== "failed") {
            const pendingReq = (await this.state.pendingInputRequests(latestRun.id))[0];
            if (pendingReq && (pendingReq.kind === "approval" || pendingReq.allow_free_text)) {
              const conversation = await this.conversations.append(claimed, {
                role: "user",
                content: prepared.historyMessage,
                attachments: prepared.attachments,
              });
              let completed = conversation;
              const freeAnswer: Json = {
                answer_id: `turn_${randomHex(12)}`,
                selected_option_ids: [],
                free_text: prepared.modelMessage.slice(0, 4000),
              };
              const stored = await this.state.answerInputRequest(latestRun.id, pendingReq.request_id, freeAnswer);
              if (!stored.ok) {
                throw new CoreError((stored.errors || []).join("; ") || "无法以新消息回答当前等待请求", stored.error);
              }
              await this.state.appendEvent(latestRun.id, "input.answered", {
                request_id: pendingReq.request_id,
                answer_id: freeAnswer.answer_id,
              });
              if (!await this.state.consumeInputRequest(pendingReq.request_id)) {
                throw new CoreError("当前等待请求已被消费，请重试。", "conflict");
              }
              const continued = await this.continueInputRequest({
                runId: latestRun.id,
                request: stored.request,
                answer: stored.request.answer || freeAnswer,
                run: latestRun,
                options: input.options || {},
                abortSignal: abortController?.signal,
                ticket,
                listener: input.listener,
                images: prepared.images,
                onAssistantCommitted: async (assistant, cards) => {
                  if (assistant) {
                    completed = await this.conversations.append(conversation.id, {
                      role: "assistant",
                      content: assistant,
                      ...(cards?.length ? { cards } : {}),
                    });
                  }
                },
              });
              const latestConv = await this.conversations.get(conversation.id) || completed;
              const continuedResult: RunResult = continued.continuation ?? {
                ok: false,
                run: continued.run ?? latestRun,
                assistant_message: "",
                pending_actions: [],
                errors: ["Run 已由使用者取消。"],
              };
              continuedResult.conversation_id = latestConv.id;
              continuedResult.conversation_title = latestConv.title;
              conversationId = latestConv.id;
              return continuedResult;
            }
          }
        }

        const previous = claimed ? await this.conversations.get(claimed) : null;
        const previousMessages = previous?.messages || [];
        const previousEntries = claimed ? await this.deps.state.store.listConversationEntries(claimed) : [];
        const conversationHadHistory = previousMessages.length > 0 || previousEntries.some((entry) => entry.kind === "message");
        const conversation = await this.conversations.append(claimed || null, { role: "user", content: prepared.historyMessage, attachments: prepared.attachments });
        conversationId = conversation.id;
        if (!claimed) this.conversationPhase.set(conversationId, "admitting");
        const result = await this.startRun({
          message: prepared.modelMessage,
          images: prepared.images,
          conversationId: conversation.id,
          taskId: String(input.task_id || ""),
          contextMessages: previousMessages.map((item) => ({ role: item.role, content: item.content })),
          conversationHadHistory,
          requestedRunId: String(input.run_id || ""),
          options: input.options || {},
          listener: input.listener,
          ticket,
          abortSignal: abortController?.signal,
          phaseOwnedByConversation: true,
        });
        let completed = conversation;
        const assistant = String(result.assistant_message || "").trim();
        const replyPreview = typeof result.reply_to_preview === "string" && result.reply_to_preview ? result.reply_to_preview : undefined;
        const cards = Array.isArray(result.cards) ? result.cards : [];
        // Atomic append (read-modify-write inside one transaction), never a whole-list overwrite.
        if (assistant) {
          completed = await this.conversations.append(conversation.id, {
            role: "assistant",
            content: assistant,
            ...(replyPreview ? { reply_to_preview: replyPreview } : {}),
            ...(cards.length ? { cards } : {}),
          });
        }
        result.conversation_id = completed.id;
        result.conversation_title = completed.title;
        if (idempotencyKey && result.ok) this.idempotencyCache.set(idempotencyKey, result);
        return result;
      } finally {
        ticket?.release();
        if (conversationId) {
          this.conversationPhase.delete(conversationId);
          this.pendingSteersByConversation.delete(conversationId);
        }
        if (claimed && abortController && this.conversationAbortControllers.get(claimed) === abortController) {
          this.conversationAbortControllers.delete(claimed);
        }
      }
    };

    if (!idempotencyKey) return executeTurn();
    const promise = executeTurn();
    this.idempotencyInFlight.set(idempotencyKey, promise);
    try {
      return await promise;
    } finally {
      this.idempotencyInFlight.delete(idempotencyKey);
    }
  }

  private async prepare(message: string, ids: string[]): Promise<PreparedAttachments> {
    if (!ids.length) return { modelMessage: message.trim(), historyMessage: message.trim(), attachments: [], images: [] };
    if (!this.deps.prepareAttachments) throw new CoreError("当前运行环境不支持附件；请在本机 OfferU 里发送文件", "unsupported");
    return this.deps.prepareAttachments(message, ids);
  }

  async startRun(input: {
    message: string;
    images?: string[];
    conversationId?: string;
    taskId?: string;
    contextMessages?: Array<{ role: string; content: string }>;
    conversationHadHistory?: boolean;
    requestedRunId?: string;
    options?: RunOptions;
    listener?: StreamListener;
    resumeRunId?: string;
    continuation?: boolean;
    /** A slot already reserved by the caller (conversationTurn); otherwise startRun admits itself. */
    ticket?: AdmissionTicket;
    abortSignal?: AbortSignal;
    onAssistantCommitted?: (assistant: string, cards?: ConversationCardRef[]) => void | Promise<void>;
    /** conversationTurn owns phase cleanup after it persists the assistant reply. */
    phaseOwnedByConversation?: boolean;
    /** Cards already produced earlier in this logical run (approval batch results) to merge in. */
    seedCards?: ConversationCardRef[];
  }): Promise<RunResult> {
    const state = this.deps.state;
    // A resumed / continued Run keeps the model, effort and step budget it started with; explicit options still win.
    const options = input.resumeRunId
      ? withRunOptions((await state.loadRun(input.resumeRunId))?.llm_runtime, input.options)
      : input.options || {};
    const maxSteps = options.max_steps || await this.deps.defaultMaxSteps?.() || MAX_STEPS;
    let goal = String(input.message || "").trim();
    if (!goal && !input.resumeRunId) throw new CoreError("Agent Run 需要非空消息。", "invalid");
    const ticket = input.ticket ?? await this.admit(input.resumeRunId || "");
    try {
      return await this.admittedRun({ ...input, options }, goal, maxSteps, ticket);
    } finally {
      ticket.release();
    }
  }

  private async admittedRun(input: Parameters<AgentHost["startRun"]>[0], goalText: string, maxSteps: number, ticket: AdmissionTicket): Promise<RunResult> {
    const state = this.deps.state;
    const options = input.options || {};
    let goal = goalText;
    let run: AgentRun;
    let session: ChatMessage[] = [];
    const convIdHint = String(input.conversationId || "").trim();
    const appendEntryFor = async (targetConvId: string, msg: ChatMessage) => {
      if (!targetConvId) return;
      const clean: ChatMessage = {
        role: msg.role,
        content: msg.content,
        ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
        ...(msg.tool_call_id ? { tool_call_id: msg.tool_call_id } : {}),
        ...(msg.name ? { name: msg.name } : {}),
      };
      await state.store.appendConversationEntry(targetConvId, {
        kind: "message",
        data: clean as unknown as Json,
      });
    };
    let permissionMode: PermissionMode;
    let pendingPermissionEntrySource: PermissionPersistSource | undefined;
    let cardsSeed: ConversationCardRef[] = input.seedCards ? [...input.seedCards] : [];
    // Where this Run's own messages begin inside the Agent Session. The session is seeded with
    // restored conversation history, so recovery must not scan other runs' tool results.
    let sessionStartIndex = 0;
    if (input.resumeRunId) {
      const existing = await state.loadRun(input.resumeRunId);
      if (!existing) throw new CoreError(`Agent Run ${input.resumeRunId} 不存在。`, "not_found");
      if (String(existing.llm_runtime?.runtime || "") !== RUNTIME_ID) {
        throw new CoreError("旧 Agent 会话已保留为历史，不能由新内核自动重放；请开启新的任务。", "conflict");
      }
      // failed 也能从断点继续（方案 B ③）：从持久化的 Agent Session 接着跑，已提交的写入由下面的 reconcile 认账、不重放；
      // cancelled 是用户主动停止，不恢复。
      const allowed = input.continuation ? ["completed", "interrupted", "failed"] : ["interrupted", "failed"];
      if (!allowed.includes(existing.status)) throw new CoreError(`Agent Run ${input.resumeRunId} 不能恢复（status=${existing.status}）。`, "conflict");
      if (this.active.has(existing.id)) throw new CoreError("这个对话已经有一轮在运行，等它结束再继续", "conflict");
      goal = goal || String(existing.goal || "").trim();
      const stored = await state.store.getSession(existing.id);
      if (!stored) throw new CoreError("Run 没有可恢复的 Agent Session，不能确定性恢复。", "conflict");
      const storedStart = Number(existing.llm_runtime?.session_start_index);
      sessionStartIndex = Number.isInteger(storedStart) && storedStart >= 0 ? storedStart : 0;
      // Died inside a tool batch: answer every unanswered call from the change log (committed or not), never re-run it.
      const reconciled = await reconcileToolBatch(stored, (callId) => this.deps.committedChanges?.(existing.id, callId) ?? Promise.resolve([]));
      session = reconciled.messages;
      // A process death before finalization leaves successful tool results only in the session:
      // recover their card refs so the resumed turn still shows the draft / pending memory.
      // Compaction can shorten the session below session_start_index; cards persisted at save points
      // in final_result.cards still survive that case (and keep their original order).
      const recoveredFromSession = conversationCardsFromMessages(session.slice(sessionStartIndex).filter((message) => message.role === "tool"));
      cardsSeed = mergeConversationCards(recoveredFromSession, cleanConversationCards(existing.final_result?.cards), input.seedCards ?? []);
      if (reconciled.committed.length || reconciled.interrupted.length) {
        await state.store.putSession(existing.id, session);
        await state.appendEvent(existing.id, "recovery.tool_batch_reconciled", { committed: reconciled.committed, interrupted: reconciled.interrupted });
      }
      run = existing;
      const targetConvId = String(existing.conversation_id || convIdHint).trim();
      permissionMode = resolveRunPermissionMode({
        storedMode: existing.llm_runtime?.permission_mode,
        storedSandbox: existing.llm_runtime?.sandbox,
        conversationMode: targetConvId ? latestConversationPermissionMode(await state.store.listConversationEntries(targetConvId)) : null,
        isResume: true,
      });
      if (reconciled.committed.length || reconciled.interrupted.length) {
        for (const extraMsg of reconciled.messages.slice(stored.length)) {
          await appendEntryFor(targetConvId, extraMsg);
        }
      }
      if (!input.continuation && targetConvId) {
        const approvalRec = await this.reconcileTailApprovalEntries(targetConvId);
        if (approvalRec.reconciledMessage) {
          session = [...session, approvalRec.reconciledMessage];
          await state.store.putSession(existing.id, session);
          await appendEntryFor(targetConvId, approvalRec.reconciledMessage);
          await state.appendEvent(existing.id, "recovery.approval_exec_reconciled", {
            committed: approvalRec.committed,
            interrupted: approvalRec.interrupted,
          });
        }
      }
    } else {
      const existingEntries = convIdHint ? await state.store.listConversationEntries(convIdHint) : [];
      const persistedMode = latestConversationPermissionMode(existingEntries);
      const hasHistory = input.conversationHadHistory !== undefined
        ? input.conversationHadHistory
        : Boolean(
            existingEntries.some((item) => item.kind === "message")
            || (input.contextMessages && input.contextMessages.length > 0)
            || (convIdHint && ((await this.conversations.get(convIdHint))?.messages.length ?? 0) > 0),
          );
      const globalDefault = persistedMode === null && !hasHistory
        ? await this.deps.defaultPermissionMode?.()
        : undefined;
      const decision = decideNewConversationPermissionMode({
        persistedMode,
        hasLegacyHistory: hasHistory,
        explicitMode: options.initial_permission_mode,
        explicitSandbox: options.sandbox,
        globalDefault,
      });
      permissionMode = decision.mode;
      pendingPermissionEntrySource = convIdHint ? decision.persistSource : undefined;
      run = await state.createRun({
        conversation_id: input.conversationId || "",
        task_id: input.taskId,
        goal,
        mode: "core",
        skill_id: SKILL_ID,
        skill_version: "core",
        skill_snapshot: SKILL_SNAPSHOT_FROZEN,
        exit_criteria: DEFAULT_EXIT_CRITERIA as string[],
        llm_runtime: {
          runtime: RUNTIME_ID,
          provider_id: "embedded",
          protocol_version: PROTOCOL_VERSION,
          stream_protocol: "cursor_v1",
          status: "configuring",
          permission_mode: permissionMode,
          sandbox: sandboxFromPermissionMode(permissionMode),
          approval_mode: options.approval_mode ?? "auto",
          run_options: pickRunOptions(options),
        },
        run_id: input.requestedRunId,
      });
    }
    const runId = run.id;
    const listener = input.listener;
    const convId = String(run.conversation_id || input.conversationId || "");
    if (pendingPermissionEntrySource && convId) {
      await state.store.appendConversationEntry(convId, {
        kind: "permission_mode",
        data: { mode: permissionMode, source: pendingPermissionEntrySource },
      });
    }
    if (!input.resumeRunId && convId) {
      const entries = await state.store.listConversationEntries(convId);
      const restored = entries.map(entryToChatMessage).filter((item): item is ChatMessage => item !== null);
      if (restored.length > 0) {
        const reconciled = await reconcileHistoryToolBatches(
          restored,
          (callId) => (this.deps.committedChanges ? this.deps.committedChanges(runId, callId) : Promise.resolve([])),
        );
        for (const extraMsg of reconciled.tailExtra) {
          await appendEntryFor(convId, extraMsg);
        }
        session = reconciled.messages;
        const approvalRec = await this.reconcileTailApprovalEntries(convId, entries);
        if (approvalRec.reconciledMessage) {
          session.push(approvalRec.reconciledMessage);
          await appendEntryFor(convId, approvalRec.reconciledMessage);
          await state.appendEvent(runId, "recovery.approval_exec_reconciled", {
            committed: approvalRec.committed,
            interrupted: approvalRec.interrupted,
          });
        }
      } else if (input.contextMessages?.length) {
        for (const item of input.contextMessages) {
          const role = item.role === "assistant" ? "assistant" : item.role === "user" ? "user" : null;
          const content = String(item.content || "").trim();
          if (!role || !content) continue;
          const migrated: ChatMessage = { role, content };
          session.push(migrated);
          await appendEntryFor(convId, migrated);
        }
      }
    }
    const preCoalesced = convId ? (this.pendingSteersByConversation.get(convId) ?? []) : [];
    if (convId && preCoalesced.length) this.pendingSteersByConversation.delete(convId);
    const activeRun: ActiveRun = {
      controller: new AbortController(),
      steering: [],
      steeredPrompts: [...preCoalesced],
      promptActive: false,
      loopEnded: false,
      conversationId: convId,
      steerClosed: false,
      pendingSteerWrites: new Set(),
      permissionMode,
      compactionRequest: convId ? this.takePendingCompaction(convId) : null,
    };
    if (input.abortSignal) {
      if (input.abortSignal.aborted) activeRun.controller.abort();
      else input.abortSignal.addEventListener("abort", () => activeRun.controller.abort(), { once: true });
    }
    this.active.set(runId, activeRun);
    if (convId) {
      this.activeRunByConversation.set(convId, runId);
      this.conversationPhase.set(convId, "running");
      // A switch that landed while this run was being set up (before it was findable) still counts.
      const switched = latestConversationPermissionMode(await state.store.listConversationEntries(convId));
      if (switched) activeRun.permissionMode = switched;
    }
    ticket.activate();

    const appendEntryMessage = (msg: ChatMessage) => appendEntryFor(convId, msg);
    const ensureTailToolBatchesClosed = async () => {
      if (!convId) return;
      const entries = await state.store.listConversationEntries(convId);
      const restored = entries.map(entryToChatMessage).filter((item): item is ChatMessage => item !== null);
      if (!restored.length) return;
      const reconciled = await reconcileToolBatch(
        restored,
        (callId) => (this.deps.committedChanges ? this.deps.committedChanges(runId, callId) : Promise.resolve([])),
      );
      for (const extraMsg of reconciled.messages.slice(restored.length)) {
        await appendEntryMessage(extraMsg);
      }
    };
    const flushUnconsumedSteering = async () => {
      await ensureTailToolBatchesClosed();
      const leftover = activeRun.steering.splice(0, activeRun.steering.length);
      for (const msg of leftover) {
        await appendEntryMessage(msg);
        if (convId && typeof msg.content === "string" && msg.content.trim()) {
          await this.conversations.append(convId, { role: "user", content: msg.content });
        }
      }
    };

    const publish = async (type: string, payload: Json, extra: Partial<AgentRunEvent> & { durable?: boolean } = {}) => {
      if (!listener) return;
      const event: RawRunEvent = { run_id: runId, type, payload, durable: Boolean(extra.durable) };
      if (extra.sequence !== undefined) event.sequence = extra.sequence;
      if (extra.event_id) event.event_id = extra.event_id;
      if (extra.timestamp) event.timestamp = extra.timestamp;
      try {
        await listener(event);
      } catch {
        // A detached or slow UI never blocks the run; the durable log is authoritative.
      }
    };
    const publishPersisted = (event: AgentRunEvent) => publish(event.type, event.payload || {}, { sequence: event.sequence, event_id: event.event_id, timestamp: event.timestamp, durable: true });
    const persistAndPublish = async (type: string, payload: Json) => {
      const event = await state.appendEvent(runId, type, payload);
      this.eventBus.notify(runId);
      await publishPersisted(event);
      return event;
    };
    const runtimeTag = RUNTIME_TAG_FROZEN;

    const deltaBuffer: Array<{ delta_index: number; delta: string }> = [];
    let deltaBufferedChars = 0;
    let nextDeltaIndex = 0;
    const flushDeltas = async () => {
      if (!deltaBuffer.length) return;
      const parts = deltaBuffer.splice(0, deltaBuffer.length);
      deltaBufferedChars = 0;
      const event = await state.appendEvent(runId, "message.delta", {
        delta: parts.map((part) => part.delta).join(""),
        parts,
        delta_index_start: parts[0].delta_index,
        delta_index_end: parts[parts.length - 1].delta_index,
        ...runtimeTag,
      });
      this.eventBus.notify(runId);
      await publish("stream.cursor", { cursor_for: "message.delta", delta_index_end: parts[parts.length - 1].delta_index }, { sequence: event.sequence });
    };
    const persistWorkerEvent = async (type: string, payload: Json, source: string) => {
      await flushDeltas();
      await persistAndPublish(type, { ...payload, ...runtimeTag, source_event: source });
    };

    const turnState: { inputRequest: AgentInputRequest | null } = { inputRequest: null };
    permissionMode = activeRun.permissionMode;
    const sandbox = sandboxFromPermissionMode(permissionMode);
    const { tools, activeToolNames } = this.toolSetFor(permissionMode);
    const describe = (name: string) => this.toolSetFor(activeRun.permissionMode).describe.get(name);
    const askTool: AgentTool = {
      name: "request_user_input",
      description: REQUEST_USER_INPUT_DESCRIPTION,
      parameters: REQUEST_USER_INPUT_SCHEMA,
      execute: async (args) => {
        let request: AgentInputRequest;
        try {
          request = await state.createInputRequest(runId, {
            question: String(args.question || ""),
            reason: String(args.reason || ""),
            options: Array.isArray(args.options) ? args.options.filter((item): item is Json => Boolean(item) && typeof item === "object") : [],
            allow_free_text: args.allow_free_text === undefined ? true : Boolean(args.allow_free_text),
            selection_mode: String(args.selection_mode || "single"),
            min_selections: args.min_selections,
            max_selections: args.max_selections,
            allow_skip: args.allow_skip === undefined ? true : Boolean(args.allow_skip),
          });
        } catch (cause) {
          const result = { ok: false, errors: [cause instanceof Error ? cause.message : String(cause)] };
          return { text: JSON.stringify(result), isError: true, details: result };
        }
        turnState.inputRequest = request;
        await flushDeltas();
        await persistAndPublish("input.required", { request, run_id: runId });
        const latest = await state.loadRun(runId);
        if (latest) await publish("stream.cursor", { cursor_for: "input.required" }, { sequence: latest.event_sequence });
        const result = { ok: true, terminate: true, input_request: request, message: "提问已持久化；本轮结束，用户回答后会作为新一轮继续。" };
        return { text: JSON.stringify(result), isError: false, terminate: true, details: result };
      },
    };

    const failRun = async (cause: unknown): Promise<RunResult> => {
      activeRun.steerClosed = true;
      activeRun.promptActive = false;
      const message = sanitizeLlmError(cause instanceof Error ? cause.message : String(cause), 1000);
      // 结构化分类（config / auth / rate_limit / timeout / upstream / unsupported / other），前端按 kind 给文案。
      const errorKind = classifyLlmError(cause).kind;
      await flushDeltas().catch(() => undefined);
      await Promise.allSettled(activeRun.pendingSteerWrites);
      const latest = await state.loadRun(runId);
      if (latest?.status === "cancelled") {
        await flushUnconsumedSteering().catch(() => undefined);
        return { ok: false, run: latest, assistant_message: String(latest.final_result?.assistant_message || ""), pending_actions: [], errors: ["Run 已由使用者取消。"] };
      }
      await flushUnconsumedSteering().catch(() => undefined);
      await state.expirePendingInputRequests(runId, "run_failed").catch(() => 0);
      let failed = latest || run;
      failed = await state.saveRun({
        ...failed,
        status: "failed",
        llm_runtime: { ...failed.llm_runtime, status: "failed" },
        failure_reason: message,
        final_result: { ...failed.final_result, terminal_state: "failed", stop_reason: "error", turn_finished: false, error_kind: errorKind },
      }, { type: "runtime.failed", payload: { error: message, error_kind: errorKind } });
      await publish("run.failed", { status: "failed", error: message, error_kind: errorKind });
      await persistAndPublish("run.turn_finished", { status: "failed" });
      const reloaded = await state.loadRun(runId) || failed;
      failed = await state.saveRun({ ...reloaded, final_result: { ...reloaded.final_result, turn_finished: true } });
      this.eventBus.notify(runId);
      return { ok: false, run: failed, assistant_message: "", pending_actions: [], errors: [message], error_kind: errorKind };
    };

    try {
      await publish("run.created", { task_id: run.task_id, skill_id: SKILL_ID, status: run.status });
      if (!input.resumeRunId) for (const seed of await state.listEvents(runId)) await publishPersisted(seed);
      const llm = await this.deps.resolveLlm(options);
      const contextWindow = this.deps.contextWindow ? await this.deps.contextWindow(llm, options) : resolveContextWindow({ model: llm.metadata.model }).tokens;
      const metadata = { runtime: RUNTIME_ID, provider_id: "embedded", protocol_version: PROTOCOL_VERSION, ...llm.metadata, context_window: contextWindow, max_steps: maxSteps };
      run = await state.saveRun(
        {
          ...run,
          status: "executing",
          llm_runtime: {
            ...run.llm_runtime,
            ...metadata,
            status: input.resumeRunId ? "resuming" : "starting",
            session_id: runId,
            ...(input.resumeRunId ? {} : { session_start_index: session.length }),
          },
        },
        input.resumeRunId ? { type: "recovery.started", payload: { session_id: runId } } : undefined,
      );
      await publish(input.resumeRunId ? "runtime.resuming" : "runtime.starting", { provider: llm.metadata.provider, model: llm.metadata.model });

      await state.store.putSession(runId, session);
      await persistWorkerEvent("runtime.session_started", { session_id: runId, kernel: "ts" }, "run.started");
      // Read-only sub-agents share this run's client (and so the provider's request budget) and its abort signal.
      const delegate = this.deps.subagents === false ? [] : [delegateTool({
        client: llm.client,
        tools,
        signal: activeRun.controller.signal,
        model: llm.metadata.model,
        onEvent: (type, payload) => persistWorkerEvent(type, payload, type),
      })];
      const allTools = [...tools, ...delegate, askTool];
      const allToolsByMode = new Map<PermissionMode, AgentTool[]>([[permissionMode, allTools]]);
      const currentTools = () => {
        const mode = activeRun.permissionMode;
        let set = allToolsByMode.get(mode);
        if (!set) {
          set = [...this.toolSetFor(mode).tools, ...delegate, askTool];
          allToolsByMode.set(mode, set);
        }
        return set;
      };
      let announcedMode = permissionMode;
      const current = await state.loadRun(runId) || run;
      const approvalMode = options.approval_mode
        ?? (current.llm_runtime?.approval_mode === "ask" || current.llm_runtime?.approval_mode === "auto" ? current.llm_runtime.approval_mode : "auto");
      run = await state.saveRun({
        ...current,
        llm_runtime: {
          ...current.llm_runtime,
          ...metadata,
          status: "active",
          session_id: runId,
          permission_mode: permissionMode,
          sandbox,
          approval_mode: approvalMode,
          active_tools: activeToolNames as string[],
        },
      });

      let promptMessage = input.resumeRunId && !input.continuation
        ? `Resume this interrupted OfferU Agent Run from the persisted Agent Session. Do not claim interrupted work completed. Original goal:\n${goal}`
        : (input.resumeRunId || convId) ? goal : promptWithContext(goal, input.contextMessages);
      const decisions = this.deps.takeDecisions ? await this.deps.takeDecisions(runId, String(run.conversation_id || "")) : "";
      const coalescedNotes = preCoalesced.length
        ? preCoalesced.map((text) => `[用户补充转向] ${text}`).join("\n")
        : "";
      promptMessage = [decisions, promptMessage, coalescedNotes].filter(Boolean).join("\n\n");
      const userContent: string | ChatContentPart[] = input.images?.length
        ? [{ type: "text", text: promptMessage }, ...input.images.map((url) => ({ type: "image_url" as const, image_url: { url } }))]
        : promptMessage;
      session = [...session, { role: "user", content: userContent }];
      await state.store.putSession(runId, session);
      await appendEntryFor(convId, { role: "user", content: userContent } as ChatMessage);

      activeRun.promptActive = true;
      const recent = (input.contextMessages || []).slice(-6).map((item) => String(item.content || ""));
      const promptReq = { maxSteps, texts: [goal, ...recent], conversationId: run.conversation_id, permissionMode };
      const compiledPrompt = this.deps.systemPromptCompiled
        ? await this.deps.systemPromptCompiled(promptReq)
        : null;
      const systemPrompt = compiledPrompt ? compiledPrompt.text : await this.deps.systemPrompt(promptReq);
      const consumedSteering = new Set<ChatMessage>();
      const approvalStore = this.deps.store;
      const mailResults = new Map<string, ChatMessage>();
      const runToolMessages: ChatMessage[] = [];
      // Persist produced cards alongside the session at every save point. Compaction may shorten
      // the session below session_start_index, leaving session-slice recovery empty after a crash.
      const saveSessionAndCards = async (messages: ChatMessage[]) => {
        await state.store.putSession(runId, messages);
        const currentCards = mergeConversationCards(cardsSeed, conversationCardsFromMessages(runToolMessages));
        if (!currentCards.length) return;
        const latest = await state.loadRun(runId);
        if (!latest) return;
        const previous = cleanConversationCards(latest.final_result?.cards);
        if (JSON.stringify(previous) === JSON.stringify(currentCards)) return;
        await state.saveRun({ ...latest, final_result: { ...latest.final_result, cards: currentCards } });
      };
      const result = await runAgentLoop({
        client: llm.client,
        systemPrompt,
        cacheHints: compiledPrompt?.cacheHints,
        messages: session,
        tools: allTools,
        currentTools,
        beforeTurn: () => {
          if (activeRun.permissionMode === announcedMode) return [];
          const note = permissionSwitchNote(announcedMode, activeRun.permissionMode);
          announcedMode = activeRun.permissionMode;
          return [note];
        },
        softLimit: maxSteps,
        hardLimit: maxSteps + 1,
        signal: activeRun.controller.signal,
        runId,
        conversationId: convId,
        reasoningEffort: options.reasoning_effort || "",
        takeSteering: () => {
          const taken = activeRun.steering.splice(0, activeRun.steering.length);
          for (const msg of taken) consumedSteering.add(msg);
          return taken;
        },
        hasPendingSteering: () => activeRun.steering.length > 0,
        closeSteer: () => {
          activeRun.steerClosed = true;
        },
        onMessageAppend: async (msg) => {
          if (msg.role === "tool") runToolMessages.push(msg);
          if (msg.role === "tool" && msg.name === "mail") mailResults.set(msg.tool_call_id || `mail-${mailResults.size}`, msg);
          await appendEntryMessage(msg);
          if (consumedSteering.has(msg)) {
            consumedSteering.delete(msg);
            if (convId && typeof msg.content === "string" && msg.content.trim()) {
              await this.conversations.append(convId, { role: "user", content: msg.content });
            }
          }
        },
        beforeToolBatch: approvalStore
          ? async (remainingCalls) => {
            const hookMode = activeRun.permissionMode;
            if (!remainingCalls.length || hookMode === "read_only") return { suspend: false };
            const askMode = approvalMode === "ask";
            const callNeedsApproval = (mode: PermissionMode, classified: Awaited<ReturnType<typeof classifyHighRisk>>, name: string, args: Record<string, unknown>) =>
              needsApproval(mode, classified) || (askMode && !isReadOnlyCall(name, args));
            const first = remainingCalls[0];
            const firstArgs = isPlainObject(first.args) ? first.args : {};
            const firstClass = await classifyHighRisk(approvalStore, first.name, firstArgs);
            if (!callNeedsApproval(hookMode, firstClass, first.name, firstArgs)) return { suspend: false };

            const items: ApprovalCardItem[] = [];
            const batchCalls: ApprovalBatchCall[] = [];
            for (let index = 0; index < remainingCalls.length; index += 1) {
              const call = remainingCalls[index];
              const callArgs = isPlainObject(call.args) ? call.args : {};
              const classified = index === 0 ? firstClass : await classifyHighRisk(approvalStore, call.name, callArgs);
              if (callNeedsApproval(hookMode, classified, call.name, callArgs)) {
                const preview = await buildApprovalPreview(approvalStore, call.name, callArgs);
                items.push({
                  tool_call_id: call.id,
                  tool: call.name,
                  args: callArgs as Json,
                  rule: preview.rule,
                  action_label: preview.action_label,
                  preview_lines: preview.preview_lines,
                  record_updated_at: preview.record_updated_at,
                  ...(preview.reason !== undefined ? { reason: preview.reason } : {}),
                });
                batchCalls.push({
                  tool_call_id: call.id,
                  tool: call.name,
                  args: callArgs as Json,
                  high_risk: true,
                  rule: preview.rule,
                  record_updated_at: preview.record_updated_at,
                });
              } else {
                batchCalls.push({
                  tool_call_id: call.id,
                  tool: call.name,
                  args: callArgs as Json,
                  high_risk: false,
                });
              }
            }

            const request = await state.createInputRequest(runId, {
              kind: "approval",
              question: "这一步需要你确认",
              approval: items,
              approval_batch: batchCalls,
            });
            turnState.inputRequest = request;
            await flushDeltas();
            await persistAndPublish("input.required", { request, run_id: runId });
            const latest = await state.loadRun(runId);
            if (latest) await publish("stream.cursor", { cursor_for: "input.required" }, { sequence: latest.event_sequence });
            return { suspend: true, approvalCallIds: items.map((item) => item.tool_call_id) };
          }
          : undefined,
        streamGuard: this.deps.streamGuard,
        compaction: this.deps.compaction ?? compactionPolicyFor(contextWindow),
        takeCompactionRequest: () => {
          const request = activeRun.compactionRequest;
          activeRun.compactionRequest = null;
          return request;
        },
        onSavePoint: saveSessionAndCards,
        emit: async (event) => {
          switch (event.type) {
            case "text_delta": {
              if (!event.text) return;
              const part = { delta_index: nextDeltaIndex, delta: event.text };
              nextDeltaIndex += 1;
              deltaBuffer.push(part);
              deltaBufferedChars += event.text.length;
              await publish("message.delta", { ...part, ...runtimeTag });
              if (deltaBufferedChars >= DELTA_FLUSH_CHARS) await flushDeltas();
              return;
            }
            case "thinking_delta":
              // 思考过程只给在线的界面看（reasoning.delta），不落盘、不进事件日志。
              if (!event.text) return;
              return publish("reasoning.delta", { delta: event.text, ...runtimeTag });
            case "agent_start":
              return persistWorkerEvent("runtime.agent_started", {}, "kernel.agent_start");
            case "turn_start":
              return persistWorkerEvent("runtime.turn_started", {}, "kernel.turn_start");
            case "turn_end": {
              const usagePayload = contextUsage(event, contextWindow);
              return persistWorkerEvent("runtime.turn_completed", usagePayload ? { context_usage: usagePayload } : {}, "kernel.turn_end");
            }
            case "agent_end":
              return persistWorkerEvent("runtime.agent_settled", {}, "kernel.agent_end");
            case "stream_retry":
              return persistWorkerEvent("runtime.retry_started", { attempt: event.attempt, reason: event.reason, error: sanitizeLlmError(event.error, 300) }, "kernel.stream_retry");
            case "compaction":
              return persistWorkerEvent("runtime.compaction_completed", {
                trigger: event.trigger,
                compacted: event.compacted !== false,
                // 区分「到上限的窗口压缩」和「主动清理旧工具结果」：前端按 mode 决定提示文案。
                ...(event.mode ? { mode: event.mode } : {}),
                ...(event.prefixPreserved !== undefined ? { prefix_preserved: event.prefixPreserved } : {}),
                ...(event.estimatedNetCostDeltaTokens !== undefined ? { estimated_net_cost_delta_tokens: event.estimatedNetCostDeltaTokens } : {}),
                before_tokens: event.before,
                after_tokens: event.after,
                shrunk_results: event.shrunk,
                aggressive: event.aggressive,
                estimated: true,
                window_tokens: contextWindow,
                ...(event.focus ? { focus: event.focus } : {}),
                ...(event.keepRecentTurns ? { keep_recent_turns: event.keepRecentTurns } : {}),
              }, "kernel.compaction");
            case "tool_execution_start":
            case "tool_execution_end": {
              const started = event.type === "tool_execution_start";
              return persistWorkerEvent(started ? "runtime.tool_started" : "runtime.tool_completed", {
                tool_call_id: event.tool_call_id,
                operation: event.tool_name,
                args: event.args,
                description: describe(event.tool_name) || (event.tool_name === askTool.name ? askTool.description : ""),
                result: started ? null : event.result,
                is_error: started ? false : event.is_error,
              }, started ? "tool.started" : "tool.completed");
            }
          }
        },
      });
      activeRun.promptActive = false;
      activeRun.loopEnded = true;
      activeRun.steerClosed = true;
      if (convId && this.conversationPhase.has(convId)) this.conversationPhase.set(convId, "finalizing");
      await Promise.allSettled(activeRun.pendingSteerWrites);
      await state.store.putSession(runId, result.messages);
      await flushDeltas();
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        let detail = sanitizeLlmError(result.error || result.stopReason);
        if (input.images?.length && result.stopReason === "error") {
          detail = `当前模型可能不支持图片输入，请换一个支持视觉的模型，或去掉图片后重试。模型返回：${detail}`;
        }
        throw new Error(detail);
      }

      let assistant = result.assistantText.trim();
      let stopReason = String(result.stopReason || "stop");
      if (stopReason === "hard_loop_limit" && !assistant) {
        assistant = `步数预算用完（${maxSteps} 轮工具），任务只完成了一部分；已做的改动在「最近改动」里，可以说「继续」接着做。`;
      }
      const pendingActions: Json[] = [];
      const mailConfirmations = mailConfirmationsFromMessages([...mailResults.values()]);
      const mailConfirmation = mailConfirmationFromMessages([...mailResults.values()]);
      const cards = mergeConversationCards(cardsSeed, conversationCardsFromMessages(runToolMessages));
      let inputRequest = turnState.inputRequest;
      if (!inputRequest) inputRequest = (await state.pendingInputRequests(runId))[0] ?? null;
      if (!assistant && !pendingActions.length && !inputRequest) {
        throw new Error("主 Agent 未返回任何回复；请检查 LLM API Key / 模型 / Base URL 配置是否有效。");
      }
      const tail = assistant.trimEnd().split("\n").at(-1) ?? "";
      const askedUser = /[？?]$/.test(tail.replace(/[ 。.]+$/, ""));
      if (stopReason === "stop" && askedUser && !inputRequest && !pendingActions.length) stopReason = "asked_user";
      if (stopReason === "stop" && !inputRequest && !pendingActions.length && announcesNextStep(assistant)) stopReason = "announced_next_step";
      if (stopReason === "stop" && !inputRequest && !pendingActions.length && danglingReference(assistant)) stopReason = "missing_body";
      const terminalState = ["hard_loop_limit", "announced_next_step", "missing_body"].includes(stopReason)
        ? "partial"
        : inputRequest || pendingActions.length || askedUser ? "waiting_user" : "completed";

      let latest = await state.loadRun(runId) || run;
      latest = await state.saveRun({
        ...latest,
        status: "completed",
        llm_runtime: { ...latest.llm_runtime, permission_mode: activeRun.permissionMode, sandbox: sandboxFromPermissionMode(activeRun.permissionMode) },
        final_result: {
          ...latest.final_result,
          assistant_message: assistant,
          pending_action_count: pendingActions.length,
          requires_input: inputRequest !== null,
          input_request: inputRequest,
          turn_finished: false,
          terminal_state: terminalState,
          stop_reason: stopReason,
          steps_used: result.turns,
          cards,
          ...(mailConfirmation ? { mail_confirmation: mailConfirmation, mail_confirmations: mailConfirmations } : {}),
        },
      });
      await input.onAssistantCommitted?.(assistant, cards);
      await flushUnconsumedSteering();
      if (inputRequest) await publish("run.waiting_input", { input_request: inputRequest });
      await publish("run.completed", { status: "completed" });
      await persistWorkerEvent("runtime.disposed", {}, "run.disposed");
      await persistAndPublish("run.turn_finished", { status: latest.status });
      const reloaded = await state.loadRun(runId) || latest;
      const finished = await state.saveRun({ ...reloaded, final_result: { ...reloaded.final_result, turn_finished: true } });
      this.eventBus.notify(runId);
      const replyToPreview = activeRun.steeredPrompts.length
        ? `${goal.replace(/\s+/g, " ").trim().slice(0, 48)} → ${activeRun.steeredPrompts[activeRun.steeredPrompts.length - 1].replace(/\s+/g, " ").trim().slice(0, 60)}`
        : undefined;
      return {
        ok: true,
        run: finished,
        assistant_message: assistant,
        pending_actions: pendingActions,
        input_request: inputRequest,
        ...(cards.length ? { cards } : {}),
        ...(replyToPreview ? { reply_to_preview: replyToPreview } : {}),
      };
    } catch (cause) {
      activeRun.promptActive = false;
      activeRun.loopEnded = true;
      if (convId && this.conversationPhase.has(convId)) this.conversationPhase.set(convId, "finalizing");
      return await failRun(cause);
    } finally {
      this.active.delete(runId);
      if (convId && this.activeRunByConversation.get(convId) === runId) {
        this.activeRunByConversation.delete(convId);
      }
      if (convId && !input.phaseOwnedByConversation) {
        this.conversationPhase.delete(convId);
      }
    }
  }

  /** Mark an executing run interrupted (client disconnected mid-stream). */
  async markInterrupted(runId: string, reason = "client_disconnected"): Promise<void> {
    this.active.get(runId)?.controller.abort();
    const run = await this.deps.state.loadRun(runId);
    if (!run || run.status === "interrupted" || TERMINAL_STATUSES.has(run.status)) return;
    await this.deps.state.saveRun({ ...run, status: "interrupted", recovery_cursor: { ...run.recovery_cursor, reason } });
  }

  async resumeRun(runId: string, options: RunOptions = {}): Promise<RunResult> {
    const run = await this.deps.state.loadRun(runId);
    if (!run) throw new CoreError(`Agent Run ${runId} 不存在。`, "not_found");
    return this.startRun({ message: String(run.goal || ""), conversationId: run.conversation_id, taskId: run.task_id, resumeRunId: runId, options });
  }

  async abortRun(runId: string): Promise<Json> {
    const state = this.deps.state;
    let run = await state.loadRun(runId);
    if (!run) throw new CoreError(`Agent Run ${runId} 不存在。`, "not_found");
    if (TERMINAL_STATUSES.has(run.status)) {
      const pendingBefore = await state.pendingInputRequests(runId);
      const expired = await state.expirePendingInputRequests(runId, "run_cancelled");
      if (expired > 0) {
        run = await state.saveRun({
          ...run,
          final_result: {
            ...run.final_result,
            requires_input: false,
            input_request: null,
            approval_cancelled: true,
          },
        });
        await state.appendEvent(runId, "input.expired", {
          expired_count: expired,
          reason: "run_cancelled",
          request_ids: pendingBefore.map((req) => req.request_id),
        });
        run = await state.loadRun(runId) || run;
        if (run.conversation_id) {
          const hasApproval = pendingBefore.some((req) => req.kind === "approval");
          const cancelledCalls = pendingBefore.flatMap((req) => (req.approval_batch ?? req.approval ?? []).map((item) => item.tool_call_id));
          const note = hasApproval
            ? `用户取消了当前待确认的操作批次（确认卡已过期，等同整批拒绝，以下调用均未执行：${cancelledCalls.join("、") || "全部待确认项"}）。`
            : "用户取消了当前待回答的提问（提问已过期，未继续执行）。";
          await state.store.appendConversationEntry(run.conversation_id, {
            kind: "message",
            data: { role: "user", content: note },
          });
        }
        return { ok: true, run, expired_input_requests: expired };
      }
      return { ok: true, run, warnings: ["Run 已经结束。"] };
    }
    // Persist cancelled first so the running turn's error path ends as "cancelled", not "failed".
    const active = this.active.get(runId);
    if (active) active.steerClosed = true;
    run = await state.saveRun({ ...run, status: "cancelled", failure_reason: "cancelled_by_user" });
    if (active) {
      active.controller.abort();
      await state.appendEvent(runId, "runtime.aborted", { runtime: RUNTIME_ID, provider_id: "embedded", source_event: "run.aborted" });
    }
    await state.expirePendingInputRequests(runId, "run_cancelled").catch(() => 0);
    run = await state.loadRun(runId) || run;
    run = await state.saveRun({ ...run, status: "cancelled", failure_reason: "cancelled_by_user", final_result: { ...run.final_result, turn_finished: false } });
    await state.appendEvent(runId, "run.turn_finished", { status: "cancelled" });
    run = await state.loadRun(runId) || run;
    run = await state.saveRun({ ...run, final_result: { ...run.final_result, turn_finished: true } });
    return { ok: true, run };
  }

  /** 空闲时用户点了「压缩」：这个对话的下一轮开始前压缩一次（只在内存里，不改会话存储）。 */
  private readonly pendingCompactionByConversation = new Map<string, CompactionRequest>();

  private takePendingCompaction(conversationId: string): CompactionRequest | null {
    const request = this.pendingCompactionByConversation.get(conversationId) ?? null;
    this.pendingCompactionByConversation.delete(conversationId);
    return request;
  }

  /**
   * 用户点用量环 / 「/compact」：和 Agent 调 compact_context 是同一套压缩（trigger=user）。
   * 这个对话有 Run 在跑 → 下一步采样前压缩（status=active_run）；空闲 → 下一轮开始前压缩（status=next_turn）。
   */
  async requestCompaction(conversationId: string, request: CompactionRequest = {}): Promise<Json> {
    const id = String(conversationId || "").trim();
    if (!id) throw new CoreError("conversation_id 不能为空", "invalid");
    const clean: CompactionRequest = {
      ...(request.focus && String(request.focus).trim() ? { focus: String(request.focus).trim().slice(0, 300) } : {}),
      ...(request.keepRecentTurns ? { keepRecentTurns: Math.min(6, Math.max(1, Math.trunc(Number(request.keepRecentTurns)) || 2)) } : {}),
    };
    const activeRunId = this.activeRunByConversation.get(id);
    const active = activeRunId ? this.active.get(activeRunId) : undefined;
    if (active && !active.loopEnded && !active.steerClosed) {
      active.compactionRequest = clean;
      await this.deps.state.appendEvent(activeRunId!, "runtime.compaction_requested", { trigger: "user", ...(clean.focus ? { focus: clean.focus } : {}) });
      return { ok: true, status: "active_run", run_id: activeRunId! };
    }
    await this.requireExistingConversation(id);
    this.pendingCompactionByConversation.set(id, clean);
    return { ok: true, status: "next_turn" };
  }

  async steerRun(runId: string, message: string): Promise<Json> {
    const text = String(message || "").trim();
    if (!text) throw new CoreError("引导消息不能为空。", "invalid");
    const run = await this.deps.state.loadRun(runId);
    if (!run) throw new CoreError(`Agent Run ${runId} 不存在。`, "not_found");
    const active = this.active.get(runId);
    if (!active || active.loopEnded || active.steerClosed) return { ok: true, disposition: "not_running", run };
    const clipped = text.slice(0, 4000);
    active.steering.push({ role: "user", content: clipped });
    active.steeredPrompts.push(clipped);
    const eventWrite = this.deps.state.appendEvent(runId, "input.steered", { characters: text.length, preview: clipped.slice(0, 120), pre_dispatch: !active.promptActive });
    active.pendingSteerWrites.add(eventWrite);
    try {
      await eventWrite;
    } finally {
      active.pendingSteerWrites.delete(eventWrite);
    }
    return { ok: true, disposition: "steered", run };
  }

  private readonly inflightAnswers = new Map<string, { digest: string; persisted: Promise<AgentInputRequest | null> }>();

  private async reconcileTailApprovalEntries(convId: string, existingEntries?: ConversationEntry[]) {
    const entries = existingEntries ?? await this.deps.state.store.listConversationEntries(convId);
    return reconcileApprovalExecEntries(
      entries,
      (targetRunId, callId) => (this.deps.committedChanges ? this.deps.committedChanges(targetRunId, callId) : Promise.resolve([])),
    );
  }

  /** Abort an active conversation turn (including pre-run.created preparation), waiting until it releases. */
  async abortConversation(conversationId: string): Promise<Json> {
    const id = String(conversationId || "").trim();
    if (!id) throw new CoreError("conversation_id 不能为空", "invalid");
    const activeRunId = this.activeRunByConversation.get(id);
    if (activeRunId) {
      const abortedRes = await this.abortRun(activeRunId) as { run?: AgentRun; expired_input_requests?: number };
      const deadline = Date.now() + 5000;
      while (this.conversationPhase.has(id) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return {
        ok: true,
        aborted: true,
        expired_input_requests: abortedRes.expired_input_requests ?? 0,
        ...(abortedRes.run ? { run: abortedRes.run } : {}),
      };
    }
    const pendingController = this.conversationAbortControllers.get(id);
    if (pendingController) {
      pendingController.abort();
      const deadline = Date.now() + 5000;
      while (this.conversationPhase.has(id) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { ok: true, aborted: true };
    }
    const [latestRun] = await this.deps.state.listRuns({ conversation_id: id, limit: 1 });
    if (latestRun) {
      const pending = await this.deps.state.pendingInputRequests(latestRun.id);
      if (pending.length > 0) {
        const abortedRes = await this.abortRun(latestRun.id) as { run?: AgentRun; expired_input_requests?: number };
        return {
          ok: true,
          aborted: true,
          expired_input_requests: abortedRes.expired_input_requests ?? pending.length,
          ...(abortedRes.run ? { run: abortedRes.run } : {}),
        };
      }
    }
    return { ok: true, aborted: false };
  }

  private async executeApprovalBatch(
    runId: string,
    request: AgentInputRequest,
    answer: Json,
    run: AgentRun,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    const state = this.deps.state;
    const convId = String(run.conversation_id || "").trim();
    // The user's current mode decides: switched to read_only while the card waited → approved writes are refused, not run.
    const mode = resolveRunPermissionMode({
      storedMode: run.llm_runtime?.permission_mode,
      storedSandbox: run.llm_runtime?.sandbox,
      conversationMode: convId ? latestConversationPermissionMode(await state.store.listConversationEntries(convId)) : null,
      isResume: true,
    });
    const tools = this.toolSetFor(mode).tools;
    const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
    const decisions = isPlainObject(answer.decisions) ? answer.decisions : {};
    const overrides = isPlainObject(answer.action_overrides) ? answer.action_overrides : {};
    const batchCalls: ApprovalBatchCall[] = request.approval_batch?.length
      ? request.approval_batch
      : (request.approval ?? []).map((item) => ({
        tool_call_id: item.tool_call_id,
        tool: item.tool,
        args: item.args,
        high_risk: true,
        rule: item.rule,
        record_updated_at: item.record_updated_at,
      }));
    const store = this.deps.store;

    const executeCheckedTool = async (item: ApprovalBatchCall, args: Record<string, unknown>, allowMasterResumeOverwrite = false) => {
      if (item.tool === "request_user_input") {
        return {
          tool_call_id: item.tool_call_id,
          tool: item.tool,
          status: "deferred",
          ok: false,
          message: "确认批处理期间未自动发起提问，如需询问用户请在后续轮次重新调用 request_user_input。",
        };
      }
      if (convId) {
        await state.store.appendConversationEntry(convId, {
          kind: "approval_exec_start",
          data: {
            run_id: runId,
            request_id: request.request_id,
            tool_call_id: item.tool_call_id,
            tool: item.tool,
          },
        });
      }
      const tool = toolsByName.get(item.tool);
      if (!tool) {
        return {
          tool_call_id: item.tool_call_id,
          tool: item.tool,
          status: "error",
          ok: false,
          result: unknownToolFailure(item.tool, [...toolsByName.keys()]),
        };
      }
      let execRes: AgentToolResult;
      try {
        execRes = await tool.execute(args, {
          callId: item.tool_call_id,
          runId,
          signal,
          conversationId: run.conversation_id,
          ...(allowMasterResumeOverwrite ? { allowMasterResumeOverwrite: true } : {}),
        });
      } catch (cause) {
        const failure = classifyToolError(cause, item.tool);
        execRes = { text: JSON.stringify(failure), isError: true, details: failure };
      }
      return {
        tool_call_id: item.tool_call_id,
        tool: item.tool,
        status: execRes.isError ? "error" : "executed",
        ok: !execRes.isError,
        result: parseJsonOrText(execRes.text),
      };
    };

    const results: Array<Record<string, unknown>> = [];
    for (const item of batchCalls) {
      if (signal?.aborted) {
        results.push({
          tool_call_id: item.tool_call_id,
          tool: item.tool,
          status: "aborted",
          ok: false,
          message: "Run 已中止，未执行。",
        });
        continue;
      }
      const args = isPlainObject(item.args) ? item.args : {};
      if (item.high_risk) {
        if (decisions[item.tool_call_id] !== "allow") {
          results.push({
            tool_call_id: item.tool_call_id,
            tool: item.tool,
            status: "denied",
            ok: false,
            message: "用户拒绝了此项高风险操作，未执行。",
          });
          continue;
        }
        if (!store) {
          results.push({
            tool_call_id: item.tool_call_id,
            tool: item.tool,
            status: "error",
            ok: false,
            message: "缺少 CoreStore，无法校验记录新鲜度，未执行。",
          });
          continue;
        }
        const freshness = await checkApprovalFreshness(store, item.tool, args, item.record_updated_at ?? null);
        if (!freshness.fresh) {
          results.push({
            tool_call_id: item.tool_call_id,
            tool: item.tool,
            status: "stale_record",
            ok: false,
            expected_updated_at: item.record_updated_at ?? null,
            current_updated_at: freshness.currentUpdatedAt,
            message: freshness.reason,
          });
          continue;
        }
        let execArgs = args;
        let cloneFailure: Record<string, unknown> | null = null;
        const override = isPlainObject(overrides[item.tool_call_id]) ? overrides[item.tool_call_id] as Record<string, unknown> : null;
        if (override) {
          if (item.rule === "main_resume" && (item.tool === "set_resume_media" || item.tool === "import_media_asset") && override.mode === "save_as_copy") {
            execArgs = { ...execArgs, allow_original_edit: false, force_clone: true };
          }
          if (item.rule === "main_resume" && item.tool === "save" && override.mode === "save_as_copy") {
            const targetId = Number(args.id);
            const target = Number.isInteger(targetId) && targetId > 0 ? await store.get("doc", targetId) : null;
            if (!target || target.kind !== "resume") {
              cloneFailure = {
                tool_call_id: item.tool_call_id,
                tool: item.tool,
                status: "error",
                ok: false,
                message: "原版主简历已不存在，未保存副本。",
              };
            } else {
              // Original stays untouched: write the merged document as a new doc with copy provenance.
              const data = isPlainObject(args.data) ? args.data : {};
              const baseTitle = typeof target.title === "string" && target.title.trim() ? target.title.trim() : `简历 #${targetId}`;
              const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : `${baseTitle} · 定制副本`;
              const copy: Record<string, unknown> = {
                ...target,
                ...data,
                kind: "resume",
                title,
                source_resume_id: targetId,
                origin: "tailored_copy",
              };
              // A body-only edit must win over target.resume: normalizeResumeDoc derives body
              // from resume whenever it is present, so drop the stale resume first.
              if (data.body !== undefined && data.body !== null && (data.resume === undefined || data.resume === null)) {
                delete copy.resume;
              }
              delete copy.id;
              delete copy.type;
              delete copy.uid;
              delete copy.created_at;
              delete copy.updated_at;
              execArgs = { type: "doc", data: copy };
            }
          }
          if (item.tool === "run_job_acquisition" && isPlainObject(override.edited_args)) {
            execArgs = { ...execArgs };
            // The legacy alias must not survive an edited card: include_boss=true would re-enable
            // login sources even when the user deselected every login source.
            delete execArgs.include_boss;
            for (const key of ["query", "location", "hire_type", "source_ids", "max_results", "include_login_sources"]) {
              if (override.edited_args[key] !== undefined) execArgs = { ...execArgs, [key]: override.edited_args[key] };
            }
          }
        }
        if (cloneFailure) {
          results.push(cloneFailure);
          continue;
        }
        results.push(await executeCheckedTool(item, execArgs, item.rule === "main_resume" && override?.mode !== "save_as_copy"));
      } else {
        if (store && mode !== "read_only") {
          const reclassified = await classifyHighRisk(store, item.tool, args);
          if (needsApproval(mode, reclassified)) {
            results.push({
              tool_call_id: item.tool_call_id,
              tool: item.tool,
              status: "needs_approval",
              ok: false,
              rule: reclassified.rule ?? null,
              message: "前置操作已改变目标记录状态，该调用已升级为高风险操作需重新确认，本次未执行。",
            });
            continue;
          }
        }
        results.push(await executeCheckedTool(item, args, mode === "full"));
      }
    }
    return results;
  }

  private async continueInputRequest(params: {
    runId: string;
    request: AgentInputRequest;
    answer: Json;
    run: AgentRun | null;
    options: RunOptions;
    abortSignal?: AbortSignal;
    ticket: AdmissionTicket | null;
    listener?: StreamListener;
    images?: string[];
    onAssistantCommitted?: (assistant: string, cards?: ConversationCardRef[]) => void | Promise<void>;
  }): Promise<{ abortedBeforeStart?: boolean; run: AgentRun | null; continuation?: RunResult }> {
    const state = this.deps.state;
    const { runId, request, answer, run, options, abortSignal, ticket, listener, images, onAssistantCommitted } = params;
    const previous = this.continuationLocks.get(runId) || Promise.resolve();
    const work = previous.catch(() => undefined).then(async () => {
      const latest = await state.loadRun(runId);
      if (!latest || latest.status === "cancelled" || abortSignal?.aborted) {
        return { abortedBeforeStart: true, run: latest || run };
      }

      let continued: RunResult;
      try {
        const goal = String(latest.goal || "");
        let continuationText: string;
        let batchCards: ConversationCardRef[] = [];
        if (request.kind === "approval") {
          const freeText = String(answer.free_text || "").trim();
          if (freeText) {
            continuationText = buildApprovalRedirectMessage(request, freeText, goal);
          } else {
            const batchResults = await this.executeApprovalBatch(runId, request, answer, latest, abortSignal);
            if (abortSignal?.aborted) {
              return { abortedBeforeStart: true, run: await state.loadRun(runId) || latest };
            }
            batchCards = cardsFromApprovalResults(batchResults);
            continuationText = buildApprovalBatchMessage(request.request_id, batchResults, goal);
          }
        } else {
          continuationText = buildAskContinuationMessage(request, answer, goal);
        }

        continued = await this.startRun({
          message: continuationText,
          images,
          resumeRunId: runId,
          continuation: true,
          seedCards: batchCards,
          options,
          ticket: ticket ?? undefined,
          abortSignal,
          listener,
          onAssistantCommitted,
        });
      } catch (cause) {
        const failedMessage = cause instanceof Error ? cause.message : String(cause);
        const current = await state.loadRun(runId);
        const saved = current && current.status !== "cancelled"
          ? await state.saveRun(
            { ...current, status: "failed", failure_reason: failedMessage },
            { type: "runtime.failed", payload: { phase: "input_continuation", error: failedMessage } },
          )
          : current;
        continued = { ok: false, run: saved as AgentRun, assistant_message: "", pending_actions: [], errors: [failedMessage] };
      }
      return { run: continued.run || latest, continuation: continued };
    });
    this.continuationLocks.set(runId, work);
    try {
      return await work;
    } finally {
      if (this.continuationLocks.get(runId) === work) this.continuationLocks.delete(runId);
    }
  }

  /** embedded_agent_host.answer_agent_input: persist one answer, continue the same run exactly once. */
  async answerInput(
    runId: string,
    requestId: string,
    body: {
      answer_id: string;
      selected_option_ids?: string[];
      free_text?: string;
      skipped?: boolean;
      decisions?: Record<string, "allow" | "deny">;
      action_overrides?: Record<string, unknown>;
    },
    options: RunOptions = {},
  ): Promise<Json> {
    const state = this.deps.state;
    const answer: Json = {
      answer_id: String(body.answer_id || "").trim(),
      selected_option_ids: (body.selected_option_ids || []).map(String).filter((item) => item.trim()),
      free_text: String(body.free_text || "").slice(0, 4000),
    };
    if (body.skipped) answer.skipped = true;
    if (body.decisions !== undefined) answer.decisions = body.decisions as Json;
    if (body.action_overrides !== undefined) answer.action_overrides = body.action_overrides as Json;

    const clean = redactSecrets(answer);
    const digest = await canonicalJsonDigest(clean);

    const existingRun = await state.loadRun(runId);
    const existingReq = await state.store.getInputRequest(requestId);
    if (!existingReq || existingReq.run_id !== runId) {
      return { ok: false, error_code: "not_found", errors: ["input request 不存在于该 Run。"] };
    }
    if (existingReq.status === "answered") {
      if (existingReq.answer_digest === digest) {
        return { ok: true, request: existingReq, duplicate: true, run: existingRun, warnings: ["相同回答已持久化；没有重复续跑。"] };
      }
      return { ok: false, error_code: "conflict", errors: ["input request 已有不同的回答；拒绝覆盖。"], request: existingReq };
    }
    if (existingReq.status !== "pending") {
      return { ok: false, error_code: "conflict", errors: ["input request 已过期或已有不同的回答；拒绝覆盖。"], request: existingReq };
    }
    const preViolations = validateInputAnswer(existingReq, clean);
    if (preViolations.length) {
      return { ok: false, error_code: "invalid", errors: preViolations, request: existingReq };
    }

    const inflight = this.inflightAnswers.get(requestId);
    if (inflight) {
      if (inflight.digest === digest) {
        const saved = await inflight.persisted;
        const latestRun = await state.loadRun(runId) || existingRun;
        if (saved && saved.status === "answered" && saved.answer_digest === digest) {
          return { ok: true, request: saved, duplicate: true, run: latestRun, warnings: ["相同回答已持久化；没有重复续跑。"] };
        }
      }
      throw new CoreError("这个对话还有一轮在运行：请等待当前这轮结束。", "conflict");
    }

    const convId = String(existingRun?.conversation_id || "").trim();
    let resolvePersisted!: (req: AgentInputRequest | null) => void;
    const persisted = new Promise<AgentInputRequest | null>((resolve) => { resolvePersisted = resolve; });
    const inflightEntry = { digest, persisted };
    this.inflightAnswers.set(requestId, inflightEntry);

    let abortController: AbortController | null = null;
    let ticket: AdmissionTicket | null = null;
    try {
      if (convId) {
        if (this.conversationPhase.has(convId)) {
          throw new CoreError("这个对话还有一轮在运行：请等待当前这轮结束。", "conflict");
        }
        abortController = new AbortController();
        this.conversationAbortControllers.set(convId, abortController);
        this.conversationPhase.set(convId, "admitting");
      }
      ticket = await this.admit(runId);

      const stored = await state.answerInputRequest(runId, requestId, answer);
      if (!stored.ok) {
        resolvePersisted(stored.request ?? null);
        const errors = stored.error === "invalid" ? stored.errors || [] : stored.error === "not_found" ? ["input request 不存在于该 Run。"] : ["input request 已有不同的回答；拒绝覆盖。"];
        return { ok: false, error_code: stored.error, errors, ...(stored.request ? { request: stored.request } : {}) };
      }
      resolvePersisted(stored.request);
      if (this.inflightAnswers.get(requestId) === inflightEntry) this.inflightAnswers.delete(requestId);

      const request = stored.request;
      const run = await state.loadRun(runId);
      const result: Json = { ok: true, request, duplicate: stored.duplicate, run };
      if (stored.duplicate) return { ...result, warnings: ["相同回答已持久化；没有重复续跑。"] };

      await state.appendEvent(runId, "input.answered", { request_id: requestId, answer_id: answer.answer_id });
      if (!await state.consumeInputRequest(requestId)) {
        return { ...result, run: await state.loadRun(runId) || run, warnings: ["该回答已触发过续跑；返回当前持久化状态。"] };
      }

      const freeText = String(clean.free_text || "").trim();
      if (convId && request.kind === "approval" && freeText) {
        await this.conversations.append(convId, { role: "user", content: freeText });
      }

      const continued = await this.continueInputRequest({
        runId,
        request,
        answer: request.answer || clean,
        run,
        options,
        abortSignal: abortController?.signal,
        ticket,
        onAssistantCommitted: convId
          ? async (assistant, cards) => {
            if (assistant) {
              await this.conversations.append(convId, {
                role: "assistant",
                content: assistant,
                ...(cards?.length ? { cards } : {}),
              });
            }
          }
          : undefined,
      });
      if (continued.abortedBeforeStart) {
        return { ...result, run: continued.run, warnings: ["Run 已取消；回答已持久化但未续跑。"] };
      }
      return {
        ...result,
        run: continued.continuation?.run || continued.run,
        continuation: continued.continuation,
        ...(continued.continuation?.ok ? {} : { warnings: ["回答已持久化；Agent 续跑失败，请查看 Run 的失败原因。"] }),
      };
    } catch (cause) {
      resolvePersisted(null);
      throw cause;
    } finally {
      if (this.inflightAnswers.get(requestId) === inflightEntry) this.inflightAnswers.delete(requestId);
      ticket?.release();
      if (convId && this.conversationAbortControllers.get(convId) === abortController) {
        this.conversationAbortControllers.delete(convId);
        this.conversationPhase.delete(convId);
      }
    }
  }
}
