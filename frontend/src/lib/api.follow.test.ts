import { afterEach, describe, expect, it, vi } from "vitest";
import { agentRuntimeApi } from "./api";

function sse(frames: Array<[string, unknown]>): Response {
  const body = frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); controller.close(); },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => vi.restoreAllMocks());

describe("agentRuntimeApi.follow：接上一个正在跑的 Run", () => {
  it("用 after_sequence 跟流；序号不大于游标的事件和已见过的 delta_index 都丢掉，不重复", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([
      ["assistant.delta", { run_id: "run_1", sequence: 7, payload: { delta: "旧", delta_index: 2 } }],
      ["assistant.delta", { run_id: "run_1", sequence: 8, payload: { delta: "旧2", delta_index: 2 } }],
      ["assistant.delta", { run_id: "run_1", sequence: 9, payload: { delta: "新", delta_index: 3 } }],
      ["tool.started", { run_id: "run_1", sequence: 9, payload: { tool_call_id: "t" } }],
      ["message", { response: { ok: true, assistant_message: "完" } }],
    ]));
    const seen: string[] = [];
    const result = await (agentRuntimeApi as any).follow("run_1", 7, (event: string, data: any) => {
      seen.push(event + ":" + (data?.payload?.delta ?? data?.sequence ?? ""));
    }, undefined, { nextDeltaIndex: 3 });
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/api/agent/runtime/runs/run_1/events/stream?after_sequence=7");
    expect(seen).toEqual(["assistant.delta:新", "message:"]);
    expect(result).toMatchObject({ assistant_message: "完" });
  });
});
