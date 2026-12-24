import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { SWRConfig } from "swr";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock("@/lib/core", () => ({
  useTool: vi.fn(() => ({ data: { items: [] }, mutate: vi.fn() })),
  write: vi.fn(),
}));

vi.mock("@/app/profile/page", () => ({
  default: () => <div data-testid="mock-profile-page">profile</div>,
}));

vi.mock("@/app/settings/page", () => ({
  default: () => <div data-testid="mock-settings-page">settings</div>,
}));

import {
  agentRuntimeApi,
  agentSupportApi,
  type AgentRunRecord,
  type AgentRunResponse,
} from "@/lib/api";
import { configApi } from "@/lib/configApi";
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
  cleanup();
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
  it("redirects /memory to /profile and /skills to /settings?section=skills instead of /", async () => {
    const memoryView = render(
      <MemoryRouter initialEntries={["/memory"]}>
        <OfferURoutes />
        <LocationProbe />
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("mock-profile-page")).toBeTruthy();
    expect(screen.getByTestId("location-probe").textContent).toBe("/profile");
    memoryView.unmount();

    render(
      <MemoryRouter initialEntries={["/skills"]}>
        <OfferURoutes />
        <LocationProbe />
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("mock-settings-page")).toBeTruthy();
    expect(screen.getByTestId("location-probe").textContent).toBe("/settings?section=skills");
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
