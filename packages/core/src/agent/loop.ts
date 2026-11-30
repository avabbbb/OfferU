// The Agent loop: stream one assistant turn, run its tool calls, repeat until
// the model stops calling tools or the step budget runs out. Port of
// backend/app/agent/loop.py (run_agent_loop) as the embedded worker drives it
// (services/embedded_agent_worker.py): sequential tool execution, soft limit
// reminder at `softLimit` turns, hard stop at `hardLimit`, steering messages
// injected at tool boundaries, PII masked on the way out.
//
// Pure TS: the LLM is an injected LlmClient, tools are plain async functions.

import { desensitize, restore } from "../desensitize";
import type { ReasoningEffort } from "../llm-reasoning";
import { classifyToolError, toolFailure, unknownToolFailure, type ToolFailure } from "../tools/preflight";
import { compactSession, estimateTokens, isContextOverflow, type CompactionPolicy, DEFAULT_COMPACTION } from "./compaction";
import { DEFAULT_STREAM_GUARD, guardedStream, type StreamGuardPolicy, type StreamRetryReason } from "./stream-guard";
import { isReadOnlyCall } from "./sandbox";
import { splitPromptForCache, streamCompletion, type ChatMessage, type ChatToolCall, type LlmClient, type LlmUsage, type ParsedToolCall, type LlmToolSpec } from "../llm";

export interface AgentToolContext {
  callId: string;
  signal?: AbortSignal;
  /** The run this call belongs to: with callId it keys the call's writes (ChangeRow.op). */
  runId?: string;
}

export interface AgentToolResult {
  /** What the model reads (JSON text, or "ERROR: ..."). */
  text: string;
  isError: boolean;
  /** End this turn after the tool (e.g. request_user_input). */
  terminate?: boolean;
  details?: unknown;
}

export interface AgentTool extends LlmToolSpec {
  execute(args: Record<string, unknown>, context: AgentToolContext): Promise<AgentToolResult>;
}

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
  | { type: "compaction"; before: number; after: number; shrunk: number; aggressive: boolean };

export interface LoopOptions {
  client: LlmClient;
  systemPrompt: string;
  /** The session so far, ending with the new user message. */
  messages: ChatMessage[];
  tools: AgentTool[];
  softLimit: number;
  hardLimit: number;
  emit?: (event: LoopEvent) => void | Promise<void>;
  signal?: AbortSignal;
  /** Drained between turns; non-empty means another turn even without tool calls. */
  takeSteering?: () => ChatMessage[];
  /**
   * Called with the full session at every point a resume must not lose: after the assistant
   * message that asks for tools (before any runs), after each tool result, and at turn end.
   * A crash between two tools leaves a session that says exactly which calls finished.
   */
  onSavePoint?: (messages: ChatMessage[]) => void | Promise<void>;
  /** Passed to every tool call (AgentToolContext.runId). */
  runId?: string;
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
  error?: string;
  usage?: LlmUsage;
}

export const SOFT_LIMIT_REMINDER = "Soft loop limit reached. Please finish the current task or reduce tool usage.";

function textOf(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** Mask everything but image data urls; return the mapping to restore model output. */
function maskMessages(messages: ChatMessage[]): { messages: ChatMessage[]; mapping: Record<string, string> } {
  const images: string[] = [];
  const stripped = messages.map((message) => (Array.isArray(message.content)
    ? {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "image_url") return part;
        images.push(part.image_url.url);
        return { type: "image_url" as const, image_url: { url: `__IMG_${images.length - 1}__` } };
      }),
    }
    : message));
  const { text, mapping } = desensitize(JSON.stringify(stripped));
  const masked = JSON.parse(text) as ChatMessage[];
  for (const message of masked) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "image_url") {
        const match = /^__IMG_(\d+)__$/.exec(part.image_url.url);
        if (match) part.image_url.url = images[Number(match[1])];
      }
    }
  }
  return { messages: masked, mapping };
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

/** A failure the model reads as structured JSON (tools/preflight.ts). */
function failed(failure: ToolFailure, terminate?: boolean): AgentToolResult {
  return { text: JSON.stringify(failure), isError: true, details: failure, ...(terminate ? { terminate } : {}) };
}

function toolMessage(callId: string, name: string, result: AgentToolResult): ChatMessage {
  const structured = result.text.startsWith("{\"ok\":false");
  const text = result.isError && !structured && !result.text.startsWith("ERROR:") ? `ERROR: ${result.text}` : result.text;
  return { role: "tool", tool_call_id: callId, name, content: text };
}

export async function runAgentLoop(options: LoopOptions): Promise<LoopResult> {
  const emit = async (event: LoopEvent) => { await options.emit?.(event); };
  const session: ChatMessage[] = [...options.messages];
  const toolsByName = new Map(options.tools.map((tool) => [tool.name, tool]));
  const specs: LlmToolSpec[] = options.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const mask = options.maskPii !== false;
  const compaction = options.compaction === false ? null : options.compaction ?? DEFAULT_COMPACTION;
  const fixedTokens = estimateTokens(options.systemPrompt) + estimateTokens(JSON.stringify(specs));
  let ledger = "";
  let turns = 0;
  let softInjected = false;
  let lastText = "";
  let lastUsage: LlmUsage | undefined;
  let lastFinish: LoopStopReason = "stop";

  const finish = async (stopReason: LoopStopReason, error?: string): Promise<LoopResult> => {
    await emit({ type: "agent_end" });
    return { messages: session, stopReason, assistantText: lastText, turns, ...(error ? { error } : {}), ...(lastUsage ? { usage: lastUsage } : {}) };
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
    session.push(...pending);
    pending = [];

    if (options.signal?.aborted) {
      lastFinish = "aborted";
      return finish("aborted");
    }

    let content = "";
    let toolCalls: ParsedToolCall[] = [];
    let error: string | undefined;
    for (let overflowRetry = 0; ; overflowRetry += 1) {
      if (compaction) {
        const compacted = compactSession(session, fixedTokens, compaction, overflowRetry > 0);
        if (compacted.compacted) {
          session.splice(0, session.length, ...compacted.messages);
          ledger = compacted.ledger;
          await emit({ type: "compaction", before: compacted.before, after: compacted.after, shrunk: compacted.shrunk, aggressive: overflowRetry > 0 });
        }
      }
      const outgoing = mask ? maskMessages(session) : { messages: session, mapping: {} };
      const systemContent = ledger ? `${options.systemPrompt}\n${ledger}` : options.systemPrompt;
      const promptCacheKey = splitPromptForCache(options.systemPrompt).cacheKey;
      const request = {
        messages: [{ role: "system" as const, content: systemContent }, ...outgoing.messages],
        tools: specs.length ? specs : undefined,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        promptCacheKey,
        signal: options.signal,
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
          // Restore complete text / arguments locally; streamed deltas stay masked.
          content = restore(result.content, outgoing.mapping);
          toolCalls = result.toolCalls.map((call) => {
            const args = JSON.parse(restore(JSON.stringify(call.args), outgoing.mapping)) as Record<string, unknown>;
            return { ...call, args, arguments: JSON.stringify(args) };
          });
          lastFinish = result.finishReason;
          lastUsage = result.usage;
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

    if (lastFinish === "error" || lastFinish === "aborted") {
      await emit({ type: "turn_end", usage: lastUsage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true }, messages: session });
      return finish(lastFinish, error);
    }

    moreToolCalls = false;
    if (toolCalls.length) {
      await options.onSavePoint?.(session);
      let terminate = false;
      const executeSingleCall = async (call: ParsedToolCall): Promise<AgentToolResult> => {
        const tool = toolsByName.get(call.name);
        if (!tool) return failed(unknownToolFailure(call.name, [...toolsByName.keys()]));
        if (options.signal?.aborted) return failed(toolFailure("aborted", "已中止"));
        if ("_raw" in call.args && Object.keys(call.args).length === 1) {
          return failed(toolFailure("invalid_args", `工具参数不是合法 JSON：${String(call.args._raw).slice(0, 200)}`, { tool: call.name, suggestedAction: "重新生成一个合法的 JSON 对象作为参数，再调一次。" }));
        }
        try {
          return await tool.execute(call.args, { callId: call.id, signal: options.signal, runId: options.runId });
        } catch (cause) {
          return failed(classifyToolError(cause, call.name));
        }
      };
      const isParallelSafeRead = (call: ParsedToolCall): boolean =>
        call.name !== "request_user_input" && isReadOnlyCall(call.name, call.args);

      // Read-Parallel / Write-Serial Barrier:
      // Consecutive pure read-only tool calls in one turn run concurrently via Promise.all
      // (preserving exact original order), while any write or terminate call runs strictly serially.
      for (let index = 0; index < toolCalls.length; ) {
        if (!terminate && !options.signal?.aborted && isParallelSafeRead(toolCalls[index])) {
          let end = index + 1;
          while (end < toolCalls.length && isParallelSafeRead(toolCalls[end])) end += 1;
          if (end - index >= 2) {
            const batch = toolCalls.slice(index, end);
            for (const call of batch) {
              await emit({ type: "tool_execution_start", tool_call_id: call.id, tool_name: call.name, args: call.args });
            }
            const results = await Promise.all(batch.map((call) => executeSingleCall(call)));
            for (let b = 0; b < batch.length; b += 1) {
              const call = batch[b];
              const result = results[b];
              await emit({ type: "tool_execution_end", tool_call_id: call.id, tool_name: call.name, args: call.args, result: resultView(call.id, call.name, result), is_error: result.isError });
              session.push(toolMessage(call.id, call.name, result));
              if (result.terminate) terminate = true;
            }
            await options.onSavePoint?.(session);
            index = end;
            if (options.signal?.aborted && !terminate) break;
            continue;
          }
        }

        const call = toolCalls[index];
        await emit({ type: "tool_execution_start", tool_call_id: call.id, tool_name: call.name, args: call.args });
        const result = terminate
          ? failed(toolFailure("aborted", "这一轮已暂停等用户回答，后面的工具没有执行", { suggestedAction: "等用户回答后再调。" }), true)
          : await executeSingleCall(call);
        await emit({ type: "tool_execution_end", tool_call_id: call.id, tool_name: call.name, args: call.args, result: resultView(call.id, call.name, result), is_error: result.isError });
        session.push(toolMessage(call.id, call.name, result));
        await options.onSavePoint?.(session);
        if (result.terminate) terminate = true;
        index += 1;
        if (options.signal?.aborted && !terminate) break;
      }
      moreToolCalls = !terminate;
    }
    await emit({ type: "turn_end", usage: lastUsage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true }, messages: session });
    await options.onSavePoint?.(session);
    if (options.signal?.aborted) return finish("aborted");
    pending = options.takeSteering?.() ?? [];
  }
  return finish(lastFinish);
}

export { textOf as chatMessageText };
