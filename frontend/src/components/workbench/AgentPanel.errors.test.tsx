import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { SWRConfig } from "swr";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock("@/lib/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/core")>(),
  useTool: vi.fn(() => ({ data: { items: [] }, mutate: vi.fn() })),
  write: vi.fn(),
}));

vi.mock("@/app/profile/page", () => ({
  default: () => <div data-testid="mock-profile-page">profile</div>,
}));

import {
  agentRuntimeApi,
  agentSupportApi,
  careerOsApi,
  type AgentRunRecord,
  type AgentRunResponse,
} from "@/lib/api";
import { configApi } from "@/lib/configApi";
import { consumePendingAgentDialog, resetAgentDialogBus } from "@/lib/agentDialogBus";
import { ContextUsageRing } from "@/components/ui/agent/ContextUsageRing";
import { OfferULogo } from "@/components/brand/OfferULogo";
import { OfferURoutes } from "@/vite/OfferURoutes";
import { AgentPanel } from "./AgentPanel";

function makeRunRecord(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run_err_1",
    task_id: "task_err_1",
    conversation_id: "conv_err_1",
    goal: "错误回归测试",
    mode: "core",
    skill_id: "offeru",
    skill_version: "core",
    skill_snapshot: {},
    status: "failed",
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
    conversation_id: "conv_err_1",
    conversation_title: "测试对话",
    run: makeRunRecord({ status: "completed", conversation_id: rest.conversation_id ?? "conv_err_1", ...runOverrides }),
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

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname}{location.search}</div>;
}

beforeEach(() => {
  window.localStorage.clear();
  resetAgentDialogBus();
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
    run_id: "run_err_1",
    events: [],
    last_sequence: 0,
  });
  vi.spyOn(agentRuntimeApi, "getConversationPermissionMode").mockResolvedValue({
    conversation_id: "conv_err_1",
    permission_mode: "edit",
    persisted: true,
  });
});

afterEach(() => {
  resetAgentDialogBus();
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function sendPrompt(text: string) {
  const input = await screen.findByLabelText("问 OfferU");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("A11 · per-turn inline error cards", () => {
  it("preserves inline error cards for both turns when two consecutive turns fail", async () => {
    vi.spyOn(agentRuntimeApi, "start")
      .mockRejectedValueOnce(new Error("第一次失败：上游连接超时"))
      .mockRejectedValueOnce(new Error("第二次失败：模型返回 503"));

    renderPanel();
    await sendPrompt("第一轮提问");
    expect(await screen.findByText(/第一次失败：上游连接超时/)).toBeTruthy();

    await sendPrompt("第二轮提问");
    await waitFor(() => {
      expect(screen.getByText(/第二次失败：模型返回 503/)).toBeTruthy();
    });
    expect(screen.getByText(/第一次失败：上游连接超时/)).toBeTruthy();
  });

  it("does not leak Turn 1 tool steps or AgentTurnReceipt onto a Turn 2 failure that ran zero tools", async () => {
    vi.spyOn(agentRuntimeApi, "start")
      .mockImplementationOnce(async (_data, onEvent) => {
        onEvent?.("tool.started", {
          payload: { tool_call_id: "c1", tool_name: "save", args: { type: "job", id: 7, data: { status: "ready" } } },
        });
        onEvent?.("tool.completed", {
          payload: {
            tool_call_id: "c1",
            tool_name: "save",
            result: { record: { id: 7, type: "job", company: "字节", title: "前端" }, change_id: 42, existed: true },
          },
        });
        return makeRunResponse({ assistant_message: "第一轮已完成保存" });
      })
      .mockRejectedValueOnce(new Error("第二轮在调用工具前失败"));

    renderPanel();
    await sendPrompt("第一轮保存岗位");
    expect(await screen.findByText("第一轮已完成保存")).toBeTruthy();
    expect(screen.getAllByTestId("agent-turn-receipt")).toHaveLength(1);

    await sendPrompt("第二轮立刻失败");
    const errCard = await screen.findByTestId("agent-turn-error");
    expect(errCard.textContent).toContain("第二轮在调用工具前失败");
    // Turn 2's message row must NOT inherit Turn 1's tool steps or receipt.
    const turn2Row = errCard.closest("[data-message-row]");
    expect(turn2Row).toBeTruthy();
    expect(turn2Row!.querySelector("[data-testid='agent-turn-receipt']")).toBeNull();
    expect(turn2Row!.querySelector("[data-testid='agent-handoff-stream']")).toBeNull();
    expect(screen.getAllByTestId("agent-turn-receipt")).toHaveLength(1);
  });
});

describe("A11 · ContextUsageRing hides zero-token usage", () => {
  it("returns null and does not render <1% or 0% when used is 0", () => {
    const { container } = render(<ContextUsageRing used={0} limit={64_000} />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByRole("button", { name: /上下文已用/ })).toBeNull();
    expect(screen.queryByText(/<1%/)).toBeNull();
  });

  it("does not render a context ring in AgentPanel when a failed or empty turn reports used === 0", async () => {
    vi.spyOn(agentRuntimeApi, "start").mockImplementationOnce(async (_data, onEvent) => {
      onEvent?.("reasoning.status", {
        type: "reasoning.status",
        run_id: "run_zero",
        sequence: 2,
        payload: { context_usage: { used: 0, window: 64_000, compact_at: 56_000, estimated: true } },
      });
      return makeRunResponse({ conversation_id: "conv_zero", runOverrides: { id: "run_zero", conversation_id: "conv_zero" } });
    });

    renderPanel();
    await sendPrompt("测试零用量");
    await screen.findByText("完成");
    expect(screen.queryByRole("button", { name: /上下文已用/ })).toBeNull();
    expect(screen.queryByText(/<1%/)).toBeNull();
  });
});

describe("A06 · real /memory and /skills routes and honest tooltips", () => {
  it("stays at /memory and queues the memory dialog instead of redirecting to /profile", async () => {
    render(
      <MemoryRouter initialEntries={["/memory"]}>
        <OfferURoutes />
        <LocationProbe />
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("memory-route-page")).toBeTruthy();
    expect(screen.getByTestId("location-probe").textContent).toBe("/memory");
    expect(consumePendingAgentDialog()).toBe("memory");
  });

  it("stays at /skills and queues the skills dialog without inline SkillHubPanel", async () => {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter initialEntries={["/skills"]}>
          <OfferURoutes />
          <LocationProbe />
        </MemoryRouter>
      </SWRConfig>,
    );
    expect(await screen.findByTestId("skills-route-page")).toBeTruthy();
    expect(screen.queryByTestId("skill-hub-panel")).toBeNull();
    expect(screen.getByTestId("location-probe").textContent).toBe("/skills");
    expect(consumePendingAgentDialog()).toBe("skills");
  });

  it("stays at /skills and queues the skills dialog in SHOWCASE mode too", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_SHOWCASE", "true");
    const busMod = await import("@/lib/agentDialogBus");
    busMod.resetAgentDialogBus();
    const { OfferURoutes: ShowcaseRoutes } = await import("@/vite/OfferURoutes");
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter initialEntries={["/skills"]}>
          <ShowcaseRoutes />
          <LocationProbe />
        </MemoryRouter>
      </SWRConfig>,
    );
    expect(await screen.findByTestId("skills-route-page")).toBeTruthy();
    expect(screen.queryByTestId("skill-hub-panel")).toBeNull();
    expect(screen.getByTestId("location-probe").textContent).toBe("/skills");
    expect(busMod.consumePendingAgentDialog()).toBe("skills");
  });

  it("uses clear dual-mode slash command tooltips on AgentPanel header buttons", async () => {
    renderPanel();
    const memoryBtn = await screen.findByRole("button", { name: "记忆与偏好" });
    const skillsBtn = await screen.findByRole("button", { name: "技能与进化" });
    expect(memoryBtn.getAttribute("title")).toBe("记忆与偏好 · 输入 /memory");
    expect(skillsBtn.getAttribute("title")).toBe("Skill Hub · 输入 /skills");
  });
});

describe("A11 · OfferULogo tagline descender breathing room", () => {
  it("renders subtitle with normal line-height and bottom padding so descenders do not clip", () => {
    render(<OfferULogo subtitle="求职计划，Agent 帮你做" />);
    const subtitle = screen.getByText("求职计划，Agent 帮你做");
    expect(subtitle.className).toContain("leading-normal");
    expect(subtitle.className).toContain("pb-0.5");
  });
});
