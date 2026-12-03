// Acceptance tests for Part 0: highest-level public test seam over createApp(deps).
// Exercises scripted LlmClient, deep-copied request snapshots, deterministic gates,
// blocking tool handlers via companion.handlers, cross-continuation queues,
// SQLite + Memory AgentRunStore parity, and SSE parsing.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createAgentSeam,
  createBlockingToolHandler,
  createGate,
  parseSse,
  type AgentSeam,
} from "./helpers/agent-seam";

let seams: AgentSeam[] = [];
let tempDirs: string[] = [];

afterEach(() => {
  while (seams.length) seams.pop()?.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function openSeam(...args: Parameters<typeof createAgentSeam>): AgentSeam {
  const seam = createAgentSeam(...args);
  seams.push(seam);
  return seam;
}

describe("Part 0 agent seam", () => {
  it("runs tool -> result -> answer through createApp(deps) and captures immutable message/tool snapshots", async () => {
    const seam = openSeam({
      turns: [
        { calls: [{ name: "save", args: { type: "memory", data: { kind: "preference", title: "目标城市", body: "首选杭州" } } }] },
        { text: "已记录：首选杭州。" },
      ],
    });

    const response = await seam.call("POST", "/api/agent/runtime/runs", { message: "记住我首选杭州" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, assistant_message: "已记录：首选杭州。" });

    // Real DB side effect happened through production AgentHost + callCoreTool.
    const memories = await seam.store.all("memory");
    expect(memories).toHaveLength(1);
    expect(memories[0]).toMatchObject({ title: "目标城市", body: "首选杭州", source: "agent", confirmed: false });

    // Two LLM turns recorded, with growing message history and immutable snapshots.
    expect(seam.seen).toHaveLength(2);
    expect(seam.seen[0].tools.map((tool) => tool.name)).toContain("save");
    expect(seam.seen[0].messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(seam.seen[1].messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);

    // Mutating the exposed snapshot copy does not alter later reads or stored snapshots.
    const firstTurnMessagesLen = seam.seen[0].messages.length;
    const firstToolsLen = seam.seen[0].tools.length;
    expect(firstTurnMessagesLen).toBe(2);
    expect(firstToolsLen).toBeGreaterThan(5);
    expect(seam.seen[0].messages[1].content).toContain("记住我首选杭州");

    const exposed = seam.seen[0];
    exposed.messages.push({ role: "user", content: "tampered" });
    exposed.messages[1].content = "mutated";
    exposed.tools.pop();
    expect(seam.seen[0].messages).toHaveLength(firstTurnMessagesLen);
    expect(seam.seen[0].tools).toHaveLength(firstToolsLen);
    expect(seam.seen[0].messages[1].content).toContain("记住我首选杭州");
  });

  it("pauses deterministically at an LLM turn gate and aborts cleanly via /abort", async () => {
    const turnGate = createGate();
    const seam = openSeam({
      turns: [
        { gate: turnGate, text: "不会走到这里" },
      ],
    });

    const runId = "run_0000000000000001";
    const inFlight = seam.call("POST", "/api/agent/runtime/runs", { message: "卡在采样前", run_id: runId });
    await turnGate.waitEntered();
    expect(turnGate.isOpened()).toBe(false);

    const aborted = await seam.call("POST", `/api/agent/runtime/runs/${runId}/abort`);
    expect(aborted.status).toBe(200);
    expect(aborted.body.run.status).toBe("cancelled");

    const finished = await inFlight;
    expect(finished.status).toBe(200);
    expect(finished.body.ok).toBe(false);
    expect(finished.body.run.status).toBe("cancelled");
    expect(seam.seen).toHaveLength(1);
  });

  it("blocks inside a registered tool via companion.handlers and unblocks cleanly", async () => {
    const blocking = createBlockingToolHandler(async (args) => ({
      path: String(args.path || ""),
      text: "简历内容：熟悉 TypeScript",
      truncated: false,
    }));
    const seam = openSeam({
      turns: [
        { calls: [{ name: "read_file", args: { path: "D:/cv.md" } }] },
        { text: "已读取简历内容。" },
      ],
      companionHandlers: { read_file: blocking.handler },
    });

    const inFlight = seam.call("POST", "/api/agent/runtime/runs", { message: "读取 D:/cv.md" });
    await blocking.gate.waitEntered();
    expect(blocking.calls).toEqual([{ path: "D:/cv.md" }]);
    expect(blocking.gate.isOpened()).toBe(false);

    blocking.gate.open();
    expect(blocking.gate.isOpened()).toBe(true);
    const res = await inFlight;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, assistant_message: "已读取简历内容。" });
    expect(seam.seen).toHaveLength(2);
    const toolReply = seam.seen[1].messages.find((m) => m.role === "tool");
    expect(String(toolReply?.content)).toContain("熟悉 TypeScript");
  });

  it("returns default payload when blocking tool has no inner handler and aborts cleanly when cancelled mid-tool", async () => {
    const defaultBlocking = createBlockingToolHandler();
    defaultBlocking.gate.open();
    const defaultSeam = openSeam({
      turns: [
        { calls: [{ name: "read_file", args: { path: "D:/default.md" } }] },
        { text: "默认返回完成。" },
      ],
      companionHandlers: { read_file: defaultBlocking.handler },
    });
    const defaultRes = await defaultSeam.call("POST", "/api/agent/runtime/runs", { message: "读默认" });
    expect(defaultRes.status).toBe(200);
    const defaultToolReply = defaultSeam.seen[1].messages.find((m) => m.role === "tool");
    expect(JSON.parse(String(defaultToolReply?.content))).toEqual({ ok: true, blocked: false });

    let innerRan = false;
    const abortedBlocking = createBlockingToolHandler(async () => {
      innerRan = true;
      return { ok: true };
    });
    const seam = openSeam({
      turns: [
        { calls: [{ name: "read_file", args: { path: "D:/hang.md" } }] },
        { text: "不会走到这里" },
      ],
      companionHandlers: { read_file: abortedBlocking.handler },
    });

    const runId = "run_0000000000000002";
    const inFlight = seam.call("POST", "/api/agent/runtime/runs", { message: "卡在工具里", run_id: runId });
    await abortedBlocking.gate.waitEntered();
    expect(abortedBlocking.calls).toEqual([{ path: "D:/hang.md" }]);

    const aborted = await seam.call("POST", `/api/agent/runtime/runs/${runId}/abort`);
    expect(aborted.status).toBe(200);
    expect(aborted.body.run.status).toBe("cancelled");

    const finished = await inFlight;
    expect(finished.status).toBe(200);
    expect(finished.body.ok).toBe(false);
    expect(finished.body.run.status).toBe("cancelled");
    expect(innerRan).toBe(false);
  });

  it("shares the scripted queue via pushTurns and unique callIds across Ask continuations", async () => {
    const seam = openSeam({
      turns: [
        {
          calls: [{
            name: "request_user_input",
            args: { question: "选城市？", options: [{ option_id: "sh", label: "上海" }] },
          }],
        },
      ],
    });

    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "帮我选城市" });
    expect(first.status).toBe(200);
    const runId = first.body.run.id as string;
    const requestId = first.body.input_request.request_id as string;

    seam.pushTurns(
      {
        calls: [{ name: "save", args: { type: "memory", data: { kind: "preference", title: "城市", body: "上海" } } }],
      },
      { text: "已保存上海偏好。" },
    );

    const answered = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${requestId}/answer`, {
      answer_id: "ans_1",
      selected_option_ids: ["sh"],
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation).toMatchObject({ ok: true, assistant_message: "已保存上海偏好。" });
    expect(seam.seen).toHaveLength(3);

    const secondTurnCallIds = seam.seen[1].messages
      .flatMap((msg) => msg.tool_calls ?? [])
      .map((call) => call.id);
    expect(secondTurnCallIds).toHaveLength(1);

    const callIds = seam.seen[2].messages
      .flatMap((msg) => msg.tool_calls ?? [])
      .map((call) => call.id);
    expect(callIds).toHaveLength(2);
    expect(new Set(callIds).size).toBe(2);
    for (const id of callIds) expect(id).toMatch(/^call_seam_\d+$/);
  });

  it.each(["sqlite", "memory"] as const)("supports %s AgentRunStore and parses SSE stream responses", async (runs) => {
    const seam = openSeam({
      runs,
      turns: [{ text: "流式完成" }],
    });

    const streamed = await seam.stream("POST", "/api/agent/runtime/runs/stream", { message: "测试流式" });
    expect(streamed.status).toBe(200);
    expect(streamed.events.some((evt) => evt.event === "message.delta" || evt.event === "assistant.delta")).toBe(true);
    const finalMsg = streamed.events.find((evt) => evt.event === "message");
    expect(finalMsg?.data.response).toMatchObject({ ok: true, assistant_message: "流式完成" });
  });

  it("supports disk-backed SQLite persistence across restarts and parses standard SSE edge cases", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-seam-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "offeru.db");

    const first = openSeam({
      dbPath,
      turns: [
        { calls: [{ name: "save", args: { type: "memory", data: { kind: "note", title: "磁盘记忆", body: "重启不丢失" } } }] },
        { text: "已落盘。" },
      ],
    });
    const res = await first.call("POST", "/api/agent/runtime/runs", { message: "存磁盘" });
    expect(res.status).toBe(200);
    const conversationId = res.body.conversation_id as string;
    first.close();

    const reopened = openSeam({ dbPath, turns: [] });
    const memories = await reopened.store.all("memory");
    expect(memories).toHaveLength(1);
    expect(memories[0]).toMatchObject({ title: "磁盘记忆", body: "重启不丢失" });
    const conv = await reopened.call("GET", `/api/agent/conversations/${conversationId}`);
    expect(conv.status).toBe(200);
    expect(conv.body.messages.map((m: { content: string }) => m.content)).toEqual(["存磁盘", "已落盘。"]);

    const parsed = parseSse(": ping\r\n\r\nid: 7\r\nevent: assistant.delta\r\ndata: {\"delta\":\"a\"}\r\n\r\nevent: note\r\ndata: line1\r\ndata: line2\r\n\r\n");
    expect(parsed).toEqual([
      { id: "7", event: "assistant.delta", data: { delta: "a" } },
      { event: "note", data: "line1\nline2" },
    ]);
  });
});
