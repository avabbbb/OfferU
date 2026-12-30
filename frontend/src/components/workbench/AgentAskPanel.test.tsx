import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  normalizeInputRequest,
  type AgentInputAnswerBody,
  type AgentPermissionMode,
  type ApprovalCardItem,
} from "@/lib/agentAsk";
import { agentRuntimeApi } from "@/lib/api";
import { AgentAskPanel } from "./AgentAskPanel";

function createApprovalPayload(overrides: Record<string, unknown> = {}) {
  return {
    request_id: "input_app_1",
    run_id: "run_app_1",
    status: "pending",
    kind: "approval",
    question: "这一步需要你确认",
    allow_free_text: true,
    allow_skip: false,
    approval: [
      {
        tool_call_id: "call_del_1",
        tool: "delete",
        args: { type: "job", id: 7, reason: "重复记录" },
        rule: "delete",
        action_label: "删除岗位：字节跳动 · 前端工程师",
        preview_lines: ["岗位：字节跳动 · 前端工程师", "状态：已投递(applied)"],
        record_updated_at: "2026-12-01T00:00:00Z",
        reason: "模型理由：用户要求移除重复岗位",
      },
      {
        tool_call_id: "call_status_2",
        tool: "save",
        args: { type: "job", id: 9, data: { status: "offer" } },
        rule: "job_status",
        action_label: "变更岗位状态：腾讯 · 产品经理",
        preview_lines: ["状态：终面(final_interview) → 录用(offer)"],
        record_updated_at: "2026-12-01T00:01:00Z",
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("agentAsk normalization and permission API contract", () => {
  it("normalizes ask requests with default kind='ask' and approval requests with approval items", () => {
    const askReq = normalizeInputRequest({
      request_id: "input_ask_1",
      run_id: "run_1",
      question: "请选择偏好",
      options: [{ option_id: "a", label: "选项 A", recommended: true }],
    });
    expect(askReq.kind).toBe("ask");
    expect(askReq.approval).toBeUndefined();
    expect(askReq.allow_skip).toBe(true);

    const approvalReq = normalizeInputRequest({
      request_id: "input_app_1",
      run_id: "run_2",
      kind: "approval",
      question: "这一步需要你确认",
      approval: [
        {
          tool_call_id: "call_del_1",
          tool: "delete",
          args: { type: "job", id: 7 },
          rule: "delete",
          action_label: "删除岗位：字节跳动 · 前端工程师",
          preview_lines: ["岗位：字节跳动 · 前端工程师", "状态：已投递(applied)"],
          record_updated_at: "2026-12-01T00:00:00Z",
          reason: "用户要求移除重复岗位",
        },
      ],
    });
    expect(approvalReq.kind).toBe("approval");
    expect(approvalReq.allow_skip).toBe(false);
    expect(approvalReq.allow_free_text).toBe(true);
    expect(approvalReq.approval).toHaveLength(1);
    const item: ApprovalCardItem = approvalReq.approval![0];
    expect(item).toEqual({
      tool_call_id: "call_del_1",
      tool: "delete",
      args: { type: "job", id: 7 },
      rule: "delete",
      action_label: "删除岗位：字节跳动 · 前端工程师",
      preview_lines: ["岗位：字节跳动 · 前端工程师", "状态：已投递(applied)"],
      record_updated_at: "2026-12-01T00:00:00Z",
      reason: "用户要求移除重复岗位",
    });

    const mode: AgentPermissionMode = "edit";
    const answerBody: AgentInputAnswerBody = {
      answer_id: "ans_1",
      selected_option_ids: [],
      free_text: "",
      decisions: { call_del_1: "allow" },
    };
    expect(mode).toBe("edit");
    expect(answerBody.decisions?.call_del_1).toBe("allow");
  });

  it("exposes conversation permission-mode get/set methods on agentRuntimeApi", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ conversation_id: "conv_1", permission_mode: "read_only", persisted: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, conversation_id: "conv_1", permission_mode: "full", persisted: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const got = await agentRuntimeApi.getConversationPermissionMode("conv_1");
      expect(got).toEqual({ conversation_id: "conv_1", permission_mode: "read_only", persisted: true });
      expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/agent/conversations/conv_1/permission-mode");

      const updated = await agentRuntimeApi.setConversationPermissionMode("conv_1", "full");
      expect(updated).toEqual({ ok: true, conversation_id: "conv_1", permission_mode: "full", persisted: true });
      expect(fetchMock.mock.calls[1]?.[0]).toContain("/api/agent/conversations/conv_1/permission-mode");
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        method: "PUT",
        body: JSON.stringify({ permission_mode: "full" }),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("AgentAskPanel approval cards", () => {
  function mockApproval() {
    const payload = createApprovalPayload({
      approval: [
        { tool_call_id: "call_del_1", tool: "delete", args: { type: "job", id: 7 }, rule: "delete", action_label: "删除岗位：字节跳动 · 前端工程师", preview_lines: ["岗位：字节跳动 · 前端工程师"], record_updated_at: "2026-12-01T00:00:00Z" },
        { tool_call_id: "call_status_2", tool: "delete", args: { type: "doc", id: 9 }, rule: "delete", action_label: "删除文档：旧笔记", preview_lines: ["文档：旧笔记"], record_updated_at: "2026-12-01T00:01:00Z" },
      ],
    });
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({ requests: [payload] });
    return vi.spyOn(agentRuntimeApi, "answerInputRequest").mockResolvedValue({
      ok: true,
      request: { request_id: "input_app_1", status: "answered" },
      run: { id: "run_app_1", status: "completed" },
    });
  }

  it("renders the hand-account delete card, checks every item by default, and submits allow/skip decisions", async () => {
    const answerSpy = mockApproval();
    const onAnswered = vi.fn();
    const onPendingChange = vi.fn();
    render(<AgentAskPanel runId="run_app_1" onAnswered={onAnswered} onPendingChange={onPendingChange} />);

    expect(await screen.findByText("删除 2 条记录")).toBeTruthy();
    expect(screen.getByText("删除岗位：字节跳动 · 前端工程师")).toBeTruthy();
    expect(screen.queryByTestId("approval-free-text")).toBeNull();
    const first = screen.getByTestId("approval-toggle-call_del_1") as HTMLInputElement;
    const second = screen.getByTestId("approval-toggle-call_status_2") as HTMLInputElement;
    expect(first.checked).toBe(true);
    expect(second.checked).toBe(true);
    expect((screen.getByTestId("approval-submit") as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(second);
    expect(second.checked).toBe(false);
    fireEvent.click(screen.getByTestId("approval-submit"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));
    expect(answerSpy).toHaveBeenCalledWith("run_app_1", "input_app_1", {
      answer_id: expect.any(String),
      selected_option_ids: [],
      free_text: "",
      decisions: { call_del_1: "allow", call_status_2: "deny" },
    });
    await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(0));
  });

  it("cancel denies every item without touching the bottom composer", async () => {
    const answerSpy = mockApproval();
    render(<AgentAskPanel runId="run_app_1" />);
    await screen.findByText("删除 2 条记录");
    fireEvent.click(screen.getByTestId("approval-cancel"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledWith("run_app_1", "input_app_1", {
      answer_id: expect.any(String),
      selected_option_ids: [],
      free_text: "",
      decisions: { call_del_1: "deny", call_status_2: "deny" },
    }));
  });

  it("keeps the card on failure and reuses the answer id on an identical retry", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({ requests: [createApprovalPayload({ approval: [{ tool_call_id: "call_del_1", tool: "delete", args: { type: "job", id: 7 }, rule: "delete", action_label: "删除岗位：字节跳动 · 前端工程师", preview_lines: [], record_updated_at: "2026-12-01T00:00:00Z" }] })] });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest")
      .mockResolvedValueOnce({ ok: false, errors: ["保存失败"] } as never)
      .mockResolvedValueOnce({ ok: true, request: { request_id: "input_app_1", status: "answered" } } as never);
    render(<AgentAskPanel runId="run_app_1" />);
    await screen.findByText("删除 1 条记录");
    fireEvent.click(screen.getByTestId("approval-submit"));
    await screen.findByRole("alert");
    expect(screen.getByTestId("approval-card")).toBeTruthy();
    fireEvent.click(screen.getByTestId("approval-submit"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(2));
    expect(answerSpy.mock.calls[1]?.[2].answer_id).toBe(answerSpy.mock.calls[0]?.[2].answer_id);
    await waitFor(() => expect(screen.queryByTestId("approval-card")).toBeNull());
  });

  it("renders the main-resume diff card and sends the save_as_copy override", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [createApprovalPayload({ approval: [{ tool_call_id: "call_resume_1", tool: "set_resume_media", args: { doc_id: 8, template: "notion", allow_original_edit: true }, rule: "main_resume", action_label: "修改主简历：主简历（#8）", preview_lines: ["- 旧 style：classic", "+ 新 style：notion"], record_updated_at: "2026-12-01T00:00:00Z" }] })],
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest").mockResolvedValue({ ok: true, request: { request_id: "input_app_1", status: "answered" } } as never);
    render(<AgentAskPanel runId="run_app_1" />);
    expect(await screen.findByText("修改主简历")).toBeTruthy();
    expect(screen.getByText("- 旧 style：classic")).toBeTruthy();
    expect(screen.getByText("+ 新 style：notion")).toBeTruthy();
    fireEvent.click(screen.getByTestId("main-resume-copy"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledWith("run_app_1", "input_app_1", {
      answer_id: expect.any(String),
      selected_option_ids: [],
      free_text: "",
      decisions: { call_resume_1: "allow" },
      action_overrides: { call_resume_1: { mode: "save_as_copy" } },
    }));
  });

  it("renders the main-resume card for a save on the master resume too", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [createApprovalPayload({ approval: [{ tool_call_id: "call_save_1", tool: "save", args: { type: "doc", id: 8, data: { title: "投递版主简历" } }, rule: "main_resume", action_label: "修改主简历：主简历（#8）", preview_lines: ["- 旧 标题：主简历", "+ 新 标题：投递版主简历"], record_updated_at: "2026-12-01T00:00:00Z" }] })],
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest").mockResolvedValue({ ok: true, request: { request_id: "input_app_1", status: "answered" } } as never);
    render(<AgentAskPanel runId="run_app_1" />);
    expect(await screen.findByText("修改主简历")).toBeTruthy();
    expect(screen.queryByTestId("approval-card")).toBeNull();
    fireEvent.click(screen.getByTestId("main-resume-copy"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledWith("run_app_1", "input_app_1", {
      answer_id: expect.any(String),
      selected_option_ids: [],
      free_text: "",
      decisions: { call_save_1: "allow" },
      action_overrides: { call_save_1: { mode: "save_as_copy" } },
    }));
  });

  it("locks the card while the bottom composer is submitting", async () => {
    mockApproval();
    render(<AgentAskPanel runId="run_app_1" busy />);
    await screen.findByText("删除 2 条记录");
    expect((screen.getByTestId("approval-submit") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("approval-cancel") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("approval-toggle-call_del_1") as HTMLInputElement).disabled).toBe(true);
  });

  it("locks the Ask card controls while the bottom composer is submitting", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [{
        request_id: "input_ask_busy",
        run_id: "run_ask_busy",
        status: "pending",
        kind: "ask",
        question: "目标城市倾向哪里？",
        allow_free_text: true,
        allow_skip: true,
        selection_mode: "single",
        options: [
          { option_id: "sh", label: "上海", recommended: true },
          { option_id: "bj", label: "北京" },
        ],
      }],
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest");
    render(<AgentAskPanel runId="run_ask_busy" busy />);
    await screen.findByText("助手需要你确认偏好后继续");
    expect((screen.getByRole("radio", { name: /上海/ }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("textbox", { name: "自由回答：目标城市倾向哪里？" }) as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "跳过：目标城市倾向哪里？" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "提交回答：目标城市倾向哪里？" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "提交回答：目标城市倾向哪里？" }));
    expect(answerSpy).not.toHaveBeenCalled();
  });

  it("preserves existing Ask card behavior with preference header and skip action", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [{
        request_id: "input_ask_1",
        run_id: "run_ask_1",
        status: "pending",
        kind: "ask",
        question: "目标城市倾向哪里？",
        allow_free_text: true,
        allow_skip: true,
        selection_mode: "single",
        options: [
          { option_id: "sh", label: "上海", recommended: true },
          { option_id: "bj", label: "北京" },
        ],
      }],
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest").mockResolvedValue({
      ok: true,
      request: { request_id: "input_ask_1", status: "answered" },
    });
    render(<AgentAskPanel runId="run_ask_1" />);
    expect(await screen.findByText("助手需要你确认偏好后继续")).toBeTruthy();
    expect(screen.getByRole("button", { name: "跳过：目标城市倾向哪里？" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "提交回答：目标城市倾向哪里？" }));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledWith("run_ask_1", "input_ask_1", {
      answer_id: expect.any(String),
      selected_option_ids: ["sh"],
      free_text: "",
    }));
  });
});
