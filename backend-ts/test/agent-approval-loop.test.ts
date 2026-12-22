// Part 4 acceptance tests: approval card loop closure (beforeToolBatch, batch execution,
// freshness optimistic locking, pending-card free-text/new-message continuation,
// abort expiration, and crash recovery reconciliation).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRunState,
  MemoryAgentRunStore,
  checkApprovalFreshness,
  createAgentRuntime,
  reconcileApprovalExecEntries,
  runAgentLoop,
  saveRecord,
  validateInputAnswer,
  type AgentInputRequest,
  type AgentTool,
  type ChatRequest,
  type CoreContext,
  type LlmClient,
  type LlmStreamEvent,
  memoryFileStore,
  listAcquisitionSources,
  type BackgroundTask,
} from "@offeru/core";

import { SqliteAgentRunStore } from "../src/agent-store";
import { SqliteCoreStore } from "../src/store";
import { createAgentSeam, createBlockingToolHandler, createGate, createScriptedLlm, type AgentSeam } from "./helpers/agent-seam";

const USER_CTX: CoreContext = { actor: "你", now: "2026-12-01T12:00:00", today: "2026-12-01" };
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const AGENT_CTX: CoreContext = { actor: "助手", now: "2026-12-01T12:00:00", today: "2026-12-01" };

const activeSeams: AgentSeam[] = [];
const activeStores: SqliteCoreStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (activeSeams.length) activeSeams.pop()?.close();
  while (activeStores.length) activeStores.pop()?.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function openSeam(...args: Parameters<typeof createAgentSeam>): AgentSeam {
  const seam = createAgentSeam(...args);
  activeSeams.push(seam);
  return seam;
}

function openSqlite(): SqliteCoreStore {
  const store = new SqliteCoreStore(":memory:");
  activeStores.push(store);
  return store;
}

describe("Part 4 unit contracts: input model, validation, freshness, reconcile, loop hook", () => {
  it("creates approval input requests with defaults, deduplication, and non-empty guard", async () => {
    const state = new AgentRunState(new MemoryAgentRunStore());
    const run = await state.createRun({ conversation_id: "conv_u1", goal: "test", mode: "core" });
    await state.saveRun({ ...run, status: "executing" });

    await expect(
      state.createInputRequest(run.id, { kind: "approval", question: "", approval: [] }),
    ).rejects.toThrow();

    const cardItem = {
      tool_call_id: "call_1",
      tool: "delete",
      args: { type: "memory", id: 1 },
      rule: "delete" as const,
      action_label: "删除记忆：A（#1）",
      preview_lines: ["类别：笔记"],
      record_updated_at: "2026-12-01T12:00:00",
    };

    const req = await state.createInputRequest(run.id, {
      kind: "approval",
      question: "",
      approval: [cardItem],
      approval_batch: [{ tool_call_id: "call_1", tool: "delete", args: { type: "memory", id: 1 }, high_risk: true, rule: "delete", record_updated_at: "2026-12-01T12:00:00" }],
    });
    expect(req.kind).toBe("approval");
    expect(req.question).toBe("这一步需要你确认");
    expect(req.options).toEqual([]);
    expect(req.allow_free_text).toBe(true);
    expect(req.allow_skip).toBe(false);
    expect(req.selection_mode).toBe("single");
    expect(req.min_selections).toBe(0);
    expect(req.max_selections).toBe(0);
    expect(req.approval).toHaveLength(1);
    expect(req.approval_batch).toHaveLength(1);

    const dup = await state.createInputRequest(run.id, {
      kind: "approval",
      question: "这一步需要你确认",
      approval: [cardItem],
    });
    expect(dup.request_id).toBe(req.request_id);

    const run2 = await state.createRun({ conversation_id: "conv_u2", goal: "ask", mode: "core" });
    await state.saveRun({ ...run2, status: "executing" });
    const askReq = await state.createInputRequest(run2.id, {
      question: "投哪里？",
      options: [{ option_id: "sh", label: "上海" }],
    });
    expect(askReq.kind ?? "ask").toBe("ask");
    expect(askReq.allow_skip).toBe(true);
  });

  it("validates approval answers strictly against skipped, free_text, and decisions coverage", () => {
    const req: AgentInputRequest = {
      request_id: "input_1",
      run_id: "run_1",
      status: "pending",
      kind: "approval",
      question: "这一步需要你确认",
      reason: "",
      options: [],
      allow_free_text: true,
      selection_mode: "single",
      min_selections: 0,
      max_selections: 0,
      allow_skip: false,
      approval: [
        { tool_call_id: "c1", tool: "delete", args: { type: "memory", id: 1 }, rule: "delete", action_label: "删1", preview_lines: ["a"], record_updated_at: null },
        { tool_call_id: "c2", tool: "delete", args: { type: "memory", id: 2 }, rule: "delete", action_label: "删2", preview_lines: ["b"], record_updated_at: null },
      ],
      answer: null,
      answer_digest: "",
      created_at: "2026-12-01T00:00:00+00:00",
      answered_at: "",
      consumed_at: "",
    };

    expect(validateInputAnswer(req, { answer_id: "a", skipped: true })).toEqual(["确认卡不能跳过。"]);
    expect(validateInputAnswer(req, { answer_id: "a", free_text: "改一下" })).toEqual([]);
    expect(validateInputAnswer(req, { answer_id: "a", free_text: "改一下", decisions: {} })).toEqual([]);
    expect(validateInputAnswer(req, { answer_id: "a", free_text: "改一下", decisions: { c1: "allow" } }).length).toBeGreaterThan(0);

    expect(validateInputAnswer(req, { answer_id: "a" }).length).toBeGreaterThan(0);
    expect(validateInputAnswer(req, { answer_id: "a", decisions: ["allow", "deny"] }).length).toBeGreaterThan(0);
    expect(validateInputAnswer(req, { answer_id: "a", decisions: { c1: "allow" } }).length).toBeGreaterThan(0);
    expect(validateInputAnswer(req, { answer_id: "a", decisions: { c1: "allow", c2: "deny", c3: "allow" } }).length).toBeGreaterThan(0);
    expect(validateInputAnswer(req, { answer_id: "a", decisions: { c1: "allow", c2: "maybe" } }).length).toBeGreaterThan(0);
    expect(validateInputAnswer(req, { answer_id: "a", decisions: { c1: "allow", c2: "deny" } })).toEqual([]);

    const mediaReq: AgentInputRequest = {
      ...req,
      approval: [{ tool_call_id: "m1", tool: "set_resume_media", args: { doc_id: 8, allow_original_edit: true }, rule: "main_resume", action_label: "修改主简历", preview_lines: [], record_updated_at: null }],
    };
    expect(validateInputAnswer(mediaReq, { answer_id: "a", decisions: { m1: "allow" }, action_overrides: { m1: { mode: "save_as_copy" } } })).toEqual([]);
    expect(validateInputAnswer(mediaReq, { answer_id: "a", decisions: { m1: "allow" }, action_overrides: { m1: { mode: "overwrite" } } }).length).toBeGreaterThan(0);
    expect(validateInputAnswer(mediaReq, { answer_id: "a", decisions: { m1: "allow" }, action_overrides: { m1: { edited_args: { template: "x" } } } }).length).toBeGreaterThan(0);
    expect(validateInputAnswer(mediaReq, { answer_id: "a", decisions: { m1: "deny" }, action_overrides: { m1: { mode: "save_as_copy" } } }).length).toBeGreaterThan(0);
  });

  it("checkApprovalFreshness detects missing, modified (even same-ms), and newly created records", async () => {
    const store = openSqlite();
    const job = (await saveRecord(store, { type: "job", data: { company: "字节", title: "后端", status: "applied" } }, USER_CTX)).record;

    expect(await checkApprovalFreshness(store, "save", { type: "job", id: job.id, data: { status: "interview" } }, job.updated_at)).toEqual({ fresh: true });
    expect(await checkApprovalFreshness(store, "delete", { type: "job", id: 99999 }, null)).toEqual({ fresh: true });

    // Same-millisecond update changes updated_at monotonically
    const updated = (await saveRecord(store, { type: "job", id: job.id, data: { notes: "被外部更新" } }, USER_CTX)).record;
    const stale = await checkApprovalFreshness(store, "save", { type: "job", id: job.id, data: { status: "interview" } }, job.updated_at);
    expect(stale.fresh).toBe(false);
    if (!stale.fresh) {
      expect(stale.currentUpdatedAt).toBe(updated.updated_at);
      expect(stale.reason).toContain(job.updated_at);
    }

    // Record existed when created, then deleted before execution
    await store.remove("job", job.id);
    const deleted = await checkApprovalFreshness(store, "delete", { type: "job", id: job.id }, updated.updated_at);
    expect(deleted.fresh).toBe(false);
    if (!deleted.fresh) expect(deleted.currentUpdatedAt).toBeNull();

    // Expected null (missing) when card created, but record now exists
    const job2 = (await saveRecord(store, { type: "job", data: { company: "腾讯", title: "Go" } }, USER_CTX)).record;
    const createdMeanwhile = await checkApprovalFreshness(store, "delete", { type: "job", id: job2.id }, null);
    expect(createdMeanwhile.fresh).toBe(false);
    if (!createdMeanwhile.fresh) expect(createdMeanwhile.currentUpdatedAt).toBe(job2.updated_at);
  });

  it("reconcileApprovalExecEntries scans trailing approval_exec_start after last message and synthesizes user reconciliation", async () => {
    const baseEntries = [
      { id: "e1", conversation_id: "c", seq: 1, kind: "message" as const, created_at: "2026-12-01T00:00:00Z", data: { role: "user", content: "hi" } },
      { id: "e2", conversation_id: "c", seq: 2, kind: "approval_exec_start" as const, created_at: "2026-12-01T00:00:01Z", data: { run_id: "run_old", tool_call_id: "call_old", tool: "delete" } },
      { id: "e3", conversation_id: "c", seq: 3, kind: "message" as const, created_at: "2026-12-01T00:00:02Z", data: { role: "user", content: "settled" } },
    ];
    expect(await reconcileApprovalExecEntries(baseEntries, async () => [99])).toEqual({
      reconciledMessage: null,
      committed: [],
      interrupted: [],
    });

    const crashedEntries = [
      ...baseEntries,
      { id: "e4", conversation_id: "c", seq: 4, kind: "approval_exec_start" as const, created_at: "2026-12-01T00:00:03Z", data: { run_id: "run_1", request_id: "req_1", tool_call_id: "call_ok", tool: "save" } },
      { id: "e5", conversation_id: "c", seq: 5, kind: "approval_exec_start" as const, created_at: "2026-12-01T00:00:04Z", data: { run_id: "run_1", request_id: "req_1", tool_call_id: "call_ok", tool: "save" } },
      { id: "e6", conversation_id: "c", seq: 6, kind: "approval_exec_start" as const, created_at: "2026-12-01T00:00:05Z", data: { run_id: "run_1", request_id: "req_1", tool_call_id: "call_lost", tool: "delete" } },
    ];
    const res = await reconcileApprovalExecEntries(crashedEntries, async (runId, callId) => {
      if (runId === "run_1" && callId === "call_ok") return [12, 13];
      return [];
    });
    expect(res.committed).toEqual(["call_ok"]);
    expect(res.interrupted).toEqual(["call_lost"]);
    expect(res.reconciledMessage).not.toBeNull();
    expect(res.reconciledMessage?.role).toBe("user");
    const text = String(res.reconciledMessage?.content);
    expect(text).toContain("call_ok");
    expect(text).toContain("[12,13]");
    expect(text).toContain("call_lost");
  });

  it("runAgentLoop beforeToolBatch runs prefix calls, suspends remaining calls with placeholders, closes steer, and terminates without resampling", async () => {
    const executed: string[] = [];
    let steerClosedCount = 0;
    let llmCalls = 0;
    const client: LlmClient = {
      provider: "fake",
      model: "fake-1",
      async chat() { return null; },
      async *completeStream(_req: ChatRequest): AsyncIterable<LlmStreamEvent> {
        llmCalls += 1;
        yield {
          type: "done",
          result: {
            provider: "fake",
            model: "fake-1",
            content: "",
            reasoning: "",
            toolCalls: [
              { id: "c1", name: "t_low", arguments: "{}", args: {} },
              { id: "c2", name: "t_high", arguments: "{}", args: {} },
              { id: "c3", name: "t_tail", arguments: "{}", args: {} },
            ],
            finishReason: "tool_calls",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, estimated: false },
          },
        };
      },
    };
    const makeTool = (name: string): AgentTool => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      async execute(_args, ctx) {
        executed.push(ctx.callId);
        return { text: JSON.stringify({ ok: true, id: ctx.callId }), isError: false };
      },
    });
    const endEvents: string[] = [];
    const loopRes = await runAgentLoop({
      client,
      systemPrompt: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [makeTool("t_low"), makeTool("t_high"), makeTool("t_tail")],
      softLimit: 5,
      hardLimit: 6,
      closeSteer: () => { steerClosedCount += 1; },
      beforeToolBatch: async (remaining) => {
        if (remaining[0]?.name === "t_high") return { suspend: true, placeholderText: "待确认占位" };
        return { suspend: false };
      },
      emit: (event) => {
        if (event.type === "tool_execution_end") endEvents.push(event.tool_call_id);
      },
    });

    expect(llmCalls).toBe(1);
    expect(executed).toEqual(["c1"]);
    expect(endEvents).toEqual(["c1", "c2", "c3"]);
    expect(loopRes.terminated).toBe(true);
    expect(steerClosedCount).toBe(1);
    const toolMsgs = loopRes.messages.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(["c1", "c2", "c3"]);
    expect(JSON.parse(String(toolMsgs[1].content))).toMatchObject({ ok: true, pending_approval: true, status: "awaiting_approval", message: "待确认占位" });
    expect(JSON.parse(String(toolMsgs[2].content))).toMatchObject({ ok: true, pending_approval: true, status: "held_for_order", message: "待确认占位" });
  });
});

describe("Part 4 AC1: mixed batch suspension in edit mode vs direct execution in full mode", () => {
  it("executes low-risk prefix, suspends remaining calls with placeholders into one approval card in edit mode, and runs all directly in full mode", async () => {
    const seam = openSeam();
    // 默认模式下仍弹卡的两类写入：覆盖主简历、删除（权限原则 2026-12-04）。
    const job = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "字节 · 后端 主简历", body: "原版" } }, USER_CTX)).record;
    const doc = (await saveRecord(seam.store, { type: "doc", data: { kind: "note", title: "旧草稿", body: "旧" } }, USER_CTX)).record;
    seam.pushTurns(
      {
        calls: [
          { id: "call_low_1", name: "save", args: { type: "memory", data: { kind: "note", title: "前置笔记", body: "低风险1" } } },
          { id: "call_high_1", name: "save", args: { type: "doc", id: job.id, data: { body: "新版" }, reason: "邮件通知未通过" } },
          { id: "call_low_2", name: "save", args: { type: "memory", data: { kind: "note", title: "中间笔记", body: "低风险2" } } },
          { id: "call_high_2", name: "delete", args: { type: "doc", id: doc.id, reason: "旧草稿" } },
        ],
      },
      { text: "不应该在此轮继续采样" },
    );

    const editRes = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "先记笔记再更新状态和删草稿",
      initial_permission_mode: "edit",
    });
    expect(editRes.status).toBe(200);
    expect(editRes.body.ok).toBe(true);
    expect(editRes.body.run.status).toBe("completed");
    expect(editRes.body.run.final_result.requires_input).toBe(true);
    expect(editRes.body.run.final_result.terminal_state).toBe("waiting_user");

    // Only 1 LLM call occurred; steer immediately closed
    expect(seam.seen).toHaveLength(1);
    const steerRes = await seam.call("POST", `/api/agent/runtime/runs/${editRes.body.run.id}/steer`, { message: "晚了" });
    expect(steerRes.body).toEqual({ ok: true, disposition: "not_running" });

    // Low-risk 1 executed; high-risk 1, low-risk 2, high-risk 2 did NOT execute
    const memories = await seam.store.all("memory");
    expect(memories.map((m) => m.title)).toEqual(["前置笔记"]);
    expect(String((await seam.store.get("doc", job.id))?.body)).toContain("原版");
    expect(await seam.store.get("doc", doc.id)).not.toBeNull();

    // One approval card containing the 2 high-risk items and full 3-call approval_batch
    const card = editRes.body.input_request as AgentInputRequest;
    expect(card.kind).toBe("approval");
    expect(card.status).toBe("pending");
    expect(card.question).toBe("这一步需要你确认");
    expect(card.allow_skip).toBe(false);
    expect(card.approval?.map((item) => [item.tool_call_id, item.rule])).toEqual([
      ["call_high_1", "main_resume"],
      ["call_high_2", "delete"],
    ]);
    expect(card.approval?.[0].action_label).toContain("字节 · 后端");
    expect(card.approval?.[0].reason).toBe("邮件通知未通过");
    expect(card.approval?.[1].reason).toBe("旧草稿");
    expect(card.approval_batch?.map((item) => [item.tool_call_id, item.high_risk])).toEqual([
      ["call_high_1", true],
      ["call_low_2", false],
      ["call_high_2", true],
    ]);

    // Placeholder tool results written to conversation entries
    const entries = await seam.agentRuns.listConversationEntries(editRes.body.conversation_id);
    const toolEntries = entries
      .filter((e) => e.kind === "message" && (e.data as { role: string }).role === "tool")
      .map((e) => e.data as { tool_call_id: string; content: string });
    expect(toolEntries.map((t) => t.tool_call_id)).toEqual(["call_low_1", "call_high_1", "call_low_2", "call_high_2"]);
    expect(JSON.parse(toolEntries[1].content)).toMatchObject({ ok: true, pending_approval: true });
    expect(JSON.parse(toolEntries[2].content)).toMatchObject({ ok: true, pending_approval: true });
    expect(JSON.parse(toolEntries[3].content)).toMatchObject({ ok: true, pending_approval: true });

    // Full mode runs the writes directly; only the delete still waits for one confirmation
    const fullSeam = openSeam();
    const fJob = (await saveRecord(fullSeam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版" } }, USER_CTX)).record;
    const fDoc = (await saveRecord(fullSeam.store, { type: "doc", data: { kind: "note", title: "全权草稿", body: "x" } }, USER_CTX)).record;
    fullSeam.pushTurns(
      {
        calls: [
          { id: "f1", name: "save", args: { type: "memory", data: { kind: "note", title: "全权笔记1", body: "1" } } },
          { id: "f2", name: "save", args: { type: "doc", id: fJob.id, data: { body: "全权新版" } } },
          { id: "f3", name: "save", args: { type: "memory", data: { kind: "note", title: "全权笔记2", body: "2" } } },
          { id: "f4", name: "delete", args: { type: "doc", id: fDoc.id } },
        ],
      },
      { text: "full 档全部完成。" },
    );
    const fullRes = await fullSeam.call("POST", "/api/agent/runtime/runs", {
      message: "直接执行全部",
      initial_permission_mode: "full",
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.body.input_request).toMatchObject({ kind: "approval", approval: [expect.objectContaining({ tool_call_id: "f4", rule: "delete" })] });
    expect((await fullSeam.store.all("memory")).map((m) => m.title).sort()).toEqual(["全权笔记1", "全权笔记2"]);
    expect(String((await fullSeam.store.get("doc", fJob.id))?.body)).toContain("全权新版");
    expect(await fullSeam.store.get("doc", fDoc.id)).not.toBeNull();
    const fullAnswer = await fullSeam.call("POST", `/api/agent/runtime/runs/${fullRes.body.run.id}/input-requests/${fullRes.body.input_request.request_id}/answer`, {
      answer_id: "full_del",
      decisions: { f4: "allow" },
    });
    expect(fullAnswer.status).toBe(200);
    expect(fullAnswer.body.continuation.assistant_message).toBe("full 档全部完成。");
    expect(await fullSeam.store.get("doc", fDoc.id)).toBeNull();
  });
});

describe("Part 4 AC2: partial allow/deny, ordered mid-low-risk execution & re-classification, and continuation", () => {
  it("runs allowed items and mid low-risk in order while skipping denied items, detects escalated low-risk, and supports subsequent card", async () => {
    const seam = openSeam();
    const job = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版" } }, USER_CTX)).record;
    const targetJob = (await saveRecord(seam.store, { type: "job", data: { company: "阿里", title: "Java" } }, USER_CTX)).record;
    // 挂起时是岗位定制简历（低风险）；同批次里 c_mid_low_ok 把它的 job_id 清空后，它变成主简历 → 重新分类为高风险。
    const tailored = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "阿里定制", body: "定制", job_id: targetJob.id } }, USER_CTX)).record;
    const doc = (await saveRecord(seam.store, { type: "doc", data: { kind: "note", title: "保留文档", body: "不能删" } }, USER_CTX)).record;
    seam.pushTurns({
      calls: [
        { id: "c_high_allow", name: "save", args: { type: "doc", id: job.id, data: { body: "新版主简历" } } },
        { id: "c_mid_low_ok", name: "save", args: { type: "doc", id: tailored.id, data: { job_id: null } } },
        { id: "c_mid_low_escalated", name: "save", args: { type: "doc", id: tailored.id, data: { body: "意外覆盖" } } },
        { id: "c_high_deny", name: "delete", args: { type: "doc", id: doc.id } },
      ],
    });

    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "处理审批批次", initial_permission_mode: "edit" });
    const runId = first.body.run.id as string;
    const reqId = first.body.input_request.request_id as string;

    // Only c_high_allow and c_high_deny are in approval card; c_mid_low_ok and c_mid_low_escalated were low-risk at suspension
    expect(first.body.input_request.approval.map((i: { tool_call_id: string }) => i.tool_call_id)).toEqual(["c_high_allow", "c_high_deny"]);

    // Route validation rejects bad payloads
    expect((await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, { answer_id: "bad1", decisions: ["allow"] })).status).toBe(400);
    expect((await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, { answer_id: "bad2", decisions: { c_high_allow: "allow" } })).status).toBe(400);
    expect((await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, { answer_id: "bad3", skipped: true })).status).toBe(400);

    // Continuation will observe the newly created memory #? -> wait until memory is created, or pre-create another target,
    // actually let's create a doc2 that second card deletes, or delete doc.id!
    seam.pushTurns(
      { calls: [{ id: "c_second_card", name: "delete", args: { type: "doc", id: doc.id } }] },
      { text: "第二张卡也处理完了。" },
    );

    const answered = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, {
      answer_id: "ans_batch_1",
      decisions: { c_high_allow: "allow", c_high_deny: "deny" },
    });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ ok: true, duplicate: false });

    // Verify DB state after batch execution
    expect(String((await seam.store.get("doc", job.id))?.body)).toContain("新版主简历");
    expect((await seam.store.get("doc", tailored.id))?.job_id ?? null).toBeNull();
    expect(String((await seam.store.get("doc", tailored.id))?.body)).not.toContain("意外覆盖");
    expect(await seam.store.get("doc", doc.id)).not.toBeNull(); // denied delete did not run

    // Model received all 4 batch results in order in continuation turn
    const contMsgText = String(seam.seen[1].messages.at(-1)?.content);
    const parsedLine = contMsgText.split("\n").find((line) => line.startsWith("{"));
    const payload = JSON.parse(parsedLine!);
    expect(payload.batch_results.map((r: { tool_call_id: string; status: string }) => [r.tool_call_id, r.status])).toEqual([
      ["c_high_allow", "executed"],
      ["c_mid_low_ok", "executed"],
      ["c_mid_low_escalated", "needs_approval"],
      ["c_high_deny", "denied"],
    ]);

    // Idempotent duplicate answer does not re-execute
    const dup = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, {
      answer_id: "ans_batch_1",
      decisions: { c_high_allow: "allow", c_high_deny: "deny" },
    });
    expect(dup.status).toBe(200);
    expect(dup.body.duplicate).toBe(true);

    // Second approval card raised during continuation can also be answered in the same run
    const secondCard = answered.body.continuation.input_request as AgentInputRequest;
    expect(secondCard.kind).toBe("approval");
    expect(secondCard.approval?.[0].tool_call_id).toBe("c_second_card");

    const answered2 = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${secondCard.request_id}/answer`, {
      answer_id: "ans_batch_2",
      decisions: { c_second_card: "allow" },
    });
    expect(answered2.status).toBe(200);
    expect(answered2.body.continuation.assistant_message).toBe("第二张卡也处理完了。");
    expect(await seam.store.get("doc", doc.id)).toBeNull();
    const convAfterBatch = await seam.call("GET", `/api/agent/conversations/${first.body.conversation_id as string}`);
    expect(convAfterBatch.status).toBe(200);
    expect(convAfterBatch.body.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toContainEqual([
      "assistant",
      "第二张卡也处理完了。",
    ]);
  });
});

describe("Part 4 AC3: optimistic freshness lock against external & same-ms edits", () => {
  it("refuses execution with stale_record when target record changed (even in same ms) before allow", async () => {
    const seam = openSeam();
    const fixedCtx: CoreContext = { actor: "你", now: "2026-12-01T12:00:00.000", today: "2026-12-01" };
    const job = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版" } }, fixedCtx)).record;
    seam.pushTurns(
      { calls: [{ id: "c_stale_job", name: "save", args: { type: "doc", id: job.id, data: { body: "Agent 新版" } } }] },
      { text: "发现记录已被外部修改，已提醒重新查看。" },
    );

    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "改状态为面试" });
    const runId = first.body.run.id as string;
    const reqId = first.body.input_request.request_id as string;

    // External same-millisecond update before user approves
    const mutated = (await saveRecord(seam.store, { type: "doc", id: job.id, data: { body: "用户刚改的版本" } }, fixedCtx)).record;
    expect(mutated.updated_at > job.updated_at).toBe(true);

    const res = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, {
      answer_id: "ans_stale",
      decisions: { c_stale_job: "allow" },
    });
    expect(res.status).toBe(200);
    expect(res.body.continuation.assistant_message).toBe("发现记录已被外部修改，已提醒重新查看。");

    // Target record was NOT overwritten
    expect(String((await seam.store.get("doc", job.id))?.body)).toContain("用户刚改的版本");

    const contText = String(seam.seen[1].messages.at(-1)?.content);
    expect(contText).toContain("stale_record");
    expect(contText).toContain(mutated.updated_at);
  });
});

describe("Part 4 AC4: free_text 'other' & sending message while card is pending", () => {
  it("supports free_text via /answer and direct POST /runs + /runs/stream continuation on same run without 409 or executing batch", async () => {
    // 0) Explicit /answer with free_text
    const seam0 = openSeam();
    const mem0 = (await saveRecord(seam0.store, { type: "memory", data: { kind: "note", title: "答复保留", body: "重要" } }, USER_CTX)).record;
    seam0.pushTurns(
      { calls: [{ id: "c_del_0", name: "delete", args: { type: "memory", id: mem0.id } }] },
      { text: "收到「其他」指令，已跳过删除。" },
    );
    const start0 = await seam0.call("POST", "/api/agent/runtime/runs", { message: "删掉笔记" });
    const ansFree = await seam0.call("POST", `/api/agent/runtime/runs/${start0.body.run.id}/input-requests/${start0.body.input_request.request_id}/answer`, {
      answer_id: "ans_free_1",
      free_text: "先别删，改成置顶",
    });
    expect(ansFree.status).toBe(200);
    expect(ansFree.body.continuation.assistant_message).toBe("收到「其他」指令，已跳过删除。");
    expect(await seam0.store.get("memory", mem0.id)).not.toBeNull();
    const convAfterFree = await seam0.call("GET", `/api/agent/conversations/${start0.body.conversation_id as string}`);
    expect(convAfterFree.status).toBe(200);
    expect(convAfterFree.body.messages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([
      ["user", "删掉笔记"],
      ["user", "先别删，改成置顶"],
      ["assistant", "收到「其他」指令，已跳过删除。"],
    ]);

    // 1) Direct POST /runs while approval card is pending
    const seam1 = openSeam();
    const mem1 = (await saveRecord(seam1.store, { type: "memory", data: { kind: "note", title: "别删我", body: "重要" } }, USER_CTX)).record;
    seam1.pushTurns(
      { calls: [{ id: "c_del_1", name: "delete", args: { type: "memory", id: mem1.id } }] },
      { text: "明白，保留记忆并已按新指示处理。" },
    );
    const first = await seam1.call("POST", "/api/agent/runtime/runs", { message: "清理旧记忆" });
    const runId = first.body.run.id as string;
    const convId = first.body.conversation_id as string;

    const directMsg = await seam1.call("POST", "/api/agent/runtime/runs", {
      message: "别删，帮我保留它然后总结一下",
      conversation_id: convId,
    });
    expect(directMsg.status).toBe(200);
    expect(directMsg.body.run.id).toBe(runId);
    expect(directMsg.body.conversation_id).toBe(convId);
    expect(directMsg.body.assistant_message).toBe("明白，保留记忆并已按新指示处理。");
    expect(await seam1.store.get("memory", mem1.id)).not.toBeNull();
    expect((await seam1.agentRuns.getInputRequest(first.body.input_request.request_id))?.status).toBe("answered");

    const runsList = await seam1.agentRuns.listRuns({ conversation_id: convId, limit: 10 });
    expect(runsList).toHaveLength(1);
    expect(String(seam1.seen[1].messages.at(-1)?.content)).toContain("别删，帮我保留它然后总结一下");
    expect(String(seam1.seen[1].messages.at(-1)?.content)).toContain("not_executed_user_redirected");

    // 2) Direct POST /runs/stream while approval card is pending
    const seam2 = openSeam();
    const mem2 = (await saveRecord(seam2.store, { type: "memory", data: { kind: "note", title: "流式保留", body: "keep" } }, USER_CTX)).record;
    seam2.pushTurns(
      { calls: [{ id: "c_del_2", name: "delete", args: { type: "memory", id: mem2.id } }] },
      { text: "流式同 Run 续跑完成。" },
      { text: "下一轮也能继续。" },
    );
    const start2 = await seam2.call("POST", "/api/agent/runtime/runs", { message: "开始" });
    const runId2 = start2.body.run.id as string;
    const convId2 = start2.body.conversation_id as string;

    const streamed = await seam2.stream("POST", "/api/agent/runtime/runs/stream", {
      message: "改用只读方式总结",
      conversation_id: convId2,
    });
    expect(streamed.status).toBe(200);
    const finalMsg = streamed.events.find((e) => e.event === "message");
    expect(finalMsg?.data.response.run.id).toBe(runId2);
    expect(finalMsg?.data.response.assistant_message).toBe("流式同 Run 续跑完成。");
    expect(await seam2.store.get("memory", mem2.id)).not.toBeNull();
    expect(await seam2.agentRuns.listRuns({ conversation_id: convId2, limit: 10 })).toHaveLength(1);

    // Slot released after stream completion
    const nextRun = await seam2.call("POST", "/api/agent/runtime/runs", {
      message: "新开一轮",
      conversation_id: convId2,
    });
    expect(nextRun.status).toBe(200);
    expect(nextRun.body.assistant_message).toBe("下一轮也能继续。");
  });
});

describe("Part 4 AC5: abort expires pending approval card & crash reconciliation on approval_exec_start", () => {
  it("expires pending approval card on run abort and conversation abort, updating final_result and writing input.expired", async () => {
    const seam = openSeam();
    const mem = (await saveRecord(seam.store, { type: "memory", data: { kind: "note", title: "不删", body: "x" } }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "c_abort_1", name: "delete", args: { type: "memory", id: mem.id } }] },
      { calls: [{ id: "c_abort_2", name: "delete", args: { type: "memory", id: mem.id } }] },
      { text: "已按新对话启动，未执行已过期操作。" },
    );

    // 1) Abort by runId
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "删掉记忆" });
    const runId1 = first.body.run.id as string;
    const reqId1 = first.body.input_request.request_id as string;
    const convId1 = first.body.conversation_id as string;

    const aborted1 = await seam.call("POST", `/api/agent/runtime/runs/${runId1}/abort`);
    expect(aborted1.status).toBe(200);
    expect(aborted1.body).toMatchObject({
      ok: true,
      expired_input_requests: 1,
      run: {
        status: "completed",
        final_result: { requires_input: false, input_request: null, approval_cancelled: true },
      },
    });
    expect((await seam.agentRuns.getInputRequest(reqId1))?.status).toBe("expired");
    expect((await seam.agentRuns.listEvents(runId1, 0, 100)).some((e) => e.type === "input.expired")).toBe(true);
    expect((await seam.agentRuns.listConversationEntries(convId1)).some((e) => e.kind === "message" && String((e.data as { content: string }).content).includes("取消"))).toBe(true);

    // Answering expired card fails with 409
    expect((await seam.call("POST", `/api/agent/runtime/runs/${runId1}/input-requests/${reqId1}/answer`, {
      answer_id: "late",
      decisions: { c_abort_1: "allow" },
    })).status).toBe(409);

    // Second abort returns warnings when nothing pending
    const abortedAgain = await seam.call("POST", `/api/agent/runtime/runs/${runId1}/abort`);
    expect(abortedAgain.body.warnings).toContain("Run 已经结束。");

    // 2) Abort by conversationId with no active slot
    const second = await seam.call("POST", "/api/agent/runtime/runs", { message: "再来一次删掉", conversation_id: convId1 });
    const runId2 = second.body.run.id as string;
    const reqId2 = second.body.input_request.request_id as string;

    const convAborted = await seam.call("POST", `/api/agent/runtime/conversations/${convId1}/abort`);
    expect(convAborted.status).toBe(200);
    expect(convAborted.body).toMatchObject({ ok: true, aborted: true, expired_input_requests: 1 });
    expect((await seam.agentRuns.getInputRequest(reqId2))?.status).toBe("expired");

    // Next message opens a brand new run cleanly
    const third = await seam.call("POST", "/api/agent/runtime/runs", { message: "继续聊别的", conversation_id: convId1 });
    expect(third.status).toBe(200);
    expect(third.body.run.id).not.toBe(runId2);
    expect(third.body.assistant_message).toBe("已按新对话启动，未执行已过期操作。");
    expect(await seam.store.get("memory", mem.id)).not.toBeNull();
  });

  it("reconciles crashed approval batch execution on disk SQLite restart with committed change_ids and interrupted marker without re-running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-p4-crash-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "offeru.db");

    const crashTool = createBlockingToolHandler();
    const firstSeam = openSeam({
      dbPath,
      // A write after the pending one is held for the card (a read would already have run while the card waited).
      companionHandlers: { add_job: crashTool.handler },
    });
    const job = (await saveRecord(firstSeam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版" } }, USER_CTX)).record;
    firstSeam.pushTurns({
      calls: [
        { id: "call_commit_ok", name: "save", args: { type: "doc", id: job.id, data: { body: "百度版主简历" } } },
        { id: "call_crash_mid", name: "add_job", args: { text: "百度 C++ 二面岗" } },
      ],
    });

    const first = await firstSeam.call("POST", "/api/agent/runtime/runs", { message: "更新状态并读文件" });
    const runId = first.body.run.id as string;
    const reqId = first.body.input_request.request_id as string;
    const convId = first.body.conversation_id as string;

    // Trigger batch execution; call_commit_ok executes and commits, then call_crash_mid (a held write) hangs simulating process death
    void firstSeam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${reqId}/answer`, {
      answer_id: "ans_crash",
      decisions: { call_commit_ok: "allow" },
    });
    await crashTool.gate.waitEntered();

    // Verify change committed once and both approval_exec_start entries landed before restart
    expect(String((await firstSeam.store.get("doc", job.id))?.body)).toContain("百度版主简历");
    const preEntries = await firstSeam.agentRuns.listConversationEntries(convId);
    expect(preEntries.filter((e) => e.kind === "approval_exec_start").map((e) => (e.data as { tool_call_id: string }).tool_call_id))
      .toEqual(["call_commit_ok", "call_crash_mid"]);

    // Simulate process restart on the same SQLite DB
    const secondSeam = openSeam({
      dbPath,
      turns: [{ text: "收到对账结果，百度岗位已更新，不会重复执行。" }],
    });
    const nextRes = await secondSeam.call("POST", "/api/agent/runtime/runs", {
      message: "继续",
      conversation_id: convId,
    });
    expect(nextRes.status).toBe(200);
    expect(nextRes.body.assistant_message).toBe("收到对账结果，百度岗位已更新，不会重复执行。");

    // Reconciled user message delivered to model with committed change_ids and interrupted call
    const seenMsgs = secondSeam.seen[0].messages;
    const reconciledMsg = seenMsgs.find((m) => m.role === "user" && String(m.content).includes("call_commit_ok"));
    expect(reconciledMsg).toBeDefined();
    const content = String(reconciledMsg?.content);
    expect(content).toContain("call_crash_mid");
    const committedChange = (await secondSeam.store.changes(20)).find((c) => c.op === `${runId}:call_commit_ok`);
    expect(committedChange).toBeDefined();
    expect(content).toContain(String(committedChange!.id));

    // Master-resume write was never repeated
    const allStatusChanges = (await secondSeam.store.changes(20)).filter((c) => c.type === "doc" && c.record_id === job.id && c.actor === AGENT_CTX.actor);
    expect(allStatusChanges).toHaveLength(1);
  });

  it("reconciles trailing approval_exec_start on resumeRun path, continues pending allow_free_text Ask on new message, and guards busy slot before persisting answer", async () => {
    // 1) resumeRun path reconciliation
    const dir = mkdtempSync(join(tmpdir(), "offeru-p4-resume-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "offeru.db");
    const seam1 = openSeam({ dbPath, turns: [{ text: "first" }] });
    const started = await seam1.call("POST", "/api/agent/runtime/runs", { message: "准备" });
    const runId = started.body.run.id as string;
    const convId = started.body.conversation_id as string;
    const savedJob = (await saveRecord(seam1.store, { type: "job", data: { company: "网易", title: "测试", status: "applied" } }, {
      actor: AGENT_CTX.actor,
      now: "2026-12-01T12:00:00",
      today: "2026-12-01",
      op: `${runId}:call_resume_ok`,
    })).record;
    const runObj = (await seam1.agentRuns.getRun(runId))!;
    await seam1.agentRuns.putRun({ ...runObj, status: "interrupted" });
    await seam1.agentRuns.appendConversationEntry(convId, {
      kind: "approval_exec_start",
      data: { run_id: runId, request_id: "req_r", tool_call_id: "call_resume_ok", tool: "save" },
    });
    await seam1.agentRuns.appendConversationEntry(convId, {
      kind: "approval_exec_start",
      data: { run_id: runId, request_id: "req_r", tool_call_id: "call_resume_lost", tool: "delete" },
    });
    seam1.close();

    const seam2 = openSeam({ dbPath, turns: [{ text: "resume 对账完成" }] });
    const resumed = await seam2.call("POST", `/api/agent/runtime/runs/${runId}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.assistant_message).toBe("resume 对账完成");
    const resumeSeenText = String(seam2.seen[0].messages.find((m) => String(m.content).includes("call_resume_ok"))?.content);
    expect(resumeSeenText).toContain("call_resume_lost");
    expect(savedJob.id).toBeGreaterThan(0);

    // 2) Pending allow_free_text Ask continues same run on direct message, and concurrent /answer while busy returns 409 without mutating pending card
    const sampleGate = createGate();
    const askSeam = openSeam({
      turns: [
        { calls: [{ id: "c_ask_ft", name: "request_user_input", args: { question: "选城市？", options: [{ option_id: "sh", label: "上海" }], allow_free_text: true } }] },
        { gate: sampleGate, text: "按杭州续跑" },
      ],
    });
    const askStart = await askSeam.call("POST", "/api/agent/runtime/runs", { message: "找岗位" });
    const askRunId = askStart.body.run.id as string;
    const askReqId = askStart.body.input_request.request_id as string;
    const askConvId = askStart.body.conversation_id as string;

    // Direct message while Ask pending occupies conversation slot and continues same run
    const askContPromise = askSeam.call("POST", "/api/agent/runtime/runs", {
      message: "其实我想去杭州",
      conversation_id: askConvId,
    });
    await sampleGate.waitEntered();

    // Another request trying to answer a different pending card on a busy conversation gets 409 before modifying anything
    const askReq2 = await askSeam.agentRuns.getInputRequest(askReqId);
    expect(askReq2?.status).toBe("answered");

    sampleGate.open();
    const askContRes = await askContPromise;
    expect(askContRes.status).toBe(200);
    expect(askContRes.body.run.id).toBe(askRunId);
    expect(askContRes.body.assistant_message).toBe("按杭州续跑");

    // 3) Busy conversation rejects /answer with 409 before mutating pending approval card
    const gateBusy = createGate();
    const busySeam = openSeam({
      turns: [
        { calls: [{ id: "c_busy_del", name: "delete", args: { type: "memory", id: 999 } }] },
        { gate: gateBusy, text: "正在续跑中" },
      ],
    });
    const s1 = await busySeam.call("POST", "/api/agent/runtime/runs", { message: "开始" });
    const rId = s1.body.run.id as string;
    const rqId = s1.body.input_request.request_id as string;
    const cId = s1.body.conversation_id as string;

    // Create a second run object on the same conversation that has a pending card, while conversation slot is held by rId continuation
    const firstAns = busySeam.call("POST", `/api/agent/runtime/runs/${rId}/input-requests/${rqId}/answer`, {
      answer_id: "a_hold",
      decisions: { c_busy_del: "deny" },
    });
    await gateBusy.waitEntered();

    // Inject another pending request on a synthetic run in same conv to simulate busy conflict
    const state = new AgentRunState(busySeam.agentRuns);
    const otherRun = await state.createRun({ conversation_id: cId, goal: "other", mode: "core" });
    await state.saveRun({ ...otherRun, status: "executing" });
    const otherReq = await state.createInputRequest(otherRun.id, {
      kind: "approval",
      approval: [{ tool_call_id: "c_other", tool: "delete", args: { type: "memory", id: 1 }, rule: "delete", action_label: "删", preview_lines: ["x"], record_updated_at: null }],
    });
    await state.saveRun({ ...(await state.loadRun(otherRun.id))!, status: "completed" });

    const conflictAns = await busySeam.call("POST", `/api/agent/runtime/runs/${otherRun.id}/input-requests/${otherReq.request_id}/answer`, {
      answer_id: "a_conflict",
      decisions: { c_other: "allow" },
    });
    expect(conflictAns.status).toBe(409);
    // Pending card stayed pending (was NOT mutated to answered before slot claim failed)
    expect((await busySeam.agentRuns.getInputRequest(otherReq.request_id))?.status).toBe("pending");

    gateBusy.open();
    await firstAns;
  });
});

describe("Review round 2: compaction card recovery", () => {
  it("recovers persisted cards after compaction shortens the session below session_start_index", async () => {
    const store = new SqliteCoreStore(":memory:");
    activeStores.push(store);
    const compaction = { windowTokens: 300, reserveTokens: 50, keepRecentTokens: 20 };
    const neverGate = createGate();
    const firstLlm = createScriptedLlm([
      { text: "第 1 轮回复：先梳理目标方向。" },
      { text: "第 2 轮回复：整理项目经历。" },
      { text: "第 3 轮回复：准备面试问题。" },
      { text: "第 4 轮回复：补充量化结果。" },
      { text: "第 5 轮回复：检查投递节奏。" },
      { calls: [{ name: "save", args: { type: "memory", data: { kind: "experience", mode: "实习", title: "压缩后恢复", body: "负责 3 次大促复盘" } } }] },
      { gate: neverGate, text: "不会走到这里" },
    ]);
    const runStore = new SqliteAgentRunStore(store);
    const first = createAgentRuntime({
      store,
      runs: runStore,
      llm: () => firstLlm,
      streamGuard: false,
      compaction,
    });
    let conversationId: string | null = null;
    for (let index = 1; index <= 5; index += 1) {
      const result = await first.conversationTurn({
        message: `第 ${index} 轮：继续讨论产品实习准备。`,
        conversation_id: conversationId,
      });
      conversationId = String(result.conversation_id || conversationId || "");
    }
    const sixth = first.conversationTurn({ message: "第 6 轮：记一下这段实习经历。", conversation_id: conversationId });
    sixth.catch(() => undefined);

    const until = async (check: () => Promise<boolean>, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error("timed out waiting for card persistence");
    };
    let runId = "";
    await until(async () => {
      const runs = await first.state.listRuns({ conversation_id: conversationId || undefined, limit: 5 });
      const latest = runs.find((item) => item.id !== "" && Number(item.event_sequence) > 0);
      if (!latest) return false;
      const cards = Array.isArray(latest.final_result?.cards) ? latest.final_result.cards : [];
      if (!cards.length) return false;
      runId = latest.id;
      return true;
    });
    const stored = await first.state.loadRun(runId);
    const session = await runStore.getSession(runId);
    expect(stored?.final_result?.cards).toEqual([{ kind: "memory_confirm", memory_id: expect.any(Number) }]);
    const startIndex = Number(stored?.llm_runtime?.session_start_index);
    expect(startIndex).toBeGreaterThan(0);
    expect((session ?? []).length).toBeLessThan(startIndex);

    // Process restart: recover the interrupted run and resume it from the compacted session.
    const secondLlm = createScriptedLlm([{ text: "恢复完成，卡片还在。" }]);
    const second = createAgentRuntime({
      store,
      runs: runStore,
      llm: () => secondLlm,
      streamGuard: false,
      compaction,
    });
    await second.state.recoverInterrupted();
    const resumed = await second.startRun({ message: "", resumeRunId: runId });
    expect(resumed.ok).toBe(true);
    expect(resumed.assistant_message).toBe("恢复完成，卡片还在。");
    expect(resumed.cards).toEqual([{ kind: "memory_confirm", memory_id: expect.any(Number) }]);
  });
});

describe("Part 6B: run_job_acquisition approval", () => {
  it("rejects non-object action_overrides with HTTP 400 instead of silently dropping them", async () => {
    const seam = openSeam();
    seam.pushTurns(
      { calls: [{ id: "del_bad_override", name: "delete", args: { type: "memory", id: 1 } }] },
      { text: "不会执行。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "删掉记忆", initial_permission_mode: "edit" });
    expect(res.body.input_request?.kind).toBe("approval");
    const bad = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "ans_bad_override",
      decisions: { del_bad_override: "deny" },
      action_overrides: ["not-an-object"],
    });
    expect(bad.status).toBe(400);
    expect(String(bad.body.detail ?? bad.body.message ?? "")).toContain("action_overrides");
  });

  it("cards the launch, applies edited args, and enqueues the edited sources", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const seam = openSeam({
      extraDeps: {
        jobAcquisition: {
          sources: () => listAcquisitionSources(),
          consent: async () => true,
          enqueue: async (input) => {
            captured.push(input as unknown as Record<string, unknown>);
            return { id: "bgt_card_1", status: "queued" } as BackgroundTask;
          },
          status: async () => ({ sources: listAcquisitionSources() }),
        },
      },
    });
    seam.pushTurns(
      { calls: [{ id: "acq_1", name: "run_job_acquisition", args: { source_ids: ["beisen", "feishu"], query: "AI 产品", location: "上海", max_results: 20, hire_type: "intern", include_boss: true } }] },
      { text: "已加入后台采集队列。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "帮我采集岗位", initial_permission_mode: "edit" });
    expect(res.body.input_request?.kind).toBe("approval");
    expect(res.body.input_request.approval[0]).toMatchObject({ tool: "run_job_acquisition", rule: "acquisition" });
    expect(res.body.input_request.approval[0].action_label).toContain("多来源岗位采集");
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "ans_acq",
      decisions: { acq_1: "allow" },
      action_overrides: { acq_1: { edited_args: { query: "AI 产品经理", location: "北京", source_ids: ["beisen", "feishu"], max_results: 15, hire_type: "intern", include_login_sources: false } } },
    });
    expect(answered.status).toBe(200);
    expect(captured[0]).toMatchObject({ source_ids: ["beisen", "feishu"], keywords: ["AI 产品经理"], location: "北京", max_results: 15, hire_type: "intern", include_login_sources: false, include_boss: false });
    expect(answered.body.continuation?.assistant_message).toBe("已加入后台采集队列。");
  });
});

describe("Part 5: media allow_original_edit on the master resume", () => {
  it("cards a main-resume media edit and save_as_copy clones instead of overwriting the original", async () => {
    const seam = openSeam();
    const master = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版", style: { template: "classic" } } }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "media_1", name: "set_resume_media", args: { doc_id: master.id, template: "notion", allow_original_edit: true } }] },
      { text: "已另存一份定制副本。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "给主简历换模板", initial_permission_mode: "edit" });
    expect(res.body.input_request?.kind).toBe("approval");
    expect(res.body.input_request.approval[0]).toMatchObject({ tool: "set_resume_media", rule: "main_resume" });
    expect(res.body.input_request.approval[0].preview_lines.some((line: string) => line.includes("notion"))).toBe(true);
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "ans_media",
      decisions: { media_1: "allow" },
      action_overrides: { media_1: { mode: "save_as_copy" } },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation?.assistant_message).toContain("已另存");
    expect(String((await seam.store.get("doc", master.id))?.body)).toContain("原版");
    expect(((await seam.store.get("doc", master.id))?.style as Record<string, unknown>)?.template).toBe("classic");
    const copy = (await seam.store.all("doc")).find((doc) => doc.kind === "resume" && doc.id !== master.id && doc.source_resume_id === master.id);
    expect(copy).toBeTruthy();
    expect((copy?.style as Record<string, unknown>)?.template).toBe("notion");
  });

  it("cards a save on the master resume and saves a copy without touching the original", async () => {
    const seam = openSeam();
    const master = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版", style: { template: "classic" } } }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "save_master", name: "save", args: { type: "doc", id: master.id, data: { title: "投递版主简历" } } }] },
      { text: "已另存一份定制副本。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "把主简历改成投递版", initial_permission_mode: "edit" });
    expect(res.body.input_request?.kind).toBe("approval");
    expect(res.body.input_request.approval[0]).toMatchObject({ tool: "save", rule: "main_resume" });
    expect(res.body.input_request.approval[0].action_label).toContain("修改主简历");
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "ans_save_copy",
      decisions: { save_master: "allow" },
      action_overrides: { save_master: { mode: "save_as_copy" } },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation?.assistant_message).toBe("已另存一份定制副本。");
    expect((await seam.store.get("doc", master.id))?.title).toBe("主简历");
    const copy = (await seam.store.all("doc")).find((doc) => doc.kind === "resume" && doc.source_resume_id === master.id && doc.origin === "tailored_copy");
    expect(copy).toBeTruthy();
    expect(copy?.title).toBe("投递版主简历");
  });

  it("save_as_copy for a save(doc) keeps a body-only edit instead of reverting to target.resume", async () => {
    const seam = openSeam();
    const master = (await saveRecord(seam.store, {
      type: "doc",
      data: { kind: "resume", title: "主简历", body: "# 张三\n\n## 经历\n\n- 原版要点", style: { template: "classic" } },
    }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "save_master_body", name: "save", args: { type: "doc", id: master.id, data: { body: "# 张三\n\n## 经历\n\n- 新正文要点" } } }] },
      { text: "已另存一份定制副本。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "改写主简历正文", initial_permission_mode: "edit" });
    expect(res.body.input_request?.kind).toBe("approval");
    expect(res.body.input_request.approval[0]).toMatchObject({ tool: "save", rule: "main_resume" });
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "ans_save_copy_body",
      decisions: { save_master_body: "allow" },
      action_overrides: { save_master_body: { mode: "save_as_copy" } },
    });
    expect(answered.status).toBe(200);
    const original = await seam.store.get("doc", master.id);
    expect(String(original?.body)).toContain("原版要点");
    const copy = (await seam.store.all("doc")).find((doc) => doc.kind === "resume" && doc.source_resume_id === master.id && doc.origin === "tailored_copy");
    expect(copy).toBeTruthy();
    expect(String(copy?.body)).toContain("新正文要点");
    expect(String(copy?.body)).not.toContain("原版要点");
    expect(JSON.stringify(copy?.resume ?? {})).toContain("新正文要点");
  });

  it("edits a jobless tailored copy in place without treating it as the locked original master", async () => {
    const seam = openSeam();
    const master = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版", style: { template: "classic" } } }, USER_CTX)).record;
    const copy = (await saveRecord(seam.store, {
      type: "doc",
      data: { kind: "resume", title: "主简历副本", body: "副本原版", style: { template: "classic" }, source_resume_id: master.id, origin: "tailored_copy" },
    }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "media_copy", name: "set_resume_media", args: { doc_id: copy.id, template: "notion", allow_original_edit: true } }] },
      { text: "副本模板已更新。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "给这份副本换模板", initial_permission_mode: "edit" });
    expect(res.body.input_request).toBeNull();
    expect(res.body.continuation?.assistant_message ?? res.body.assistant_message).toBe("副本模板已更新。");
    expect(((await seam.store.get("doc", copy.id))?.style as Record<string, unknown>)?.template).toBe("notion");
    expect(((await seam.store.get("doc", master.id))?.style as Record<string, unknown>)?.template).toBe("classic");
  });

  it("import_media_asset save_as_copy binds a new photo to a new copy and keeps the profile photo", async () => {
    const seam = openSeam({ extraDeps: { files: memoryFileStore() } });
    const master = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版", style: { photo: true, template: "classic" } } }, USER_CTX)).record;
    await saveRecord(seam.store, { type: "profile", data: { photo: "old-photo.png" } }, USER_CTX);
    seam.pushTurns(
      { calls: [{ id: "import_photo_1", name: "import_media_asset", args: { data_base64: TINY_PNG_BASE64, file_name: "new-photo.png", kind: "photo", doc_id: master.id, allow_original_edit: true } }] },
      { text: "已把新证件照放进定制副本。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "换一张证件照", initial_permission_mode: "edit" });
    expect(res.body.input_request?.kind).toBe("approval");
    expect(res.body.input_request.approval[0]).toMatchObject({ tool: "import_media_asset", rule: "main_resume" });
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "ans_import_photo",
      decisions: { import_photo_1: "allow" },
      action_overrides: { import_photo_1: { mode: "save_as_copy" } },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation?.assistant_message).toContain("定制副本");
    expect((await seam.store.first("profile"))?.photo).toBe("old-photo.png");
    expect(((await seam.store.get("doc", master.id))?.style as Record<string, unknown>)?.photoFile).toBeUndefined();
    const copy = (await seam.store.all("doc")).find((doc) => doc.kind === "resume" && doc.source_resume_id === master.id);
    expect(copy).toBeTruthy();
    expect((copy?.style as Record<string, unknown>)?.photoFile).toBe("new-photo.png");
  });

  it("explicit overwrite updates the master resume and does not leave a clone", async () => {
    const seam = openSeam();
    const master = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "林晓 · 主简历", body: "原版", style: { template: "classic" } } }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "media_overwrite", name: "set_resume_media", args: { doc_id: master.id, template: "notion", allow_original_edit: true } }] },
      { text: "已按你的确认覆盖原版主简历。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "直接覆盖主简历模板", initial_permission_mode: "edit" });
    expect(res.body.input_request?.kind).toBe("approval");
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${res.body.run.id}/input-requests/${res.body.input_request.request_id}/answer`, {
      answer_id: "ans_media_overwrite",
      decisions: { media_overwrite: "allow" },
    });
    expect(answered.status).toBe(200);
    expect(((await seam.store.get("doc", master.id))?.style as Record<string, unknown>)?.template).toBe("notion");
    const clones = (await seam.store.all("doc")).filter((doc) => doc.kind === "resume" && doc.source_resume_id === master.id);
    expect(clones).toHaveLength(0);
    expect(answered.body.continuation?.assistant_message).toContain("覆盖原版主简历");
  });
});
