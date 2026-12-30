// Which writes wait for a card, by mode (forward job status needs none in edit; deletes still ask in full),
// and continuations keep the model / effort / step budget the Run started with.

import { buildApprovalPreview, checkApprovalFreshness, classifyHighRisk, isForwardJobStatus, needsApproval, saveRecord, upsertCareerSchedule, type CoreContext, type LlmChoice } from "@offeru/core";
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

describe("career_schedule(delete) is a delete card", () => {
  it("asks in edit and full, previews from the schedule doc, and approves without stale_record", async () => {
    const seam = openSeam();
    for (const mode of ["edit", "full"] as const) {
      const created = await upsertCareerSchedule(seam.store, { instruction: "每天早上 9 点帮我初筛今日最值得投的 2 个岗位" }, USER_CTX);
      const id = created.schedule.id;
      const callId = `del_sched_${mode}`;
      seam.pushTurns(
        { calls: [{ id: callId, name: "career_schedule", args: { action: "delete", id } }] },
        { text: "已删除。" },
      );
      const stringId = await classifyHighRisk(seam.store, "career_schedule", { action: "delete", id: String(id) });
      expect(stringId).toMatchObject({ highRisk: true, rule: "delete" });
      const decimalId = await classifyHighRisk(seam.store, "career_schedule", { action: "delete", id: `${id}.0` });
      expect(decimalId).toMatchObject({ highRisk: true, rule: "delete" });
      const res = await seam.call("POST", "/api/agent/runtime/runs", { message: "删掉这个定时任务", initial_permission_mode: mode });
      expect(res.body.input_request?.kind).toBe("approval");
      expect(res.body.input_request.approval[0]).toMatchObject({ tool: "career_schedule", rule: "delete" });
      const answered = await answer(seam, res.body.run.id, res.body.input_request.request_id, `ans_sched_${mode}`, {
        [res.body.input_request.approval[0].tool_call_id]: "allow",
      });
      expect(answered.status).toBe(200);
      expect(await seam.store.get("doc", id)).toBeNull();
    }
  });
});

describe("The master-resume media guard covers both media tools", () => {
  it("classifies set_resume_media / import_media_asset with allow_original_edit, previews the diff, and checks freshness on the doc", async () => {
    const seam = openSeam();
    const master = (await saveRecord(seam.store, {
      type: "doc",
      data: { kind: "resume", title: "林晓 · 主简历", body: "原版", style: { template: "classic", photoWidth: 24 } },
    }, USER_CTX)).record;

    for (const tool of ["set_resume_media", "import_media_asset"] as const) {
      const args = tool === "set_resume_media"
        ? { doc_id: master.id, template: "notion", allow_original_edit: true }
        : { doc_id: master.id, kind: "photo", file_name: "headshot.png", allow_original_edit: true };
      const classified = await classifyHighRisk(seam.store, tool, args);
      expect(classified).toMatchObject({ highRisk: true, rule: "main_resume" });
      expect(needsApproval("edit", classified)).toBe(true);
      expect(needsApproval("full", classified)).toBe(false);

      const preview = await buildApprovalPreview(seam.store, tool, args);
      expect(preview.action_label).toContain("修改主简历");
      if (tool === "set_resume_media") {
        expect(preview.preview_lines.some((line) => line.startsWith("- 旧 模板：classic"))).toBe(true);
        expect(preview.preview_lines.some((line) => line.startsWith("+ 新 模板：notion"))).toBe(true);
      } else {
        expect(preview.preview_lines.some((line) => line.includes("headshot.png"))).toBe(true);
      }
      expect(preview.record_updated_at).toBe(master.updated_at);

      expect(await checkApprovalFreshness(seam.store, tool, args, master.updated_at)).toMatchObject({ fresh: true });

      const stringClassified = await classifyHighRisk(seam.store, tool, { ...args, doc_id: String(master.id) });
      expect(stringClassified).toMatchObject({ highRisk: true, rule: "main_resume" });
      const decimalClassified = await classifyHighRisk(seam.store, tool, { ...args, doc_id: `${master.id}.0` });
      expect(decimalClassified).toMatchObject({ highRisk: true, rule: "main_resume" });
    }

    const saveWithStringId = await classifyHighRisk(seam.store, "save", {
      type: "doc",
      id: String(master.id),
      data: { body: "新正文" },
    });
    expect(saveWithStringId).toMatchObject({ highRisk: true, rule: "main_resume" });
    const saveWithDecimalId = await classifyHighRisk(seam.store, "save", {
      type: "doc",
      id: `${master.id}.0`,
      data: { body: "新正文" },
    });
    expect(saveWithDecimalId).toMatchObject({ highRisk: true, rule: "main_resume" });
    const copy = (await saveRecord(seam.store, {
      type: "doc",
      data: {
        kind: "resume",
        title: "主简历 · 定制副本",
        body: "副本",
        source_resume_id: master.id,
        origin: "tailored_copy",
      },
    }, USER_CTX)).record;
    expect(await classifyHighRisk(seam.store, "save", { type: "doc", id: copy.id, data: { title: "再改副本" } })).toMatchObject({ highRisk: false });
    expect(await classifyHighRisk(seam.store, "set_resume_media", { doc_id: copy.id, template: "notion", allow_original_edit: true })).toMatchObject({ highRisk: false });
    const deleteWithDecimalId = await classifyHighRisk(seam.store, "delete", { type: "doc", id: `${master.id}.0` });
    expect(deleteWithDecimalId).toMatchObject({ highRisk: true, rule: "delete", target: expect.objectContaining({ id: master.id }) });

    const nullFilled = await buildApprovalPreview(seam.store, "set_resume_media", {
      doc_id: master.id,
      template: "notion",
      photo: null,
      photo_file: null,
      photo_shape: null,
      photo_width: null,
      logo: null,
      school_query: null,
      logo_position: null,
      logo_height: null,
      link_style: null,
      allow_original_edit: true,
    });
    expect(nullFilled.preview_lines.filter((line) => line.startsWith("- 旧 "))).toHaveLength(1);
    expect(nullFilled.preview_lines.some((line) => line.includes("清空"))).toBe(false);

    const noop = await classifyHighRisk(seam.store, "set_resume_media", { doc_id: master.id, allow_original_edit: true });
    expect(noop.highRisk).toBe(false);

    const stringWidth = await classifyHighRisk(seam.store, "set_resume_media", { doc_id: master.id, photo_width: "26", allow_original_edit: true });
    expect(stringWidth).toMatchObject({ highRisk: true, rule: "main_resume" });
    const stringHeight = await classifyHighRisk(seam.store, "set_resume_media", { doc_id: master.id, logo_height: "18", allow_original_edit: true });
    expect(stringHeight).toMatchObject({ highRisk: true, rule: "main_resume" });
    const badNumeric = await classifyHighRisk(seam.store, "set_resume_media", { doc_id: master.id, photo_width: "08", allow_original_edit: true });
    expect(badNumeric.highRisk).toBe(false);

    const widthPreview = await buildApprovalPreview(seam.store, "set_resume_media", {
      doc_id: master.id,
      template: "classic",
      photo_width: "26.0",
      allow_original_edit: true,
    });
    expect(widthPreview.preview_lines.some((line) => line.startsWith("+ 新 证件照宽度（mm）：26"))).toBe(true);
    expect(widthPreview.preview_lines.some((line) => line.includes("模板"))).toBe(false);
    expect(widthPreview.preview_lines.filter((line) => line.startsWith("- 旧 "))).toHaveLength(1);

    const conflictingLogo = await buildApprovalPreview(seam.store, "set_resume_media", {
      doc_id: master.id,
      logo: null,
      school_query: "复旦",
      allow_original_edit: true,
    });
    const logoLines = conflictingLogo.preview_lines.filter((line) => line.includes("校徽"));
    expect(logoLines.some((line) => line.includes("按「复旦」"))).toBe(true);
    expect(logoLines.some((line) => line.includes("移除校徽"))).toBe(false);
  });
});
