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
  it("renders approval header, previews, unchosen radios without batch/skip controls, and requires every item decided", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [createApprovalPayload()],
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest").mockResolvedValue({
      ok: true,
      request: { request_id: "input_app_1", status: "answered" },
      run: { id: "run_app_1", status: "completed" },
    });
    const onAnswered = vi.fn();
    const onPendingChange = vi.fn();

    render(<AgentAskPanel runId="run_app_1" onAnswered={onAnswered} onPendingChange={onPendingChange} />);

    expect(await screen.findByText("这一步需要你确认")).toBeTruthy();
    expect(screen.queryByText("助手需要你确认偏好后继续")).toBeNull();
    expect(screen.getByText("删除岗位：字节跳动 · 前端工程师")).toBeTruthy();
    expect(screen.getByText("状态：已投递(applied)")).toBeTruthy();
    expect(screen.getByText("模型理由：用户要求移除重复岗位")).toBeTruthy();
    expect(screen.getByText("变更岗位状态：腾讯 · 产品经理")).toBeTruthy();
    expect(screen.getByText("状态：终面(final_interview) → 录用(offer)")).toBeTruthy();

    // No batch allow / similar allow / skip controls
    expect(screen.queryByText(/全部允许|同类允许|跳过/)).toBeNull();

    const allow1 = screen.getByTestId("approval-allow-call_del_1");
    const deny1 = screen.getByTestId("approval-deny-call_del_1");
    const allow2 = screen.getByTestId("approval-allow-call_status_2");
    const deny2 = screen.getByTestId("approval-deny-call_status_2");

    // Default: none selected
    for (const btn of [allow1, deny1, allow2, deny2]) {
      expect(btn.getAttribute("aria-checked")).toBe("false");
      expect(btn.getAttribute("aria-pressed")).toBe("false");
    }

    const submitBtn = screen.getByTestId("approval-submit") as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Only 1st item selected -> still disabled
    fireEvent.click(allow1);
    expect(allow1.getAttribute("aria-checked")).toBe("true");
    expect(allow1.getAttribute("aria-pressed")).toBe("true");
    expect(deny1.getAttribute("aria-checked")).toBe("false");
    expect(submitBtn.disabled).toBe(true);

    // Deny 2nd item -> enabled, even with one denied
    fireEvent.click(deny2);
    expect(deny2.getAttribute("aria-checked")).toBe("true");
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));
    expect(answerSpy).toHaveBeenCalledWith("run_app_1", "input_app_1", {
      answer_id: expect.any(String),
      selected_option_ids: [],
      free_text: "",
      decisions: {
        call_del_1: "allow",
        call_status_2: "deny",
      },
    });
    await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(0));
  });

  it("auto-focuses the free-text box and submits only free_text on Enter (ignoring Shift+Enter and IME composition)", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [createApprovalPayload()],
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest").mockResolvedValue({
      ok: true,
      request: { request_id: "input_app_1", status: "answered" },
    });

    render(<AgentAskPanel runId="run_app_1" />);

    const textarea = await screen.findByTestId("approval-free-text");
    expect(document.activeElement).toBe(textarea);

    // Even if user clicked a decision earlier, typing free_text and pressing Enter submits only free_text
    fireEvent.click(screen.getByTestId("approval-allow-call_del_1"));
    fireEvent.change(textarea, { target: { value: "  先改成归档不要删除  " } });

    // Shift+Enter does not submit
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(answerSpy).not.toHaveBeenCalled();

    // IME composing Enter does not submit
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    expect(answerSpy).not.toHaveBeenCalled();

    // Plain Enter submits free_text without decisions
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));
    const submittedBody = answerSpy.mock.calls[0]?.[2];
    expect(submittedBody).toEqual({
      answer_id: expect.any(String),
      selected_option_ids: [],
      free_text: "先改成归档不要删除",
    });
    expect("decisions" in (submittedBody ?? {})).toBe(false);
    await waitFor(() => expect(screen.queryByTestId("approval-free-text")).toBeNull());
  });

  it("does not optimistically remove card while submitting, keeps selections on failure, reuses answer_id on identical retry and changes answer_id on edit", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [createApprovalPayload()],
    });
    let resolveFirst!: (val: any) => void;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest")
      .mockReturnValueOnce(firstPromise as Promise<any>)
      .mockResolvedValueOnce({ ok: false, errors: ["记录版本已变化"] })
      .mockResolvedValueOnce({ ok: true, request: { request_id: "input_app_1", status: "answered" } });

    const onAnswered = vi.fn();
    const onPendingChange = vi.fn();

    render(<AgentAskPanel runId="run_app_1" onAnswered={onAnswered} onPendingChange={onPendingChange} />);

    fireEvent.click(await screen.findByTestId("approval-allow-call_del_1"));
    fireEvent.click(screen.getByTestId("approval-allow-call_status_2"));
    fireEvent.click(screen.getByTestId("approval-submit"));

    // Still in DOM while pending
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByText("这一步需要你确认")).toBeTruthy();
    expect(onAnswered).not.toHaveBeenCalled();
    expect(onPendingChange).not.toHaveBeenCalledWith(0);

    // Resolve first attempt with failure response -> keep card & selections, show alert
    await act(async () => {
      resolveFirst({ ok: false, errors: ["保存失败，请重试"] });
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保存失败，请重试");
    expect(screen.getByTestId("approval-allow-call_del_1").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("approval-allow-call_status_2").getAttribute("aria-checked")).toBe("true");
    expect(onAnswered).not.toHaveBeenCalled();

    const firstAnswerId = answerSpy.mock.calls[0]?.[2].answer_id;

    // Retry identical selection -> reuses same answer_id
    fireEvent.click(screen.getByTestId("approval-submit"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(2));
    const retryAnswerId = answerSpy.mock.calls[1]?.[2].answer_id;
    expect(retryAnswerId).toBe(firstAnswerId);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("记录版本已变化"));

    // Modify decision after failure -> generates a new answer_id
    fireEvent.click(screen.getByTestId("approval-deny-call_status_2"));
    fireEvent.click(screen.getByTestId("approval-submit"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(3));
    const editedAnswerId = answerSpy.mock.calls[2]?.[2].answer_id;
    expect(editedAnswerId).not.toBe(firstAnswerId);

    await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(0));
  });

  it("does not notify the parent after unmount while an approval submit is still in flight", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [createApprovalPayload()],
    });
    let resolveAnswer!: (value: any) => void;
    const pending = new Promise((resolve) => {
      resolveAnswer = resolve;
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest")
      .mockReturnValue(pending as Promise<any>);
    const onAnswered = vi.fn();

    const view = render(<AgentAskPanel runId="run_app_1" onAnswered={onAnswered} />);
    const textarea = await screen.findByTestId("approval-free-text");
    fireEvent.change(textarea, { target: { value: "先不要删" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));

    // 用户切走对话，卡片组件卸载；迟到的 answer 响应不能回调父级、不能覆盖当前对话。
    view.unmount();
    await act(async () => {
      resolveAnswer({
        ok: true,
        request: { request_id: "input_app_1", status: "answered" },
        run: { id: "run_app_1", conversation_id: "conv_a" },
        continuation: { ok: true, assistant_message: "旧对话续跑完成" },
      });
    });

    expect(onAnswered).not.toHaveBeenCalled();
  });

  it("preserves existing Ask card behavior with preference header and skip action", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [
        {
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
        },
      ],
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

  it("keeps approval free-text submission enabled even when allow_free_text is false on payload", async () => {
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [createApprovalPayload({ allow_free_text: false })],
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest").mockResolvedValue({
      ok: true,
      request: { request_id: "input_app_1", status: "answered" },
    });

    render(<AgentAskPanel runId="run_app_1" />);
    const textarea = await screen.findByTestId("approval-free-text");
    const submitBtn = screen.getByTestId("approval-submit") as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: "改成只更新备注" } });
    expect(submitBtn.disabled).toBe(false);

    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(answerSpy).toHaveBeenCalledWith("run_app_1", "input_app_1", {
      answer_id: expect.any(String),
      selected_option_ids: [],
      free_text: "改成只更新备注",
    }));
  });
});
