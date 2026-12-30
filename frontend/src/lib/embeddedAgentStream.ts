// Migrated from luyishui/OfferU @ 3a446ff, MIT. Tool reducer cases and view
// remain upstream source; the event adapter binds the existing Career Runtime.
export type ToolExecutionStatus = "running" | "done" | "error";

export interface ToolExecutionState {
  id: string;
  toolName: string;
  /** 后端的真实工具名（payload.operation）；toolName 可能是给人看的描述。 */
  operation?: string;
  args?: unknown;
  status: ToolExecutionStatus;
  summary?: string;
  result?: unknown;
  isError?: boolean;
  // 客户端收到开始/结束事件的时间（ms），只用于展示耗时。
  startedAt?: number;
  endedAt?: number;
}


export interface AgentStreamState { toolExecutions: Record<string, ToolExecutionState> }
interface AgentStreamEvent {
  type: string; tool_call_id?: string; toolCallId?: string; tool_name?: string;
  toolName?: string; operation?: string; args?: unknown; result?: unknown; is_error?: boolean;
  isError?: boolean; partial_result?: unknown;
}
export function createInitialAgentStreamState(): AgentStreamState { return { toolExecutions: {} }; }
export function agentStreamReducer(state: AgentStreamState, event: AgentStreamEvent): AgentStreamState {
  switch (event.type) {
    case "tool_execution_start": {
      const id = event.tool_call_id || event.toolCallId || nextId("tool");
      return {
        ...state,
        toolExecutions: {
          ...state.toolExecutions,
          [id]: {
            id,
            toolName: event.tool_name || event.toolName || "tool",
            ...(event.operation ? { operation: event.operation } : {}),
            args: event.args,
            status: "running",
            startedAt: Date.now(),
          },
        },
      };
    }
    case "tool_execution_update":
      // Tool payloads are LLM-facing; never surface raw serialized results in the UI.
      return updateTool(state, event.tool_call_id || event.toolCallId, {
        result: event.partial_result,
      });
    case "tool_execution_end":
      return updateTool(state, event.tool_call_id || event.toolCallId, {
        toolName: event.tool_name || event.toolName,
        ...(event.operation ? { operation: event.operation } : {}),
        status: event.is_error ? "error" : "done",
        isError: Boolean(event.is_error),
        result: event.result,
        endedAt: Date.now(),
      });
    default: return state;
  }
}
let toolSequence = 0;
function nextId(prefix: string) { return `${prefix}-${++toolSequence}`; }
/** Recover string fields from the JSON head kept in legacy `{preview, truncated}` event payloads. */
function previewStringField(preview: string, field: string): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(preview);
  if (!match) return undefined;
  try { return JSON.parse(`"${match[1]}"`) as string; } catch { return match[1]; }
}

export function recoverTruncatedToolFields(payload: Record<string, any>): { tool_call_id?: string; operation?: string; description?: string } {
  if (!payload || payload.truncated !== true || typeof payload.preview !== "string") return {};
  return {
    tool_call_id: previewStringField(payload.preview, "tool_call_id"),
    operation: previewStringField(payload.preview, "operation"),
    description: previewStringField(payload.preview, "description"),
  };
}

export function applyRuntimeToolEvent(state: AgentStreamState, type: string, record: Record<string, any>): AgentStreamState {
  const payload = record.payload || {};
  const kinds: Record<string, string> = {
    "tool.started": "tool_execution_start", "runtime.tool_started": "tool_execution_start",
    "tool.progress": "tool_execution_update", "runtime.tool_progress": "tool_execution_update",
    "tool.completed": "tool_execution_end", "runtime.tool_completed": "tool_execution_end",
    "tool.failed": "tool_execution_end", "runtime.tool_failed": "tool_execution_end",
  };
  if (!kinds[type]) return state;
  // Older events (>6000 chars) were saved as {preview, truncated}; recover the id from their JSON head.
  const recovered = recoverTruncatedToolFields(payload);
  const toolCallId = payload.tool_call_id || recovered.tool_call_id;
  if (!toolCallId) return state;
  const operation = typeof (payload.operation || payload.tool_name) === "string"
    ? payload.operation || payload.tool_name
    : recovered.operation;
  const description = payload.description || recovered.description;
  return agentStreamReducer(state, {
    type: kinds[type], tool_call_id: toolCallId,
    tool_name: description || operation || payload.tool_name,
    operation,
    args: payload.args, result: payload.result, partial_result: payload.partial_result,
    is_error: !!payload.is_error || type.endsWith("failed"),
  });
}

/** Close tools left running when a Run ends without their completion event (abort, crash, lost event). */
export function settleRunningTools(
  state: AgentStreamState,
  options: { endedAt?: number; status?: "error" | "done" } = {},
): AgentStreamState {
  const endedAt = options.endedAt ?? Date.now();
  const status = options.status ?? "error";
  let changed = false;
  const toolExecutions: Record<string, ToolExecutionState> = {};
  for (const [id, tool] of Object.entries(state.toolExecutions)) {
    if (tool.status !== "running") {
      toolExecutions[id] = tool;
      continue;
    }
    changed = true;
    toolExecutions[id] = {
      ...tool,
      status,
      isError: status === "error" ? true : tool.isError,
      endedAt: tool.endedAt ?? endedAt,
      ...(status === "error" && tool.result === undefined ? { result: "运行结束前没有收到这个工具的完成结果" } : {}),
    };
  }
  return changed ? { ...state, toolExecutions } : state;
}
function updateTool(
  state: AgentStreamState,
  id: string | undefined,
  patch: Partial<ToolExecutionState>
): AgentStreamState {
  const toolId = id || nextId("tool");
  const previous = state.toolExecutions[toolId] || {
    id: toolId,
    toolName: patch.toolName || "tool",
    status: "running" as ToolExecutionStatus,
  };
  return {
    ...state,
    toolExecutions: {
      ...state.toolExecutions,
      [toolId]: { ...previous, ...patch, id: toolId, toolName: patch.toolName || previous.toolName },
    },
  };
}

