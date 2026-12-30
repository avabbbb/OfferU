// Part 3 acceptance tests: conversation-level durable entry stream, tool context continuity,
// atomic steer close, conversation-scoped slot/abort, and disconnect-safe SSE streams.

import { afterEach, describe, expect, it } from "vitest";
import {
  MemoryAgentRunStore,
  memoryFileStore,
  type AgentRunStore,
  type ChatRequest,
  type LlmClient,
  type LlmStreamEvent,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { exportBundle, importBundle } from "../src/data-bundle";
import { SqliteCoreStore } from "../src/store";
import { createAgentSeam, createBlockingToolHandler, createGate, parseSse } from "./helpers/agent-seam";

/** 发给模型的最后一条用户消息末尾会带一行上下文用量提示（2026-12-18 compact_context），比对原文时去掉。 */
const withoutUsageNote = (content: unknown) => (typeof content === "string" ? content.replace(/\n\n\[上下文用量：[^\]]*\]$/, "") : content);

const activeSeams: Array<{ close: () => void }> = [];
const activeSqliteStores: SqliteCoreStore[] = [];

afterEach(() => {
  while (activeSeams.length) activeSeams.pop()?.close();
  while (activeSqliteStores.length) activeSqliteStores.pop()?.close();
});

function createTrackedSeam(options: Parameters<typeof createAgentSeam>[0] = {}) {
  const seam = createAgentSeam(options);
  activeSeams.push(seam);
  return seam;
}

describe("Part 3: AgentRunStore conversation entries parity (SQLite & Memory)", () => {
  it.each(["sqlite", "memory"] as const)("appends monotonically from seq 1 under concurrency and deletes cleanly (%s)", async (kind) => {
    let store: AgentRunStore;
    if (kind === "sqlite") {
      const core = new SqliteCoreStore(":memory:");
      activeSqliteStores.push(core);
      store = new SqliteAgentRunStore(core);
    } else {
      store = new MemoryAgentRunStore();
    }

    const kinds = ["permission_mode", "message", "approval_exec_start", "interrupted", "message"] as const;
    const created = await Promise.all(
      kinds.map((entryKind, index) =>
        store.appendConversationEntry("conv_parity", {
          kind: entryKind,
          data: { index, tag: `${entryKind}-${index}` },
        }),
      ),
    );

    expect(created.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5]);
    const listed = await store.listConversationEntries("conv_parity");
    expect(listed.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(listed.map((item) => item.kind)).toEqual([...kinds]);
    expect(listed.map((item) => item.data.index)).toEqual([0, 1, 2, 3, 4]);

    await store.deleteConversationEntries("conv_parity");
    expect(await store.listConversationEntries("conv_parity")).toEqual([]);
  });

  it("round-trips conversation_entries through exportBundle and importBundle", async () => {
    const srcStore = new SqliteCoreStore(":memory:");
    const dstStore = new SqliteCoreStore(":memory:");
    activeSqliteStores.push(srcStore, dstStore);
    const srcRuns = new SqliteAgentRunStore(srcStore);
    const dstRuns = new SqliteAgentRunStore(dstStore);

    await srcRuns.putConversation({
      id: "conv_bundle",
      title: "导出恢复测试",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [{ role: "user", content: "你好" }],
    });
    await srcRuns.appendConversationEntry("conv_bundle", {
      kind: "message",
      data: { role: "user", content: "你好" },
    });
    await srcRuns.appendConversationEntry("conv_bundle", {
      kind: "message",
      data: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "overview", arguments: "{}" } }] },
    });
    await srcRuns.appendConversationEntry("conv_bundle", {
      kind: "message",
      data: { role: "tool", tool_call_id: "c1", name: "overview", content: "{\"ok\":true}" },
    });

    const { files } = await exportBundle({ store: srcStore, agentRuns: srcRuns }, { now: "2026-11-01T00:00:00+00:00" });
    await importBundle({ store: dstStore, agentRuns: dstRuns }, files, { actor: "你", now: "2026-11-01T00:00:00+00:00", today: "2026-11-01" });

    const restored = await dstRuns.listConversationEntries("conv_bundle");
    expect(restored.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(restored.map((item) => (item.data as { role: string }).role)).toEqual(["user", "assistant", "tool"]);
  });
});

describe("Part 3: conversation-level tool context continuity & compaction", () => {
  it("turn 2 receives turn 1 tool_calls and tool results; deleting conversation clears entries", async () => {
    const seam = createTrackedSeam({
      turns: [
        { calls: [{ id: "call_t1", name: "save", args: { type: "memory", data: { kind: "preference", title: "目标城市", body: "上海优先" } } }] },
        { text: "已记录上海优先。" },
        { text: "上一轮已经记过上海优先，接下来看岗位。" },
      ],
    });

    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "记住我优先考虑上海" });
    expect(first.status).toBe(200);
    const conversationId = first.body.conversation_id as string;

    const second = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "我刚才让你记了什么？",
      conversation_id: conversationId,
    });
    expect(second.status).toBe(200);
    expect(second.body.assistant_message).toBe("上一轮已经记过上海优先，接下来看岗位。");

    // seen[2] is the first LLM call of turn 2.
    const turn2Messages = seam.seen[2].messages;
    expect(turn2Messages.some((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "call_t1" && c.function.name === "save"))).toBe(true);
    expect(turn2Messages.some((m) => m.role === "tool" && m.tool_call_id === "call_t1" && String(m.content).includes("change_id"))).toBe(true);

    const entries = await seam.agentRuns.listConversationEntries(conversationId);
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
    expect(entries.filter((e) => e.kind === "message").map((e) => (e.data as { role: string }).role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
    ]);

    const del = await seam.call("DELETE", `/api/agent/conversations/${conversationId}`);
    expect(del.status).toBe(200);
    expect(del.body.ok).toBe(true);
    expect(await seam.agentRuns.listConversationEntries(conversationId)).toEqual([]);
  });

  it("migrates legacy conversation plain-text history when entries are empty and compacts long multi-turn history safely", async () => {
    const seam = createTrackedSeam({
      turns: [
        { calls: [{ id: "call_big", name: "overview", args: {} }] },
        { text: "第一轮概览完毕。" },
        { text: "第二轮在压缩后继续完成。" },
      ],
      extraDeps: {},
    });

    // 1) Legacy conversation without entries
    await seam.agentRuns.putConversation({
      id: "conv_legacy",
      title: "老对话",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [
        { role: "user", content: "我是2026届后端" },
        { role: "assistant", content: "收到，记录你的背景。" },
      ],
    });

    const first = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "先看下概览",
      conversation_id: "conv_legacy",
    });
    expect(first.status).toBe(200);
    expect(seam.seen[0].messages.some((m) => m.role === "user" && String(m.content).includes("我是2026届后端"))).toBe(true);
    expect(seam.seen[0].messages.some((m) => m.role === "assistant" && String(m.content).includes("收到，记录你的背景"))).toBe(true);

    // 2) Long history compaction in subsequent turn
    const longSeam = createTrackedSeam({
      turns: [{ text: "收到长历史。" }, { text: "压缩后正常回答。" }],
      config: { llm_api_configs: [] },
    });
    await longSeam.agentRuns.putConversation({
      id: "conv_long",
      title: "长历史",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [{ role: "user", content: "开头需求" }],
    });
    for (let i = 0; i < 6; i += 1) {
      await longSeam.agentRuns.appendConversationEntry("conv_long", {
        kind: "message",
        data: { role: "user", content: `第 ${i} 轮讨论 ${"详情".repeat(400)}` },
      });
      await longSeam.agentRuns.appendConversationEntry("conv_long", {
        kind: "message",
        data: { role: "assistant", content: `第 ${i} 轮回复 ${"内容".repeat(400)}` },
      });
    }
    const res = await longSeam.call("POST", "/api/agent/runtime/runs", {
      message: "总结一下",
      conversation_id: "conv_long",
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });
});

describe("Part 3: atomic steer close", () => {
  it("steer during final sampling gate triggers an extra turn and enters both model context and entries", async () => {
    const sampleGate = createGate();
    const seam = createTrackedSeam({
      turns: [
        { text: "初稿完成", gate: sampleGate },
        { text: "加上北京后已更新" },
      ],
    });

    const running = seam.call("POST", "/api/agent/runtime/runs", {
      message: "帮我筛选岗位",
      run_id: "run_1111111111111111",
    });
    await sampleGate.waitEntered();

    const steered = await seam.call("POST", "/api/agent/runtime/runs/run_1111111111111111/steer", {
      message: "顺便也看北京",
    });
    expect(steered.status).toBe(200);
    expect(steered.body).toEqual({ ok: true, disposition: "steered" });

    sampleGate.open();
    const finished = await running;
    expect(finished.status).toBe(200);
    expect(finished.body.assistant_message).toBe("加上北京后已更新");
    expect(seam.seen).toHaveLength(2);
    expect(seam.seen[1].messages.some((m) => m.role === "user" && withoutUsageNote(m.content) === "顺便也看北京")).toBe(true);

    const entries = await seam.agentRuns.listConversationEntries(finished.body.conversation_id);
    expect(entries.some((e) => e.kind === "message" && (e.data as { role: string; content: string }).role === "user" && (e.data as { content: string }).content === "顺便也看北京")).toBe(true);
  });

  it("never returns steered without persisting or delivering: closes atomically on terminate and flushes queued steer for next turn", async () => {
    const toolGate = createGate();
    const askSeam = createTrackedSeam({
      turns: [
        { calls: [{ id: "call_pre", name: "read_file", args: { path: "note.txt" } }] },
        { calls: [{ id: "call_ask", name: "request_user_input", args: { question: "选哪家？", options: [{ option_id: "a", label: "A" }] } }] },
        { text: "不应该跑到这一步" },
      ],
      companionHandlers: {
        read_file: async () => {
          await toolGate.waitWithAbort();
          return { text: "文件内容" };
        },
      },
    });

    const running = askSeam.call("POST", "/api/agent/runtime/runs", {
      message: "先读文件再决定",
      run_id: "run_2222222222222222",
    });
    await toolGate.waitEntered();
    toolGate.open();
    const res1 = await running;
    expect(res1.body.input_request?.status).toBe("pending");

    // Once terminated by request_user_input, steer must immediately return not_running
    const steerAfterTerm = await askSeam.call("POST", "/api/agent/runtime/runs/run_2222222222222222/steer", {
      message: "补充条件",
    });
    expect(steerAfterTerm.body).toEqual({ ok: true, disposition: "not_running" });

    // Also test a steer queued BEFORE an already-running ask/terminate executes:
    // use a blocking LLM call for turn 2 (after tool 1), queue steer during sampling of the ask turn,
    // so when ask terminates the loop without consuming steering, it must flush to conversation entries.
    const askSampleGate = createGate();
    const flushSeam = createTrackedSeam({
      turns: [
        {
          gate: askSampleGate,
          calls: [{ id: "call_ask_2", name: "request_user_input", args: { question: "选城市？", options: [{ option_id: "sh", label: "上海" }] } }],
        },
        { text: "下一轮再说" },
      ],
    });
    const run2Promise = flushSeam.call("POST", "/api/agent/runtime/runs", {
      message: "开始筛选",
      run_id: "run_3333333333333333",
    });
    await askSampleGate.waitEntered();
    const queuedSteer = await flushSeam.call("POST", "/api/agent/runtime/runs/run_3333333333333333/steer", {
      message: "记得排除外包",
    });
    expect(queuedSteer.body).toEqual({ ok: true, disposition: "steered" });
    askSampleGate.open();

    const run2Done = await run2Promise;
    expect(run2Done.body.ok).toBe(true);
    // Loop terminated immediately without calling LLM a second time!
    expect(flushSeam.seen).toHaveLength(1);
    const convId = run2Done.body.conversation_id as string;

    // Unconsumed steer must have been flushed to both entries and conversation messages
    const entries = await flushSeam.agentRuns.listConversationEntries(convId);
    expect(entries.some((e) => e.kind === "message" && (e.data as { role: string; content: string }).content === "记得排除外包")).toBe(true);
    const convDetail = await flushSeam.call("GET", `/api/agent/conversations/${convId}`);
    expect(convDetail.body.messages.some((m: { role: string; content: string }) => m.role === "user" && m.content === "记得排除外包")).toBe(true);
  });

  it("closing window during savePoint / post-sampling returns not_running once steerClosed flips", async () => {
    // Hold putSession inside finalizing savePoint to inspect the exact boundary where steer closes
    const seam = createTrackedSeam({
      turns: [{ text: "结束回答" }],
    });
    let releasePutSession!: () => void;
    let enteredFinalSavePoint = false;
    let notifyFinalSavePoint!: () => void;
    const finalSavePointPromise = new Promise<void>((r) => { notifyFinalSavePoint = r; });

    const origPutSession = seam.agentRuns.putSession.bind(seam.agentRuns);
    let putCount = 0;
    seam.agentRuns.putSession = async (runId, messages) => {
      putCount += 1;
      // 1st putSession: initial empty session; 2nd: after user message; 3rd: onSavePoint after turn_end (still inside loop);
      // 4th: post-loop putSession in host.ts after loop returns and steer is closed!
      if (putCount === 4) {
        enteredFinalSavePoint = true;
        notifyFinalSavePoint();
        await new Promise<void>((r) => { releasePutSession = r; });
      }
      return origPutSession(runId, messages);
    };

    const running = seam.call("POST", "/api/agent/runtime/runs", {
      message: "你好",
      run_id: "run_4444444444444444",
    });
    await finalSavePointPromise;
    expect(enteredFinalSavePoint).toBe(true);

    const lateSteer = await seam.call("POST", "/api/agent/runtime/runs/run_4444444444444444/steer", {
      message: "太晚了",
    });
    expect(lateSteer.body).toEqual({ ok: true, disposition: "not_running" });

    releasePutSession();
    const done = await running;
    expect(done.status).toBe(200);
    expect(seam.seen).toHaveLength(1);
  });

  it("closes all tool_calls before flushing queued steer when aborted mid-multi-tool batch", async () => {
    const blockingTool = createBlockingToolHandler();
    const seam = createTrackedSeam({
      turns: [
        {
          calls: [
            { id: "call_multi_1", name: "read_file", args: { path: "a.txt" } },
            { id: "call_multi_2", name: "save", args: { type: "memory", data: { kind: "note", title: "不该写入", body: "x" } } },
          ],
        },
        { text: "下一轮顺利完成" },
      ],
      companionHandlers: { read_file: blockingTool.handler },
    });

    await seam.agentRuns.putConversation({
      id: "conv_multi_steer_abort",
      title: "多工具中断闭合测试",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [],
    });

    const running = seam.call("POST", "/api/agent/runtime/runs", {
      message: "开始执行两个工具",
      conversation_id: "conv_multi_steer_abort",
      run_id: "run_7777777777777777",
    });
    await blockingTool.gate.waitEntered();

    const steered = await seam.call("POST", "/api/agent/runtime/runs/run_7777777777777777/steer", {
      message: "改主意了",
    });
    expect(steered.status).toBe(200);
    expect(steered.body).toEqual({ ok: true, disposition: "steered" });

    const aborted = await seam.call("POST", "/api/agent/runtime/conversations/conv_multi_steer_abort/abort");
    expect(aborted.status).toBe(200);
    expect(aborted.body).toMatchObject({ ok: true, aborted: true, run: { status: "cancelled" } });
    await running;

    // Second tool in batch must NOT have executed
    expect(await seam.store.all("memory")).toHaveLength(0);

    // Every tool_call_id in assistant(tool_calls) must have a paired tool result BEFORE the flushed steer user entry
    const entries = await seam.agentRuns.listConversationEntries("conv_multi_steer_abort");
    const messages = entries
      .filter((entry) => entry.kind === "message")
      .map((entry) => entry.data as { role: string; content?: string; tool_call_id?: string; tool_calls?: Array<{ id: string }> });
    expect(messages.map((m) => [m.role, m.tool_call_id ?? m.content ?? ""])).toEqual([
      ["user", "开始执行两个工具"],
      ["assistant", ""],
      ["tool", "call_multi_1"],
      ["tool", "call_multi_2"],
      ["user", "改主意了"],
    ]);
    expect(messages[1].tool_calls?.map((c) => c.id)).toEqual(["call_multi_1", "call_multi_2"]);

    // Next turn succeeds with valid tool_calls pairing seen by the LLM
    const next = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "继续",
      conversation_id: "conv_multi_steer_abort",
    });
    expect(next.status).toBe(200);
    expect(next.body.ok).toBe(true);
    expect(next.body.assistant_message).toBe("下一轮顺利完成");

    const turn2Msgs = seam.seen[1].messages;
    const assistantIdx = turn2Msgs.findIndex((m) => m.role === "assistant" && m.tool_calls?.length);
    expect(assistantIdx).toBeGreaterThan(0);
    expect(turn2Msgs[assistantIdx + 1]).toMatchObject({ role: "tool", tool_call_id: "call_multi_1" });
    expect(turn2Msgs[assistantIdx + 2]).toMatchObject({ role: "tool", tool_call_id: "call_multi_2" });
    expect(turn2Msgs[assistantIdx + 3]).toMatchObject({ role: "user", content: "改主意了" });
    expect({ ...turn2Msgs[assistantIdx + 4], content: withoutUsageNote(turn2Msgs[assistantIdx + 4].content) }).toMatchObject({ role: "user", content: "继续" });
  });
});

describe("Part 3: conversation slot mutex & abortConversation", () => {
  it("aborts during pre-run.created preparation window and allows immediate restart without 409", async () => {
    const prepGate = createGate();
    const baseFiles = memoryFileStore();
    const seam = createTrackedSeam({
      turns: [{ text: "第二轮成功" }],
      extraDeps: {
        attachmentFiles: {
          ...baseFiles,
          async read(name) {
            await prepGate.waitWithAbort();
            return baseFiles.read(name);
          },
        },
      },
    });

    await seam.agentRuns.putConversation({
      id: "conv_prep",
      title: "准备窗口测试",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [],
    });

    const first = seam.call("POST", "/api/agent/runtime/runs", {
      message: "第一条带附件",
      conversation_id: "conv_prep",
      attachments: ["0123456789abcdef0123456789abcdef.png"],
    });
    await prepGate.waitEntered();

    // Concurrent start on both /runs and /runs/stream returns 409 without creating orphan user messages
    const conflictSync = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "并发撞车",
      conversation_id: "conv_prep",
    });
    expect(conflictSync.status).toBe(409);

    const conflictStream = await seam.stream("POST", "/api/agent/runtime/runs/stream", {
      message: "并发流撞车",
      conversation_id: "conv_prep",
    });
    expect(conflictStream.status).toBe(409);

    // Abort by conversationId while still in preparation window (before run.created)
    const aborted = await seam.call("POST", "/api/agent/runtime/conversations/conv_prep/abort");
    expect(aborted.status).toBe(200);
    expect(aborted.body).toMatchObject({ ok: true, aborted: true });
    prepGate.open();
    await first;

    // Immediately starting a new turn succeeds with no 409 and no orphan message from the conflicted requests
    const next = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "新的一轮",
      conversation_id: "conv_prep",
    });
    expect(next.status).toBe(200);
    expect(next.body.assistant_message).toBe("第二轮成功");
    const conv = await seam.call("GET", "/api/agent/conversations/conv_prep");
    expect(conv.body.messages.map((m: { content: string }) => m.content)).toEqual(["新的一轮", "第二轮成功"]);
  });

  it("aborts while tool is blocked, awaits slot release, and allows immediate start; shares mutex with answerInput", async () => {
    const blockingTool = createBlockingToolHandler();
    const askGate = createGate();
    const seam = createTrackedSeam({
      turns: [
        { calls: [{ id: "call_block", name: "read_file", args: { path: "x.txt" } }] },
        { text: "被打断后的新回复" },
      ],
      companionHandlers: { read_file: blockingTool.handler },
    });

    await seam.agentRuns.putConversation({
      id: "conv_tool",
      title: "工具阻塞测试",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [],
    });

    const running = seam.call("POST", "/api/agent/runtime/runs", {
      message: "读文件",
      conversation_id: "conv_tool",
    });
    await blockingTool.gate.waitEntered();

    const aborted = await seam.call("POST", "/api/agent/runtime/conversations/conv_tool/abort");
    expect(aborted.status).toBe(200);
    expect(aborted.body).toMatchObject({ ok: true, aborted: true, run: { status: "cancelled" } });
    await running;

    // Immediate next start does not 409
    const restarted = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "重来",
      conversation_id: "conv_tool",
    });
    expect(restarted.status).toBe(200);
    expect(restarted.body.assistant_message).toBe("被打断后的新回复");

    // Verify answerInput continuation holds busyConversations slot
    const askSeam = createTrackedSeam({
      turns: [
        { calls: [{ id: "call_ask_c", name: "request_user_input", args: { question: "选？", options: [{ option_id: "x", label: "X" }] } }] },
        { gate: askGate, text: "续跑完成" },
      ],
    });
    const askStart = await askSeam.call("POST", "/api/agent/runtime/runs", { message: "开始" });
    const reqId = askStart.body.input_request.request_id as string;
    const runId = askStart.body.run.id as string;
    const convId = askStart.body.conversation_id as string;

    const answering = askSeam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, {
      answer_id: "ans_1",
      selected_option_ids: ["x"],
    });
    await askGate.waitEntered();

    const conflictStart = await askSeam.call("POST", "/api/agent/runtime/runs", {
      message: "趁续跑发消息",
      conversation_id: convId,
    });
    expect(conflictStart.status).toBe(409);

    askGate.open();
    const ansDone = await answering;
    expect(ansDone.status).toBe(200);
    expect(ansDone.body.continuation.assistant_message).toBe("续跑完成");
  });
});

describe("Part 3: SSE disconnect does not kill Run & slot releases before terminal SSE frame", () => {
  it("continues and persists run in background when SSE client disconnects mid-stream", async () => {
    const sampleGate = createGate();
    const seam = createTrackedSeam({
      turns: [
        { text: "断流后依然跑完", gate: sampleGate },
        { text: "下一轮紧接着成功" },
      ],
    });

    const response = await seam.app.request("/api/agent/runtime/runs/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "后台跑完测试", run_id: "run_5555555555555555" }),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    // Simulate browser tab close / navigation disconnecting SSE
    await reader.cancel();
    await sampleGate.waitEntered();

    // Release LLM gate after client disconnected
    sampleGate.open();

    // Poll briefly until background run finishes (typically a few microtasks)
    let run = await seam.agentRuns.getRun("run_5555555555555555");
    for (let i = 0; i < 40 && run?.status !== "completed"; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      run = await seam.agentRuns.getRun("run_5555555555555555");
    }
    expect(run?.status).toBe("completed");
    expect(run?.final_result?.assistant_message).toBe("断流后依然跑完");

    const convId = String(run!.conversation_id);
    const conv = await seam.call("GET", `/api/agent/conversations/${convId}`);
    expect(conv.body.messages.map((m: { content: string }) => m.content)).toEqual(["后台跑完测试", "断流后依然跑完"]);

    // Slot is released; next start succeeds immediately
    const next = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "接着聊",
      conversation_id: convId,
    });
    expect(next.status).toBe(200);
    expect(next.body.assistant_message).toBe("下一轮紧接着成功");
  });

  it("releases conversation slot before emitting final SSE message or error frame", async () => {
    // 1) Normal message completion
    const seam = createTrackedSeam({
      turns: [{ text: "流式完成" }, { text: "立刻下一轮" }],
    });
    const res = await seam.app.request("/api/agent/runtime/runs/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "第一轮" }),
    });
    const events = parseSse(await res.text());
    const msgEvent = events.at(-1)!;
    expect(msgEvent.event).toBe("message");
    const convId = msgEvent.data.response.conversation_id as string;

    const immediateNext = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "第二轮",
      conversation_id: convId,
    });
    expect(immediateNext.status).toBe(200);
    expect(immediateNext.body.assistant_message).toBe("立刻下一轮");

    // 2) Error SSE frame
    const failingLlm: LlmClient = {
      provider: "fake",
      model: "fake-1",
      async chat() { return null; },
      async *completeStream(_req: ChatRequest): AsyncIterable<LlmStreamEvent> {
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-1",
            content: "",
            reasoning: "",
            toolCalls: [],
            finishReason: "error",
            error: "401 invalid api key",
            errorStatus: 401,
            usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1, estimated: false },
          },
        };
      },
    };
    let useFailing = true;
    const errSeam = createTrackedSeam({
      llm: () => (useFailing ? failingLlm : {
        provider: "fake",
        model: "fake-1",
        async chat() { return null; },
        async *completeStream() {
          yield { type: "text_delta", text: "恢复正常" };
          yield {
            type: "done",
            result: {
              provider: "fake",
              model: "fake-1",
              content: "恢复正常",
              reasoning: "",
              toolCalls: [],
              finishReason: "stop",
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
            },
          };
        },
      }),
    });
    await errSeam.agentRuns.putConversation({
      id: "conv_err_sse",
      title: "错误释放测试",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [],
    });
    const errRes = await errSeam.app.request("/api/agent/runtime/runs/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "会出错", conversation_id: "conv_err_sse" }),
    });
    const errFrames = parseSse(await errRes.text());
    expect(errFrames.at(-1)?.event).toBe("message"); // failRun returns RunResult { ok: false } in message response
    useFailing = false;
    const afterErr = await errSeam.call("POST", "/api/agent/runtime/runs", {
      message: "出错后重发",
      conversation_id: "conv_err_sse",
    });
    expect(afterErr.status).toBe(200);
    expect(afterErr.body.assistant_message).toBe("恢复正常");

    // 3) True SSE `event: error` frame (exception thrown during preparation)
    let failPrep = true;
    const baseErrFiles = memoryFileStore();
    const prepErrSeam = createTrackedSeam({
      turns: [{ text: "异常后立即重启成功" }],
      extraDeps: {
        attachmentFiles: {
          ...baseErrFiles,
          async read(name) {
            if (failPrep) throw new Error("附件读取异常");
            return baseErrFiles.read(name);
          },
        },
      },
    });
    await prepErrSeam.agentRuns.putConversation({
      id: "conv_sse_err_event",
      title: "SSE错误事件",
      created_at: "2026-11-01T00:00:00+00:00",
      updated_at: "2026-11-01T00:00:00+00:00",
      messages: [],
    });
    const prepErrRes = await prepErrSeam.app.request("/api/agent/runtime/runs/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "触发error事件", conversation_id: "conv_sse_err_event", attachments: ["0123456789abcdef0123456789abcdef.png"] }),
    });
    const prepErrFrames = parseSse(await prepErrRes.text());
    expect(prepErrFrames.at(-1)?.event).toBe("error");
    failPrep = false;
    const immediateAfterSseErr = await prepErrSeam.call("POST", "/api/agent/runtime/runs", {
      message: "再次发起",
      conversation_id: "conv_sse_err_event",
    });
    expect(immediateAfterSseErr.status).toBe(200);
    expect(immediateAfterSseErr.body.assistant_message).toBe("异常后立即重启成功");
  });
});

describe("Part 3: abortConversation during finalizing preservation", () => {
  it("does not abort assistant persistence when already in finalizing phase, waits for release, and permits next start", async () => {
    const seam = createTrackedSeam({
      turns: [{ text: "最终落地回复" }, { text: "下一轮立刻开始" }],
    });
    let releaseAppend!: () => void;
    let enteredAssistantAppend!: () => void;
    const assistantAppendReached = new Promise<void>((resolve) => { enteredAssistantAppend = resolve; });
    const origPutConv = seam.agentRuns.putConversation.bind(seam.agentRuns);
    let putConvCount = 0;
    seam.agentRuns.putConversation = async (conv) => {
      putConvCount += 1;
      // 1st putConversation: initial user message; 2nd: final assistant message inside finalizing
      if (putConvCount === 2) {
        enteredAssistantAppend();
        await new Promise<void>((resolve) => { releaseAppend = resolve; });
      }
      return origPutConv(conv);
    };

    const running = seam.call("POST", "/api/agent/runtime/runs", {
      message: "第一条",
      run_id: "run_6666666666666666",
    });
    await assistantAppendReached;
    const runRow = await seam.agentRuns.getRun("run_6666666666666666");
    const convId = String(runRow!.conversation_id);

    const aborting = seam.call("POST", `/api/agent/runtime/conversations/${convId}/abort`);
    releaseAppend();

    const [runRes, abortRes] = await Promise.all([running, aborting]);
    expect(runRes.status).toBe(200);
    expect(runRes.body.assistant_message).toBe("最终落地回复");
    expect(abortRes.status).toBe(200);
    expect(abortRes.body).toMatchObject({ ok: true, aborted: false });

    const next = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "第二条",
      conversation_id: convId,
    });
    expect(next.status).toBe(200);
    expect(next.body.assistant_message).toBe("下一轮立刻开始");
  });
});
