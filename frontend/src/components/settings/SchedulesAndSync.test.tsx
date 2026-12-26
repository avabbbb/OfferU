import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const mocks = vi.hoisted(() => ({
  localWeb: true,
  bridgeActive: false,
  mode: "local-web" as "showcase" | "local-web" | "companion",
  status: null as Record<string, unknown> | null,
  schedules: [] as Array<Record<string, unknown>>,
  catchUpSchedules: vi.fn(async () => ({ now: "2026-12-26T10:00", executed: [{ schedule_id: 1, title: "每日简报", action_kind: "daily_briefing", summary: "done", change_id: 1, next_run_at: "2026-12-27T09:00" }], skipped: [] })),
  diagnoseCors: vi.fn(),
  resolveConflict: vi.fn(),
  statusCall: vi.fn(),
}));

vi.mock("@/lib/local/mode", () => ({ LOCAL_WEB: mocks.localWeb }));
vi.mock("@/lib/bridge", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/bridge")>();
  return { ...real, bridgeActive: () => mocks.bridgeActive };
});
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    careerOsApi: {
      ...real.careerOsApi,
      schedules: vi.fn(async () => ({ schedules: mocks.schedules })),
      catchUpSchedules: mocks.catchUpSchedules,
    },
  };
});
vi.mock("@/lib/syncClient", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/syncClient")>();
  return {
    ...real,
    syncRuntimeMode: () => mocks.mode,
    syncApi: () => ({
      status: async () => {
        mocks.statusCall();
        return mocks.status;
      },
      configure: async () => mocks.status,
      disconnect: async () => mocks.status,
      now: async () => ({ result: { pulled: 0, pushed: 0, uploaded: { objects: 0 } }, status: mocks.status }),
      resolveConflict: mocks.resolveConflict,
      diagnoseCors: mocks.diagnoseCors,
    }),
  };
});

import { BackgroundTasks } from "@/components/today/AgentBackground";
import { SchedulesPanel } from "./SchedulesPanel";
import { SyncSettingsPanel } from "./SyncSettingsPanel";

const wrap = (node: ReactNode) => render(<>{node}</>);

const schedule = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  title: "每日求职简报",
  spec: {
    cadence: "daily",
    time_of_day: "09:00",
    action_kind: "daily_briefing",
    instruction: "每天早上 9 点给我做今日求职简报",
    enabled: true,
    run_count: 2,
    last_run_at: "2026-12-25T09:00:00",
    next_run_at: "2026-12-26T09:00",
    last_summary: "今日求职简报",
    last_run_status: "failed",
    last_run_error: "网络超时",
    consecutive_failures: 1,
    retry_after: "2026-12-26T10:05",
  },
  created_at: "2026-12-20T00:00:00",
  updated_at: "2026-12-25T09:00:00",
  ...overrides,
});

beforeEach(() => {
  mocks.localWeb = true;
  mocks.bridgeActive = false;
  mocks.mode = "local-web";
  mocks.status = null;
  mocks.schedules = [];
  mocks.catchUpSchedules.mockClear();
  mocks.diagnoseCors.mockReset();
  mocks.resolveConflict.mockReset();
  mocks.statusCall.mockClear();
});
afterEach(cleanup);

describe("G-6 schedules bridge-aware local-web catch-up & receipts", () => {
  it("local-web SchedulesPanel uses honest copy, auto calls catch-up once within 60s, and renders persisted receipts", async () => {
    mocks.schedules = [schedule()];
    const { unmount } = wrap(<SchedulesPanel />);
    expect(await screen.findByText(/打开页面时自动补跑/)).toBeTruthy();
    expect(screen.queryByText(/伴侣后台会按时执行/)).toBeNull();
    await waitFor(() => expect(mocks.catchUpSchedules).toHaveBeenCalledTimes(1));
    const lastRun = await screen.findByTestId("schedule-last-run-1");
    expect(lastRun.textContent).toContain("上次运行：2026-12-25 09:00:00");
    expect(lastRun.textContent).toContain("失败：网络超时");
    expect(lastRun.textContent).toContain("2026-12-26 10:05");
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.catchUpSchedules).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("AgentBackground BackgroundTasks labels browser-only mode honestly instead of 后台在做", async () => {
    mocks.schedules = [schedule()];
    wrap(<BackgroundTasks />);
    expect(await screen.findByText("打开页面时自动补跑")).toBeTruthy();
    expect(screen.queryByText("后台在做")).toBeNull();
    expect(await screen.findByTestId("background-tasks-browser-note")).toBeTruthy();
    expect(screen.getByTestId("background-tasks").textContent).toContain("上次 失败");
    await waitFor(() => expect(mocks.catchUpSchedules).toHaveBeenCalled());
  });

  it("companion mode keeps 后台在做 copy and does not call browser catch-up", async () => {
    mocks.localWeb = false;
    mocks.bridgeActive = true;
    mocks.schedules = [schedule()];
    wrap(<BackgroundTasks />);
    expect(await screen.findByText("后台在做")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.catchUpSchedules).not.toHaveBeenCalled();
  });
});

describe("G-6 SyncSettingsPanel honest 3-mode copy, presets, CORS diagnosis & conflict UI", () => {
  it("distinguishes showcase memory-only vs local-web IndexedDB vs companion 0600 auto-sync", async () => {
    mocks.mode = "showcase";
    const first = wrap(<SyncSettingsPanel />);
    expect(await screen.findByTestId("sync-runtime-mode")).toHaveTextContent(/仅存内存/);
    first.unmount();

    mocks.mode = "local-web";
    const second = wrap(<SyncSettingsPanel />);
    const local = await screen.findByTestId("sync-runtime-mode");
    expect(local.textContent).toContain("IndexedDB");
    expect(local.textContent).not.toContain("仅存内存");
    second.unmount();

    mocks.mode = "companion";
    const third = wrap(<SyncSettingsPanel />);
    const companion = await screen.findByTestId("sync-runtime-mode");
    expect(companion.textContent).toContain("0600");
    expect(companion.textContent).toContain("自动防抖同步");
    third.unmount();
  });

  it("applies Cloudflare R2 / AWS S3 presets and runs CORS diagnosis with copyable templates", async () => {
    mocks.mode = "local-web";
    mocks.diagnoseCors.mockResolvedValue({
      ok: true,
      probe: "browser_get",
      origin: "http://127.0.0.1:7410",
      endpoint: "https://acc.r2.cloudflarestorage.com",
      bucket: "offeru-bucket",
      request_url: "https://acc.r2.cloudflarestorage.com/offeru-bucket",
      status: 403,
      allow_origin: null,
      allow_methods: null,
      allow_headers: null,
      error: null,
      cors: {
        cloudflare_r2: [{ AllowedOrigins: ["http://127.0.0.1:7410"], AllowedMethods: ["GET", "PUT"], AllowedHeaders: ["*"] }],
        aws_s3: [{ AllowedOrigins: ["http://127.0.0.1:7410"], AllowedMethods: ["GET", "PUT"], AllowedHeaders: ["*"] }],
      },
      message: "CORS 预检通过",
    });
    wrap(<SyncSettingsPanel />);
    await screen.findByTestId("sync-runtime-mode");
    fireEvent.click(screen.getByTestId("sync-preset-r2"));
    expect((screen.getByLabelText("Endpoint") as HTMLInputElement).value).toContain("r2.cloudflarestorage.com");
    fireEvent.click(screen.getByTestId("sync-advanced-toggle"));
    expect((screen.getByLabelText("区域") as HTMLInputElement).value).toBe("auto");
    fireEvent.click(screen.getByTestId("sync-preset-aws"));
    expect((screen.getByLabelText("Endpoint") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("区域") as HTMLInputElement).value).toBe("us-east-1");

    fireEvent.change(screen.getByLabelText("存储桶"), { target: { value: "offeru-bucket" } });
    fireEvent.click(screen.getByTestId("sync-preset-r2"));
    fireEvent.click(screen.getByTestId("sync-cors-diagnose"));
    await waitFor(() => expect(mocks.diagnoseCors).toHaveBeenCalledWith(expect.objectContaining({ bucket: "offeru-bucket", origin: window.location.origin })));
    expect(await screen.findByTestId("sync-cors-result")).toHaveTextContent("CORS 预检通过");
    expect(screen.getByTestId("sync-cors-probe").textContent).toContain("浏览器 GET");
    expect(screen.getByTestId("sync-cors-probe").textContent).toContain("HTTP 403");
    expect(screen.getByTestId("sync-cors-template-cloudflare_r2").textContent).toContain("127.0.0.1:7410");
    expect(screen.getByTestId("sync-cors-template-aws_s3").textContent).toContain("127.0.0.1:7410");
  });

  it("renders side-by-side conflict values and resolves 保留本机 / 采用云端", async () => {
    mocks.mode = "companion";
    const conflict = {
      uid: "u1",
      type: "job",
      fields: ["city"],
      winner: "remote",
      at: "2026-12-26T10:00:00.000Z",
      local: { data: { city: "上海" }, job: null },
      remote: { data: { city: "深圳" }, job: null },
    };
    mocks.status = {
      configured: true,
      config: { endpoint: "", bucket: "offeru-bucket", region: "auto", prefix: "offeru", pathStyle: false, accessKeyId: "ab••••yz" },
      syncing: false,
      device: "dev1",
      last_sync_at: null,
      pending: 0,
      last_result: null,
      last_error: null,
      unresolved_conflicts: [conflict],
    };
    mocks.resolveConflict.mockResolvedValue({ resolved: conflict, status: { ...mocks.status, unresolved_conflicts: [] } });
    wrap(<SyncSettingsPanel />);
    const panel = await screen.findByTestId("sync-conflicts");
    expect(panel.textContent).toContain("上海");
    expect(panel.textContent).toContain("深圳");
    fireEvent.click(screen.getByTestId("sync-keep-local-u1"));
    await waitFor(() => expect(mocks.resolveConflict).toHaveBeenCalledWith("u1", "local"));
    await waitFor(() => expect(screen.queryByTestId("sync-conflicts")).toBeNull());
    expect(screen.getByRole("status").textContent).toContain("保留本机版本");
  });
});
