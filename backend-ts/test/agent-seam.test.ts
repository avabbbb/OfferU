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

  it("persists email / memory confirmation cards in RunResult and the conversation, across a DB reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-seam-cards-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "offeru.db");
    const first = openSeam({
      dbPath,
      turns: [
        { calls: [{ name: "save", args: { type: "job", data: { company: "DemoCo", title: "产品经理实习生", jd: "简历投递至 hr@democo.com" } } }] },
        { calls: [{ name: "draft_email", args: { job_id: 1 } }] },
        { calls: [{ name: "save", args: { type: "memory", data: { kind: "experience", mode: "实习", title: "电商运营实习", body: "负责 3 次大促复盘" } } }] },
        { text: "邮件草稿和候选经历都准备好了。" },
      ],
    });
    const res = await first.call("POST", "/api/agent/runtime/runs", { message: "帮我起草邮件并记下这段实习" });
    const cards = res.body.cards as Array<Record<string, unknown>>;
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ kind: "email_draft", job_id: 1, doc_id: expect.any(Number) });
    expect(cards[1]).toMatchObject({ kind: "memory_confirm" });
    const memoryId = cards[1].memory_id as number;
    expect(res.body.run.final_result.cards).toEqual(cards);
    expect((await first.store.all("memory")).find((item) => item.id === memoryId)).toMatchObject({ confirmed: false, title: "电商运营实习" });
    const conversationId = res.body.conversation_id as string;
    first.close();
    const reopened = openSeam({ dbPath, turns: [] });
    const conv = await reopened.call("GET", `/api/agent/conversations/${conversationId}`);
    const assistant = conv.body.messages[conv.body.messages.length - 1] as Record<string, unknown>;
    expect(assistant.cards).toEqual(cards);
  });

  it("scopes crash-recovery card scans to the current Run and never re-seeds older drafts", async () => {
    const seam = openSeam({
      turns: [
        { calls: [{ name: "save", args: { type: "job", data: { company: "DemoCo", title: "产品经理实习生", jd: "简历投递至 hr@democo.com" } } }] },
        { calls: [{ name: "draft_email", args: { job_id: 1 } }] },
        { text: "草稿准备好了。" },
        { calls: [{ id: "del_job", name: "delete", args: { type: "job", id: 1 } }] },
        { text: "好的，先不删除。" },
      ],
    });
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "起草邮件" });
    expect(first.body.cards).toEqual([{ kind: "email_draft", doc_id: expect.any(Number), job_id: 1 }]);
    const conversationId = first.body.conversation_id as string;

    const second = await seam.call("POST", "/api/agent/runtime/runs", { message: "删掉这个岗位", conversation_id: conversationId });
    expect(second.body.input_request?.kind).toBe("approval");
    const request = second.body.input_request as { request_id: string; approval: Array<{ tool_call_id: string }> };
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${second.body.run.id}/input-requests/${request.request_id}/answer`, {
      answer_id: "deny_delete",
      decisions: { [request.approval[0].tool_call_id]: "deny" },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation?.cards ?? []).toEqual([]);
    const secondRun = await seam.agentRuns.getRun(second.body.run.id as string);
    expect(secondRun?.final_result?.cards ?? []).toEqual([]);
  });

  it("does not card unconfirmed non-fact memories (preference / practice / inference)", async () => {
    const seam = openSeam({
      turns: [
        { calls: [{ name: "save", args: { type: "memory", data: { kind: "preference", title: "工作偏好", body: "喜欢远程" } } }] },
        { calls: [{ name: "save", args: { type: "memory", data: { kind: "experience", mode: "实习", title: "真实实习", body: "负责 3 次大促复盘" } } }] },
        { text: "记下了。" },
      ],
    });
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "记一下偏好和一段实习" });
    expect(res.body.cards).toEqual([{ kind: "memory_confirm", memory_id: expect.any(Number) }]);
    const memories = await seam.store.all("memory");
    const preference = memories.find((item) => item.kind === "preference");
    expect(preference).toMatchObject({ confirmed: false });
    expect(res.body.cards?.some((card: { memory_id?: number }) => card.memory_id === preference?.id)).toBe(false);
  });

  it("keeps a draft card across an approval pause and the continuation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-seam-cards-pause-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "offeru.db");
    const first = openSeam({
      dbPath,
      turns: [
        { calls: [{ name: "save", args: { type: "job", data: { company: "DemoCo", title: "产品经理实习生", jd: "简历投递至 hr@democo.com" } } }] },
        { calls: [{ name: "draft_email", args: { job_id: 1 } }] },
        { calls: [{ name: "delete", args: { type: "job", id: 1 } }] },
        { text: "好的，先不删除。" },
      ],
    });
    const suspended = await first.call("POST", "/api/agent/runtime/runs", { message: "起草邮件后删掉这个岗位" });
    expect(suspended.body.cards).toEqual([{ kind: "email_draft", doc_id: expect.any(Number), job_id: 1 }]);
    expect(suspended.body.run.final_result.cards).toEqual(suspended.body.cards);
    const runId = suspended.body.run.id as string;
    const request = suspended.body.input_request as { request_id: string; approval: Array<{ tool_call_id: string }> };
    expect(request.approval).toHaveLength(1);
    const answered = await first.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${request.request_id}/answer`, {
      answer_id: "a1",
      decisions: { [request.approval[0].tool_call_id]: "deny" },
    });
    expect(answered.body.continuation.cards).toEqual(suspended.body.cards);
    expect(answered.body.run.final_result.cards).toEqual(suspended.body.cards);
    const conversationId = suspended.body.conversation_id as string;
    first.close();
    const reopened = openSeam({ dbPath, turns: [] });
    const conv = await reopened.call("GET", `/api/agent/conversations/${conversationId}`);
    const assistant = conv.body.messages[conv.body.messages.length - 1] as Record<string, unknown>;
    expect(assistant).toMatchObject({ content: "好的，先不删除。" });
    expect(assistant.cards).toEqual(suspended.body.cards);
  });

  it("resume route persists the cards recovered from the interrupted run", async () => {
    const seam = openSeam({
      turns: [
        { calls: [{ name: "save", args: { type: "job", data: { company: "DemoCo", title: "产品经理实习生", jd: "简历投递至 hr@democo.com" } } }] },
        { calls: [{ name: "draft_email", args: { job_id: 1 } }] },
        { text: "草稿准备好了。" },
        { text: "继续完成。" },
      ],
    });
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "起草邮件" });
    const cards = first.body.cards as Array<Record<string, unknown>>;
    expect(cards).toHaveLength(1);
    const run = await seam.agentRuns.getRun(first.body.run.id as string);
    expect(run).not.toBeNull();
    await seam.agentRuns.putRun({ ...run!, status: "interrupted" });
    const resumed = await seam.call("POST", `/api/agent/runtime/runs/${first.body.run.id}/resume`);
    expect(resumed.body.cards).toEqual(cards);
    const conv = await seam.call("GET", `/api/agent/conversations/${first.body.conversation_id}`);
    const assistant = conv.body.messages[conv.body.messages.length - 1] as Record<string, unknown>;
    expect(assistant).toMatchObject({ content: "继续完成。" });
    expect(assistant.cards).toEqual(cards);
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
