import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import type { AcquisitionConfig, AcquisitionConfigSource } from "@/lib/api";

const modeState = vi.hoisted(() => ({ localWeb: false }));
const showcaseState = vi.hoisted(() => ({ showcase: false }));

vi.mock("@/lib/showcase", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/showcase")>();
  return {
    ...actual,
    get SHOWCASE() {
      return showcaseState.showcase;
    },
  };
});

vi.mock("@/lib/local/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local/mode")>();
  return {
    ...actual,
    get LOCAL_WEB() {
      return modeState.localWeb;
    },
  };
});

const apiMocks = vi.hoisted(() => ({
  config: vi.fn(),
  setSource: vi.fn(),
  setPreferences: vi.fn(),
  parseUrl: vi.fn(),
  addTenant: vi.fn(),
  patchTenant: vi.fn(),
  removeTenant: vi.fn(),
  resumeBoard: vi.fn(),
  connectionsList: vi.fn(),
  boardStatus: vi.fn(),
  boardStart: vi.fn(),
  boardCancel: vi.fn(),
  boardLogout: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    acquisitionApi: {
      config: apiMocks.config,
      setSource: apiMocks.setSource,
      setPreferences: apiMocks.setPreferences,
      parseUrl: apiMocks.parseUrl,
      addTenant: apiMocks.addTenant,
      patchTenant: apiMocks.patchTenant,
      removeTenant: apiMocks.removeTenant,
      resumeBoard: apiMocks.resumeBoard,
      enqueueBackgroundTask: vi.fn(),
      enqueueAcquisition: vi.fn(),
      wakeScheduler: vi.fn(),
    },
    connectionsApi: { list: apiMocks.connectionsList },
    boardLoginApi: {
      status: apiMocks.boardStatus,
      start: apiMocks.boardStart,
      cancel: apiMocks.boardCancel,
      logout: apiMocks.boardLogout,
    },
  };
});

import { JobSourceConnectionsCard } from "./JobSourceConnectionsCard";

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

function makeConfig(options: {
  consentAgreed?: boolean;
  bossHold?: boolean;
  bossEnabled?: boolean;
  jdPendingBadgeOverride?: boolean;
} = {}): AcquisitionConfig {
  const consentAgreed = Boolean(options.consentAgreed);
  const sources: AcquisitionConfigSource[] = SOURCE_DEFS.map(([id, label], index) => {
    const login = LOGIN_IDS.has(id);
    const boss = id === "boss";
    return {
      id,
      label,
      enabled: id === "shixiseng" || id === "feishu" || (boss && (options.bossHold === true || options.bossEnabled === true)),
      default_enabled: !login,
      requires_login: login,
      ready: true,
      note: `${label} 采集说明`,
      verification_status: boss
        ? "verified"
        : id === "zhilian"
          ? "pending_verification"
          : id === "liepin"
            ? "unknown"
            : undefined,
      badges: id === "liepin" || (id === "zhilian" && options.jdPendingBadgeOverride)
        ? ["仅列表摘要 · 待真机校准"]
        : id === "job51"
          ? ["list_summary_only"]
          : [],
      consent_required: login,
      consent_agreed: consentAgreed && login,
      manual_resume_required: Boolean(boss && options.bossHold),
      locked_until: null,
      daily_ops: id === "zhilian" ? 3 : index,
      daily_day: "2026-12-25",
      // Real API bed returns 120 for every source; the UI must still gate the
      // quota badge on requires_login so public boards never show 今日 0/120.
      daily_limit: 120,
    };
  });

  return {
    sources,
    preferences: { preferred_industries: ["internet"], expand_cross_industry: false },
    industries: INDUSTRIES,
    tenants: [
      {
        source_id: "beisen",
        key: "bytedance",
        name: "字节跳动",
        industry: "internet",
        custom: false,
        enabled: true,
        last_verified_at: "2026-12-20T10:00:00.000Z",
      },
      {
        source_id: "moka",
        key: "acme",
        name: "未校验公司",
        industry: "ai_llm",
        custom: false,
        enabled: true,
        last_verified_at: null,
      },
      {
        source_id: "ats_greenhouse",
        key: "figma",
        name: "Figma",
        industry: "enterprise_saas",
        custom: true,
        enabled: true,
        last_verified_at: null,
      },
    ],
    consent: { agreed: consentAgreed },
  };
}

function renderCard() {
  return render(
    <MemoryRouter>
      <JobSourceConnectionsCard />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  modeState.localWeb = false;
  showcaseState.showcase = false;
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
  apiMocks.connectionsList.mockResolvedValue({ ok: true, connections: [] });
  apiMocks.boardStatus.mockResolvedValue({ source: "boss", logged_in: false, login_url: "", message: "" });
  apiMocks.config.mockResolvedValue(makeConfig());
  apiMocks.setSource.mockResolvedValue({ ok: true });
  apiMocks.setPreferences.mockImplementation(async (preferences) => ({ preferences }));
  apiMocks.resumeBoard.mockResolvedValue({ ok: true });
  apiMocks.parseUrl.mockResolvedValue({
    parsed: {
      source_id: "ats_greenhouse",
      key: "figma",
      name: "Figma",
      tenant: { host: "boards.greenhouse.io", org: "figma" },
    },
  });
  apiMocks.addTenant.mockResolvedValue({
    tenant: {
      source_id: "ats_greenhouse",
      key: "figma",
      name: "Figma",
      custom: true,
      enabled: true,
      last_verified_at: null,
    },
  });
  apiMocks.patchTenant.mockImplementation(async (sourceId: string, key: string, patch: { enabled?: boolean }) => ({
    tenant: {
      source_id: sourceId,
      key,
      name: "updated",
      custom: false,
      enabled: Boolean(patch.enabled),
      last_verified_at: null,
    },
  }));
  apiMocks.removeTenant.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  modeState.localWeb = false;
  showcaseState.showcase = false;
});

describe("JobSourceConnectionsCard acquisition config", () => {
  it("renders all 14 source switches and toggles a source through acquisitionApi.setSource", async () => {
    renderCard();
    const switches = await screen.findAllByTestId(/^acq-source-toggle-/);
    expect(switches).toHaveLength(14);

    const beisen = screen.getByTestId("acq-source-toggle-beisen") as HTMLButtonElement;
    expect(beisen.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(beisen);

    await waitFor(() => expect(apiMocks.setSource).toHaveBeenCalledWith("beisen", true));
    await waitFor(() => expect(apiMocks.config.mock.calls.length).toBeGreaterThanOrEqual(2));
    await screen.findByText("北森已开启");

    const shixiseng = screen.getByTestId("acq-source-toggle-shixiseng") as HTMLButtonElement;
    fireEvent.click(shixiseng);
    await waitFor(() => expect(apiMocks.setSource).toHaveBeenCalledWith("shixiseng", false));
  });

  it("shows honest badges, daily quota hints and the Xiaohongshu manual-capture note", async () => {
    renderCard();
    const zhilian = await screen.findByTestId("acq-source-row-zhilian");
    expect(within(zhilian).getByText("仅列表摘要 · 待真机校准")).toBeTruthy();
    expect(within(zhilian).getByText("今日 3/120")).toBeTruthy();
    for (const publicId of ["shixiseng", "beisen", "feishu", "moka", "ats_greenhouse"]) {
      const row = screen.getByTestId(`acq-source-row-${publicId}`);
      expect(within(row).queryByText(/今日\s*\d+\/120/), publicId).toBeNull();
    }
    expect(within(screen.getByTestId("acq-source-row-liepin")).getByText("仅列表摘要 · 待真机校准")).toBeTruthy();
    expect(within(screen.getByTestId("acq-source-row-job51")).getByText("仅列表摘要 · 待真机校准")).toBeTruthy();
    expect(within(screen.getByTestId("acq-source-row-boss")).getByText("已验证")).toBeTruthy();
    expect(screen.getByText("小红书 · 浏览器插件安全手动存岗")).toBeTruthy();
  });

  it("blocks login boards without consent, links to the consent section and surfaces API 403 errors", async () => {
    renderCard();
    const boss = (await screen.findByTestId("acq-source-toggle-boss")) as HTMLButtonElement;
    expect(boss.disabled).toBe(true);
    const bossRow = screen.getByTestId("acq-source-row-boss");
    expect(within(bossRow).getByText(/需先同意登录态采集条款/)).toBeTruthy();
    const consentLink = within(bossRow).getByRole("link", { name: "去同意" });
    expect(consentLink.getAttribute("href")).toBe("/settings?section=collect");
    fireEvent.click(boss);
    expect(apiMocks.setSource).not.toHaveBeenCalled();

    cleanup();
    apiMocks.config.mockResolvedValue(makeConfig({ consentAgreed: true }));
    apiMocks.setSource.mockRejectedValueOnce(Object.assign(new Error("需先同意登录态采集条款"), { status: 403 }));
    renderCard();
    const zhilian = (await screen.findByTestId("acq-source-toggle-zhilian")) as HTMLButtonElement;
    expect(zhilian.disabled).toBe(false);
    fireEvent.click(zhilian);
    await waitFor(() => expect(apiMocks.setSource).toHaveBeenCalledWith("zhilian", true));
    expect(await screen.findByRole("alert")).toHaveTextContent("需先同意登录态采集条款");
  });

  it("allows disabling an already-enabled login board when consent is absent, but still blocks enabling it", async () => {
    let current = makeConfig({ bossEnabled: true, consentAgreed: false });
    apiMocks.config.mockImplementation(async () => current);
    apiMocks.setSource.mockImplementation(async (id: string, enabled: boolean) => {
      current = {
        ...current,
        sources: current.sources.map((source) => (source.id === id ? { ...source, enabled } : source)),
      };
      return { ok: true };
    });
    renderCard();
    const boss = (await screen.findByTestId("acq-source-toggle-boss")) as HTMLButtonElement;
    expect(boss.getAttribute("aria-checked")).toBe("true");
    expect(boss.disabled).toBe(false);
    const row = screen.getByTestId("acq-source-row-boss");
    expect(within(row).getByText(/可关闭该来源/)).toBeTruthy();

    fireEvent.click(boss);
    await waitFor(() => expect(apiMocks.setSource).toHaveBeenCalledWith("boss", false));
    await waitFor(() => expect(boss.getAttribute("aria-checked")).toBe("false"));
    expect(await screen.findByText("BOSS 直聘已关闭")).toBeTruthy();
    expect(boss.disabled).toBe(true);

    fireEvent.click(boss);
    expect(apiMocks.setSource).toHaveBeenCalledTimes(1);
    expect(within(screen.getByTestId("acq-source-row-boss")).getByText(/需先同意登录态采集条款/)).toBeTruthy();
  });

  it("saves preferred industries and cross-industry expansion immediately", async () => {
    renderCard();
    const internet = await screen.findByTestId("acq-industry-internet");
    expect(internet.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByTestId("acq-industry-ai_llm"));
    await waitFor(() => expect(apiMocks.setPreferences).toHaveBeenLastCalledWith({
      preferred_industries: ["internet", "ai_llm"],
      expand_cross_industry: false,
    }));
    await waitFor(() => expect(screen.getByTestId("acq-industry-ai_llm").getAttribute("aria-pressed")).toBe("true"));

    const expand = screen.getByTestId("acq-expand-cross-industry") as HTMLButtonElement;
    expect(expand.getAttribute("aria-checked")).toBe("false");
    await waitFor(() => expect(expand.disabled).toBe(false));
    fireEvent.click(expand);
    await waitFor(() => expect(apiMocks.setPreferences).toHaveBeenLastCalledWith({
      preferred_industries: ["internet", "ai_llm"],
      expand_cross_industry: true,
    }));
    await waitFor(() => expect(expand.getAttribute("aria-checked")).toBe("true"));
  });

  it("resumes a manually held login board", async () => {
    apiMocks.config.mockResolvedValue(makeConfig({ consentAgreed: true, bossHold: true }));
    renderCard();
    const resume = (await screen.findByTestId("acq-resume-boss")) as HTMLButtonElement;
    expect(resume.textContent).toContain("已处理，恢复采集");
    const row = screen.getByTestId("acq-source-row-boss");
    expect(within(row).getByText(/检测到限流或验证/)).toBeTruthy();
    fireEvent.click(resume);
    await waitFor(() => expect(apiMocks.resumeBoard).toHaveBeenCalledWith("boss"));
    await screen.findByText("BOSS 直聘已恢复采集");
  });

  it("opens the company directory drawer, filters industries, toggles tenants and deletes custom subscriptions", async () => {
    renderCard();
    fireEvent.click(await screen.findByTestId("acq-open-directory"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("字节跳动")).toBeTruthy();
    expect(within(dialog).getByText("2026-12-20 已校验")).toBeTruthy();
    expect(within(dialog).getAllByText("待校验").length).toBeGreaterThanOrEqual(2);

    fireEvent.click(within(dialog).getByTestId("acq-directory-industry-ai_llm"));
    expect(within(dialog).getByText("未校验公司")).toBeTruthy();
    expect(within(dialog).queryByText("字节跳动")).toBeNull();
    fireEvent.click(within(dialog).getByTestId("acq-directory-industry-all"));

    expect(within(dialog).queryByTestId("acq-tenant-delete-beisen-bytedance")).toBeNull();
    fireEvent.click(within(dialog).getByTestId("acq-tenant-toggle-beisen-bytedance"));
    await waitFor(() => expect(apiMocks.patchTenant).toHaveBeenCalledWith("beisen", "bytedance", { enabled: false }));

    fireEvent.click(within(dialog).getByTestId("acq-tenant-delete-ats_greenhouse-figma"));
    await waitFor(() => expect(apiMocks.removeTenant).toHaveBeenCalledWith("ats_greenhouse", "figma"));
  });

  it("parses and subscribes a pasted careers URL, and reports invalid URLs honestly", async () => {
    renderCard();
    fireEvent.click(await screen.findByTestId("acq-open-directory"));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByTestId("acq-paste-url-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "https://boards.greenhouse.io/figma" } });
    fireEvent.click(within(dialog).getByTestId("acq-paste-url-submit"));

    await waitFor(() => expect(apiMocks.parseUrl).toHaveBeenCalledWith("https://boards.greenhouse.io/figma"));
    await waitFor(() => expect(apiMocks.addTenant).toHaveBeenCalledWith({
      host: "boards.greenhouse.io",
      org: "figma",
      source_id: "ats_greenhouse",
      key: "figma",
      name: "Figma",
    }));
    expect(within(dialog).getByTestId("acq-parse-preview").textContent).toContain("已识别：Figma");
    await screen.findByText(/已识别并订阅：Figma/);
    await waitFor(() => expect(input.value).toBe(""));

    apiMocks.parseUrl.mockRejectedValueOnce(Object.assign(new Error("仅支持 https 招聘页链接"), { status: 400 }));
    fireEvent.change(input, { target: { value: "http://example.com/careers" } });
    fireEvent.click(within(dialog).getByTestId("acq-paste-url-submit"));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("仅支持 https 招聘页链接");
    expect(apiMocks.addTenant).toHaveBeenCalledTimes(1);
  });

  it("hides companion write controls in local-web and showcase modes without calling the API", async () => {
    modeState.localWeb = true;
    renderCard();
    expect(await screen.findByText(/批量采集与来源开关只在本机伴侣可用/)).toBeTruthy();
    expect(screen.queryByTestId("acq-open-directory")).toBeNull();
    expect(screen.queryAllByTestId(/^acq-source-toggle-/)).toHaveLength(0);
    expect(screen.queryByTestId("acq-expand-cross-industry")).toBeNull();
    expect(apiMocks.config).not.toHaveBeenCalled();
    expect(screen.getByText("小红书 · 浏览器插件安全手动存岗")).toBeTruthy();

    cleanup();
    modeState.localWeb = false;
    showcaseState.showcase = true;
    renderCard();
    expect(await screen.findByText(/批量采集与来源开关只在本机伴侣可用/)).toBeTruthy();
    expect(screen.queryByTestId("acq-open-directory")).toBeNull();
    expect(screen.queryAllByTestId(/^acq-source-toggle-/)).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(apiMocks.config).not.toHaveBeenCalled();

    cleanup();
    showcaseState.showcase = false;
    apiMocks.config.mockRejectedValueOnce(Object.assign(new Error("API Error: 501"), { status: 501 }));
    renderCard();
    expect(await screen.findByText(/批量采集与来源开关只在本机伴侣可用/)).toBeTruthy();
    expect(screen.queryByTestId("acq-open-directory")).toBeNull();
    expect(screen.queryAllByTestId(/^acq-source-toggle-/)).toHaveLength(0);
  });
});
