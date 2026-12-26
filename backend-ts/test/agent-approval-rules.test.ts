// Which writes wait for a card, by mode (forward job status needs none in edit; deletes still ask in full),
// and continuations keep the model / effort / step budget the Run started with.

import { isForwardJobStatus, saveRecord, type CoreContext, type LlmChoice } from "@offeru/core";
import { afterEach, describe, expect, it } from "vitest";

import { createAgentSeam, createScriptedLlm, type AgentSeam } from "./helpers/agent-seam";

const USER_CTX: CoreContext = { actor: "你", now: "2026-12-03T12:00:00", today: "2026-12-03" };
const NOW = "Thu 2026-12-03 8:00 AM HKT (UTC+08:00)";

const seams: AgentSeam[] = [];
afterEach(() => {
  while (seams.length) seams.pop()?.close();
});

function openSeam(...args: Parameters<typeof createAgentSeam>): AgentSeam {
  const seam = createAgentSeam(...args);
  seams.push(seam);
  return seam;
}

const answer = (seam: AgentSeam, runId: string, requestId: string, answerId: string, decisions: Record<string, string>) =>
  seam.call("POST", `/api/agent/runtime/runs/${runId}/input-requests/${requestId}/answer`, { answer_id: answerId, decisions });

describe("job status in edit: every status move runs directly and stays undoable", () => {
  it("forward-only rule matches inbox sync's direction", () => {
    expect(isForwardJobStatus("saved", "applied")).toBe(true);
    expect(isForwardJobStatus("applied", "interview")).toBe(true);
    expect(isForwardJobStatus("interview", "offer")).toBe(true);
    expect(isForwardJobStatus(undefined, "applied")).toBe(true);
    expect(isForwardJobStatus("interview", "applied")).toBe(false);
    expect(isForwardJobStatus("applied", "rejected")).toBe(false);
    expect(isForwardJobStatus("applied", "closed")).toBe(false);
    expect(isForwardJobStatus("rejected", "interview")).toBe(false);
    expect(isForwardJobStatus("offer", "offer")).toBe(false);
  });

  it("no status move raises a card (权限原则 2026-12-04); regressions and frozen jobs stay a user-only edit", async () => {
    const seam = openSeam();
    const job = (await saveRecord(seam.store, { type: "job", data: { company: "字节", title: "后端", status: "applied" } }, USER_CTX)).record;
    seam.pushTurns(
      { calls: [{ id: "fwd1", name: "save", args: { type: "job", id: job.id, data: { status: "interview" } } }] },
      { calls: [{ id: "fwd2", name: "save", args: { type: "job", id: job.id, data: { status: "offer" } } }] },
      { text: "状态已往前推。" },
    );
    const forward = await seam.call("POST", "/api/agent/runtime/runs", { message: "收到面试和 offer 邮件", initial_permission_mode: "edit" });
    expect(forward.status).toBe(200);
    expect(forward.body.input_request).toBeNull();
    expect(forward.body.assistant_message).toBe("状态已往前推。");
    // W1-3（2026-12-14）：终态（offer / rejected / closed）不弹卡，但也不直接写：岗位上挂待确认项，用户点头才生效。
    const afterForward = await seam.store.get("job", job.id);
    expect(afterForward?.status).toBe("interview");
    expect(afterForward?.pending_confirmation).toMatchObject({ to: "offer", from: "interview" });
    await saveRecord(seam.store, { type: "job", id: job.id, data: { status: "offer" } }, USER_CTX);

    const other = (await saveRecord(seam.store, { type: "job", data: { company: "阿里", title: "Java", status: "interview" } }, USER_CTX)).record;
    seam.pushTurns({
      calls: [
        { id: "back", name: "save", args: { type: "job", id: other.id, data: { status: "applied" } } },
        { id: "rej", name: "save", args: { type: "job", id: job.id, data: { status: "rejected" } } },
        { id: "close", name: "save", args: { type: "job", id: other.id, data: { status: "closed" } } },
      ],
    });
    seam.pushTurns({ text: "状态已整理。" });
    const moved = await seam.call("POST", "/api/agent/runtime/runs", { message: "整理状态", initial_permission_mode: "edit" });
    expect(moved.body.input_request).toBeNull();
    // interview → applied is refused by statusMoveError (回退只有用户能做), → closed only waits for the user (W1-3);
    // offer is frozen for the agent, so → rejected is refused rather than carded.
    const closed = await seam.store.get("job", other.id);
    expect(closed?.status).toBe("interview");
    expect(closed?.pending_confirmation).toMatchObject({ to: "closed" });
    expect((await seam.store.get("job", job.id))?.status).toBe("offer");
  });
});

describe("deletes still ask in full", () => {
  it("full runs other high-risk writes directly but a delete waits for the card", async () => {
    const seam = openSeam();
    const job = (await saveRecord(seam.store, { type: "job", data: { company: "腾讯", title: "后端", status: "interview" } }, USER_CTX)).record;
    const doc = (await saveRecord(seam.store, { type: "doc", data: { kind: "note", title: "旧笔记", body: "x" } }, USER_CTX)).record;
    seam.pushTurns(
      {
        calls: [
          { id: "f_rej", name: "save", args: { type: "job", id: job.id, data: { status: "rejected" } } },
          { id: "f_del", name: "delete", args: { type: "doc", id: doc.id } },
        ],
      },
      { text: "删了。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "标成未通过并删笔记", initial_permission_mode: "full" });
    // W1-3：未通过不直接写，挂待确认项（不弹审批卡）。
    expect((await seam.store.get("job", job.id))?.pending_confirmation).toMatchObject({ to: "rejected" });
    expect(res.body.input_request.approval.map((i: { tool_call_id: string }) => i.tool_call_id)).toEqual(["f_del"]);
    expect(await seam.store.get("doc", doc.id)).not.toBeNull();
    const allowed = await answer(seam, res.body.run.id, res.body.input_request.request_id, "a_full", { f_del: "allow" });
    expect(allowed.body.continuation.assistant_message).toBe("删了。");
    expect(await seam.store.get("doc", doc.id)).toBeNull();
  });

  it("switching to full while a delete card waits, then sending a message: the re-issued delete asks again", async () => {
    const seam = openSeam();
    const doc = (await saveRecord(seam.store, { type: "doc", data: { kind: "note", title: "要删的草稿", body: "x" } }, USER_CTX)).record;
    await seam.agentRuns.putConversation({ id: "conv_del", title: "conv_del", created_at: NOW, updated_at: NOW, messages: [] });
    seam.pushTurns({ calls: [{ id: "d1", name: "delete", args: { type: "doc", id: doc.id } }] });
    const first = await seam.call("POST", "/api/agent/runtime/runs", { message: "删掉草稿", conversation_id: "conv_del", initial_permission_mode: "edit" });
    expect(first.body.input_request.approval[0].tool_call_id).toBe("d1");

    await seam.call("PUT", "/api/agent/conversations/conv_del/permission-mode", { permission_mode: "full" });
    seam.pushTurns({ calls: [{ id: "d2", name: "delete", args: { type: "doc", id: doc.id } }] });
    const direct = await seam.call("POST", "/api/agent/runtime/runs", { message: "已经切完全权限了，直接删吧", conversation_id: "conv_del" });
    expect(direct.status).toBe(200);
    expect(direct.body.run.id).toBe(first.body.run.id);
    expect(direct.body.run.llm_runtime.permission_mode).toBe("full");
    expect(direct.body.input_request).toMatchObject({ kind: "approval", approval: [expect.objectContaining({ tool_call_id: "d2", rule: "delete" })] });
    expect(await seam.store.get("doc", doc.id)).not.toBeNull();

    seam.pushTurns({ text: "确认后删了。" });
    const allowed = await answer(seam, first.body.run.id, direct.body.input_request.request_id, "a_d2", { d2: "allow" });
    expect(allowed.body.continuation.assistant_message).toBe("确认后删了。");
    expect(await seam.store.get("doc", doc.id)).toBeNull();
  });
});

describe("approval_mode=ask requires confirmation for any mutating tool and persists across resume", () => {
  it("asks before a low-risk save, persists approval_mode on llm_runtime, and executes after allow", async () => {
    const seam = openSeam();
    seam.pushTurns(
      { calls: [{ id: "ask_save", name: "save", args: { type: "job", data: { company: "确认公司", title: "后端实习生" } } }] },
      { text: "已保存。" },
    );
    const res = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "帮我新建岗位",
      initial_permission_mode: "edit",
      approval_mode: "ask",
    });
    expect(res.status).toBe(200);
    expect(res.body.input_request).toMatchObject({ kind: "approval" });
    expect(res.body.input_request.approval.map((item: { tool_call_id: string }) => item.tool_call_id)).toEqual(["ask_save"]);
    expect(res.body.run.llm_runtime).toMatchObject({ approval_mode: "ask", run_options: { approval_mode: "ask" } });
    expect(await seam.store.all("job")).toHaveLength(0);

    const answered = await answer(seam, res.body.run.id, res.body.input_request.request_id, "a_ask", { ask_save: "allow" });
    expect(answered.status).toBe(200);
    expect(answered.body.continuation.assistant_message).toBe("已保存。");
    expect(await seam.store.all("job")).toHaveLength(1);
    expect(answered.body.continuation.run.llm_runtime).toMatchObject({ approval_mode: "ask", run_options: { approval_mode: "ask" } });
  });
});

describe("continuations keep the Run's model, effort and step budget", () => {
  it("answering a card and /resume both reuse model / reasoning_effort / max_steps", async () => {
    const scripted = createScriptedLlm();
    const choices: Array<LlmChoice | undefined> = [];
    const seam = openSeam({ llm: (choice?: LlmChoice) => { choices.push(choice); return scripted; } });
    const mem = (await saveRecord(seam.store, { type: "memory", data: { kind: "note", title: "旧", body: "x" } }, USER_CTX)).record;
    scripted.pushTurns(
      { calls: [{ id: "del", name: "delete", args: { type: "memory", id: mem.id } }] },
      { text: "已删。" },
    );
    const first = await seam.call("POST", "/api/agent/runtime/runs", {
      message: "删掉旧记忆",
      initial_permission_mode: "edit",
      model: "m-pro",
      reasoning_effort: "high",
      max_steps: 5,
    });
    expect(first.body.input_request.kind).toBe("approval");
    expect(first.body.run.llm_runtime.max_steps).toBe(5);
    const runId = first.body.run.id as string;

    const answered = await answer(seam, runId, first.body.input_request.request_id, "a_keep", { del: "allow" });
    expect(answered.body.continuation.assistant_message).toBe("已删。");
    expect(choices.at(-1)).toMatchObject({ model: "m-pro" });
    expect(scripted.seen[1].reasoningEffort).toBe("high");
    expect(answered.body.continuation.run.llm_runtime.max_steps).toBe(5);

    const run = (await seam.agentRuns.getRun(runId))!;
    await seam.agentRuns.putRun({ ...run, status: "interrupted" });
    scripted.pushTurns({ text: "恢复完成。" });
    const resumed = await seam.call("POST", `/api/agent/runtime/runs/${runId}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.assistant_message).toBe("恢复完成。");
    expect(choices.at(-1)).toMatchObject({ model: "m-pro" });
    expect(scripted.seen[2].reasoningEffort).toBe("high");
    expect(resumed.body.run.llm_runtime.max_steps).toBe(5);
  });
});
