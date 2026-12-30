// Regression for large tool results being truncated at the event-log layer.
// 2026-12-30: safeResultPreview replaced the whole runtime.tool_completed payload
// with {preview, truncated}, dropping tool_call_id — the UI could never close the
// running tool row and its timer kept counting forever.

import { afterEach, describe, expect, it } from "vitest";

import { AgentRunState, canonicalAgentRunEvent, type RawRunEvent } from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { SqliteCoreStore } from "../src/store";

let stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores = [];
});

function state() {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return new AgentRunState(new SqliteAgentRunStore(store));
}

describe("agent event payload truncation", () => {
  it("keeps the tool envelope when a large tool result is capped", async () => {
    const runs = state();
    const run = await runs.createRun({ conversation_id: "conv_big", goal: "列出 30 个岗位", mode: "core" });
    const items = Array.from({ length: 30 }, (_, index) => ({
      id: index + 1,
      title: `岗位 ${index + 1}`,
      jd: "很长的岗位描述".repeat(200),
    }));
    const result = {
      role: "toolResult",
      tool_call_id: "call_big_list",
      tool_name: "list",
      content: [{ type: "text", text: JSON.stringify({ total: items.length, items }) }],
    };

    await runs.appendEvent(run.id, "runtime.tool_completed", {
      tool_call_id: "call_big_list",
      operation: "list",
      args: { type: "job", limit: 35 },
      description: "列出一类记录（长文本截断，全文用 get）。",
      result,
      is_error: false,
      runtime: "ts_agent",
      provider_id: "embedded",
      source_event: "tool.completed",
    });

    const events = await runs.listEvents(run.id);
    const event = events.find((item) => item.type === "runtime.tool_completed");
    if (!event) throw new Error("runtime.tool_completed event missing");
    expect(event.payload.tool_call_id).toBe("call_big_list");
    expect(event.payload.operation).toBe("list");
    expect(event.payload.description).toBe("列出一类记录（长文本截断，全文用 get）。");
    expect(event.payload.is_error).toBe(false);
    expect(event.payload.result).toMatchObject({ truncated: true });
    expect(typeof (event.payload.result as { preview?: unknown }).preview).toBe("string");
    expect(JSON.stringify(event.payload).length).toBeLessThan(12_000);

    // The SSE layer maps runtime.tool_completed -> tool.completed; the payload must still carry the id.
    const canonical = canonicalAgentRunEvent(event as unknown as RawRunEvent);
    expect(canonical.type).toBe("tool.completed");
    expect(canonical.payload.tool_call_id).toBe("call_big_list");
  });

  it("retains the tool id even when many small fields exceed the event budget", async () => {
    const runs = state();
    const run = await runs.createRun({ conversation_id: "wide", goal: "查询", mode: "core" });
    await runs.appendEvent(run.id, "runtime.tool_completed", {
      ...Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`field_${i}`, "x".repeat(100)])),
      tool_call_id: "wide_result", operation: "list", is_error: false,
    });
    const event = (await runs.listEvents(run.id)).find(e => e.type === "runtime.tool_completed");
    expect(event?.payload).toMatchObject({ tool_call_id: "wide_result", operation: "list", is_error: false });
    expect(JSON.stringify(event?.payload).length).toBeLessThanOrEqual(6000);
  });

  it("leaves small tool events untouched", async () => {
    const runs = state();
    const run = await runs.createRun({ conversation_id: "conv_small", goal: "保存记忆", mode: "core" });
    const payload = {
      tool_call_id: "call_small",
      operation: "save",
      result: { change_id: 12, record: { id: 3, type: "memory", title: "小结果" } },
      is_error: false,
    };
    await runs.appendEvent(run.id, "runtime.tool_completed", payload);
    const events = await runs.listEvents(run.id);
    const event = events.find((item) => item.type === "runtime.tool_completed");
    expect(event?.payload).toEqual(payload);
  });
});
