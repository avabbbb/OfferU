import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

vi.mock("./confirm-cards/InlineConfirmCards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./confirm-cards/InlineConfirmCards")>()),
  InlineConfirmCards: ({ cards }: { cards: Array<{ kind: string }> }) => <>{cards.map((card, index) => <i key={index} data-card-kind={card.kind} />)}</>,
}));

import {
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

describe("AgentPanel A+ streaming input convergence", () => {
  it("Ctrl+Enter aborts by conversationId and waits for slot release before starting the new turn", async () => {
    vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
      conversations: [
        {
          id: "conv_stream_1",
          title: "流式对话",
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          message_count: 2,
          last_message: "好的",
        },
      ],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_stream_1",
      title: "流式对话",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      messages: [
        { role: "user", content: "先查岗位" },
        { role: "assistant", content: "好的" },
      ],
    });

    const events: string[] = [];
    let releaseFirstRun!: (value: AgentRunResponse) => void;
    let firstAbortSignal: AbortSignal | undefined;
    let releaseAbort!: () => void;

    const startSpy = vi.spyOn(agentRuntimeApi, "start")
      .mockImplementationOnce(async (data, onEvent, signal) => {
        events.push(`start:${data.message}`);
        firstAbortSignal = signal;
        onEvent?.("run.created", { run_id: "run_first_1", payload: { status: "running" } });
        return await new Promise<AgentRunResponse>((resolve, reject) => {
          releaseFirstRun = resolve;
          signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      })
      .mockImplementationOnce(async (data) => {
        events.push(`start:${data.message}`);
        return makeRunResponse({
          assistant_message: "立即打断后的新回复",
          conversation_id: "conv_stream_1",
          runOverrides: { id: "run_second_2", goal: data.message },
        });
      });

    const abortConvSpy = vi.spyOn(agentRuntimeApi, "abortConversation").mockImplementation(async (convId) => {
      events.push(`abortConv:${convId}`);
      await new Promise<void>((resolve) => {
        releaseAbort = resolve;
      });
      return { ok: true, aborted: true };
    });
    const steerSpy = vi.spyOn(agentRuntimeApi, "steer").mockResolvedValue({ ok: true, disposition: "steered" });

    renderPanel();
    fireEvent.click(await screen.findByTitle("历史对话"));
    fireEvent.click(await screen.findByText("流式对话"));
    await screen.findByText("好的");

    const input = screen.getByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "第一轮慢请求" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    // working 状态下的 placeholder 包含三种发送手势提示
    expect(input.placeholder).toContain("Enter 插话 · Tab 排队 · Ctrl+Enter 立即打断重发");

    fireEvent.change(input, { target: { value: "立即切换新指示" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(abortConvSpy).toHaveBeenCalledWith("conv_stream_1"));
    expect(firstAbortSignal?.aborted).toBe(true);
    expect(steerSpy).not.toHaveBeenCalled();
    // abortConversation 尚未返回前，不得抢先调用第二次 start
    expect(startSpy).toHaveBeenCalledTimes(1);

    releaseAbort();
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
    expect(events).toEqual([
      "start:第一轮慢请求",
      "abortConv:conv_stream_1",
      "start:立即切换新指示",
    ]);
    expect(await screen.findByText("立即打断后的新回复")).toBeTruthy();
    void releaseFirstRun;
  });

  it("Ctrl+Enter falls back to abort(activeRunId) without conversationId and restores draft + shows alert if abort fails", async () => {
    let firstAborted = false;
    const startSpy = vi.spyOn(agentRuntimeApi, "start").mockImplementationOnce(async (_data, onEvent, signal) => {
      onEvent?.("run.created", { run_id: "run_new_no_conv", payload: { status: "running" } });
      return await new Promise<AgentRunResponse>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          firstAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
    });

    const abortRunSpy = vi.spyOn(agentRuntimeApi, "abort").mockRejectedValueOnce(new Error("网络打断超时"));
    const abortConvSpy = vi.spyOn(agentRuntimeApi, "abortConversation");

    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "新对话第一句" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    fireEvent.change(input, { target: { value: "保留我的草稿" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(abortRunSpy).toHaveBeenCalledWith("run_new_no_conv"));
    expect(abortConvSpy).not.toHaveBeenCalled();
    expect(firstAborted).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("网络打断超时");
    expect((screen.getByLabelText("问 OfferU") as HTMLTextAreaElement).value).toBe("保留我的草稿");
  });

  it("Ctrl+Enter reuses the aborted run's conversation id on a brand-new conversation", async () => {
    vi.mocked(configApi.get).mockResolvedValue({
      agent_default_permission_mode: "full",
    });
    let firstAborted = false;
    const startSpy = vi.spyOn(agentRuntimeApi, "start")
      .mockImplementationOnce(async (_data, onEvent, signal) => {
        onEvent?.("run.created", { run_id: "run_first_new", payload: { status: "running" } });
        return await new Promise<AgentRunResponse>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            firstAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      })
      .mockImplementationOnce(async (data) => {
        return makeRunResponse({
          assistant_message: "沿用原会话继续成功",
          conversation_id: "conv_first_new",
          runOverrides: { id: "run_second_new", conversation_id: "conv_first_new", goal: data.message },
        });
      })
      .mockImplementationOnce(async (data) => {
        expect(data.conversation_id).toBe("conv_first_new");
        expect(data.message).toBe("排队一条");
        return makeRunResponse({
          assistant_message: "排队消息也已发出",
          conversation_id: "conv_first_new",
          runOverrides: { id: "run_third_new", conversation_id: "conv_first_new", goal: data.message },
        });
      });

    const abortRunSpy = vi.spyOn(agentRuntimeApi, "abort").mockResolvedValue({
      ok: true,
      aborted: true,
      run: makeRunRecord({ id: "run_first_new", conversation_id: "conv_first_new", status: "cancelled" }),
    } as never);
    const abortConvSpy = vi.spyOn(agentRuntimeApi, "abortConversation");

    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    await waitFor(() => expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("full"));
    fireEvent.change(input, { target: { value: "新对话第一句" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));
    expect(startSpy.mock.calls[0][0]).toMatchObject({ initial_permission_mode: "full" });
    await waitFor(() => expect((screen.getByLabelText("问 OfferU") as HTMLTextAreaElement).placeholder).toContain("Ctrl+Enter"));

    // 首轮还没拿到 conversation_id 时排一条；打断续发后它应跟到同一个服务端会话并自动发。
    fireEvent.change(input, { target: { value: "排队一条" } });
    fireEvent.keyDown(input, { key: "Tab" });

    fireEvent.change(input, { target: { value: "立即改主意" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(abortRunSpy).toHaveBeenCalledWith("run_first_new"));
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(3));
    expect(abortConvSpy).not.toHaveBeenCalled();
    expect(firstAborted).toBe(true);
    expect(startSpy.mock.calls[1][0]).toMatchObject({ conversation_id: "conv_first_new" });
    expect(startSpy.mock.calls[2][0]).toMatchObject({ conversation_id: "conv_first_new", message: "排队一条" });
    expect(screen.getByTestId("agent-mode-trigger").getAttribute("data-permission-mode")).toBe("full");
    expect(startSpy.mock.calls[1][0]).toMatchObject({ initial_permission_mode: "full" });
    expect(await screen.findByText("沿用原会话继续成功")).toBeTruthy();
    expect(await screen.findByText("排队消息也已发出")).toBeTruthy();
  });

  it("clears lastSendRef, removes optimistic user bubble, preserves draft on 409, and retries immediately within 800ms", async () => {
    const startSpy = vi.spyOn(agentRuntimeApi, "start")
      .mockRejectedValueOnce(Object.assign(new Error("这个对话还有一轮在运行：请稍候"), { status: 409 }))
      .mockResolvedValueOnce(
        makeRunResponse({
          assistant_message: "快速重试成功",
          conversation_id: "conv_retry_1",
          runOverrides: { id: "run_retry_ok", goal: "重试这一句" },
        }),
      );

    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "重试这一句" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // 409 失败后：显示 alert，原草稿留在输入框，且不留下重复的乐观用户气泡
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("还有一轮在运行");
    await waitFor(() => expect((screen.getByLabelText("问 OfferU") as HTMLTextAreaElement).value).toBe("重试这一句"));
    expect(document.querySelectorAll("[data-message-row] .agent-msg-user")).toHaveLength(0);

    // 800ms 内立刻重新按 Enter 发送同一个内容，不被 lastSendRef 防重吞掉
    fireEvent.keyDown(screen.getByLabelText("问 OfferU"), { key: "Enter" });

    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("快速重试成功")).toBeTruthy();
    const userBubbles = [...document.querySelectorAll("[data-message-row] .agent-msg-user")];
    expect(userBubbles.map((el) => el.textContent)).toEqual(["重试这一句"]);
  });

  it("returns queued item to the front and pauses auto-drain when queue auto-drain hits 409", async () => {
    let releaseFirst!: (value: AgentRunResponse) => void;
    const startSpy = vi.spyOn(agentRuntimeApi, "start")
      .mockImplementationOnce(
        () => new Promise<AgentRunResponse>((resolve) => {
          releaseFirst = resolve;
        }),
      )
      .mockRejectedValueOnce(new Error("API Error: 409"));

    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "第一轮" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    // Tab 排队两条消息
    fireEvent.change(input, { target: { value: "队列第一条" } });
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.change(input, { target: { value: "队列第二条" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(await screen.findByTestId("agent-queue-tray")).toBeTruthy();

    // 第一轮结束，自动发第一条，遇 409 退回队首并暂停
    releaseFirst(
      makeRunResponse({
        assistant_message: "第一轮完成",
        conversation_id: "conv_q_1",
      }),
    );

    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("409");

    // 两条消息均按原顺序留在队列中，且显示暂停提示，不继续循环重发，且不留下乐观用户气泡
    const tray = screen.getByTestId("agent-queue-tray");
    expect(tray.textContent).toContain("已暂停，点发送继续");
    const items = screen.getAllByTestId("agent-queue-item");
    expect(items.map((el) => el.textContent)).toEqual(["队列第一条", "队列第二条"]);
    const userBubbles = [...document.querySelectorAll("[data-message-row] .agent-msg-user")];
    expect(userBubbles.map((el) => el.textContent)).toEqual(["第一轮"]);
    expect(startSpy).toHaveBeenCalledTimes(2);
  });

  it("never renders parkedRuns or interrupted resume banner/button, and shows read-only notice when another conversation has pending card", async () => {
    vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
      conversations: [
        {
          id: "conv_current",
          title: "当前对话",
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T02:00:00Z",
          message_count: 2,
          last_message: "你好",
        },
        {
          id: "conv_other_pending",
          title: "高风险确认对话",
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T01:00:00Z",
          message_count: 1,
          last_message: "删掉旧简历",
        },
      ],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_current",
      title: "当前对话",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T02:00:00Z",
      messages: [
        { role: "user", content: "你好" },
        { role: "assistant", content: "当前对话是中断历史" },
      ],
    });
    vi.spyOn(agentRuntimeApi, "runs").mockImplementation(async (params) => {
      if (params?.conversation_id === "conv_current") {
        return {
          runs: [
            makeRunRecord({
              id: "run_interrupted_1",
              conversation_id: "conv_current",
              status: "interrupted",
            }),
          ],
        };
      }
      return {
        runs: [
          makeRunRecord({
            id: "run_interrupted_1",
            conversation_id: "conv_current",
            status: "interrupted",
          }),
          makeRunRecord({
            id: "run_other_pending",
            conversation_id: "conv_other_pending",
            status: "completed",
            final_result: {
              requires_input: true,
              input_request: {
                request_id: "req_other_1",
                status: "pending",
                kind: "approval",
              },
            },
          }),
        ],
      };
    });

    renderPanel();
    fireEvent.click(await screen.findByTitle("历史对话"));
    fireEvent.click(await screen.findByText("当前对话"));
    await screen.findByText("当前对话是中断历史");

    // 即使最近 Run 为 interrupted，也不渲染停放区或恢复 Run 按钮
    expect(screen.queryByTestId("agent-parked-runs")).toBeNull();
    expect(screen.queryByText("检测到中断的 Agent Run")).toBeNull();
    expect(screen.queryByRole("button", { name: "恢复 Run" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续上次任务" })).toBeNull();

    // 其他对话存在待处理确认卡时展示轻量只读文字提示
    const notice = await screen.findByTestId("agent-other-pending-notice");
    expect(notice.textContent).toContain("高风险确认对话");
    expect(notice.textContent).toContain("确认卡");
  });

  it("blocks queued auto-drain synchronously when Run finishes with approval.requested/requires_input even while inputRequestsPending is still in flight, then drains after approval answered", async () => {
    let releaseFirstRun!: (value: AgentRunResponse) => void;
    let firstOnEvent: ((event: string, data: any) => void) | undefined;

    const approvalCard1 = {
      request_id: "input_race_1",
      run_id: "run_race_1",
      status: "pending",
      kind: "approval",
      question: "这一步需要你确认",
      allow_free_text: true,
      allow_skip: false,
      approval: [
        {
          tool_call_id: "call_race_1",
          tool: "delete",
          args: { type: "memory", id: 10 },
          rule: "delete",
          action_label: "删除记忆：旧记录",
          preview_lines: ["标题：旧记录"],
          record_updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    };
    const approvalCard2 = {
      request_id: "input_race_2",
      run_id: "run_race_1",
      status: "pending",
      kind: "approval",
      question: "这一步需要你确认",
      allow_free_text: true,
      allow_skip: false,
      approval: [
        {
          tool_call_id: "call_race_2",
          tool: "delete",
          args: { type: "memory", id: 11 },
          rule: "delete",
          action_label: "删除记忆：第二条",
          preview_lines: ["标题：第二条"],
          record_updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    };

    const startSpy = vi.spyOn(agentRuntimeApi, "start")
      .mockImplementationOnce(async (_data, onEvent) => {
        firstOnEvent = onEvent;
        onEvent?.("run.created", { run_id: "run_race_1", payload: { status: "executing" } });
        return await new Promise<AgentRunResponse>((resolve) => {
          releaseFirstRun = resolve;
        });
      })
      .mockResolvedValueOnce(
        makeRunResponse({
          assistant_message: "排队消息已按序发出",
          conversation_id: "conv_race_1",
          runOverrides: { id: "run_race_queued", goal: "等确认完成后再发" },
        }),
      );

    // 刻意让 inputRequestsPending 在首轮及第 2 张卡出现时挂起，模拟网络慢于 startTurn / answer 返回
    let answeredCount = 0;
    let firstPollReleased = false;
    let resolveInitialPoll!: (val: { requests: unknown[] }) => void;
    let resolveSecondCardPoll!: (val: { requests: unknown[] }) => void;
    const pendingSpy = vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockImplementation(() => {
      if (answeredCount === 0) {
        if (!firstPollReleased) {
          firstPollReleased = true;
          return new Promise((resolve) => {
            resolveInitialPoll = resolve;
          });
        }
        return Promise.resolve({ requests: [approvalCard1] });
      }
      if (answeredCount === 1) {
        return new Promise((resolve) => {
          resolveSecondCardPoll = resolve;
        });
      }
      return Promise.resolve({ requests: [] });
    });

    vi.spyOn(agentRuntimeApi, "answerInputRequest")
      .mockImplementationOnce(async () => {
        answeredCount = 1;
        return {
          ok: true,
          request: { request_id: "input_race_1", status: "answered" },
          run: makeRunRecord({
            id: "run_race_1",
            conversation_id: "conv_race_1",
            status: "completed",
            final_result: { requires_input: true, input_request: approvalCard2 },
          }) as unknown as Record<string, unknown>,
          continuation: { ok: true, assistant_message: "", input_request: approvalCard2 } as never,
        };
      })
      .mockImplementationOnce(async () => {
        answeredCount = 2;
        return {
          ok: true,
          request: { request_id: "input_race_2", status: "answered" },
          run: makeRunRecord({
            id: "run_race_1",
            conversation_id: "conv_race_1",
            status: "completed",
            final_result: { requires_input: false, input_request: null },
          }) as unknown as Record<string, unknown>,
          continuation: { ok: true, assistant_message: "两张确认卡均已处理。" },
        };
      });
    vi.spyOn(agentRuntimeApi, "run").mockImplementation(async () => ({
      run: makeRunRecord({
        id: "run_race_1",
        conversation_id: "conv_race_1",
        status: "completed",
        final_result: answeredCount < 2
          ? { requires_input: true, input_request: answeredCount === 0 ? approvalCard1 : approvalCard2 }
          : { requires_input: false, input_request: null },
      }),
    }));
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_race_1",
      title: "竞态验证",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      messages: [
        { role: "user", content: "删掉旧数据" },
        { role: "assistant", content: "两张确认卡均已处理。" },
      ],
    });

    renderPanel();
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "删掉旧数据" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    // 在 Run 1 运行期间用 Tab 排队一条消息
    fireEvent.change(input, { target: { value: "等确认完成后再发" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(await screen.findByTestId("agent-queue-tray")).toBeTruthy();

    // 收到规范映射事件 approval.requested 且 Run 1 返回 requires_input=true；此时 inputRequestsPending 仍未返回
    await act(async () => {
      firstOnEvent?.("approval.requested", { run_id: "run_race_1", payload: {} });
      releaseFirstRun(
        makeRunResponse({
          conversation_id: "conv_race_1",
          assistant_message: "请确认以下操作。",
          runOverrides: {
            id: "run_race_1",
            conversation_id: "conv_race_1",
            status: "completed",
            final_result: { requires_input: true, input_request: approvalCard1 },
          },
          input_request: approvalCard1,
        } as Partial<AgentRunResponse>),
      );
    });

    // Run 1 已完成（loading 变为 false、气泡已落地），但因 pending 标志同步生效，队列绝不抢跑发出第 2 次 start
    expect(await screen.findByText("请确认以下操作。")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("agent-queue-tray").textContent).toContain("等确认完成后再发");
    expect(screen.getByTestId("agent-queue-tray").textContent).toContain("已暂停，点发送继续");

    // 此时 inputRequestsPending 返回第 1 张确认卡；等待审批期间依然不发出排队消息
    await act(async () => {
      resolveInitialPoll({ requests: [approvalCard1] });
    });
    expect(await screen.findByText("删除记忆：旧记录")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("agent-composer")).toBeTruthy());
    expect(startSpy).toHaveBeenCalledTimes(1);

    // 回答第 1 张卡，后端 continuation 又返回第 2 张卡（且此时第 2 张卡拉取仍挂起中）-> 依然不能抢跑
    await act(async () => {
      fireEvent.click(screen.getByTestId("approval-submit"));
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await waitFor(() => expect(resolveSecondCardPoll).toBeTypeOf("function"));
    expect(startSpy).toHaveBeenCalledTimes(1);

    // 第 2 张卡到达并由用户处理完成（随后再无 pending）-> 队列自动放出并正常调用第 2 次 start
    await act(async () => {
      resolveSecondCardPoll({ requests: [approvalCard2] });
    });
    expect(await screen.findByText("删除记忆：第二条")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId("approval-submit"));
    });

    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
    expect(startSpy.mock.calls[1]?.[0].message).toBe("等确认完成后再发");
    expect(await screen.findByText("排队消息已按序发出")).toBeTruthy();
    expect(pendingSpy).toHaveBeenCalled();
  });

  it("does not contaminate a new conversation when an approval answer resolves after switching away", async () => {
    const card = {
      request_id: "input_switch_1",
      run_id: "run_switch_old",
      status: "pending",
      kind: "approval",
      question: "这一步需要你确认",
      allow_free_text: true,
      allow_skip: false,
      approval: [
        {
          tool_call_id: "call_switch_1",
          tool: "delete",
          args: { type: "memory", id: 99 },
          rule: "delete",
          action_label: "删除记忆：旧对话记录",
          preview_lines: ["标题：旧对话记录"],
          record_updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    };
    vi.mocked(agentSupportApi.conversations).mockResolvedValue({
      conversations: [
        {
          id: "conv_switch_old",
          title: "旧对话",
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          message_count: 2,
          last_message: "删掉旧记录",
        },
      ],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_switch_old",
      title: "旧对话",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      messages: [
        { role: "user", content: "删掉旧记录" },
        { role: "assistant", content: "请确认。" },
      ],
    });
    vi.mocked(agentRuntimeApi.runs).mockImplementation(async (params) => {
      if (params?.conversation_id === "conv_switch_old") {
        return {
          runs: [
            makeRunRecord({
              id: "run_switch_old",
              conversation_id: "conv_switch_old",
              status: "completed",
              final_result: { requires_input: true, input_request: card },
            }),
          ],
        };
      }
      return { runs: [] };
    });
    vi.mocked(agentRuntimeApi.inputRequestsPending).mockResolvedValue({ requests: [card] } as never);
    let resolveAnswer!: (value: any) => void;
    const pendingAnswer = new Promise((resolve) => {
      resolveAnswer = resolve;
    });
    const answerSpy = vi.spyOn(agentRuntimeApi, "answerInputRequest")
      .mockReturnValue(pendingAnswer as Promise<any>);

    renderPanel();
    fireEvent.click(await screen.findByTitle("历史对话"));
    fireEvent.click(await screen.findByText("旧对话"));
    expect(await screen.findByText("删除记忆：旧对话记录")).toBeTruthy();
    fireEvent.click(screen.getByTestId("approval-submit"));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));

    // 提交还没返回时切到「新对话」；旧对话的 continuation 不能再写进新对话。
    fireEvent.click(screen.getByTitle("历史对话"));
    fireEvent.click(await screen.findByText("新建"));
    expect(await screen.findByText("新对话已开始，直接描述你的求职任务。")).toBeTruthy();

    await act(async () => {
      resolveAnswer({
        ok: true,
        request: { request_id: "input_switch_1", status: "answered" },
        run: makeRunRecord({ id: "run_switch_old", conversation_id: "conv_switch_old", status: "completed" }),
        continuation: { ok: true, assistant_message: "旧对话续跑完成" },
      });
    });

    expect(screen.queryByText("旧对话续跑完成")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("新对话已开始，直接描述你的求职任务。")).toBeTruthy();
  });

  it("keeps approval card mounted and blocks queued auto-drain across 4s polling while answerInputRequest is still continuing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let firstOnEvent: ((event: string, data: Record<string, any>) => void) | undefined;
      let releaseFirstRun!: (value: AgentRunResponse) => void;
      const startSpy = vi.spyOn(agentRuntimeApi, "start")
        .mockImplementationOnce(
          async (_data, onEvent) => {
            firstOnEvent = onEvent;
            onEvent?.("run.created", { run_id: "run_submit_1", payload: { status: "executing" } });
            return await new Promise<AgentRunResponse>((resolve) => {
              releaseFirstRun = resolve;
            });
          },
        )
        .mockResolvedValueOnce(
          makeRunResponse({
            assistant_message: "续跑完成后已发排队消息",
            conversation_id: "conv_submit_1",
            runOverrides: { id: "run_submit_queued" },
          }),
        );

      const approvalCard = {
        request_id: "input_submit_1",
        run_id: "run_submit_1",
        kind: "approval",
        question: "请确认是否删除旧记录",
        status: "pending",
        allow_free_text: true,
        allow_skip: false,
        approval: [
          {
            tool_call_id: "call_submit_1",
            tool: "delete",
            args: { type: "memory", id: 10 },
            rule: "delete",
            action_label: "删除记忆：旧记录",
            preview_lines: ["将删除旧记录"],
            record_updated_at: "2026-12-01T00:00:00Z",
          },
        ],
      };

      let cardIssued = false;
      let submitted = false;
      vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockImplementation(async () => {
        // 真实后端在 answerInput 占用槽位后会立刻把请求置为 answered，续跑期间轮询返回空列表
        return { requests: cardIssued && !submitted ? [approvalCard] : [] } as never;
      });

      let resolveAnswer!: (value: Record<string, unknown>) => void;
      vi.spyOn(agentRuntimeApi, "answerInputRequest").mockImplementation(() => {
        submitted = true;
        return new Promise((resolve) => {
          resolveAnswer = resolve;
        }) as never;
      });
      vi.spyOn(agentRuntimeApi, "run").mockImplementation(async () => ({
        run: makeRunRecord({
          id: "run_submit_1",
          conversation_id: "conv_submit_1",
          status: "completed",
          final_result: submitted
            ? { requires_input: false, input_request: null }
            : { requires_input: true, input_request: approvalCard },
        }),
      }));
      vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
        id: "conv_submit_1",
        title: "提交竞态",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        messages: [
          { role: "user", content: "删掉旧记录" },
          { role: "assistant", content: "确认完成。" },
        ],
      });

      renderPanel();
      const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "删掉旧记录" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(input.placeholder).toContain("Tab 排队"));

      fireEvent.change(input, { target: { value: "排队等续跑完成后再发" } });
      fireEvent.keyDown(input, { key: "Tab" });
      expect(await screen.findByTestId("agent-queue-tray")).toBeTruthy();

      await act(async () => {
        cardIssued = true;
        firstOnEvent?.("approval.requested", { run_id: "run_submit_1", payload: {} });
        releaseFirstRun(
          makeRunResponse({
            conversation_id: "conv_submit_1",
            assistant_message: "请确认后继续。",
            runOverrides: {
              id: "run_submit_1",
              conversation_id: "conv_submit_1",
              status: "completed",
              final_result: { requires_input: true, input_request: approvalCard },
            },
          }),
        );
      });

      expect(await screen.findByText("删除记忆：旧记录")).toBeTruthy();
      fireEvent.click(screen.getByTestId("approval-submit"));

      // 提交后跨过 4000ms 定时轮询 + 主动刷新信号：即使后端已落盘 answered 且轮询返回 []，卡片仍不能卸载，队列绝不抢跑
      await act(async () => {
        window.dispatchEvent(new Event("offeru-ask-refresh"));
        await vi.advanceTimersByTimeAsync(4100);
      });

      expect(screen.getByText("删除记忆：旧记录")).toBeTruthy();
      expect((screen.getByTestId("approval-submit") as HTMLButtonElement).disabled).toBe(true);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).toBeNull();

      // answerInputRequest 完成返回并释放后台槽位 -> 队列自动放出
      await act(async () => {
        resolveAnswer({
          ok: true,
          request: { request_id: "input_submit_1", status: "answered" },
          run: makeRunRecord({
            id: "run_submit_1",
            conversation_id: "conv_submit_1",
            status: "completed",
            final_result: { requires_input: false, input_request: null },
          }),
          continuation: { ok: true, assistant_message: "确认完成。" },
        });
      });

      await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(2));
      expect(startSpy.mock.calls[1]?.[0].message).toBe("排队等续跑完成后再发");
      expect(await screen.findByText("续跑完成后已发排队消息")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks queued auto-drain while loadConversation is still awaiting runs() so pending approval on target conversation is never pre-consumed", async () => {
    const approvalCardA = {
      request_id: "input_conv_a_1",
      run_id: "run_conv_a_wait",
      kind: "approval",
      question: "请确认是否清理历史数据",
      status: "pending",
      allow_free_text: true,
      allow_skip: false,
      approval: [
        {
          tool_call_id: "call_conv_a_1",
          tool: "delete",
          args: { type: "memory", id: 11 },
          rule: "delete",
          action_label: "删除记忆：历史待确认",
          preview_lines: ["将删除历史待确认条目"],
          record_updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    };

    vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
      conversations: [
        {
          id: "conv_A",
          title: "对话 A",
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T01:00:00Z",
          message_count: 2,
          last_message: "先聊一句",
        },
      ],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_A",
      title: "对话 A",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T01:00:00Z",
      messages: [
        { role: "user", content: "先聊一句" },
        { role: "assistant", content: "好的" },
      ],
    });

    let slowRunsForConvA = false;
    let resolveConvARuns!: (value: { runs: AgentRunRecord[] }) => void;
    vi.spyOn(agentRuntimeApi, "runs").mockImplementation(async (params) => {
      if (params?.conversation_id === "conv_A" && slowRunsForConvA) {
        return await new Promise<{ runs: AgentRunRecord[] }>((resolve) => {
          resolveConvARuns = resolve;
        });
      }
      return { runs: [] };
    });
    vi.spyOn(agentRuntimeApi, "inputRequestsPending").mockImplementation(async (runId) => {
      if (runId === "run_conv_a_wait") return { requests: [approvalCardA] } as never;
      return { requests: [] };
    });

    const startSpy = vi.spyOn(agentRuntimeApi, "start").mockImplementationOnce(
      () => new Promise<AgentRunResponse>(() => {
        // 保持对话 A 的运行中流，用户随后在运行期排队并切走
      }),
    );

    renderPanel();
    fireEvent.click(await screen.findByTitle("历史对话"));
    fireEvent.click(await screen.findByText("对话 A"));
    const input = await screen.findByLabelText("问 OfferU") as HTMLTextAreaElement;
    await waitFor(() => expect(screen.getByText("好的")).toBeTruthy());

    // 在对话 A 启动一轮并用 Tab 排队一条消息，然后切到「新对话」使流在后台运行
    fireEvent.change(input, { target: { value: "触发确认的操作" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    fireEvent.change(input, { target: { value: "切回后不要抢跑" } });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(await screen.findByTestId("agent-queue-tray")).toBeTruthy();

    fireEvent.click(screen.getByTitle("历史对话"));
    fireEvent.click(await screen.findByText("新建"));
    expect(await screen.findByText("新对话已开始，直接描述你的求职任务。")).toBeTruthy();

    // 切回对话 A：conversation() 立刻返回，但 runs() 延迟返回待确认 Run
    slowRunsForConvA = true;
    fireEvent.click(screen.getByTitle("历史对话"));
    fireEvent.click(await screen.findByText("对话 A"));

    await waitFor(() => expect(resolveConvARuns).toBeTypeOf("function"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("agent-queue-tray").textContent).toContain("切回后不要抢跑");

    // runs() 返回待确认 Run 后展示确认卡，依然阻塞排队消息不抢跑
    await act(async () => {
      resolveConvARuns({
        runs: [
          makeRunRecord({
            id: "run_conv_a_wait",
            conversation_id: "conv_A",
            status: "completed",
            final_result: { requires_input: true, input_request: approvalCardA },
          }),
        ],
      });
    });

    expect(await screen.findByText("删除记忆：历史待确认")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("agent-composer")).toBeTruthy());
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("offeru.agent.queue.v1")).toContain("切回后不要抢跑");
  });

  it("mounts inline confirmation cards from a live turn and from a reloaded conversation", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockResolvedValue(makeRunResponse({
      assistant_message: "邮件草稿好了",
      cards: [{ kind: "email_draft", doc_id: 7, job_id: 1 }],
    }));
    renderPanel();
    const input = screen.getByLabelText("问 OfferU") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "帮我写邮件" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("邮件草稿好了");
    await waitFor(() => expect(document.querySelector('[data-card-kind="email_draft"]')).toBeTruthy());
    cleanup();
    vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
      conversations: [{ id: "conv_cards", title: "卡片历史", created_at: "", updated_at: "", message_count: 2, last_message: "" }],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_cards",
      title: "卡片历史",
      created_at: "",
      updated_at: "",
      messages: [
        { role: "user", content: "你好" },
        { role: "assistant", content: "卡片历史回答", cards: [{ kind: "memory_confirm", memory_id: 3 }] },
      ],
    } as never);
    vi.spyOn(agentRuntimeApi, "runs").mockResolvedValue({ runs: [] });
    renderPanel();
    fireEvent.click(await screen.findByTitle("历史对话"));
    fireEvent.click(await screen.findByText("卡片历史"));
    await screen.findByText("卡片历史回答");
    await waitFor(() => expect(document.querySelector('[data-card-kind="memory_confirm"]')).toBeTruthy());
  });
});
