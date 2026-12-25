import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMock = vi.hoisted(() => ({
  localWeb: true,
  companionServed: false,
  buildLocalWeb: true,
}));

const configState = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  mutate: vi.fn(async () => undefined),
  updateConfig: vi.fn(async (patch: Record<string, unknown>) => {
    configState.data = {
      ...configState.data,
      ...patch,
    };
    return { message: "Config updated", config: configState.data };
  }),
}));

const apiMocks = vi.hoisted(() => ({
  testLlmConfig: vi.fn(),
  connectionsList: vi.fn(),
  boardLoginStatus: vi.fn(),
  safetyStatus: vi.fn(),
  listBackups: vi.fn(),
  privacyHygieneStatus: vi.fn(),
}));

const extPromptState = vi.hoisted(() => {
  let snapshot = { visible: true, trigger: "relay" as "relay" | "configured" | "quota" };
  return {
    set(next: { visible: boolean; trigger: "relay" | "configured" | "quota" }) {
      snapshot = next;
    },
    dismiss: vi.fn(),
    neverRemind: vi.fn(),
    report: vi.fn(),
    subscribe: () => () => undefined,
    view: () => snapshot,
  };
});

vi.mock("@/lib/local/mode", () => ({
  get LOCAL_WEB() { return runtimeMock.buildLocalWeb; },
  APP_VERSION: "0.2.0",
  OFFERU_MODE: "local-web",
  isCompanionServedRuntime: () => runtimeMock.companionServed,
  isLocalWebRuntime: () => runtimeMock.localWeb,
}));

vi.mock("@/lib/configApi", () => ({
  useConfig: () => ({ data: configState.data, mutate: configState.mutate }),
  updateConfig: (...args: [Record<string, unknown>]) => configState.updateConfig(...args),
}));

vi.mock("@/lib/local/llmTransport", () => ({
  useLlmTransportMode: () => "proxy",
  getExtensionPromptStore: () => extPromptState,
}));

vi.mock("@/lib/local/persist", () => ({
  readPersistence: async () => ({ state: "best-effort" as const, usage: 2048 }),
  requestPersistentStorage: async () => "best-effort" as const,
}));

vi.mock("@/lib/api", () => ({
  request: vi.fn(async (path: string) => {
    if (path === "/api/config/fetch-models") {
      return { success: true, models: [{ id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash" }], message: "ok" };
    }
    return {};
  }),
  testLlmConfig: (...args: unknown[]) => apiMocks.testLlmConfig(...args),
  connectionsApi: {
    list: () => apiMocks.connectionsList(),
  },
  boardLoginApi: {
    status: (source: string) => apiMocks.boardLoginStatus(source),
    start: vi.fn(),
    cancel: vi.fn(),
    logout: vi.fn(),
  },
  dataSafetyApi: {
    status: () => apiMocks.safetyStatus(),
    listBackups: () => apiMocks.listBackups(),
    privacyHygieneStatus: () => apiMocks.privacyHygieneStatus(),
    checkIntegrity: vi.fn(),
    createBackup: vi.fn(),
    stageRestore: vi.fn(),
    cancelRestore: vi.fn(),
    resetDemoData: vi.fn(),
    scrubLegacyEmailBodies: vi.fn(),
    purgeSyntheticEmailTestData: vi.fn(),
  },
  diagnosticsApi: {
    bundle: vi.fn(async () => ({})),
  },
  dataExportApi: {
    target: vi.fn(async () => ({ dir: "/tmp/offeru-export" })),
  },
}));

vi.mock("@/lib/syncClient", () => ({
  syncApi: () => ({
    status: async () => ({ configured: false, last_error: null }),
  }),
}));

vi.mock("@/lib/mailClient", () => ({
  isMailUnsupported: () => true,
  mailApi: {
    status: async () => ({ account: null }),
  },
}));

vi.mock("@/lib/local/extensionMail", () => ({
  useExtensionMail: () => [{ status: "missing", caps: {} }, vi.fn()],
}));

vi.mock("@/lib/core", () => ({
  refreshAll: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/agentConnection", async () => {
  const React = await import("react");
  const Ctx = React.createContext<{
    open: boolean;
    setOpen: (value: boolean) => void;
    connection: null;
    reportConnection: () => void;
    sync: { status: "idle"; title: string; error: string; confirmedAt: null; version: null };
    retrySync: () => void;
  } | null>(null);
  return {
    connectionTime: () => "12:00:00",
    useAgentConnection: () => {
      const ctx = React.useContext(Ctx);
      return ctx ?? {
        open: false,
        setOpen: vi.fn(),
        connection: null,
        reportConnection: vi.fn(),
        sync: { status: "idle" as const, title: "", error: "", confirmedAt: null, version: null },
        retrySync: vi.fn(),
      };
    },
    useAgentConnectionOptional: () => React.useContext(Ctx),
    AgentConnectionProvider: ({ children }: { children: React.ReactNode }) => {
      const [open, setOpen] = React.useState(true);
      return React.createElement(Ctx.Provider, {
        value: {
          open,
          setOpen,
          connection: null,
          reportConnection: () => undefined,
          sync: { status: "idle", title: "", error: "", confirmedAt: null, version: null },
          retrySync: () => undefined,
        },
      }, children);
    },
  };
});

vi.mock("@/components/settings/SyncSettingsPanel", () => ({ SyncSettingsPanel: () => <div data-testid="mock-sync-panel" /> }));
vi.mock("@/components/settings/MailSettingsPanel", () => ({ MailSettingsPanel: () => <div data-testid="mock-mail-panel" /> }));
vi.mock("@/components/settings/BuildIdentityPanel", () => ({ default: () => <div data-testid="mock-build-identity" /> }));
vi.mock("@/components/settings/FreshResetPanel", () => ({ FreshResetPanel: () => <div data-testid="mock-fresh-reset" /> }));
vi.mock("@/components/settings/SkillHubPanel", () => ({ SkillHubPanel: () => <div data-testid="mock-skill-hub" /> }));
vi.mock("@/components/settings/UserSkillsPanel", () => ({ UserSkillsPanel: () => <div data-testid="mock-user-skills" /> }));
vi.mock("@/components/settings/SchedulesPanel", () => ({ SchedulesPanel: () => <div data-testid="mock-schedules" /> }));
vi.mock("@/components/settings/SearchSettingsCard", () => ({ SearchSettingsCard: () => <div data-testid="mock-search-settings" /> }));
vi.mock("@/components/settings/PlatformConsentCard", () => ({ PlatformConsentCard: () => <div data-testid="mock-platform-consent" /> }));
vi.mock("@/components/settings/TimezoneSetting", () => ({ TimezoneSetting: () => <div data-testid="mock-timezone" /> }));
vi.mock("@/components/settings/AgentDefaultPermissionSetting", () => ({ AgentDefaultPermissionSetting: () => <div data-testid="mock-permission" /> }));
vi.mock("@/components/settings/ModelPicker", () => ({
  ModelPicker: ({ value, onChange }: { value: string; onChange: (model: string, name?: string) => void }) => (
    <input
      aria-label="选择模型"
      value={value}
      onChange={(event) => onChange(event.target.value, event.target.value)}
    />
  ),
}));
vi.mock("@/components/boss-login", () => ({ BossLoginCard: () => <div data-testid="mock-boss-login" /> }));
vi.mock("@/components/workbench/InfraControlHud", () => ({ InfraControlHud: () => <div data-testid="mock-infra-hud" /> }));
vi.mock("@/components/workbench/DemoBridgeDialog", () => ({ DemoBridgeDialog: () => null }));
vi.mock("@/components/workbench/DemoDataDialog", () => ({ DemoDataDialog: () => null }));
vi.mock("@/components/hints", () => ({ useHintsEnabled: () => [true, vi.fn()] }));
vi.mock("@/components/workbench/AgentBoard", () => ({
  AgentBoard: () => null,
  AgentConnectPrompt: () => null,
}));
vi.mock("@/components/workbench/ByoaSyncCard", () => ({
  ByoaSyncCard: () => null,
}));

import SettingsPage from "./page";
import { ExtensionInstallPrompt } from "@/components/settings/ExtensionInstallPrompt";
import { JobSourceConnectionsCard } from "@/components/settings/JobSourceConnectionsCard";
import { AgentConnectionDialog } from "@/components/workbench/AgentConnectionPanel";
import { LocalBridgeCard } from "@/components/workbench/LocalBridgeCard";
import { AgentConnectionProvider } from "@/lib/agentConnection";
import { disconnectLocalBridge } from "@/lib/bridge";

const BASE_CONFIG = {
  provider_presets: [{ id: "openai-compatible", name: "OpenAI Compatible", api_format: "openai" }],
  llm_api_configs: [],
  active_llm_config_id: "",
  disabled_llm_providers: [],
  max_concurrent_agent_runs: 3,
  agent_default_permission_mode: "edit",
  llm_fallback_to_agent: false,
  vault_status: { available: true, backend: "browser-indexeddb" },
};

const SAMPLE_CONNECTIONS = {
  ok: true,
  connections: [
    { source_id: "manual", label: "Manual", description: "手动添加", experimental: false, status: "READY", connected: true, capabilities: ["job_discovery"], last_sync: null },
    { source_id: "web", label: "Web", description: "已保存网页岗位", experimental: false, status: "READY", connected: true, capabilities: ["job_discovery"], last_sync: null },
    { source_id: "shixiseng", label: "实习僧", description: "本机采集", experimental: false, status: "READY", connected: true, capabilities: ["job_discovery"], last_sync: null },
    { source_id: "beisen", label: "北森", description: "官网公开接口", experimental: false, status: "READY", connected: true, capabilities: ["job_discovery"], last_sync: null },
    { source_id: "boss", label: "BOSS 直聘", description: "本机个人模式", experimental: true, status: "AUTH_REQUIRED", connected: false, capabilities: ["job_discovery"], last_sync: null },
  ],
};

function renderSettings(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <SettingsPage />
    </MemoryRouter>,
  );
}

describe("Settings A07 / A09 / A13 regressions", () => {
  beforeEach(() => {
    runtimeMock.localWeb = true;
    runtimeMock.companionServed = false;
    runtimeMock.buildLocalWeb = true;
    extPromptState.set({ visible: true, trigger: "relay" });
    disconnectLocalBridge();
    configState.data = { ...BASE_CONFIG };
    configState.updateConfig.mockClear();
    configState.mutate.mockClear();
    apiMocks.testLlmConfig.mockReset();
    apiMocks.connectionsList.mockResolvedValue(SAMPLE_CONNECTIONS);
    apiMocks.boardLoginStatus.mockReset().mockResolvedValue({ logged_in: false });
    apiMocks.safetyStatus.mockResolvedValue({
      database: { exists: true, filename: "offeru.db" },
      backup_count: 0,
      pending_restore: null,
    });
    apiMocks.listBackups.mockResolvedValue({ items: [], invalid: [] });
    apiMocks.privacyHygieneStatus.mockResolvedValue(null);
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ status: "ok", service: "OfferU", runtime: "node", version: "0.2.0" }), { status: 200 })) as never;
  });

  afterEach(() => {
    disconnectLocalBridge();
  });

  it("A07: ?section=sources renders 账号与来源 immediately on initial mount", () => {
    renderSettings("/settings?section=sources");
    expect(screen.getByTestId("settings-detail-accounts")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "账号与来源" })).toBeInTheDocument();
  });

  it("A07: ?section=sync renders 数据 immediately on initial mount", () => {
    renderSettings("/settings?section=sync");
    expect(screen.getByTestId("settings-detail-data")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "数据" })).toBeInTheDocument();
  });

  it("A09: 保存并连接 saves config and immediately executes test-llm, reporting pass inline", async () => {
    apiMocks.testLlmConfig.mockResolvedValue({ success: true, message: "连接成功（42ms）" });
    renderSettings("/settings?section=models");

    fireEvent.click(screen.getByRole("button", { name: "添加模型服务" }));
    fireEvent.change(screen.getByLabelText("接口地址"), { target: { value: "https://opencode.ai/inference/go/openai/v1" } });
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-test-key" } });
    fireEvent.change(screen.getByLabelText("选择模型"), { target: { value: "deepseek-v4.1-flash" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    });

    await waitFor(() => {
      expect(configState.updateConfig).toHaveBeenCalledTimes(1);
      expect(apiMocks.testLlmConfig).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText(/连接成功/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("A09: 保存并连接 shows inline failure and preserves saved config when test-llm fails", async () => {
    apiMocks.testLlmConfig.mockResolvedValue({ success: false, message: "401 Unauthorized" });
    renderSettings("/settings?section=models");

    fireEvent.click(screen.getByRole("button", { name: "添加模型服务" }));
    fireEvent.change(screen.getByLabelText("接口地址"), { target: { value: "https://opencode.ai/inference/go/openai/v1" } });
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-bad-key" } });
    fireEvent.change(screen.getByLabelText("选择模型"), { target: { value: "deepseek-v4.1-flash" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    });

    await waitFor(() => {
      expect(configState.updateConfig).toHaveBeenCalledTimes(1);
      expect(apiMocks.testLlmConfig).toHaveBeenCalledTimes(1);
    });
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent(/401 Unauthorized/);
    const savedConfigs = configState.data.llm_api_configs as Array<{ id: string; model: string }>;
    expect(savedConfigs).toHaveLength(1);
    expect(savedConfigs[0].model).toBe("deepseek-v4.1-flash");

    // Retrying after fixing key should update the existing saved config rather than duplicating it.
    apiMocks.testLlmConfig.mockResolvedValue({ success: true, message: "连接成功" });
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-good-key" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存并连接" }));
    });
    await waitFor(() => {
      expect(apiMocks.testLlmConfig).toHaveBeenCalledTimes(2);
    });
    expect(configState.data.llm_api_configs as Array<unknown>).toHaveLength(1);
  });

  it("A09: matching model display name and ID renders once without model · model", () => {
    configState.data = {
      ...BASE_CONFIG,
      active_llm_config_id: "cfg-1",
      llm_api_configs: [
        {
          id: "cfg-1",
          provider_id: "opencode-ai",
          service_name: "deepseek-v4.1-flash",
          model: "deepseek-v4.1-flash",
          base_url: "https://opencode.ai/inference/go/openai/v1",
          api_key: "sk-***",
          is_active: true,
        },
      ],
      active_llm_summary: {
        provider_id: "opencode-ai",
        service_name: "deepseek-v4.1-flash",
        model: "deepseek-v4.1-flash",
        base_url: "https://opencode.ai/inference/go/openai/v1",
        source: "active_config",
      },
    };
    renderSettings("/settings?section=models");
    expect(screen.queryByText(/deepseek-v4\.1-flash\s*·\s*deepseek-v4\.1-flash/)).toBeNull();
    expect(screen.getAllByText(/deepseek-v4\.1-flash/).length).toBeGreaterThanOrEqual(1);
  });

  it("A09 / P2-A5-09: ExtensionInstallPrompt renders as a slim in-flow banner inside main (no fixed/z-index) and respects isLocalWebRuntime", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const providersSrc = readFileSync(resolve(process.cwd(), "src/app/providers.tsx"), "utf8");
    const shellSrc = readFileSync(resolve(process.cwd(), "src/components/workbench/WorkbenchShell.tsx"), "utf8");
    expect(providersSrc).not.toContain("ExtensionInstallPrompt");
    expect(shellSrc).toContain("<ExtensionInstallPrompt />");
    expect((shellSrc.match(/<DemoModeBar \/>\s*<ExtensionInstallPrompt \/>/g) ?? []).length).toBe(2);

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, top: 0, left: 0, bottom: 900, right: 1200, width: 1200, height: 900,
      toJSON: () => ({}),
    } as DOMRect);
    try {
      const { rerender } = render(
        <MemoryRouter initialEntries={["/settings?section=about"]}>
          <main>
            <ExtensionInstallPrompt />
            <SettingsPage />
          </main>
        </MemoryRouter>,
      );

      const main = screen.getByRole("main");
      const toast = screen.getByTestId("extension-install-prompt");
      const settingsRoot = main.querySelector(".ou-settings") as HTMLElement;
      expect(main).toContainElement(toast);
      expect(toast.compareDocumentPosition(settingsRoot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      const tokens = toast.className.split(/\s+/);
      expect(tokens).not.toContain("fixed");
      expect(tokens.some((t) => /^z-/.test(t))).toBe(false);
      expect(tokens).not.toContain("top-4");
      expect(tokens).not.toContain("bottom-4");
      expect(tokens).not.toContain("left-4");
      expect(tokens).not.toContain("right-4");
      expect(tokens).not.toContain("left-1/2");
      expect(tokens).not.toContain("-translate-x-1/2");

      expect(toast).toHaveAttribute("role", "status");
      expect(screen.getByRole("link", { name: "查看安装方法" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "稍后" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "不再提醒" })).toBeInTheDocument();

      const aboutNav = screen.getByRole("button", { name: /关于/ });
      const feedbackNav = screen.getByRole("button", { name: /报告问题/ });
      fireEvent.click(aboutNav);
      fireEvent.click(feedbackNav);
      expect(screen.getByTestId("settings-detail-feedback")).toBeInTheDocument();

      // Companion-served runtime with compile-time LOCAL_WEB=true must hide the prompt.
      runtimeMock.localWeb = false;
      runtimeMock.companionServed = true;
      rerender(<ExtensionInstallPrompt />);
      expect(screen.queryByTestId("extension-install-prompt")).toBeNull();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("A09: clicking 连接本机 OfferU inside AgentConnectionDialog never stacks two dialogs", async () => {
    render(
      <AgentConnectionProvider>
        <AgentConnectionDialog />
      </AgentConnectionProvider>,
    );

    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "连接本机 OfferU" }));
    expect(await screen.findByLabelText("配对链接 / 配对码 / Token")).toBeInTheDocument();
    expect(document.querySelectorAll('[role="dialog"]').length).toBeLessThanOrEqual(1);
  });

  it("A09: standalone LocalBridgeCard still opens a single dialog", async () => {
    render(<LocalBridgeCard />);
    fireEvent.click(screen.getByRole("button", { name: "连接本机 OfferU" }));
    expect(await screen.findByLabelText("配对链接 / 配对码 / Token")).toBeInTheDocument();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });

  it("A09: Agent 最大并发数 is collapsed behind 进阶性能设置 by default", () => {
    renderSettings("/settings?section=models");
    expect(screen.queryByText("Agent 最大并发数")).toBeNull();
    const trigger = screen.getByRole("button", { name: /进阶性能设置/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Agent 最大并发数")).toBeInTheDocument();
  });

  it("A13: unbridged local-web JobSourceConnectionsCard marks companion-only sources 需本机伴侣", async () => {
    render(<JobSourceConnectionsCard />);
    await screen.findByText("实习僧");

    const manualRow = screen.getByText("Manual").closest(".ou-settings-item") as HTMLElement;
    const webRow = screen.getByText("Web").closest(".ou-settings-item") as HTMLElement;
    expect(within(manualRow).getByText("已连接")).toBeInTheDocument();
    expect(within(webRow).getByText("已连接")).toBeInTheDocument();

    const companionRows = ["实习僧", "北森", "BOSS 直聘"].map(
      (label) => screen.getByText(label).closest(".ou-settings-item") as HTMLElement,
    );
    for (const row of companionRows) {
      expect(within(row).queryByText(/已连接/)).toBeNull();
      expect(within(row).getByText("需本机伴侣")).toBeInTheDocument();
      expect(within(row).queryByRole("button", { name: "去授权" })).toBeNull();
    }
    expect(apiMocks.boardLoginStatus).not.toHaveBeenCalled();
  });

  it("A13: unbridged local-web Data panel shows IndexedDB labels and 0 offeru.db strings", async () => {
    renderSettings("/settings?section=data");
    const panel = await screen.findByTestId("settings-detail-data");
    await waitFor(() => {
      expect(apiMocks.safetyStatus).toHaveBeenCalled();
    });
    expect(panel.textContent).toContain("IndexedDB");
    expect(panel.textContent).toContain("浏览器存储");
    expect(panel.textContent).not.toContain("offeru.db");
  });

  it("A13: companion-served runtime hides local-web labels and shows offeru.db normally", async () => {
    runtimeMock.localWeb = false;
    runtimeMock.companionServed = true;
    const dataView = renderSettings("/settings?section=data");
    const panel = await screen.findByTestId("settings-detail-data");
    expect(await within(panel).findByText("offeru.db")).toBeInTheDocument();
    expect(within(panel).queryByTestId("storage-persistence")).toBeNull();
    dataView.unmount();

    renderSettings("/settings?section=models");
    expect(screen.queryByTestId("llm-transport-mode")).toBeNull();
  });

  it("A08: clicking OpenCode Go quick preset fills URL, model, and openai-compatible protocol", async () => {
    renderSettings("/settings?section=models");
    fireEvent.click(await screen.findByRole("button", { name: /添加模型服务/ }));
    const presetBtn = await screen.findByTestId("quick-preset-opencode-go");
    expect(presetBtn).toHaveTextContent("OpenCode Go");
    fireEvent.click(presetBtn);

    expect(screen.getByLabelText("接口地址")).toHaveValue("https://opencode.ai/inference/go/openai/v1");
    expect(screen.getByLabelText("选择模型")).toHaveValue("deepseek-v4.1-flash");
    fireEvent.click(screen.getByRole("button", { name: /接口协议与显示名称/ }));
    expect(screen.getByLabelText("显示名称")).toHaveValue("OpenCode Go");
  });
});
