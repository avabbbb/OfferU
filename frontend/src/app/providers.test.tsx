// 后端断线 / 桌面侧车失败的恢复（G1 #6、45 秒后不再重试）。
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Status = { state: "starting" | "ready" | "failed"; reason: string | null; pid: null; exit_code: null };
const api = vi.hoisted(() => ({ desktop: false, status: null as null | Status, health: vi.fn(), restart: vi.fn(async () => true) }));
vi.mock("@/lib/runtimeIdentityApi", () => ({
  isDesktopRuntime: () => api.desktop,
  getDesktopBackendStatus: async () => api.status,
  getDesktopRuntimeIdentity: async () => ({ runtime_instance_id: "x" }),
  matchesDesktopRuntimeIdentity: () => true,
  probeBackendHealth: (...args: unknown[]) => api.health(...args),
  restartDesktopBackend: () => api.restart(),
}));
vi.mock("@/lib/extensionPairing", () => ({ pairExtensionWithCompanion: async () => "no_extension" }));
vi.mock("@/lib/local/mode", () => ({
  APP_VERSION: "test",
  LOCAL_WEB: false,
  isCompanionServedRuntime: () => false,
  isLocalWebRuntime: () => false,
}));
vi.mock("@/lib/showcase", () => ({ SHOWCASE: false }));

import { BackendReadyGate, desktopFailureHint, probeRetryDelay } from "./providers";

const healthy = { status: "ok", service: "OfferU", runtime: "node", version: "test" };
const offline = () => api.health.mockRejectedValue(new TypeError("Failed to fetch"));
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const gate = () => render(<BackendReadyGate><p>workbench</p></BackendReadyGate>);
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(api, { desktop: false, status: null });
  api.health.mockReset();
  api.restart.mockClear();
});
afterEach(() => { vi.useRealTimers(); });
it("超过 45 秒仍在退避重试，后端起来就自动进入；进入后断线提示正在重连，恢复后提示消失", async () => {
  offline();
  gate();
  await wait(50_000);
  expect(screen.getByTestId("backend-ready-retry")).toBeInTheDocument();
  api.health.mockResolvedValue(healthy);
  // 旧代码：45 秒后停止重试，这里永远停在报错页。
  await wait(6_000);
  expect(screen.getByText("workbench")).toBeInTheDocument();
  expect([probeRetryDelay(0), probeRetryDelay(100)]).toEqual([250, 5_000]);
  offline();
  // 旧代码：进入后断线不再探活，各页一直报错。
  await wait(21_000);
  expect(screen.getByTestId("backend-disconnected")).toBeInTheDocument();
  api.health.mockResolvedValue(healthy);
  await wait(16_000);
  expect(screen.queryByTestId("backend-disconnected")).toBeNull();
});

it("桌面后端失败时显示具体原因，「重新检查」会让桌面壳重新拉起本地服务", async () => {
  Object.assign(api, { desktop: true, status: { state: "failed", reason: "port_in_use", pid: null, exit_code: null } });
  offline();
  gate();
  await wait(10);
  expect(screen.getByTestId("backend-ready-hint").textContent).toContain("8766 被别的程序占用");
  expect(desktopFailureHint("crashed")).toContain("自动重启");
  api.status = { state: "starting", reason: "restarting", pid: null, exit_code: null };
  api.health.mockResolvedValue(healthy);
  await act(async () => { fireEvent.click(screen.getByTestId("backend-ready-retry")); await vi.advanceTimersByTimeAsync(10); });
  // 旧代码：只重读状态，不调用重启。
  expect(api.restart).toHaveBeenCalledTimes(1);
  expect(screen.getByText("workbench")).toBeInTheDocument();
});
