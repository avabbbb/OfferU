// Bind the registry tools as Agent loop tools: results go back to the model
// as JSON text; every failure (preflight, schema, business rule, upstream)
// comes back as {ok:false, error:{code, message, retryable, suggestedAction}}
// (tools/preflight.ts) instead of failing the run.

import type { LlmToolSpec } from "../llm";
import { classifyToolError, type ToolFailure } from "../tools/preflight";

export interface AgentToolContext {
  callId: string;
  signal?: AbortSignal;
  /** The run this call belongs to: with callId it keys the call's writes (ChangeRow.op). */
  runId?: string;
  /** Conversation that owns this run (background acquisition / notification target). */
  conversationId?: string;
  /**
   * Host-only: this call may overwrite an original master resume (full permission mode, or a
   * high-risk call the user explicitly allowed on an approval card). Never model-controlled.
   */
  allowMasterResumeOverwrite?: boolean;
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
  /** Keep the tool registered for runtime enforcement while hiding it from model tool specs. */
  hiddenFromModel?: boolean;
  execute(args: Record<string, unknown>, context: AgentToolContext): Promise<AgentToolResult>;
}

/** `call` carries the run's abort signal and the tool-call id down to the tool (long tools stop, writes are keyed). */
export type ToolExecutor = (name: string, args: Record<string, unknown>, call: AgentToolContext) => Promise<unknown>;
export type ToolPreflight = (name: string, args: Record<string, unknown>) => Promise<ToolFailure | null>;

export function failureResult(failure: ToolFailure, terminate?: boolean): AgentToolResult {
  return { text: JSON.stringify(failure), isError: true, details: failure, ...(terminate ? { terminate } : {}) };
}

export function bindAgentTools(specs: LlmToolSpec[], execute: ToolExecutor, preflight?: ToolPreflight): AgentTool[] {
  return specs.map((spec) => ({
    ...spec,
    async execute(args, call) {
      const input = args && typeof args === "object" ? args : {};
      try {
        const blocked = await preflight?.(spec.name, input);
        if (blocked) return failureResult(blocked);
        const result = await execute(spec.name, input, call ?? { callId: "" });
        return { text: JSON.stringify(result ?? null), isError: false };
      } catch (cause) {
        return failureResult(classifyToolError(cause, spec.name));
      }
    },
  }));
}
