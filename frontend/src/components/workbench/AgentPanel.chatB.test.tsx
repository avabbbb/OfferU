import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SWRConfig } from "swr";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock("@/lib/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/core")>(),
  useTool: vi.fn(() => ({ data: { items: [] }, mutate: vi.fn() })),
  write: vi.fn(),
}));

import {
  agentActionsApi,
  agentRuntimeApi,
  agentSupportApi,
  type AgentRunRecord,
  type AgentRunResponse,
} from "@/lib/api";
import { configApi } from "@/lib/configApi";
import { AgentPanel } from "./AgentPanel";

function makeRunRecord(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run_stream_1",
    task_id: "task_stream_1",
    conversation_id: "conv_stream_1",
    goal: "流式测试",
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
    assistant_message: "完成",
    conversation_id: "conv_stream_1",
    conversation_title: "流式对话",
    run: makeRunRecord({ conversation_id: rest.conversation_id ?? "conv_stream_1", ...runOverrides }),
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
  vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockResolvedValue({ requests: [] });
  vi.spyOn(agentRuntimeApi, "events").mockResolvedValue({
    run_id: "run_stream_1",
    events: [],
    last_sequence: 0,
  });
  vi.spyOn(agentRuntimeApi, "getConversationPermissionMode").mockResolvedValue({
    conversation_id: "conv_stream_1",
    permission_mode: "edit",
    persisted: true,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});


const CONV = {
  id: "conv_run_1",
  title: "批量评估",
  created_at: "Tue 2026-12-01 8:00 AM HKT (UTC+08:00)",
  updated_at: "Tue 2026-12-01 8:00 AM HKT (UTC+08:00)",
  message_count: 1,
  last_message: "帮我评估收藏的岗位",
};

function mockOneConversation(messages = [{ role: "user" as const, content: "帮我评估收藏的岗位" }]) {
  vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({ conversations: [CONV] } as never);
  vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({ ...CONV, messages } as never);
}

async function openConversation(title = "批量评估") {
  fireEvent.click(await screen.findByTitle("历史对话"));
  fireEvent.click(await screen.findByText(title));
}

/** 工具完成事件：和后端 tool.completed 同形。 */
function toolDone(callId: string, tool: string, args: unknown, result: unknown) {
  return [
    ["tool.started", { payload: { tool_call_id: callId, tool_name: tool, args } }],
    ["tool.completed", { payload: { tool_call_id: callId, tool_name: tool, result } }],
  ] as const;
}

describe("方案 B ① 切回运行中的对话时接上实时流", () => {
  it("最近一个 Run 还在跑：回放历史后按 last_sequence 跟流，实时文字进来；跑完落成一条回答", async () => {
    mockOneConversation();
    vi.spyOn(agentRuntimeApi, "runs").mockImplementation(async (params) => ({
      runs: params?.conversation_id ? [makeRunRecord({ id: "run_live", conversation_id: "conv_run_1", status: "executing" })] : [],
    }));
    vi.spyOn(agentRuntimeApi, "events").mockResolvedValue({
      run_id: "run_live",
      events: [
        { event_id: "e1", run_id: "run_live", sequence: 1, type: "run.created", timestamp: "", payload: {} },
        { event_id: "e2", run_id: "run_live", sequence: 2, type: "assistant.delta", timestamp: "", payload: { delta: "已评估 3 个，", delta_index: 0 } },
      ],
      last_sequence: 2,
    });
    let finish!: (value: AgentRunResponse) => void;
    const followSpy = vi.spyOn(agentRuntimeApi as any, "follow").mockImplementation(async (...args: any[]) => {
      const onEvent = args[2] as (event: string, data: any) => void;
      onEvent("assistant.delta", { run_id: "run_live", sequence: 3, payload: { delta: "还剩 2 个", delta_index: 1 } });
      return await new Promise<AgentRunResponse>((resolve) => { finish = resolve; });
    });

    renderPanel();
    await openConversation();
    await waitFor(() => expect(followSpy).toHaveBeenCalledTimes(1));
    expect(followSpy.mock.calls[0][0]).toBe("run_live");
    expect(followSpy.mock.calls[0][1]).toBe(2);
    await waitFor(() => expect(screen.getByTestId("agent-inflight-turn").textContent).toContain("已评估 3 个，还剩 2 个"));

    await act(async () => {
      finish(makeRunResponse({ assistant_message: "8 个岗位都评估完了", conversation_id: "conv_run_1", runOverrides: { id: "run_live", conversation_id: "conv_run_1" } }));
    });
    expect(await screen.findByText("8 个岗位都评估完了")).toBeTruthy();
    expect(screen.queryByTestId("agent-inflight-turn")).toBeNull();
  });

  it("切走时断开跟流（abort），之后到的事件不写进新界面；Run 已结束时不跟流", async () => {
    mockOneConversation();
    vi.spyOn(agentRuntimeApi, "runs").mockImplementation(async (params) => ({
      runs: params?.conversation_id ? [makeRunRecord({ id: "run_live", conversation_id: "conv_run_1", status: "executing" })] : [],
    }));
    vi.spyOn(agentRuntimeApi, "events").mockResolvedValue({ run_id: "run_live", events: [], last_sequence: 4 });
    let followSignal: AbortSignal | undefined;
    let lateEvent!: () => void;
    vi.spyOn(agentRuntimeApi as any, "follow").mockImplementation(async (...args: any[]) => {
      const onEvent = args[2] as (event: string, data: any) => void;
      followSignal = args[3] as AbortSignal;
      lateEvent = () => onEvent("assistant.delta", { run_id: "run_live", sequence: 9, payload: { delta: "不该出现", delta_index: 0 } });
      return await new Promise<AgentRunResponse>((_resolve, reject) => {
        followSignal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true });
      });
    });

    renderPanel();
    await openConversation();
    await waitFor(() => expect(followSignal).toBeDefined());
    expect(screen.getByTestId("agent-inflight-turn")).toBeTruthy();

    fireEvent.click(await screen.findByTitle("历史对话"));
    fireEvent.click(await screen.findByRole("button", { name: /新建/ }));
    expect(followSignal?.aborted).toBe(true);
    act(() => lateEvent());
    expect(screen.queryByText("不该出现")).toBeNull();
    expect(screen.queryByTestId("agent-inflight-turn")).toBeNull();
  });
});

describe("方案 B ② 删除对话先确认，运行中的先停再删", () => {
  it("确认后才删；对话有 Run 在跑时先 abortConversation 再 delete", async () => {
    mockOneConversation();
    vi.spyOn(agentRuntimeApi, "runs").mockImplementation(async (params) => ({
      runs: params?.conversation_id || !params ? [makeRunRecord({ id: "run_live", conversation_id: "conv_run_1", status: "executing" })] : [],
    }));
    const order: string[] = [];
    const abortSpy = vi.spyOn(agentRuntimeApi, "abortConversation").mockImplementation(async (id) => { order.push("abort:" + id); return { ok: true, aborted: true }; });
    const deleteSpy = vi.spyOn(agentSupportApi, "deleteConversation").mockImplementation(async (id) => { order.push("delete:" + id); return { ok: true }; });

    renderPanel();
    fireEvent.click(await screen.findByTitle("历史对话"));
    await screen.findByText("批量评估");
    fireEvent.click(screen.getByLabelText("删除历史对话"));
    expect(deleteSpy).not.toHaveBeenCalled();
    const confirm = await screen.findByTestId("agent-history-confirm-delete");
    await waitFor(() => expect(confirm.textContent).toContain("正在运行，会先停止再删除"));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    expect(abortSpy).toHaveBeenCalledWith("conv_run_1");
    expect(order).toEqual(["abort:conv_run_1", "delete:conv_run_1"]);
  });
});

describe("方案 B ③ 出错后的重试按副作用分流", () => {
  it("本轮没有写入 / 外发 → 「重试」原样重发", async () => {
    const startSpy = vi.spyOn(agentRuntimeApi, "start")
      .mockImplementationOnce(async (_data, onEvent) => {
        for (const [event, data] of toolDone("c1", "search", { query: "前端" }, { items: [] })) onEvent?.(event, data);
        throw new Error("模型服务暂时不可用");
      })
      .mockResolvedValueOnce(makeRunResponse({ assistant_message: "重试成功了" }));
    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "查一下前端岗位" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.queryByRole("button", { name: "从断点继续" })).toBeNull();
    fireEvent.click(retry);
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
    expect(startSpy.mock.calls[1][0]).toMatchObject({ message: "查一下前端岗位" });
    expect(await screen.findByText("重试成功了")).toBeTruthy();
    expect(screen.getAllByText("查一下前端岗位")).toHaveLength(1);
  });

  it("本轮已写入 → 不给整轮重试，改为「查看改动 / 先撤销再重试 / 从断点继续」；从断点继续走 /resume", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementationOnce(async (_data, onEvent) => {
      onEvent?.("run.created", { run_id: "run_fail_w", payload: {} });
      for (const [event, data] of toolDone("c1", "save", { type: "job", id: 7, data: { status: "ready" } }, { record: { id: 7, type: "job", company: "字节", title: "前端" }, change_id: 11, existed: true })) onEvent?.(event, data);
      throw new Error("模型服务暂时不可用");
    });
    const resumeSpy = vi.spyOn(agentRuntimeApi, "resume").mockResolvedValue(makeRunResponse({ assistant_message: "从断点接着做完了", runOverrides: { id: "run_fail_w" } }));
    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "把字节前端改成待投" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const alert = await screen.findByTestId("agent-retry-guarded");
    expect(alert.textContent).toContain("这一轮已改了 1 处");
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.getByRole("button", { name: "查看改动" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "先撤销再重试" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "从断点继续" }));
    await waitFor(() => expect(resumeSpy).toHaveBeenCalledWith("run_fail_w"));
    expect(await screen.findByText("从断点接着做完了")).toBeTruthy();
  });
});

describe("方案 B ④ 改动回执 + 撤销，替换摆设的待确认提示条", () => {
  it("不再出现「打开待确认」；每轮末尾列出写入，撤销先预览再确认", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementationOnce(async (_data, onEvent) => {
      for (const [event, data] of toolDone("c1", "save", { type: "job", id: 7, data: { status: "ready", notes: "x" } }, { record: { id: 7, type: "job", company: "字节", title: "前端" }, change_id: 11, existed: true })) onEvent?.(event, data);
      return makeRunResponse({ assistant_message: "改好了", runOverrides: { final_result: { pending_action_count: 2 } } });
    });
    const previewSpy = vi.spyOn(agentActionsApi, "undoPreview").mockResolvedValue({ changed_after: false, message: "" });
    const undoSpy = vi.spyOn(agentActionsApi, "undo").mockResolvedValue({ ok: true, action: {} as never });
    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "把字节前端改成待投" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("改好了");
    expect(screen.queryByText(/打开待确认/)).toBeNull();
    expect(screen.queryByText(/等你确认/)).toBeNull();
    const receipt = screen.getByTestId("agent-turn-receipt");
    expect(receipt.textContent).toContain("本轮改了 1 处：岗位 1");
    fireEvent.click(within(receipt).getByRole("button", { name: "查看" }));
    expect(receipt.textContent).toContain("岗位「字节 · 前端」");
    expect(receipt.textContent).toContain("改 2 个字段");
    fireEvent.click(within(receipt).getByRole("button", { name: "撤销" }));
    await waitFor(() => expect(previewSpy).toHaveBeenCalledWith("chg_11"));
    expect(undoSpy).not.toHaveBeenCalled();
    fireEvent.click(await within(receipt).findByRole("button", { name: "确认撤销" }));
    await waitFor(() => expect(undoSpy).toHaveBeenCalledWith("chg_11"));
    expect(await within(receipt).findByText("已撤销")).toBeTruthy();
  });
});

describe("工具事件截断与失败收尾", () => {
  it("截断的完成事件仍能关掉工具行，Run 失败后残留的 running 状态被结算", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementationOnce(async (_data, onEvent) => {
      onEvent?.("tool.started", { payload: { tool_call_id: "c_list", operation: "list", description: "列出一类记录（长文本截断，全文用 get）。" } });
      // 旧版后端把超长完成事件压成了 {preview, truncated}，丢了 tool_call_id。
      onEvent?.("tool.completed", { payload: { preview: '{"tool_call_id":"c_list","operation":"list","description":"列出一类记录",', truncated: true } });
      onEvent?.("tool.started", { payload: { tool_call_id: "c_status", operation: "job_acquisition_status", description: "查采集状态" } });
      throw new Error("模型服务暂时不可用");
    });
    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "找岗位" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await screen.findByTestId("agent-tool-error-plain");
    await waitFor(() => expect(screen.getByTestId("agent-handoff-stream").getAttribute("data-running")).toBeNull());
    expect(screen.queryByText(/·\s*\d+s/, { selector: ".agent-step-time" })).toBeNull();
  });
});

describe("方案 B 顺手：最终回复输出中按 Enter 改为排队", () => {
  it("正文在出字、没有工具在跑时，Enter 不插话而是进排队托盘", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementationOnce(async (_data, onEvent, signal) => {
      onEvent?.("run.created", { run_id: "run_stream_q", payload: {} });
      onEvent?.("assistant.delta", { run_id: "run_stream_q", payload: { delta: "正在写最终回答", delta_index: 0 } });
      return await new Promise<AgentRunResponse>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true });
      });
    });
    const steerSpy = vi.spyOn(agentRuntimeApi, "steer").mockResolvedValue({ ok: true, disposition: "steered" });
    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "第一句" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("agent-inflight-turn").textContent).toContain("正在写最终回答"));
    expect(input.placeholder).toContain("回复输出中：Enter 排队");
    fireEvent.change(input, { target: { value: "顺便再看看腾讯" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("agent-queue-tray").textContent).toContain("顺便再看看腾讯");
  });
});
