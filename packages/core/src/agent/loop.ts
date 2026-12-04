// The Agent loop: stream one assistant turn, run its tool calls, repeat until
// the model stops calling tools or the step budget runs out.
//
// Performance & Prompt Cache optimizations:
//   - Per-run PiiSessionVault: single stable nonce per run + WeakMap per-message
//     cache → byte-for-byte stable KV-cache prefix across turns + O(1) masking/turn.
//   - Parallel read-only tool batch execution while keeping deterministic ordering
//     and strict sequential write execution for undoable change-log invariants.
//   - Passes PromptCacheHints to provider and records provider cached-token telemetry.
//
// Pure TS: the LLM is an injected LlmClient, tools are plain async functions.

import { PiiSessionVault } from "../desensitize";
import type { ReasoningEffort } from "../llm-reasoning";
import { classifyToolError, toolFailure, unknownToolFailure, type ToolFailure } from "../tools/preflight";
import {
  attachLedgerWithoutMutatingSystem,
  compactSessionCacheAware,
  estimateTokens,
  isContextOverflow,
  type CacheCompactionMode,
  type CompactionPolicy,
  DEFAULT_COMPACTION,
} from "./compaction";
import { globalPromptCache } from "./prompt-cache";
import { isReadOnlyCall } from "./sandbox";
import { DEFAULT_STREAM_GUARD, guardedStream, type StreamGuardPolicy, type StreamRetryReason } from "./stream-guard";
import { failureResult, type AgentTool, type AgentToolContext, type AgentToolResult } from "./tools";
import { splitPromptForCache, streamCompletion, type ChatMessage, type ChatToolCall, type LlmClient, type LlmUsage, type ParsedToolCall, type LlmToolSpec, type PromptCacheHints } from "../llm";

/** Tool result in the shape Python's ToolResultMessage.model_dump() emits on tool events. */
export interface ToolResultView {
  role: "toolResult";
  tool_call_id: string;
  tool_name: string;
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  is_error: boolean;
}

export type LoopEvent =
  | { type: "agent_start" }
  | { type: "turn_start" }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_execution_start"; tool_call_id: string; tool_name: string; args: Record<string, unknown> }
  | { type: "tool_execution_end"; tool_call_id: string; tool_name: string; args: Record<string, unknown>; result: ToolResultView; is_error: boolean }
  | { type: "turn_end"; usage: LlmUsage; messages: ChatMessage[] }
  | { type: "agent_end" }
  | { type: "stream_retry"; attempt: number; reason: StreamRetryReason; error: string }
  | {
    type: "compaction";
    before: number;
    after: number;
    shrunk: number;
    aggressive: boolean;
    mode?: CacheCompactionMode;
    prefixPreserved?: boolean;
    estimatedNetCostDeltaTokens?: number;
  };

export interface LoopOptions {
  client: LlmClient;
  systemPrompt: string;
  /** Optional provider KV Prompt Cache breakpoint & routing hints. */
  cacheHints?: PromptCacheHints;
  /** The session so far, ending with the new user message. */
  messages: ChatMessage[];
  tools: AgentTool[];
  /**
   * Live tool set, read at every turn (model-visible specs) and at every tool call (execution).
   * Lets a permission switch take effect at the next tool-call boundary; absent = `tools`.
   */
  currentTools?: () => AgentTool[];
  /** Messages to add before sampling a turn (e.g. "the user switched permission mode"); never forces a turn. */
  beforeTurn?: () => ChatMessage[];
  softLimit: number;
  hardLimit: number;
  emit?: (event: LoopEvent) => void | Promise<void>;
  signal?: AbortSignal;
  /** Drained between turns; non-empty means another turn even without tool calls. */
  takeSteering?: () => ChatMessage[];
  /** Non-destructive peek checked between tool calls/batches for Hark-style mid-turn steering preemption. */
  hasPendingSteering?: () => boolean;
  /** Synchronously called when the loop decides it will never sample the model again. */
  closeSteer?: () => void;
  /** Called immediately when a durable user (steering), assistant, or tool message is appended. */
  onMessageAppend?: (message: ChatMessage) => void | Promise<void>;
  /**
   * Optional host hook run before each unexecuted non-parallel tool call. `remainingCalls` is that call
   * followed by the later calls that would be held if it suspends (read-only calls are left out: they
   * still run while the approval is pending). `approvalCallIds` names the calls that wait on the user.
   */
  beforeToolBatch?: (remainingCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>) => Promise<{ suspend: true; placeholderText?: string; approvalCallIds?: string[] } | { suspend: false } | null | undefined>;
  /**
   * Called with the full session at every point a resume must not lose: after the assistant
   * message that asks for tools (before any runs), after each tool batch / write, and at turn end.
   */
  onSavePoint?: (messages: ChatMessage[]) => void | Promise<void>;
  /** Passed to every tool call (AgentToolContext.runId). */
  runId?: string;
  /** Conversation that owns this run (conversation-bound background tools). */
  conversationId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** Mask phone / email / id numbers before the request (default true, like Python). */
  maskPii?: boolean;
  /** First-byte / idle timeouts + retry before output (default DEFAULT_STREAM_GUARD; false = plain stream). */
  streamGuard?: StreamGuardPolicy | false;
  /** Context compaction (default DEFAULT_COMPACTION; false = off). */
  compaction?: CompactionPolicy | false;
}

export type LoopStopReason = "stop" | "tool_calls" | "length" | "hard_loop_limit" | "error" | "aborted" | string;

export interface LoopResult {
  /** Full session after the run. */
  messages: ChatMessage[];
  stopReason: LoopStopReason;
  /** Text of the last assistant message. */
  assistantText: string;
  /** Assistant turns used. */
  turns: number;
  /** True when the loop ended because a tool asked to terminate (Ask / approval card). */
  terminated: boolean;
  error?: string;
  usage?: LlmUsage;
}

export const SOFT_LIMIT_REMINDER = "Soft loop limit reached. Please finish the current task or reduce tool usage.";

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function toChatToolCalls(calls: ParsedToolCall[]): ChatToolCall[] {
  return calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }));
}

function resultView(callId: string, name: string, result: AgentToolResult): ToolResultView {
  return {
    role: "toolResult",
    tool_call_id: callId,
    tool_name: name,
    content: [{ type: "text", text: result.text }],
    details: result.details ?? null,
    is_error: result.isError,
  };
}

function toolMessage(callId: string, name: string, result: AgentToolResult): ChatMessage {
  const structured = result.text.startsWith("{\"ok\":false");
  const text = result.isError && !structured && !result.text.startsWith("ERROR:") ? `ERROR: ${result.text}` : result.text;
  return { role: "tool", tool_call_id: callId, name, content: text };
}

/** Cache serialized tool specs & token estimates per toolset array / prompt string. */
const promptTokenCache = new Map<string, number>();
function cachedPromptTokens(text: string): number {
  const key = `${text.length}:${text.slice(0, 32)}:${text.slice(-32)}`;
  let cached = promptTokenCache.get(key);
  if (cached === undefined) {
    cached = estimateTokens(text);
    if (promptTokenCache.size >= 128) promptTokenCache.clear();
    promptTokenCache.set(key, cached);
  }
  return cached;
}

const toolSpecMemo = new Map<string, { specs: LlmToolSpec[]; tokens: number }>();
function sharedSpecsAndTokens(tools: readonly AgentTool[]): { specs: LlmToolSpec[]; tokens: number } {
  if (!tools.length) return { specs: [], tokens: 0 };
  let key = "";
  for (let i = 0; i < tools.length; i += 1) {
    key += `${tools[i].name}:${tools[i].description.length},`;
  }
  let hit = toolSpecMemo.get(key);
  if (!hit) {
    const specs = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
    hit = { specs, tokens: estimateTokens(JSON.stringify(specs)) };
    if (toolSpecMemo.size >= 32) toolSpecMemo.clear();
    toolSpecMemo.set(key, hit);
  }
  return hit;
}

function isParallelSafeCall(call: ParsedToolCall): boolean {
  return call.name !== "request_user_input" && isReadOnlyCall(call.name, call.args);
}

function callLabel(call: ParsedToolCall): string {
  return `${call.id}（${call.name}）`;
}

/** Placeholder for a call held by an approval card: says which calls wait, which already ran, which are held. */
function heldResult(call: ParsedToolCall, awaiting: ParsedToolCall[], ran: ParsedToolCall[], held: ParsedToolCall[], placeholderText: string): AgentToolResult {
  const waiting = awaiting.some((item) => item.id === call.id);
  const parts = [
    `待用户确认、尚未执行：${awaiting.map(callLabel).join("、") || "无"}`,
    `已执行（只读，读到的是确认前的数据）：${ran.map(callLabel).join("、") || "无"}`,
    `排在待确认写入之后、为保持写入顺序一起挂起：${held.map(callLabel).join("、") || "无"}`,
  ];
  return {
    text: JSON.stringify({
      ok: true,
      pending_approval: true,
      status: waiting ? "awaiting_approval" : "held_for_order",
      message: placeholderText,
      batch: parts.join("；"),
    }),
    isError: false,
  };
}

export async function runAgentLoop(options: LoopOptions): Promise<LoopResult> {
  const emit = async (event: LoopEvent) => { await options.emit?.(event); };
  const session: ChatMessage[] = [...options.messages];
  const liveTools = () => options.currentTools?.() ?? options.tools;
  const mask = options.maskPii !== false;
  const piiVault = mask ? new PiiSessionVault() : null;
  const compaction = options.compaction === false ? null : options.compaction ?? DEFAULT_COMPACTION;
  let ledger = "";
  let turns = 0;
  let softInjected = false;
  let lastText = "";
  let lastUsage: LlmUsage | undefined;
  let lastFinish: LoopStopReason = "stop";
  let terminated = false;
  let steerClosed = false;

  const closeSteer = () => {
    if (steerClosed) return;
    steerClosed = true;
    options.closeSteer?.();
  };

  const finish = async (stopReason: LoopStopReason, error?: string): Promise<LoopResult> => {
    closeSteer();
    await emit({ type: "agent_end" });
    return { messages: session, stopReason, assistantText: lastText, turns, terminated, ...(error ? { error } : {}), ...(lastUsage ? { usage: lastUsage } : {}) };
  };

  const executeOneCall = async (call: ParsedToolCall): Promise<AgentToolResult> => {
    const tools = liveTools();
    const tool = tools.find((item) => item.name === call.name);
    if (!tool) return failureResult(unknownToolFailure(call.name, tools.map((item) => item.name)));
    if (options.signal?.aborted) return failureResult(toolFailure("aborted", "已中止"));
    if ("_raw" in call.args && Object.keys(call.args).length === 1) {
      return failureResult(toolFailure("invalid_args", `工具参数不是合法 JSON：${String(call.args._raw).slice(0, 200)}`, { tool: call.name, suggestedAction: "重新生成一个合法的 JSON 对象作为参数，再调一次。" }));
    }
    try {
      return await tool.execute(call.args, {
        callId: call.id,
        signal: options.signal,
        runId: options.runId,
        conversationId: options.conversationId,
      });
    } catch (cause) {
      return failureResult(classifyToolError(cause, call.name));
    }
  };

  await emit({ type: "agent_start" });
  let pending: ChatMessage[] = options.takeSteering?.() ?? [];
  let moreToolCalls = true;
  while (moreToolCalls || pending.length) {
    if (turns >= options.hardLimit) return finish("hard_loop_limit");
    await emit({ type: "turn_start" });
    if (turns >= options.softLimit && !softInjected) {
      pending = [{ role: "user", content: SOFT_LIMIT_REMINDER }, ...pending];
      softInjected = true;
    }
    pending = [...(options.beforeTurn?.() ?? []), ...pending];
    for (const msg of pending) {
      session.push(msg);
      await options.onMessageAppend?.(msg);
    }
    pending = [];
    const { specs, tokens: specTokens } = sharedSpecsAndTokens(liveTools().filter((tool) => !tool.hiddenFromModel));
    const fixedTokens = cachedPromptTokens(options.systemPrompt) + specTokens;

    if (options.signal?.aborted) {
      lastFinish = "aborted";
      return finish("aborted");
    }

    let content = "";
    let toolCalls: ParsedToolCall[] = [];
    let error: string | undefined;
    for (let overflowRetry = 0; ; overflowRetry += 1) {
      if (compaction) {
        const compacted = compactSessionCacheAware(session, fixedTokens, {
          policy: compaction,
          aggressive: overflowRetry > 0,
          modelOrProvider: options.model ?? options.client.model ?? options.client.provider,
          remainingTurns: Math.max(2, options.softLimit - turns),
        });
        globalPromptCache.recordCompactionDecision(compacted);
        if (compacted.compacted) {
          session.splice(0, session.length, ...compacted.messages);
          ledger = compacted.ledger;
          await emit({
            type: "compaction",
            before: compacted.before,
            after: compacted.after,
            shrunk: compacted.shrunk,
            aggressive: overflowRetry > 0,
            mode: compacted.mode,
            prefixPreserved: compacted.prefixPreserved,
            estimatedNetCostDeltaTokens: compacted.estimatedNetCostDeltaTokens,
          });
        }
      }
      // O(1) per-message incremental PII masking with stable per-run nonce (preserves KV cache prefix!)
      // Keep systemPrompt 100% byte-for-byte immutable so provider KV prefix cache NEVER breaks on compaction.
      const withLedger = ledger ? attachLedgerWithoutMutatingSystem(session, ledger) : session;
      const outgoingMessages = piiVault ? piiVault.maskMessages(withLedger) : withLedger;
      const promptCacheKey = options.cacheHints?.promptCacheKey ?? splitPromptForCache(options.systemPrompt).cacheKey;
      const request = {
        messages: [{ role: "system" as const, content: options.systemPrompt }, ...outgoingMessages],
        tools: specs.length ? specs : undefined,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        promptCacheKey,
        signal: options.signal,
        ...(options.cacheHints ? { cacheHints: options.cacheHints } : {}),
      };
      const stream = options.streamGuard === false
        ? streamCompletion(options.client, request)
        : guardedStream(options.client, request, options.streamGuard ?? DEFAULT_STREAM_GUARD, (info) => emit({ type: "stream_retry", ...info }));
      let streamed = false;
      for await (const event of stream) {
        if (event.type === "text_delta" || event.type === "tool_call_delta") streamed = true;
        if (event.type === "text_delta") await emit({ type: "text_delta", text: event.text });
        else if (event.type === "thinking_delta") await emit({ type: "thinking_delta", text: event.text });
        else if (event.type === "done") {
          const result = event.result;
          // Restore complete text / arguments locally; zero work when no PII was encountered.
          content = piiVault ? piiVault.restoreText(result.content) : result.content;
          toolCalls = piiVault && Object.keys(piiVault.mapping).length > 0
            ? result.toolCalls.map((call) => {
              const restoredJson = piiVault.restoreText(JSON.stringify(call.args));
              const args = JSON.parse(restoredJson) as Record<string, unknown>;
              return { ...call, args, arguments: restoredJson };
            })
            : result.toolCalls;
          lastFinish = result.finishReason;
          lastUsage = result.usage;
          globalPromptCache.recordProviderUsage(result.usage);
          error = result.error;
        }
      }
      // Provider says the request is too long: compact harder and redo this turn once.
      if (compaction && lastFinish === "error" && !streamed && overflowRetry === 0 && isContextOverflow(error)) continue;
      break;
    }
    turns += 1;
    const assistant: ChatMessage = { role: "assistant", content };
    if (toolCalls.length) assistant.tool_calls = toChatToolCalls(toolCalls);
    session.push(assistant);
    lastText = content;
    if (content || toolCalls.length) {
      await options.onMessageAppend?.(assistant);
    }

    if (lastFinish === "error" || lastFinish === "aborted") {
      await emit({ type: "turn_end", usage: lastUsage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true }, messages: session });
      return finish(lastFinish, error);
    }

    moreToolCalls = false;
    if (toolCalls.length) {
      await options.onSavePoint?.(session);
      let terminate = false;
      // Read-Parallel / Write-Serial Barrier + Mid-Turn Steering Preemption:
      // Consecutive pure read-only tool calls in one turn run concurrently via Promise.all
      // (preserving exact original order), while any write or terminate call runs strictly serially.
      // If the user sent a mid-turn steering message after work started, remaining unexecuted tool
      // calls short-circuit immediately so the next turn pivots to the user's new scope (Hark-style).
      let steeredSkip = false;
      let suspended = false;
      let placeholderText = "等待用户确认，结果会在后续消息中给出。";
      let awaiting: ParsedToolCall[] = [];
      let ranWhilePending: ParsedToolCall[] = [];
      let heldForOrder: ParsedToolCall[] = [];
      for (let index = 0; index < toolCalls.length; ) {
        const call = toolCalls[index];
        if (!terminate && !steeredSkip && options.hasPendingSteering?.() && !toolCalls.some((item) => item.name === "request_user_input")) {
          steeredSkip = true;
        }
        if (!terminate && !suspended && !steeredSkip && !options.signal?.aborted && isParallelSafeCall(call) && index + 1 < toolCalls.length && isParallelSafeCall(toolCalls[index + 1])) {
          let end = index + 1;
          while (end < toolCalls.length && isParallelSafeCall(toolCalls[end])) end += 1;
          const batch = toolCalls.slice(index, end);
          for (const item of batch) {
            await emit({ type: "tool_execution_start", tool_call_id: item.id, tool_name: item.name, args: item.args });
          }
          const results = await Promise.all(batch.map((item) => executeOneCall(item)));
          for (let i = 0; i < batch.length; i += 1) {
            const item = batch[i];
            const res = results[i];
            await emit({ type: "tool_execution_end", tool_call_id: item.id, tool_name: item.name, args: item.args, result: resultView(item.id, item.name, res), is_error: res.isError });
            const msg = toolMessage(item.id, item.name, res);
            session.push(msg);
            await options.onMessageAppend?.(msg);
            if (res.terminate) {
              terminate = true;
              terminated = true;
              closeSteer();
            }
          }
          await options.onSavePoint?.(session);
          index = end;
          if (options.signal?.aborted && !terminate) break;
          continue;
        }

        if (!terminate && !suspended && !steeredSkip) {
          // Read-only calls after this one keep running while an approval is pending, so they are not part of the held batch.
          const later = toolCalls.slice(index + 1);
          const blocked = [call, ...later.filter((item) => !isParallelSafeCall(item))];
          const hook = options.beforeToolBatch
            ? await options.beforeToolBatch(blocked.map((item) => ({ id: item.id, name: item.name, args: item.args })))
            : null;
          if (hook?.suspend) {
            suspended = true;
            terminate = true;
            terminated = true;
            closeSteer();
            if (hook.placeholderText) placeholderText = hook.placeholderText;
            const approvalIds = new Set(hook.approvalCallIds ?? [call.id]);
            awaiting = blocked.filter((item) => approvalIds.has(item.id));
            heldForOrder = blocked.filter((item) => !approvalIds.has(item.id));
            ranWhilePending = later.filter((item) => isParallelSafeCall(item));
          }
        }

        await emit({ type: "tool_execution_start", tool_call_id: call.id, tool_name: call.name, args: call.args });
        const result = suspended && isParallelSafeCall(call)
          ? await executeOneCall(call)
          : suspended
          ? heldResult(call, awaiting, ranWhilePending, heldForOrder, placeholderText)
          : terminate
            ? failureResult(toolFailure("aborted", "这一轮已暂停等用户回答，后面的工具没有执行", { suggestedAction: "等用户回答后再调。" }), true)
            : steeredSkip
              ? failureResult(toolFailure("aborted", "用户发来新转向引导，已跳过剩余未执行工具并立即按新方向继续", { suggestedAction: "立即阅读用户最新转向消息，按调整后的范围继续。" }))
              : await executeOneCall(call);
        await emit({ type: "tool_execution_end", tool_call_id: call.id, tool_name: call.name, args: call.args, result: resultView(call.id, call.name, result), is_error: result.isError });
        const msg = toolMessage(call.id, call.name, result);
        session.push(msg);
        await options.onMessageAppend?.(msg);
        await options.onSavePoint?.(session);
        if (result.terminate) {
          terminate = true;
          terminated = true;
          closeSteer();
        }
        index += 1;
        if (options.signal?.aborted && !terminate) break;
      }
      moreToolCalls = !terminate;
    }
    await emit({ type: "turn_end", usage: lastUsage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true }, messages: session });
    await options.onSavePoint?.(session);
    if (options.signal?.aborted) return finish("aborted");
    if (terminated) return finish(lastFinish);
    pending = options.takeSteering?.() ?? [];
    if (!moreToolCalls && !pending.length) {
      closeSteer();
    }
  }
  closeSteer();
  return finish(lastFinish);
}

export { textOf as chatMessageText };
