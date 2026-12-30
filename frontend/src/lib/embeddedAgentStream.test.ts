import { describe, expect, it } from "vitest";

import { applyRuntimeToolEvent, createInitialAgentStreamState, settleRunningTools } from "./embeddedAgentStream";

describe("applyRuntimeToolEvent", () => {
  it("closes a tool from a legacy truncated completion payload by recovering tool_call_id from preview", () => {
    let state = applyRuntimeToolEvent(createInitialAgentStreamState(), "tool.started", {
      payload: { tool_call_id: "call_list", operation: "list", description: "列出一类记录（长文本截断，全文用 get）。" },
    });
    expect(state.toolExecutions.call_list.status).toBe("running");

    const preview = JSON.stringify({
      tool_call_id: "call_list",
      operation: "list",
      description: "列出一类记录（长文本截断，全文用 get）。",
      result: { role: "toolResult", tool_call_id: "call_list", content: [{ type: "text", text: JSON.stringify({ total: 30, items: Array.from({ length: 30 }, (_, i) => ({ id: i, jd: "x".repeat(400) })) }) }] },
    }).slice(0, 700);
    state = applyRuntimeToolEvent(state, "tool.completed", { payload: { preview, truncated: true } });

    expect(state.toolExecutions.call_list.status).toBe("done");
    expect(state.toolExecutions.call_list.endedAt).toEqual(expect.any(Number));
    expect(state.toolExecutions.call_list.toolName).toBe("列出一类记录（长文本截断，全文用 get）。");
  });

  it("still applies a structured completion whose result itself was truncated", () => {
    let state = applyRuntimeToolEvent(createInitialAgentStreamState(), "tool.started", {
      payload: { tool_call_id: "call_new", operation: "list", description: "列出一类记录" },
    });
    state = applyRuntimeToolEvent(state, "tool.completed", {
      payload: { tool_call_id: "call_new", operation: "list", result: { preview: '{"total":30', truncated: true }, is_error: false },
    });
    expect(state.toolExecutions.call_new.status).toBe("done");
    expect(state.toolExecutions.call_new.isError).toBe(false);
  });
});

describe("settleRunningTools", () => {
  it("marks still-running tools as interrupted instead of leaving the timer running", () => {
    const started = applyRuntimeToolEvent(createInitialAgentStreamState(), "tool.started", {
      payload: { tool_call_id: "call_a", operation: "list" },
    });
    const settled = settleRunningTools(started, { endedAt: 1_700_000_000_000 });
    expect(settled.toolExecutions.call_a).toMatchObject({
      status: "error",
      isError: true,
      endedAt: 1_700_000_000_000,
    });
    expect(started.toolExecutions.call_a.status).toBe("running");
  });

  it("returns the same state object when nothing is running", () => {
    const state = {
      toolExecutions: { call_done: { id: "call_done", toolName: "list", status: "done" as const, endedAt: 1 } },
    };
    expect(settleRunningTools(state)).toBe(state);
  });
});
