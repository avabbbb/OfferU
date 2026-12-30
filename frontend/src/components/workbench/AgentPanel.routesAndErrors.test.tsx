import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { SWRConfig } from "swr";

let mockedPathname = "/";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => mockedPathname,
}));

vi.mock("@/lib/core", () => ({
  MEMORY_KIND: {
    education: "教育",
    experience: "实习 / 工作",
    project: "项目",
    skill: "技能",
    preference: "偏好",
    award: "奖项",
    note: "其他",
  },
  useTool: vi.fn(() => ({ data: { items: [] }, mutate: vi.fn() })),
  write: vi.fn(),
  refreshAll: vi.fn().mockResolvedValue(undefined),
}));

import {
  agentRuntimeApi,
  agentSupportApi,
  careerOsApi,
} from "@/lib/api";
import { configApi } from "@/lib/configApi";
import { AGENT_OPEN_EVENT, consumePendingAgentRailOpen } from "@/lib/agentCompose";
import { openAgentDialog, resetAgentDialogBus } from "@/lib/agentDialogBus";
import { formatToolStep } from "@/lib/agentToolPresentation";
import { OfferURoutes } from "@/vite/OfferURoutes";
import { AgentPanel } from "./AgentPanel";
import { WorkbenchShell } from "./WorkbenchShell";

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname}{location.search}</div>;
}

function setupCommonMocks() {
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
  vi.spyOn(agentSupportApi, "skills").mockResolvedValue({
    skills: [
      {
        id: "interview-practice",
        title: "模拟面试与面试准备",
        when: "模拟面试、押题",
        keywords: ["模拟面试"],
        body: "- 一次只问一个问题",
        example: "给我来一场模拟面试",
      },
    ],
    sandbox: { modes: ["read_only", "workspace_write"], default: "workspace_write", read_only_tools: ["search"] },
  });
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
    run_id: "run_1",
    events: [],
    last_sequence: 0,
  });
  vi.spyOn(agentRuntimeApi, "getConversationPermissionMode").mockResolvedValue({
    conversation_id: "conv_1",
    permission_mode: "edit",
    persisted: true,
  });
  vi.spyOn(careerOsApi, "memoryLayers").mockResolvedValue({
    conflicts: [],
    job_labels: {},
  } as never);
}

beforeEach(() => {
  mockedPathname = "/";
  window.localStorage.clear();
  resetAgentDialogBus();
  consumePendingAgentRailOpen();
  vi.restoreAllMocks();
  Element.prototype.scrollTo = vi.fn();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  setupCommonMocks();
});

afterEach(() => {
  resetAgentDialogBus();
  consumePendingAgentRailOpen();
  cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function sendPrompt(text: string) {
  const input = await screen.findByLabelText("问 OfferU");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("A06 · agentDialogBus & /memory, /skills dialog routes", () => {
  it("opens AgentMemoryDialog on #/memory via queued bus delivery before AgentPanel mounts", async () => {
    const onOpenRail = vi.fn();
    window.addEventListener(AGENT_OPEN_EVENT, onOpenRail);
    try {
      const { rerender } = render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <MemoryRouter initialEntries={["/memory"]}>
            <OfferURoutes />
            <LocationProbe />
          </MemoryRouter>
        </SWRConfig>,
      );

      expect(await screen.findByTestId("memory-route-page")).toBeTruthy();
      expect(screen.getByTestId("location-probe").textContent).toBe("/memory");
      expect(onOpenRail).toHaveBeenCalled();

      // Simulate lazy-mounted AgentPanel arriving after route navigation.
      rerender(
        <SWRConfig value={{ provider: () => new Map() }}>
          <MemoryRouter initialEntries={["/memory"]}>
            <OfferURoutes />
            <AgentPanel />
            <LocationProbe />
          </MemoryRouter>
        </SWRConfig>,
      );

      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toMatch(/记忆|偏好/);
      expect(screen.getByTestId("agent-memory-dialog")).toBeTruthy();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
    } finally {
      window.removeEventListener(AGENT_OPEN_EVENT, onOpenRail);
    }
  });

  it("opens AgentSkillHub on #/skills with no duplicate inline SkillHubPanel", async () => {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter initialEntries={["/skills"]}>
          <OfferURoutes />
          <AgentPanel />
          <LocationProbe />
        </MemoryRouter>
      </SWRConfig>,
    );

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/Skill Hub|技能/);
    expect(screen.getByTestId("agent-skill-hub")).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByTestId("skill-hub-panel")).toBeNull();
    expect(screen.getByTestId("location-probe").textContent).toBe("/skills");
  });

  it("replaces Memory dialog with Skill Hub dialog when switching routes in the same session", async () => {
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter initialEntries={["/memory"]}>
          <OfferURoutes />
          <AgentPanel />
        </MemoryRouter>
      </SWRConfig>,
    );

    expect(await screen.findByTestId("agent-memory-dialog")).toBeTruthy();
    openAgentDialog("skills");

    await waitFor(() => {
      expect(screen.getByTestId("agent-skill-hub")).toBeTruthy();
    });
    expect(screen.queryByTestId("agent-memory-dialog")).toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("opens lazy ContextRail drawer and Memory/SkillHub dialogs on cold load below 1280px", async () => {
    for (const [route, testId, pattern] of [
      ["/memory", "agent-memory-dialog", /记忆|偏好/],
      ["/skills", "agent-skill-hub", /Skill Hub|技能/],
    ] as const) {
      resetAgentDialogBus();
      consumePendingAgentRailOpen();
      mockedPathname = route;

      const { unmount } = render(
        <SWRConfig value={{ provider: () => new Map() }}>
          <MemoryRouter initialEntries={[route]}>
            <WorkbenchShell>
              <OfferURoutes />
            </WorkbenchShell>
          </MemoryRouter>
        </SWRConfig>,
      );

      const dialog = await screen.findByRole("dialog", {}, { timeout: 5000 });
      expect(dialog.textContent).toMatch(pattern);
      expect(screen.getByTestId(testId)).toBeTruthy();
      expect(document.querySelector(".offeru-context-rail")).toBeTruthy();
      unmount();
      cleanup();
    }
  });

  it("layers Dialog scrim and content strictly above drawer (50) and below floating (60) without burying Drawer", () => {
    const tokensCss = readFileSync(resolve(__dirname, "../../styles/design-tokens.css"), "utf8");
    const componentsCss = readFileSync(resolve(__dirname, "../../styles/components.css"), "utf8");
    const dialogTsx = readFileSync(resolve(__dirname, "../ui/Dialog.tsx"), "utf8");

    const tokenValue = (name: string): number => {
      const seen = new Set<string>();
      let cur = name;
      while (!seen.has(cur)) {
        seen.add(cur);
        const match = new RegExp(`--${cur}:\\s*([^;]+);`).exec(tokensCss);
        if (!match) return Number.NaN;
        const raw = match[1].trim();
        const ref = /^var\(--([^)]+)\)$/.exec(raw);
        if (ref) {
          cur = ref[1];
          continue;
        }
        return Number(raw);
      }
      return Number.NaN;
    };

    const overlay = tokenValue("ou-layer-overlay");
    const modal = tokenValue("ou-layer-modal");
    const drawer = tokenValue("ou-layer-drawer");
    const floating = tokenValue("ou-layer-floating");
    const dialogScrim = tokenValue("ou-layer-modal-top-scrim");
    const dialogTop = tokenValue("ou-layer-modal-top");

    expect(drawer).toBe(50);
    expect(floating).toBe(60);
    expect(dialogScrim).toBeGreaterThan(drawer);
    expect(dialogTop).toBeGreaterThan(dialogScrim);
    expect(dialogTop).toBeLessThan(floating);
    // Keep Drawer's .ou-scrim (overlay 30) strictly below Drawer (.ou-drawer 40).
    expect(overlay).toBeLessThan(modal);
    expect(componentsCss).toMatch(/\.ou-scrim\s*\{[^}]*z-index:\s*var\(--ou-layer-overlay\)/);
    expect(componentsCss).toMatch(/\.ou-scrim-dialog\s*\{[^}]*z-index:\s*var\(--ou-layer-modal-top-scrim\)/);
    expect(componentsCss).toMatch(/\.ou-dialog\s*\{[^}]*z-index:\s*var\(--ou-layer-modal-top\)/);
    expect(dialogTsx).toContain('className="ou-scrim ou-scrim-dialog"');
  });

  it("opens AgentMemoryDialog and AgentSkillHub cleanly in SHOWCASE mode", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_SHOWCASE", "true");
    const busMod = await import("@/lib/agentDialogBus");
    const routesMod = await import("@/vite/OfferURoutes");
    const panelMod = await import("./AgentPanel");
    const apiMod = await import("@/lib/api");
    vi.spyOn(apiMod.agentSupportApi, "skills").mockResolvedValue({
      skills: [],
      sandbox: { modes: ["read_only", "workspace_write"], default: "workspace_write", read_only_tools: [] },
    });
    vi.spyOn(apiMod.careerOsApi, "memoryLayers").mockResolvedValue({ conflicts: [], job_labels: {} } as never);
    busMod.resetAgentDialogBus();

    const { unmount } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter initialEntries={["/memory"]}>
          <routesMod.OfferURoutes />
          <panelMod.AgentPanel />
        </MemoryRouter>
      </SWRConfig>,
    );

    const memDialog = await screen.findByRole("dialog");
    expect(memDialog.textContent).toMatch(/记忆|偏好/);
    expect(screen.getByTestId("agent-memory-dialog")).toBeTruthy();

    unmount();
    busMod.resetAgentDialogBus();

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter initialEntries={["/skills"]}>
          <routesMod.OfferURoutes />
          <panelMod.AgentPanel />
        </MemoryRouter>
      </SWRConfig>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("agent-skill-hub")).toBeTruthy();
    });
    const skillDialog = screen.getByRole("dialog");
    expect(skillDialog.textContent).toMatch(/Skill Hub|技能/);
    expect(screen.queryByTestId("skill-hub-panel")).toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    busMod.resetAgentDialogBus();
  });
});

describe("A10 & A11 · clean labels and two-turn error retention", () => {
  it("keeps unknown and internal tool labels in plain Chinese without tool_manual or 字段见", () => {
    for (const toolName of ["tool_manual", "unknown_internal_step_v2", "字段见 tool_manual"]) {
      for (const status of ["running", "done"] as const) {
        const label = formatToolStep(toolName, {}, status);
        expect(label.title.length).toBeGreaterThan(0);
        expect(label.title).not.toContain("tool_manual");
        expect(label.title).not.toContain("字段见");
      }
    }
  });

  it("retains error cards on both turns after two consecutive failures", async () => {
    vi.spyOn(agentRuntimeApi, "start")
      .mockRejectedValueOnce(new Error("第一轮失败：上游 500"))
      .mockRejectedValueOnce(new Error("第二轮失败：上游 503"));

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter>
          <AgentPanel />
        </MemoryRouter>
      </SWRConfig>,
    );

    await sendPrompt("失败测试一");
    expect(await screen.findByText(/第一轮失败：上游 500/)).toBeTruthy();
    expect(screen.getAllByTestId("agent-turn-error")).toHaveLength(1);

    await sendPrompt("失败测试二");
    await waitFor(() => {
      expect(screen.getAllByTestId("agent-turn-error")).toHaveLength(2);
    });
    expect(screen.getByText(/第一轮失败：上游 500/)).toBeTruthy();
    expect(screen.getByText(/第二轮失败：上游 503/)).toBeTruthy();
  });
});
