// Permission switches take effect inside the running / waiting Run (P0-1), and an approval card
// holds only the writes behind it while same-batch reads still run (P0-2).

import { saveRecord, type CoreContext, type ToolHandler } from "@offeru/core";
import { afterEach, describe, expect, it } from "vitest";

import { createAgentSeam, createGate, type AgentSeam } from "./helpers/agent-seam";

const USER_CTX: CoreContext = { actor: "你", now: "2026-12-01T12:00:00", today: "2026-12-01" };
const NOW = "Tue 2026-12-01 8:00 AM HKT (UTC+08:00)";

const seams: AgentSeam[] = [];
afterEach(() => {
  while (seams.length) seams.pop()?.close();
});

function openSeam(...args: Parameters<typeof createAgentSeam>): AgentSeam {
  const seam = createAgentSeam(...args);
  seams.push(seam);
  return seam;
}

async function newConversation(seam: AgentSeam, id: string): Promise<void> {
  await seam.agentRuns.putConversation({ id, title: id, created_at: NOW, updated_at: NOW, messages: [] });
}

const switchMode = (seam: AgentSeam, convId: string, mode: string) =>
  seam.call("PUT", `/api/agent/conversations/${convId}/permission-mode`, { permission_mode: mode });

const toolReply = (seam: AgentSeam, turn: number, callId: string) =>
  JSON.parse(String(seam.seen[turn].messages.find((m) => m.role === "tool" && m.tool_call_id === callId)?.content));

describe("P0-1 downgrade while a run is executing", () => {
  it("full → read_only mid-run blocks the next write call and tells the model at the next turn", async () => {
    const gate = createGate();
    const seam = openSeam({
      turns: [
        { gate, calls: [{ id: "w1", name: "save", args: { type: "memory", data: { kind: "note", title: "降级后不得写", body: "x" } } }] },
        { text: "已改为只读，没有写入。" },
      ],
    });
    await newConversation(seam, "conv_down");
    const pending = seam.call("POST", "/api/agent/runtime/runs", { message: "记一条笔记", conversation_id: "conv_down", initial_permission_mode: "full" });
    await gate.waitEntered();
    expect((await switchMode(seam, "conv_down", "read_only")).status).toBe(200);
    gate.open();
    const res = await pending;

    expect(res.status).toBe(200);
    expect(res.body.assistant_message).toBe("已改为只读，没有写入。");
    expect(toolReply(seam, 1, "w1")).toMatchObject({ ok: false, error: { code: "read_only" } });
    expect(await seam.store.all("memory")).toHaveLength(0);
    // Next turn: write tools gone from the model's list, and a note says the mode changed.
    expect(seam.seen[1].tools.map((t) => t.name)).not.toContain("save");
    expect(seam.seen[1].messages.some((m) => m.role === "user" && String(m.content).includes("[权限变更]") && String(m.content).includes("只读"))).toBe(true);
    expect(res.body.run.llm_runtime).toMatchObject({ permission_mode: "read_only", sandbox: "read_only" });
    const events = await seam.agentRuns.listEvents(res.body.run.id, 0, 500);
    expect(events.find((e) => e.type === "runtime.permission_changed")?.payload).toMatchObject({ from: "full", to: "read_only" });
  });

  it("edit → read_only mid-run blocks the write before it can raise an approval card", async () => {
    const gate = createGate();
    const seam = openSeam({
      turns: [
        { gate, calls: [{ id: "w1", name: "save", args: { type: "memory", data: { kind: "note", title: "x", body: "x" } } }] },
        { text: "只读，没写。" },
      ],
    });
    await newConversation(seam, "conv_edit_down");
    const pending = seam.call("POST", "/api/agent/runtime/runs", { message: "记一条", conversation_id: "conv_edit_down", initial_permission_mode: "edit" });
    await gate.waitEntered();
    await switchMode(seam, "conv_edit_down", "read_only");
    gate.open();
    const res = await pending;
    expect(res.body.input_request).toBeNull();
    expect(toolReply(seam, 1, "w1")).toMatchObject({ ok: false, error: { code: "read_only" } });
    expect(await seam.store.all("memory")).toHaveLength(0);
  });
});

describe("P0-1 upgrade while a run is executing", () => {
  it("read_only → edit → full in one run: writes start at the next call, and full skips the high-risk card", async () => {
    const gate1 = createGate();
    const gate2 = createGate();
    const seam = openSeam();
    const job = (await saveRecord(seam.store, { type: "job", data: { company: "字节", title: "后端", status: "applied" } }, USER_CTX)).record;
    seam.pushTurns(
      { gate: gate1, calls: [{ id: "w_edit", name: "save", args: { type: "memory", data: { kind: "note", title: "切到可修改后写入", body: "ok" } } }] },
      { gate: gate2, calls: [{ id: "w_full", name: "save", args: { type: "job", id: job.id, data: { status: "interview" } } }] },
      { text: "都做完了。" },
    );
    await newConversation(seam, "conv_up");
    const pending = seam.call("POST", "/api/agent/runtime/runs", { message: "先看看", conversation_id: "conv_up", initial_permission_mode: "read_only" });
    await gate1.waitEntered();
    expect(seam.seen[0].tools.map((t) => t.name)).not.toContain("save");
    await switchMode(seam, "conv_up", "edit");
    gate1.open();
    await gate2.waitEntered();
    // edit is live: the memory write went through, and the model now sees write tools.
    expect((await seam.store.all("memory")).map((m) => m.title)).toEqual(["切到可修改后写入"]);
    expect(seam.seen[1].tools.map((t) => t.name)).toContain("save");
    await switchMode(seam, "conv_up", "full");
    gate2.open();
    const res = await pending;

    expect(res.status).toBe(200);
    expect(res.body.input_request).toBeNull();
    expect(res.body.assistant_message).toBe("都做完了。");
    expect((await seam.store.get("job", job.id))?.status).toBe("interview"); // 终态要用户确认（W1-3），这里用非终态验证 full 直写
    expect(res.body.run.llm_runtime.permission_mode).toBe("full");
  });
});

describe("P0-1 switches while an approval card waits", () => {
  async function waitingCard(seam: AgentSeam, convId: string) {
    // 主简历覆盖是默认模式下仍会弹卡的写入（权限原则 2026-12-04：岗位状态变更不再弹卡）。
    const job = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版" } }, USER_CTX)).record;
    seam.pushTurns({ calls: [{ id: "c_status", name: "save", args: { type: "doc", id: job.id, data: { body: "卡片里的新版" } } }] });
    await newConversation(seam, convId);
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "改状态", conversation_id: convId, initial_permission_mode: "edit" });
    expect(first.body.input_request.kind).toBe("approval");
    return { job, runId: first.body.run.id as string, requestId: first.body.input_request.request_id as string };
  }

  it("edit → read_only: approving the card afterwards does not run the write", async () => {
    const seam = openSeam();
    const { job, runId, requestId } = await waitingCard(seam, "conv_card_down");
    await switchMode(seam, "conv_card_down", "read_only");
    seam.pushTurns({ text: "已切只读，状态没改。" });
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${requestId}/answer`, {
      answer_id: "a1",
      decisions: { c_status: "allow" },
    });
    expect(answered.status).toBe(200);
    expect(String((await seam.store.get("doc", job.id))?.body)).toContain("原版");
    const contText = String(seam.seen[1].messages.at(-1)?.content);
    expect(contText).toContain("read_only");
    expect(answered.body.continuation.run.llm_runtime.permission_mode).toBe("read_only");
    expect(seam.seen[1].tools.map((t) => t.name)).not.toContain("save");
  });

  it("edit → full: the pending card is not executed by the switch; after the user allows it, later non-delete high-risk calls need no card", async () => {
    const seam = openSeam();
    const { job, runId, requestId } = await waitingCard(seam, "conv_card_up");
    const resume = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历二", body: "原版" } }, USER_CTX)).record;
    await switchMode(seam, "conv_card_up", "full");

    // The switch alone runs nothing; the card is still waiting for the user.
    expect(String((await seam.store.get("doc", job.id))?.body)).toContain("原版");
    const stillPending = await seam.call("GET", `/api/agent/runtime/runs/${runId}`);
    expect(stillPending.body.final_result?.input_request?.status ?? "pending").toBe("pending");

    seam.pushTurns(
      { calls: [{ id: "c_resume", name: "save", args: { type: "doc", id: resume.id, data: { body: "新版主简历" } } }] },
      { text: "完全权限下直接覆盖了主简历。" },
    );
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${requestId}/answer`, {
      answer_id: "a2",
      decisions: { c_status: "allow" },
    });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation.input_request).toBeNull();
    expect(String((await seam.store.get("doc", job.id))?.body)).toContain("卡片里的新版");
    expect(answered.body.continuation.assistant_message).toBe("完全权限下直接覆盖了主简历。");
    expect(String((await seam.store.get("doc", resume.id))?.body)).toContain("新版主简历");
  });
});

describe("P0-2 an approval card holds only the writes behind it", () => {
  it("runs same-batch reads while the card waits, holds later writes in order, says which is which, and never re-runs the reads", async () => {
    let fileReads = 0;
    const readFile: ToolHandler = async () => {
      fileReads += 1;
      return { ok: true, text: "附件内容" };
    };
    const seam = openSeam({ companionHandlers: { read_file: readFile } });
    const job = (await saveRecord(seam.store, { type: "job", data: { company: "美团", title: "后端", status: "applied" } }, USER_CTX)).record;
    const resume = (await saveRecord(seam.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "原版" } }, USER_CTX)).record;
    seam.pushTurns({
      calls: [
        { id: "c_high", name: "save", args: { type: "doc", id: resume.id, data: { body: "新版" } } },
        { id: "c_get", name: "get", args: { type: "job", id: job.id } },
        { id: "c_write", name: "save", args: { type: "memory", data: { kind: "note", title: "排在后面的写入", body: "x" } } },
        { id: "c_file", name: "read_file", args: { path: "notes.txt" } },
      ],
    });
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "改状态并看看资料", initial_permission_mode: "edit" });
    const card = first.body.input_request;
    expect(card.approval.map((i: { tool_call_id: string }) => i.tool_call_id)).toEqual(["c_high"]);
    expect(card.approval_batch.map((i: { tool_call_id: string; high_risk: boolean }) => [i.tool_call_id, i.high_risk])).toEqual([
      ["c_high", true],
      ["c_write", false],
    ]);
    expect(fileReads).toBe(1);
    expect(await seam.store.all("memory")).toHaveLength(0);
    expect(String((await seam.store.get("doc", resume.id))?.body)).toContain("原版");

    const entries = await seam.agentRuns.listConversationEntries(first.body.conversation_id);
    const tools = Object.fromEntries(entries
      .filter((e) => e.kind === "message" && (e.data as { role: string }).role === "tool")
      .map((e) => [(e.data as { tool_call_id: string }).tool_call_id, JSON.parse((e.data as { content: string }).content)]));
    expect(tools.c_high).toMatchObject({ pending_approval: true, status: "awaiting_approval" });
    expect(tools.c_write).toMatchObject({ pending_approval: true, status: "held_for_order" });
    expect(tools.c_high.batch).toContain("c_high（save）");
    expect(tools.c_high.batch).toMatch(/已执行[^；]*c_get（get）[^；]*c_file（read_file）/);
    expect(tools.c_high.batch).toMatch(/一起挂起：c_write（save）/);
    expect(tools.c_get.pending_approval).toBeUndefined();
    expect(JSON.stringify(tools.c_get)).toContain("美团");
    expect(tools.c_file.pending_approval).toBeUndefined();

    seam.pushTurns({ text: "状态已改，笔记已记。" });
    const answered = await seam.call("POST", `/api/agent/runtime/runs/${first.body.run.id}/input-requests/${card.request_id}/answer`, {
      answer_id: "a1",
      decisions: { c_high: "allow" },
    });
    expect(answered.status).toBe(200);
    expect(String((await seam.store.get("doc", resume.id))?.body)).toContain("新版");
    expect((await seam.store.all("memory")).map((m) => m.title)).toEqual(["排在后面的写入"]);
    const payload = JSON.parse(String(seam.seen[1].messages.at(-1)?.content).split("\n").find((line) => line.startsWith("{"))!);
    expect(payload.batch_results.map((r: { tool_call_id: string; status: string }) => [r.tool_call_id, r.status])).toEqual([
      ["c_high", "executed"],
      ["c_write", "executed"],
    ]);
    // The reads ran once, before the card; approving the card did not run them again.
    expect(fileReads).toBe(1);
  });
});
