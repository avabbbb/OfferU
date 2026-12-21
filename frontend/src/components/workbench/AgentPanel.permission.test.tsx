import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SWRConfig } from "swr";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock("@/lib/core", () => ({
  useTool: vi.fn(() => ({ data: { items: [] }, mutate: vi.fn() })),
  write: vi.fn(),
  MEMORY_KIND: {
    experience: "实习 / 工作",
    project: "项目",
    education: "教育",
    skill: "技能",
    award: "奖项 / 证书",
    preference: "偏好",
    note: "其他",
  },
  MEMORY_MODE: { experience: ["全职", "实习", "兼职"], education: ["全日制", "非全日制"] },
}));

import {
  agentRuntimeApi,
  agentSupportApi,
  type AgentRunRecord,
  type AgentRunResponse,
} from "@/lib/api";
import { configApi } from "@/lib/configApi";
import { composeToAgent } from "@/lib/agentCompose";
import { AgentPanel } from "./AgentPanel";

function makeRunRecord(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run_1",
    task_id: "task_1",
    conversation_id: "conv_1",
    goal: "测试任务",
    mode: "core",
    skill_id: "offeru",
    skill_version: "core",
    skill_snapshot: {},
    status: "completed",
    steps: [],
    llm_runtime: {},
    final_result: {},
    failure_reason: "",
    event_sequence: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeRunResponse(overrides: Partial<AgentRunResponse> & { runOverrides?: Partial<AgentRunRecord> } = {}): AgentRunResponse {
  const { runOverrides, ...rest } = overrides;
  return {
    ok: true,
    assistant_message: "",
    conversation_id: "conv_1",
    conversation_title: "新对话",
    run: makeRunRecord({ conversation_id: rest.conversation_id ?? "conv_1", ...runOverrides }),
    active_skill: {
      id: "offeru",
      name: "OfferU",
      group: "core",
      status: "native",
      description: "OfferU Agent",
      featured: true,
      order: 0,
      missing_capabilities: [],
    },
    errors: [],
    ...rest,
  };
}

function renderPanel() {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MemoryRouter>
        <AgentPanel />
      </MemoryRouter>
    </SWRConfig>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
  Element.prototype.scrollTo = vi.fn();

  vi.spyOn(configApi, "get").mockResolvedValue({
    agent_default_permission_mode: "edit",
  });
  vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
    conversations: [],
  } as never);
  vi.spyOn(agentSupportApi, "proactive").mockResolvedValue({
    actions: [],
    insights: [],
  } as never);
  vi.spyOn(agentRuntimeApi, "models").mockResolvedValue({
    services: [
      {
        config_id: "ds",
        service_name: "DeepSeek",
        provider_id: "deepseek",
        active: true,
        default_model: "deepseek-chat",
        models: [{ id: "deepseek-chat", name: "DeepSeek Chat", efforts: [] }],
      },
    ],
  });
  vi.spyOn(agentRuntimeApi, "runs").mockResolvedValue({ runs: [] });
  vi.spyOn(agentRuntimeApi, "events").mockResolvedValue({
    run_id: "run_1",
    events: [],
    last_sequence: 0,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AgentPanel approval flow", () => {
  it("keeps the normal bottom composer available while an approval card is pending and restores focus after answering", async () => {
    let pendingRequests: unknown[] = [
      {
        request_id: "input_app_panel_1",
        run_id: "run_panel_1",
        status: "pending",
        kind: "approval",
        question: "这一步需要你确认",
        allow_free_text: true,
        allow_skip: false,
        approval: [
          {
            tool_call_id: "call_panel_1",
            tool: "delete",
            args: { type: "memory", id: 3 },
            rule: "delete",
            action_label: "删除记忆：项目经验",
            preview_lines: ["标题：项目经验"],
            record_updated_at: "2026-12-01T00:00:00Z",
          },
        ],
      },
    ];

    vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      onEvent?.("run.created", { run_id: "run_panel_1", payload: { status: "planning" } });
      onEvent?.("input.required", { run_id: "run_panel_1", payload: {} });
      return makeRunResponse({
        conversation_id: "conv_panel_1",
        conversation_title: "测试确认卡对话",
        runOverrides: { id: "run_panel_1", goal: "帮我删掉旧记忆" },
      });
    });
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockImplementation(async () => ({
      requests: pendingRequests,
    }));
    vi.spyOn(agentRuntimeApi, "answerInputRequest").mockImplementation(async () => {
      pendingRequests = [];
      return {
        ok: true,
        request: { request_id: "input_app_panel_1", status: "answered" },
        run: { id: "run_panel_1", status: "completed" },
        continuation: { ok: true, assistant_message: "已删除该记忆。" },
      };
    });
    vi.spyOn(agentRuntimeApi, "run").mockResolvedValue({
      run: makeRunRecord({ id: "run_panel_1", conversation_id: "conv_panel_1", goal: "帮我删掉旧记忆" }),
    });
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_panel_1",
      title: "测试确认卡对话",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      messages: [
        { role: "user", content: "帮我删掉旧记忆" },
        { role: "assistant", content: "已删除该记忆。" },
      ],
    });

    renderPanel();

    const composerInput = await screen.findByLabelText("问 OfferU");
    fireEvent.change(composerInput, { target: { value: "帮我删掉旧记忆" } });
    fireEvent.keyDown(composerInput, { key: "Enter" });

    // 确认卡出现在滚动流末尾，底部输入框常驻，卡内不再有自由文本
    expect(await screen.findByText("删除 1 条记录")).toBeTruthy();
    expect(screen.getByText("删除记忆：项目经验")).toBeTruthy();
    expect(screen.getByTestId("agent-composer")).toBeTruthy();
    expect(screen.queryByTestId("approval-free-text")).toBeNull();

    // 默认勾选即允许；提交后卡片消失
    fireEvent.click(screen.getByTestId("approval-submit"));

    await waitFor(() => expect(screen.queryByTestId("approval-card")).toBeNull());
    expect(await screen.findByTestId("agent-composer")).toBeTruthy();
    expect(await screen.findByText("已删除该记忆。")).toBeTruthy();
  });

  it("queues page-composed messages while an approval submission is in flight instead of starting a second run", async () => {
    let answerResolve!: (value: unknown) => void;
    const startSpy = vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      onEvent?.("run.created", { run_id: "run_lock_1", payload: { status: "planning" } });
      onEvent?.("input.required", { run_id: "run_lock_1", payload: {} });
      return makeRunResponse({
        conversation_id: "conv_lock_1",
        conversation_title: "互斥锁测试",
        runOverrides: { id: "run_lock_1", goal: "等确认" },
      });
    });
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({
      requests: [{
        request_id: "input_lock_1",
        run_id: "run_lock_1",
        status: "pending",
        kind: "approval",
        question: "这一步需要你确认",
        allow_free_text: true,
        allow_skip: false,
        approval: [{
          tool_call_id: "call_lock_1",
          tool: "delete",
          args: { type: "memory", id: 3 },
          rule: "delete",
          action_label: "删除记忆：互斥锁",
          preview_lines: ["标题：互斥锁"],
          record_updated_at: "2026-12-01T00:00:00Z",
        }],
      }],
    } as never);
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest").mockImplementation(
      () => new Promise((resolve) => { answerResolve = resolve; }) as never,
    );

    renderPanel();
    const composerInput = await screen.findByLabelText("问 OfferU");
    fireEvent.change(composerInput, { target: { value: "等确认" } });
    fireEvent.keyDown(composerInput, { key: "Enter" });
    await screen.findByText("删除 1 条记录");
    fireEvent.click(screen.getByTestId("approval-submit"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByTestId("approval-submit") as HTMLButtonElement).disabled).toBe(true));

    composeToAgent({ message: "从简历页发来的意图" });
    await waitFor(() => expect((screen.getByLabelText("问 OfferU") as HTMLTextAreaElement).readOnly).toBe(true));
    expect(startSpy).toHaveBeenCalledTimes(1);

    answerResolve({ ok: true, request: { request_id: "input_lock_1", status: "answered" }, run: { id: "run_lock_1", status: "completed" } });
  });

  it("syncs card free_text user message + continuation reply without duplicates and falls back to continuation.assistant_message", async () => {
    let pendingRequests: unknown[] = [
      {
        request_id: "input_app_ft_1",
        run_id: "run_ft_1",
        status: "pending",
        kind: "approval",
        question: "这一步需要你确认",
        allow_free_text: true,
        allow_skip: false,
        approval: [
          {
            tool_call_id: "call_ft_1",
            tool: "delete",
            args: { type: "memory", id: 4 },
            rule: "delete",
            action_label: "删除记忆：草稿",
            preview_lines: ["标题：草稿"],
          },
        ],
      },
    ];

    let started = 0;
    let releaseRedirect!: (value: ReturnType<typeof makeRunResponse>) => void;
    vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      started += 1;
      if (started === 1) {
        onEvent?.("run.created", { run_id: "run_ft_1", payload: { status: "planning" } });
        onEvent?.("input.required", { run_id: "run_ft_1", payload: {} });
        return makeRunResponse({
          conversation_id: "conv_ft_1",
          conversation_title: "其他指示测试",
          runOverrides: { id: "run_ft_1", goal: "清理草稿" },
        });
      }
      pendingRequests = [];
      return await new Promise<ReturnType<typeof makeRunResponse>>((resolve) => { releaseRedirect = resolve; });
    });
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockImplementation(async () => ({
      requests: pendingRequests,
    }));
    vi.spyOn(agentRuntimeApi, "answerInputRequest").mockImplementation(async () => {
      pendingRequests = [];
      return {
        ok: true,
        request: { request_id: "input_app_ft_1", status: "answered" },
        run: { id: "run_ft_1", status: "completed" },
        continuation: { ok: true, assistant_message: "收到，已保留并置顶。" },
      };
    });
    vi.spyOn(agentRuntimeApi, "run").mockResolvedValue({
      run: makeRunRecord({ id: "run_ft_1", conversation_id: "conv_ft_1", goal: "清理草稿" }),
    });
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_ft_1",
      title: "其他指示测试",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      messages: [
        { role: "user", content: "清理草稿" },
        { role: "user", content: "先别删，改成置顶" },
        { role: "assistant", content: "收到，已保留并置顶。" },
      ],
    });

    renderPanel();
    const composerInput = await screen.findByLabelText("问 OfferU");
    fireEvent.change(composerInput, { target: { value: "清理草稿" } });
    fireEvent.keyDown(composerInput, { key: "Enter" });

    expect(await screen.findByText("删除 1 条记录")).toBeTruthy();
    fireEvent.change(composerInput, { target: { value: "先别删，改成置顶" } });
    fireEvent.keyDown(composerInput, { key: "Enter" });
    await waitFor(() => expect(started).toBe(2));
    expect((screen.getByTestId("approval-submit") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("approval-cancel") as HTMLButtonElement).disabled).toBe(true);
    releaseRedirect(makeRunResponse({
      assistant_message: "收到，已保留并置顶。",
      conversation_id: "conv_ft_1",
      conversation_title: "其他指示测试",
      runOverrides: { id: "run_ft_1", goal: "清理草稿" },
    }));

    await waitFor(() => expect(screen.queryByTestId("approval-card")).toBeNull());
    expect(await screen.findByText("先别删，改成置顶")).toBeTruthy();
    const replies = await screen.findAllByText("收到，已保留并置顶。");
    expect(replies).toHaveLength(1);
  });

  it("renders continuation.assistant_message as fallback when conversation refresh fails", async () => {
    let pendingRequests: unknown[] = [
      {
        request_id: "input_app_fb_1",
        run_id: "run_fb_1",
        status: "pending",
        kind: "approval",
        question: "这一步需要你确认",
        allow_free_text: true,
        allow_skip: false,
        approval: [
          {
            tool_call_id: "call_fb_1",
            tool: "delete",
            args: { type: "memory", id: 5 },
            rule: "delete",
            action_label: "删除记忆：备用",
            preview_lines: ["标题：备用"],
          },
        ],
      },
    ];

    vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      onEvent?.("run.created", { run_id: "run_fb_1", payload: { status: "planning" } });
      onEvent?.("input.required", { run_id: "run_fb_1", payload: {} });
      return makeRunResponse({
        conversation_id: "conv_fb_1",
        conversation_title: "兜底回复测试",
        runOverrides: { id: "run_fb_1", goal: "删除备用" },
      });
    });
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockImplementation(async () => ({
      requests: pendingRequests,
    }));
    vi.spyOn(agentRuntimeApi, "answerInputRequest").mockImplementation(async () => {
      pendingRequests = [];
      return {
        ok: true,
        request: { request_id: "input_app_fb_1", status: "answered" },
        run: { id: "run_fb_1", status: "completed" },
        continuation: { ok: true, assistant_message: "兜底续跑回复已显示。" },
      };
    });
    vi.spyOn(agentRuntimeApi, "run").mockResolvedValue({
      run: makeRunRecord({ id: "run_fb_1", conversation_id: "conv_fb_1", goal: "删除备用" }),
    });
    vi.spyOn(agentSupportApi, "conversation").mockRejectedValue(new Error("network timeout"));

    renderPanel();
    const composerInput = await screen.findByLabelText("问 OfferU");
    fireEvent.change(composerInput, { target: { value: "删除备用" } });
    fireEvent.keyDown(composerInput, { key: "Enter" });

    await screen.findByText("删除 1 条记录");
    fireEvent.click(screen.getByTestId("approval-submit"));

    await waitFor(() => expect(screen.queryByTestId("approval-card")).toBeNull());
    expect(await screen.findByText("兜底续跑回复已显示。")).toBeTruthy();
  });
});

describe("AgentPanel permission mode sync and slash commands", () => {
  it("loads global default permission_mode for new conversations and passes initial_permission_mode + sandbox on start", async () => {
    vi.spyOn(configApi, "get").mockResolvedValue({
      agent_default_permission_mode: "read_only",
    });
    const startSpy = vi.spyOn(agentRuntimeApi, "start").mockResolvedValue(
      makeRunResponse({
        assistant_message: "好的，已按只读查询。",
        conversation_id: "conv_ro_1",
        conversation_title: "只读测试",
        runOverrides: { id: "run_ro_1", goal: "查岗位" },
      }),
    );

    renderPanel();

    await waitFor(() => {
      expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("read_only");
    });

    const input = screen.getByLabelText("问 OfferU");
    fireEvent.change(input, { target: { value: "帮我查一下最近岗位" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));
    expect(startSpy.mock.calls[0]?.[0]).toMatchObject({
      initial_permission_mode: "read_only",
      sandbox: "read_only",
    });
  });

  it("syncs conversation permission_mode on loadConversation (race-safe), restores global default on new conversation, and persists switch with mid-run notice", async () => {
    vi.spyOn(configApi, "get").mockResolvedValue({
      agent_default_permission_mode: "edit",
    });
    vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
      conversations: [
        { id: "conv_a", title: "对话 A", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T01:00:00Z", message_count: 1, last_message: "hi" },
        { id: "conv_b", title: "对话 B", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T02:00:00Z", message_count: 1, last_message: "hello" },
      ],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockImplementation(async (id) => ({
      id,
      title: id === "conv_a" ? "对话 A" : "对话 B",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T01:00:00Z",
      messages: [{ role: "user", content: "hi" }],
    }));

    let resolveConvA!: (v: any) => void;
    const convAPermPromise = new Promise((resolve) => { resolveConvA = resolve; });
    vi.spyOn(agentRuntimeApi, "getConversationPermissionMode").mockImplementation((id) => {
      if (id === "conv_a") return convAPermPromise as Promise<any>;
      return Promise.resolve({ conversation_id: id, permission_mode: "read_only", persisted: true });
    });

    const setPermSpy = vi.spyOn(agentRuntimeApi, "setConversationPermissionMode").mockResolvedValue({
      ok: true,
      conversation_id: "conv_b",
      permission_mode: "edit",
      persisted: true,
    });

    let resolveRun!: (v: AgentRunResponse) => void;
    vi.spyOn(agentRuntimeApi, "start").mockImplementation(
      () => new Promise<AgentRunResponse>((resolve) => { resolveRun = resolve; }),
    );

    renderPanel();
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("edit"));

    // 打开历史列表并先切 conv_a（慢），再立即打开历史列表切 conv_b（快）
    fireEvent.click(screen.getByTitle("历史对话"));
    fireEvent.click(await screen.findByText("对话 A"));
    fireEvent.click(screen.getByTitle("历史对话"));
    fireEvent.click(await screen.findByText("对话 B"));

    await waitFor(() => {
      expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("read_only");
    });

    // 迟到的 conv_a 响应（full）不能覆盖已经切过去的 conv_b（read_only）
    resolveConvA({ conversation_id: "conv_a", permission_mode: "full", persisted: true });
    await Promise.resolve();
    expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("read_only");

    // 已有对话运行时切档：调 PUT 落盘，提示当前运行从下一次工具调用起按新权限执行
    const input = screen.getByLabelText("问 OfferU");
    fireEvent.change(input, { target: { value: "运行中消息" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("agent-inflight-turn")).toBeTruthy());

    // 通过斜杠 /edit 切档
    fireEvent.change(input, { target: { value: "/edit" } });
    fireEvent.keyUp(input);
    const editSlash = await screen.findByText("权限 · 可修改");
    fireEvent.click(editSlash);

    await waitFor(() => expect(setPermSpy).toHaveBeenCalledWith("conv_b", "edit"));
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("edit"));
    expect(screen.getByText(/从下一次工具调用起按新权限执行/)).toBeTruthy();

    resolveRun(
      makeRunResponse({
        assistant_message: "完成",
        conversation_id: "conv_b",
        conversation_title: "对话 B",
        runOverrides: { id: "run_b", goal: "" },
      }),
    );

    // 切回新对话时恢复全局默认
    setPermSpy.mockResolvedValueOnce({ ok: true, conversation_id: "conv_b", permission_mode: "read_only", persisted: true });
    fireEvent.change(input, { target: { value: "/readonly" } });
    fireEvent.keyUp(input);
    fireEvent.click(await screen.findByText("权限 · 只读"));
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("read_only"));

    fireEvent.change(input, { target: { value: "/new" } });
    fireEvent.keyUp(input);
    fireEvent.click(await screen.findByText("新对话"));
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("edit"));
  });

  it("removes /ask /auto /write slash commands and requires strong warning dialog on /full", async () => {
    vi.spyOn(configApi, "get").mockResolvedValue({
      agent_default_permission_mode: "edit",
    });

    renderPanel();
    const input = await screen.findByLabelText("问 OfferU");

    // /ask /auto /write 不应作为权限斜杠命令出现
    fireEvent.change(input, { target: { value: "/ask" } });
    fireEvent.keyUp(input);
    expect(screen.queryByText("模式 · 询问")).toBeNull();
    fireEvent.change(input, { target: { value: "/auto" } });
    fireEvent.keyUp(input);
    expect(screen.queryByText("模式 · 自动")).toBeNull();
    fireEvent.change(input, { target: { value: "/write" } });
    fireEvent.keyUp(input);
    expect(screen.queryByText("沙箱 · 可写")).toBeNull();

    // /full 必须触发强警告确认弹窗，不可直接切过去
    fireEvent.change(input, { target: { value: "/full" } });
    fireEvent.keyUp(input);
    const fullSlash = await screen.findByText("权限 · 完全权限");
    fireEvent.click(fullSlash);

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("edit");

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("edit");

    fireEvent.change(input, { target: { value: "/full" } });
    fireEvent.keyUp(input);
    fireEvent.click(await screen.findByText("权限 · 完全权限"));
    fireEvent.click(await screen.findByRole("button", { name: "继续，开启完全权限" }));
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("full"));
  });

  it("does not flash global full mode while loading an existing conversation permission_mode", async () => {
    vi.spyOn(configApi, "get").mockResolvedValue({
      agent_default_permission_mode: "full",
    });
    vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
      conversations: [
        { id: "conv_safe", title: "安全对话", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T01:00:00Z", message_count: 1, last_message: "hi" },
      ],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_safe",
      title: "安全对话",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T01:00:00Z",
      messages: [{ role: "user", content: "hi" }],
    });

    let resolvePerm!: (v: any) => void;
    vi.spyOn(agentRuntimeApi, "getConversationPermissionMode").mockImplementation(
      () => new Promise((resolve) => { resolvePerm = resolve; }),
    );

    renderPanel();
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("full"));

    fireEvent.click(screen.getByTitle("历史对话"));
    fireEvent.click(await screen.findByText("安全对话"));

    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("edit"));

    resolvePerm({ conversation_id: "conv_safe", permission_mode: "read_only", persisted: true });
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("read_only"));
  });
});
