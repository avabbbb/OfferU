import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import type { AcquisitionConfig, JobAcquisitionTaskView } from "@/lib/api";

const modeState = vi.hoisted(() => ({ localWeb: false, showcase: false }));
const apiMocks = vi.hoisted(() => ({
  backgroundTasks: vi.fn(),
  config: vi.fn(),
  enqueueAcquisition: vi.fn(),
  wakeScheduler: vi.fn(),
}));

vi.mock("@/lib/local/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local/mode")>();
  return {
    ...actual,
    get LOCAL_WEB() {
      return modeState.localWeb;
    },
  };
});

vi.mock("@/lib/showcase", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/showcase")>();
  return {
    ...actual,
    get SHOWCASE() {
      return modeState.showcase;
    },
  };
});

vi.mock("@/lib/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core")>()),
  useTool: () => ({ data: { items: [] }, error: null, loading: false, reload: vi.fn() }),
  refreshAll: vi.fn(),
  write: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    careerOsApi: {
      ...actual.careerOsApi,
      backgroundTasks: apiMocks.backgroundTasks,
    },
    acquisitionApi: {
      config: apiMocks.config,
      enqueueAcquisition: apiMocks.enqueueAcquisition,
      wakeScheduler: apiMocks.wakeScheduler,
      setSource: vi.fn(),
      setPreferences: vi.fn(),
      parseUrl: vi.fn(),
      addTenant: vi.fn(),
      patchTenant: vi.fn(),
      removeTenant: vi.fn(),
      resumeBoard: vi.fn(),
      enqueueBackgroundTask: vi.fn(),
    },
  };
});

import JobsPage from "./page";

const SOURCE_DEFS: Array<[string, string]> = [
  ["shixiseng", "实习僧"],
  ["beisen", "北森"],
  ["feishu", "飞书招聘"],
  ["moka", "Moka"],
  ["ats_greenhouse", "Greenhouse"],
  ["ats_lever", "Lever"],
  ["ats_ashby", "Ashby"],
  ["ats_workable", "Workable"],
  ["ats_smartrecruiters", "SmartRecruiters"],
  ["ats_workday", "Workday"],
  ["boss", "BOSS 直聘"],
  ["zhilian", "智联招聘"],
  ["job51", "前程无忧 51job"],
  ["liepin", "猎聘"],
];

const LOGIN_IDS = new Set(["boss", "zhilian", "job51", "liepin"]);

const INDUSTRIES = [
  { id: "ai_llm", label: "人工智能与大模型" },
  { id: "internet", label: "互联网" },
  { id: "semiconductor_hardware", label: "半导体硬件" },
  { id: "ev_robotics", label: "新能源与机器人" },
  { id: "gaming_media", label: "游戏与媒体" },
  { id: "fintech", label: "金融科技" },
  { id: "advanced_manufacturing", label: "先进制造" },
  { id: "consumer_retail", label: "消费零售" },
  { id: "enterprise_saas", label: "企业服务" },
];

function makeLaunchConfig(options: {
  consentAgreed?: boolean;
  bossEnabled?: boolean;
  zhilianEnabled?: boolean;
  liepinEnabled?: boolean;
} = {}): AcquisitionConfig {
  const consentAgreed = Boolean(options.consentAgreed);
  return {
    sources: SOURCE_DEFS.map(([id, label]) => {
      const login = LOGIN_IDS.has(id);
      return {
        id,
        label,
        enabled: login
          ? (id === "boss" && Boolean(options.bossEnabled))
            || (id === "zhilian" && Boolean(options.zhilianEnabled))
            || (id === "liepin" && Boolean(options.liepinEnabled))
          : true,
        default_enabled: !login,
        requires_login: login,
        ready: true,
        note: `${label} 说明`,
        verification_status: id === "boss" ? "verified" : login ? "pending_verification" : undefined,
        badges: [],
        consent_required: login,
        consent_agreed: consentAgreed && login,
        manual_resume_required: false,
        locked_until: null,
        daily_ops: 0,
        daily_day: "2026-12-25",
        daily_limit: login ? 120 : 0,
      };
    }),
    preferences: { preferred_industries: ["ai_llm"], expand_cross_industry: true },
    industries: INDUSTRIES,
    tenants: [],
    consent: { agreed: consentAgreed },
  };
}

function makeTask(overrides: Partial<JobAcquisitionTaskView> = {}): JobAcquisitionTaskView {
  return {
    task_id: "task_1",
    kind: "job_acquisition",
    title: "采集岗位",
    status: "running",
    conversation_id: "",
    source_ids: ["beisen", "moka"],
    keywords: ["AI产品经理"],
    location: "上海",
    max_results: 30,
    outcome_status: null,
    total_fetched: 5,
    created_count: 3,
    skipped_count: 1,
    batch_tag: "",
    warnings: [],
    error: "",
    notification: null,
    updated_at: "2026-12-25T10:00:00.000Z",
    ...overrides,
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <JobsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  modeState.localWeb = false;
  modeState.showcase = false;
  window.localStorage.clear();
  window.location.hash = "#/jobs";
  vi.clearAllMocks();
  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false;
  }
  if (!HTMLElement.prototype.releasePointerCapture) {
    HTMLElement.prototype.releasePointerCapture = () => {};
  }
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
  apiMocks.backgroundTasks.mockResolvedValue({
    tasks: [],
    has_pending: false,
    pending_task_ids: [],
    latest_notification_failure: null,
  });
  apiMocks.config.mockResolvedValue(makeLaunchConfig());
  apiMocks.enqueueAcquisition.mockResolvedValue({ task: { id: "bgt_1" }, deduplicated: false });
  apiMocks.wakeScheduler.mockResolvedValue({ processed: [], enqueued: [] });
});

afterEach(() => {
  cleanup();
  modeState.localWeb = false;
  modeState.showcase = false;
  window.localStorage.clear();
  window.location.hash = "";
});

describe("/jobs acquisition launcher and progress banner", () => {
  it("opens the launcher from 批量采集, lists sources and submits the selected sources and keywords", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("jobs-acquisition-launch"));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByTestId("acq-launch-keywords");

    expect(within(dialog).getByText("北森")).toBeTruthy();
    expect(within(dialog).getByText("Moka")).toBeTruthy();
    expect(within(dialog).getByText("飞书招聘")).toBeTruthy();
    expect(within(dialog).getAllByText("仅列表摘要 · 待真机校准").length).toBeGreaterThanOrEqual(3);
    expect(within(dialog).getByRole("combobox", { name: "招聘类型" })).toBeTruthy();
    const tierSummary = within(dialog).getByTestId("acq-launch-tier-summary").textContent || "";
    expect(tierSummary).toContain("Tier 1");
    expect(tierSummary).toContain("人工智能与大模型");
    expect(tierSummary).toContain("自定义");
    expect(tierSummary).toContain("Tier 2");
    expect(tierSummary).toContain("跨行业扩招");

    // 登录态来源在未同意条款时不可选择
    expect((within(dialog).getByTestId("acq-launch-source-boss") as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByTestId("acq-launch-source-zhilian") as HTMLButtonElement).disabled).toBe(true);

    // 关键词必填校验
    fireEvent.click(within(dialog).getByTestId("acq-launch-submit"));
    expect(await within(dialog).findByText("请至少填写一个关键词")).toBeTruthy();
    expect(apiMocks.enqueueAcquisition).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByTestId("acq-launch-source-feishu"));
    fireEvent.change(within(dialog).getByTestId("acq-launch-keywords"), { target: { value: "AI产品经理、产品实习" } });
    fireEvent.change(within(dialog).getByTestId("acq-launch-location"), { target: { value: "北京" } });
    fireEvent.click(within(dialog).getByTestId("acq-launch-submit"));

    await waitFor(() => expect(apiMocks.enqueueAcquisition).toHaveBeenCalledTimes(1));
    const arg = apiMocks.enqueueAcquisition.mock.calls[0][0];
    expect(arg.keywords).toEqual(["AI产品经理", "产品实习"]);
    expect(arg.query).toBe("AI产品经理、产品实习");
    expect(arg.location).toBe("北京");
    expect(arg.max_results).toBe(30);
    expect(arg.hire_type).toBe("any");
    expect(arg.include_login_sources).toBe(false);
    expect(arg.include_boss).toBe(false);
    expect(arg.source_ids).toContain("beisen");
    expect(arg.source_ids).toContain("moka");
    expect(arg.source_ids).toContain("shixiseng");
    expect(arg.source_ids).not.toContain("feishu");
    expect(arg.source_ids).not.toContain("boss");

    await waitFor(() => expect(apiMocks.wakeScheduler).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const notice = await screen.findByTestId("jobs-acquisition-launch-notice");
    expect(notice.textContent).toContain("已加入采集队列");
    expect(notice.textContent).toContain("北森");
    expect(notice.textContent).not.toContain("飞书招聘");
  });

  it("allows selecting enabled login boards only after consent and sets login flags", async () => {
    apiMocks.config.mockResolvedValue(makeLaunchConfig({
      consentAgreed: true,
      bossEnabled: true,
      zhilianEnabled: true,
      liepinEnabled: false,
    }));
    renderPage();
    fireEvent.click(await screen.findByTestId("jobs-acquisition-launch"));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByTestId("acq-launch-keywords");

    const boss = within(dialog).getByTestId("acq-launch-source-boss") as HTMLButtonElement;
    const zhilian = within(dialog).getByTestId("acq-launch-source-zhilian") as HTMLButtonElement;
    const liepin = within(dialog).getByTestId("acq-launch-source-liepin") as HTMLButtonElement;
    expect(boss.disabled).toBe(false);
    expect(zhilian.disabled).toBe(false);
    expect(liepin.disabled).toBe(true);
    expect(boss.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(boss);
    expect(boss.getAttribute("aria-checked")).toBe("true");
    fireEvent.change(within(dialog).getByTestId("acq-launch-keywords"), { target: { value: "产品经理" } });
    fireEvent.click(within(dialog).getByTestId("acq-launch-submit"));

    await waitFor(() => expect(apiMocks.enqueueAcquisition).toHaveBeenCalledTimes(1));
    const arg = apiMocks.enqueueAcquisition.mock.calls[0][0];
    expect(arg.source_ids).toContain("boss");
    expect(arg.source_ids).toContain("beisen");
    expect(arg.include_login_sources).toBe(true);
    expect(arg.include_boss).toBe(true);
  });

  it("shows live queued/running source labels with realistic empty running warnings, never hardcoded 实习僧", async () => {
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [makeTask({ warnings: [] })],
      has_pending: true,
      pending_task_ids: ["task_1"],
      latest_notification_failure: null,
    });
    renderPage();
    const runningBanner = await screen.findByTestId("jobs-acquisition-banner");
    expect(runningBanner.textContent).toContain("正在采集：北森、Moka");
    expect(runningBanner.textContent).toContain("采集中");
    expect(runningBanner.textContent).not.toContain("实习僧");
    expect(screen.queryByTestId("jobs-acquisition-warnings")).toBeNull();

    cleanup();
    const queued = makeTask({ task_id: "task_queued", status: "queued", source_ids: [], warnings: [] });
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [queued],
      has_pending: true,
      pending_task_ids: [queued.task_id],
      latest_notification_failure: null,
    });
    renderPage();
    const queuedBanner = await screen.findByTestId("jobs-acquisition-banner");
    expect(queuedBanner.textContent).toContain("正在采集：多来源");
    expect(queuedBanner.textContent).toContain("排队中");
    expect(queuedBanner.textContent).not.toContain("实习僧");
  });

  it("keeps the terminal partial summary and real warnings after the task finishes, then stops polling", async () => {
    const running = makeTask({ warnings: [], updated_at: "2026-12-25T10:00:00.000Z" });
    const finished = makeTask({
      status: "completed",
      outcome_status: "partial",
      updated_at: "2026-12-25T10:01:00.000Z",
      source_ids: ["beisen", "moka", "job51"],
      total_fetched: 12,
      created_count: 8,
      skipped_count: 3,
      warnings: [
        "有 2 条岗位正文缺失或过短（<15 字），已跳过未入库。",
        "前程无忧 51job因触发限流/验证已暂停采集，需要手动恢复采集后才能继续。",
      ],
    });
    apiMocks.backgroundTasks
      .mockResolvedValueOnce({ tasks: [running], has_pending: true, pending_task_ids: [running.task_id], latest_notification_failure: null })
      .mockResolvedValueOnce({ tasks: [finished], has_pending: false, pending_task_ids: [], latest_notification_failure: null })
      .mockResolvedValue({ tasks: [finished], has_pending: false, pending_task_ids: [], latest_notification_failure: null });
    renderPage();
    const initialBanner = await screen.findByTestId("jobs-acquisition-banner");
    expect(initialBanner.textContent).toContain("正在采集：北森、Moka");
    expect(initialBanner.textContent).toContain("采集中");

    await waitFor(() => {
      const banner = screen.getByTestId("jobs-acquisition-banner");
      expect(banner.getAttribute("data-task-status")).toBe("completed");
      expect(banner.getAttribute("data-outcome-status")).toBe("partial");
      expect(banner.textContent).toContain("部分完成");
      expect(banner.textContent).toContain("采集部分完成：北森、Moka、前程无忧 51job");
      expect(banner.textContent).toContain("抓取 12 条 · 新增 8 条 · 跳过 3 条");
      expect(banner.textContent).toContain("有 2 条岗位正文缺失或过短（<15 字），已跳过未入库。");
      expect(banner.textContent).toContain("前程无忧 51job因触发限流/验证已暂停采集，需要手动恢复采集后才能继续。");
      expect(banner.textContent).not.toContain("实习僧");
    }, { timeout: 5000 });

    const callsAfterTerminal = apiMocks.backgroundTasks.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 3400));
    expect(apiMocks.backgroundTasks.mock.calls.length).toBe(callsAfterTerminal);
    expect(screen.getByTestId("jobs-acquisition-banner").textContent).toContain("有 2 条岗位正文缺失或过短");
  }, 15000);

  it("renders waiting_user_action with manual-resume guidance and dismisses it persistently", async () => {
    const waiting = makeTask({
      task_id: "task_wait",
      status: "waiting_user_action",
      outcome_status: "waiting_user_action",
      source_ids: ["zhilian"],
      keywords: ["前端实习"],
      warnings: ["智联招聘因触发限流/验证已暂停采集，需要手动恢复采集后才能继续。"],
    });
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [waiting],
      has_pending: true,
      pending_task_ids: [waiting.task_id],
      latest_notification_failure: null,
    });
    renderPage();
    const banner = await screen.findByTestId("jobs-acquisition-banner");
    expect(banner.getAttribute("data-task-status")).toBe("waiting_user_action");
    expect(banner.textContent).toContain("等待你处理");
    expect(banner.textContent).toContain("采集已暂停：智联招聘");
    expect(banner.textContent).toContain("设置 › 账号与来源");
    expect(banner.textContent).toContain("恢复采集");
    expect(banner.textContent).toContain("智联招聘因触发限流/验证已暂停采集");
    expect(banner.textContent).not.toContain("实习僧");

    fireEvent.click(screen.getByTestId("jobs-acquisition-dismiss"));
    await waitFor(() => expect(screen.queryByTestId("jobs-acquisition-banner")).toBeNull());
    expect(window.localStorage.getItem("offeru.jobs.acquisition.dismissed.v1")).toBe("task_wait");

    cleanup();
    renderPage();
    await waitFor(() => expect(apiMocks.backgroundTasks.mock.calls.length).toBeGreaterThanOrEqual(2));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(screen.queryByTestId("jobs-acquisition-banner")).toBeNull();

    cleanup();
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [makeTask({ task_id: "task_wait", status: "queued", outcome_status: null, source_ids: ["zhilian"], keywords: ["前端实习"], warnings: [] })],
      has_pending: true,
      pending_task_ids: ["task_wait"],
      latest_notification_failure: null,
    });
    renderPage();
    const resumedBanner = await screen.findByTestId("jobs-acquisition-banner");
    expect(resumedBanner.textContent).toContain("排队中");
    expect(window.localStorage.getItem("offeru.jobs.acquisition.dismissed.v1")).toBeNull();
  });

  it("prefers a newer terminal task over an older waiting_user_action task", async () => {
    const olderWaiting = makeTask({
      task_id: "task_wait_old",
      status: "waiting_user_action",
      outcome_status: "waiting_user_action",
      source_ids: ["zhilian"],
      keywords: ["前端实习"],
      updated_at: "2026-12-25T09:00:00.000Z",
      warnings: ["智联招聘因触发限流/验证已暂停采集，需要手动恢复采集后才能继续。"],
    });
    const newerCompleted = makeTask({
      task_id: "task_done_new",
      status: "completed",
      outcome_status: "partial",
      source_ids: ["beisen", "moka"],
      keywords: ["AI产品经理"],
      updated_at: "2026-12-25T10:00:00.000Z",
      total_fetched: 7,
      created_count: 5,
      skipped_count: 2,
      warnings: ["有 2 条岗位正文缺失或过短（<15 字），已跳过未入库。"],
    });
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [newerCompleted, olderWaiting],
      has_pending: true,
      pending_task_ids: [olderWaiting.task_id],
      latest_notification_failure: null,
    });
    renderPage();
    const banner = await screen.findByTestId("jobs-acquisition-banner");
    expect(banner.getAttribute("data-task-status")).toBe("completed");
    expect(banner.getAttribute("data-outcome-status")).toBe("partial");
    expect(banner.textContent).toContain("部分完成");
    expect(banner.textContent).toContain("采集部分完成：北森、Moka");
    expect(banner.textContent).toContain("抓取 7 条 · 新增 5 条 · 跳过 2 条");
    expect(banner.textContent).toContain("有 2 条岗位正文缺失或过短（<15 字），已跳过未入库。");
    expect(banner.textContent).not.toContain("等待你处理");
    expect(banner.textContent).not.toContain("智联招聘因触发限流");
    expect(banner.textContent).not.toContain("实习僧");
  });

  it("does not let a previously dismissed waiting task hide a newer completed task", async () => {
    window.localStorage.setItem("offeru.jobs.acquisition.dismissed.v1", "task_wait_masked");
    const olderWaiting = makeTask({
      task_id: "task_wait_masked",
      status: "waiting_user_action",
      outcome_status: "waiting_user_action",
      source_ids: ["zhilian"],
      updated_at: "2026-12-25T09:00:00.000Z",
      warnings: ["旧任务的限流提示"],
    });
    const newerCompleted = makeTask({
      task_id: "task_done_visible",
      status: "completed",
      outcome_status: "completed",
      source_ids: ["feishu"],
      keywords: ["产品经理"],
      updated_at: "2026-12-25T10:00:00.000Z",
      warnings: ["飞书招聘部分关键词无结果"],
    });
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [newerCompleted, olderWaiting],
      has_pending: false,
      pending_task_ids: [],
      latest_notification_failure: null,
    });
    renderPage();
    const banner = await screen.findByTestId("jobs-acquisition-banner");
    expect(banner.getAttribute("data-task-status")).toBe("completed");
    expect(banner.textContent).toContain("采集完成：飞书招聘");
    expect(banner.textContent).toContain("飞书招聘部分关键词无结果");
    expect(banner.textContent).not.toContain("旧任务的限流提示");
    expect(banner.textContent).not.toContain("等待你处理");
    expect(banner.textContent).not.toContain("实习僧");
  });

  it("still shows a newer waiting task over an older completed task", async () => {
    const olderCompleted = makeTask({
      task_id: "task_done_old",
      status: "completed",
      outcome_status: "completed",
      source_ids: ["beisen"],
      updated_at: "2026-12-25T09:00:00.000Z",
      warnings: ["旧任务的完成提示"],
    });
    const newerWaiting = makeTask({
      task_id: "task_wait_new",
      status: "waiting_user_action",
      outcome_status: "waiting_user_action",
      source_ids: ["liepin"],
      keywords: ["算法实习"],
      updated_at: "2026-12-25T10:00:00.000Z",
      warnings: ["猎聘因触发限流/验证已暂停采集，需要手动恢复采集后才能继续。"],
    });
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [newerWaiting, olderCompleted],
      has_pending: true,
      pending_task_ids: [newerWaiting.task_id],
      latest_notification_failure: null,
    });
    renderPage();
    const banner = await screen.findByTestId("jobs-acquisition-banner");
    expect(banner.getAttribute("data-task-status")).toBe("waiting_user_action");
    expect(banner.textContent).toContain("等待你处理");
    expect(banner.textContent).toContain("采集已暂停：猎聘");
    expect(banner.textContent).toContain("猎聘因触发限流/验证已暂停采集");
    expect(banner.textContent).not.toContain("旧任务的完成提示");
    expect(banner.textContent).not.toContain("实习僧");
  });

  it("renders failed terminal tasks with the real error", async () => {
    const failed = makeTask({
      status: "failed",
      outcome_status: "failed",
      source_ids: ["feishu"],
      keywords: ["产品经理"],
      error: "所有来源采集失败：飞书招聘返回 503",
      warnings: ["飞书招聘接口暂时不可用"],
    });
    apiMocks.backgroundTasks.mockResolvedValue({
      tasks: [failed],
      has_pending: false,
      pending_task_ids: [],
      latest_notification_failure: null,
    });
    renderPage();
    const banner = await screen.findByTestId("jobs-acquisition-banner");
    expect(banner.getAttribute("data-task-status")).toBe("failed");
    expect(banner.textContent).toContain("采集失败");
    expect(banner.textContent).toContain("飞书招聘");
    expect(banner.textContent).toContain("飞书招聘接口暂时不可用");
    expect(banner.textContent).not.toContain("实习僧");
    expect(screen.getByTestId("jobs-acquisition-error").textContent).toContain("所有来源采集失败：飞书招聘返回 503");
  });

  it("hides the acquisition launcher and skips acquisition API calls in local-web and showcase modes", async () => {
    modeState.localWeb = true;
    const first = renderPage();
    expect(screen.queryByTestId("jobs-acquisition-launch")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("jobs-add-toggle")).toBeTruthy());
    expect(apiMocks.backgroundTasks).not.toHaveBeenCalled();
    expect(apiMocks.config).not.toHaveBeenCalled();
    first.unmount();

    modeState.localWeb = false;
    modeState.showcase = true;
    renderPage();
    expect(screen.queryByTestId("jobs-acquisition-launch")).toBeNull();
    expect(await screen.findByTestId("jobs-add-toggle")).toBeTruthy();
    expect(apiMocks.backgroundTasks).not.toHaveBeenCalled();
    expect(apiMocks.config).not.toHaveBeenCalled();
  });

  it("treats 404/501 acquisition config as an unavailable companion notice instead of a retryable error", async () => {
    apiMocks.config.mockRejectedValueOnce(Object.assign(new Error("API Error: 501"), { status: 501 }));
    renderPage();
    fireEvent.click(await screen.findByTestId("jobs-acquisition-launch"));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByTestId("acq-launch-unavailable")).toBeTruthy();
    expect(within(dialog).getByText(/只在本机伴侣可用/)).toBeTruthy();
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "重试" })).toBeNull();
    expect((within(dialog).getByTestId("acq-launch-submit") as HTMLButtonElement).disabled).toBe(true);
  });
});
