import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

function turnCompleted(runId: string, used: number, window = 64_000, compactAt = 56_000) {
  return {
    type: "reasoning.status",
    run_id: runId,
    sequence: 3,
    payload: { context_usage: { used, window, compact_at: compactAt, estimated: true } },
  };
}

async function typeAndSend(text: string) {
  const input = screen.getByLabelText("问 OfferU");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("AgentPanel 上下文用量", () => {
  it("新对话第一轮拿到 conversation_id 后，用量环不被清掉", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      onEvent?.("reasoning.status", turnCompleted("run_stream_1", 12_800));
      return makeRunResponse({ conversation_id: "conv_new_1" });
    });
    renderPanel();
    await typeAndSend("你好");
    await waitFor(() => expect(screen.getByText("完成")).toBeTruthy());
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("button", { name: /上下文已用 20%/ })).toBeTruthy();
  });

  it("打开历史对话时，从最近一次 Run 的事件里恢复用量环", async () => {
    vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
      conversations: [{ id: "conv_stream_1", title: "流式对话", created_at: "x", updated_at: "x", message_count: 2, last_message: "好的" }],
    } as never);
    vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({
      id: "conv_stream_1", title: "流式对话", created_at: "x", updated_at: "x",
      messages: [{ role: "user", content: "在吗" }, { role: "assistant", content: "好的" }],
    } as never);
    vi.spyOn(agentRuntimeApi, "runs").mockResolvedValue({ runs: [makeRunRecord()] });
    vi.spyOn(agentRuntimeApi, "events").mockResolvedValue({
      run_id: "run_stream_1",
      events: [turnCompleted("run_stream_1", 6_400) as never, turnCompleted("run_stream_1", 32_000) as never],
      last_sequence: 4,
    });
    renderPanel();
    fireEvent.click(screen.getByTitle("历史对话"));
    fireEvent.click(await screen.findByText("流式对话", { selector: "*" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /上下文已用 50%/ })).toBeTruthy());
  });
});

function compactionCompleted(runId: string, trigger: string, before: number, after: number, mode?: string) {
  return {
    type: "reasoning.status",
    run_id: runId,
    sequence: 5,
    payload: {
      provider_event: "runtime.compaction_completed",
      trigger,
      compacted: true,
      before_tokens: before,
      after_tokens: after,
      window_tokens: 64_000,
      ...(mode ? { mode } : {}),
    },
  };
}

async function openExistingConversation(userTurns: number) {
  const messages = Array.from({ length: userTurns }, (_, i) => [
    { role: "user", content: `第 ${i + 1} 个问题` },
    { role: "assistant", content: `第 ${i + 1} 个回答` },
  ]).flat();
  vi.spyOn(agentSupportApi, "conversations").mockResolvedValue({
    conversations: [{ id: "conv_stream_1", title: "流式对话", created_at: "x", updated_at: "x", message_count: messages.length, last_message: "好的" }],
  } as never);
  vi.spyOn(agentSupportApi, "conversation").mockResolvedValue({ id: "conv_stream_1", title: "流式对话", created_at: "x", updated_at: "x", messages } as never);
  vi.spyOn(agentRuntimeApi, "runs").mockResolvedValue({ runs: [makeRunRecord()] });
  vi.spyOn(agentRuntimeApi, "events").mockResolvedValue({ run_id: "run_stream_1", events: [turnCompleted("run_stream_1", 48_000) as never], last_sequence: 3 });
  renderPanel();
  fireEvent.click(screen.getByTitle("历史对话"));
  fireEvent.click(await screen.findByText("流式对话", { selector: "*" }));
  return screen.findByRole("button", { name: /上下文已用 75%/ });
}

describe("AgentPanel 压缩上下文（点用量环 / /compact，走同一套 compact_context）", () => {
  it("点用量环 → 确认卡里点「压缩」→ 请求压缩并提示什么时候生效", async () => {
    const compact = vi.spyOn(agentRuntimeApi, "compactConversation").mockResolvedValue({ ok: true, status: "next_turn" });
    const ring = await openExistingConversation(4);
    fireEvent.click(ring);
    const go = await screen.findByRole("button", { name: "压缩上下文" });
    fireEvent.click(go);
    await waitFor(() => expect(compact).toHaveBeenCalledWith("conv_stream_1", {}));
    expect(await screen.findByText(/下一次发送时先压缩上下文/)).toBeTruthy();
  });

  it("对话还短（不超过要保留的两轮）时，「压缩」不可点并说明原因", async () => {
    const compact = vi.spyOn(agentRuntimeApi, "compactConversation").mockResolvedValue({ ok: true, status: "next_turn" });
    const ring = await openExistingConversation(2);
    fireEvent.click(ring);
    const go = await screen.findByRole("button", { name: "压缩上下文" });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/对话还短/)).toBeTruthy();
    expect(compact).not.toHaveBeenCalled();
  });

  it("/compact 命令走同一个请求；失败时报错而不是静默", async () => {
    const compact = vi.spyOn(agentRuntimeApi, "compactConversation").mockRejectedValue(new Error("API Error: 500 boom"));
    await openExistingConversation(4);
    const input = screen.getByLabelText("问 OfferU");
    fireEvent.change(input, { target: { value: "/compact" } });
    fireEvent.keyUp(input);
    await screen.findByText("压缩上下文", { selector: "*" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(compact).toHaveBeenCalledWith("conv_stream_1", {}));
    expect(await screen.findByText(/压缩上下文失败/)).toBeTruthy();
  });

  it("运行中收到压缩完成事件：用量环更新为压缩后的数，提示是谁触发的；重试事件显示进度", async () => {
    let finish!: (value: AgentRunResponse) => void;
    vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      onEvent?.("reasoning.status", turnCompleted("run_stream_1", 48_000));
      onEvent?.("reasoning.status", { type: "reasoning.status", run_id: "run_stream_1", sequence: 4, payload: { provider_event: "runtime.retry_started" } });
      return new Promise<AgentRunResponse>((resolve) => { finish = resolve; });
    });
    renderPanel();
    await typeAndSend("帮我整理");
    expect(await screen.findByText(/模型调用正在安全重试/)).toBeTruthy();
    await act(async () => { finish(makeRunResponse({ conversation_id: "conv_new_1" })); });
    vi.mocked(agentRuntimeApi.start).mockImplementation(async (_data, onEvent) => {
      onEvent?.("reasoning.status", compactionCompleted("run_stream_2", "agent", 48_000, 16_000));
      return makeRunResponse({ conversation_id: "conv_new_1" });
    });
    await typeAndSend("继续");
    await waitFor(() => expect(screen.getByRole("button", { name: /上下文已用 25%/ })).toBeTruthy());
    expect(screen.getByText(/助手压缩了上下文：约 48K → 16K tokens/)).toBeTruthy();
  });

  it("主动清理旧工具结果时如实说明，不冒充「接近上限」", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      onEvent?.("reasoning.status", compactionCompleted("run_stream_clean", "system", 90_147, 55_747, "cache_aware_tool_clear"));
      return makeRunResponse({ conversation_id: "conv_stream_1" });
    });
    renderPanel();
    await typeAndSend("继续");
    expect(await screen.findByText(/已自动清理较早的工具结果：约 90K → 56K tokens/)).toBeTruthy();
    expect(screen.queryByText(/接近上限/)).toBeNull();
    expect(screen.queryByText(/还没到上下文上限/)).toBeNull();
  });

  it("真正到窗口上限的兜底压缩才显示「接近上限」", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementation(async (_data, onEvent) => {
      onEvent?.("reasoning.status", compactionCompleted("run_stream_window", "system", 230_000, 180_000, "window_compaction"));
      return makeRunResponse({ conversation_id: "conv_stream_1" });
    });
    renderPanel();
    await typeAndSend("继续");
    expect(await screen.findByText(/接近上限，系统自动压缩了上下文：约 230K → 180K tokens/)).toBeTruthy();
  });
});
