import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SWRConfig } from "swr";

import type { InstantTriageView } from "@/lib/api";
import type { Change, Overview } from "@/lib/core";

const mocks = vi.hoisted(() => ({
  instantTriage: vi.fn(),
  seedSampleWorkspace: vi.fn(),
  goals: vi.fn(async () => ({ active: null })),
  backgroundTasks: vi.fn(async () => ({ tasks: [] })),
  composeToAgent: vi.fn(),
  write: vi.fn(),
  refreshAll: vi.fn(async () => undefined),
  config: null as Record<string, unknown> | null,
  overview: null as Overview | null,
  changes: [] as Change[],
  profileItems: [] as Array<{ name?: string }>,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...mod,
    careerOsApi: {
      ...mod.careerOsApi,
      instantTriage: mocks.instantTriage,
      seedSampleWorkspace: mocks.seedSampleWorkspace,
      goals: mocks.goals,
      backgroundTasks: mocks.backgroundTasks,
    },
    extensionApprovalsApi: { list: async () => ({ items: [] }) },
  };
});

vi.mock("@/lib/configApi", () => ({
  useConfig: () => ({ data: mocks.config, error: undefined, isLoading: false, mutate: vi.fn() }),
}));

vi.mock("@/lib/agentCompose", () => ({
  composeToAgent: mocks.composeToAgent,
}));

vi.mock("@/lib/agentStatus", () => ({
  useAgentStatus: () => ({ state: "idle", line: "", pending: [], asking: null, work: [] }),
}));

vi.mock("@/lib/core", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...mod,
    write: mocks.write,
    refreshAll: mocks.refreshAll,
    useTool: (name: string) => {
      if (name === "overview") return { data: mocks.overview, error: undefined, mutate: vi.fn(async () => mocks.overview) };
      if (name === "profile" || name === "list") return { data: { items: mocks.profileItems }, error: undefined, mutate: vi.fn() };
      if (name === "changes") return { data: { items: mocks.changes }, error: undefined, mutate: vi.fn() };
      return { data: { items: [] }, error: undefined, mutate: vi.fn() };
    },
  };
});

import TodayPage from "./page";
import { agentChanges } from "@/components/today/AgentDoneList";

const EMPTY_OVERVIEW: Overview = {
  today: "2026-12-24",
  stage: "not_started",
  next_step: { title: "存一个岗位", why: "开始吧", link: "/jobs" },
  todos: { overdue: [], today: [], week: [], later: [], undated: [] },
  jobs: { saved: 0, ready: 0, applied: 0, test: 0, interview: 0, offer: 0, rejected: 0, closed: 0 },
  recent_changes: [],
};

const SAMPLE_TRIAGE: InstantTriageView = {
  company: "字节跳动",
  title: "AI Agent 后端实习生",
  city: "杭州",
  url: "https://jobs.bytedance.com/campus/position/123",
  is_official_source: true,
  triage_score: 86,
  bucket: "focus_today",
  bucket_label: "今日精修优先",
  confidence: "high",
  tokens_used: 0,
  elapsed_ms: 4,
  extracted_skills: ["Go", "TypeScript", "AI Agent"],
  matched_signals: ["校招 / 实习通道明确", "官方招聘直投来源"],
  risk_flags: ["JD 未写明薪资范围"],
  role_delta_preview: {
    common_ground: ["扎实掌握 Go 并在真实项目里闭环交付"],
    senior_plus_one: ["+1 标尺：说清架构取舍"],
    evidence_gap: "尚未导入个人简历：拖入 PDF 后即可自动对齐。",
  },
  resume_diff_preview: {
    before_line: "参与 Go 模块开发",
    after_line: "围绕 AI Agent 后端实习生 提炼 Go 贡献",
    evidence_badge: "事实门控：仅改写你确认的经历",
  },
  duplicate_job_id: null,
  saved_job_id: null,
  ag_ui_events: [],
};

const MULTILINE_JD = "【字节跳动】AI Agent 后端实习生\n地点：杭州\n要求：熟悉 Go / TypeScript\nhttps://jobs.bytedance.com/campus/position/123";

function renderToday() {
  return render(
    <MemoryRouter>
      <SWRConfig value={{ provider: () => new Map() }}>
        <TodayPage />
      </SWRConfig>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.overview = { ...EMPTY_OVERVIEW };
  mocks.profileItems = [];
  mocks.changes = [];
  mocks.config = {
    llm_provider: "",
    llm_model: "",
    llm_api_configs: [],
    active_llm_config_id: "",
    active_llm_base_url: "",
    active_llm_api_key: "",
    ollama_base_url: "http://localhost:11434",
    disabled_llm_providers: [],
  };
  mocks.instantTriage.mockResolvedValue(SAMPLE_TRIAGE);
  mocks.write.mockResolvedValue({ record: { id: 42 }, change_id: 1, existed: false });
});

afterEach(() => {
  cleanup();
});

describe("A05: TodayEmpty multi-line IME-safe composer & zero-key instant triage", () => {
  it("preserves newlines in an auto-resizing textarea inside home-agent-composer", () => {
    renderToday();
    const form = screen.getByTestId("home-agent-composer");
    const textarea = form.querySelector("textarea");
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea!, { target: { value: MULTILINE_JD } });
    expect((textarea as HTMLTextAreaElement).value).toContain("\n");
    expect((textarea as HTMLTextAreaElement).value).toBe(MULTILINE_JD);
  });

  it("does not submit on IME composition Enter (isComposing or keyCode 229) or Shift+Enter", () => {
    renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: MULTILINE_JD } });

    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter", isComposing: true });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter", keyCode: 229 });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter", shiftKey: true });

    expect(mocks.instantTriage).not.toHaveBeenCalled();
    expect(mocks.composeToAgent).not.toHaveBeenCalled();
  });

  it("routes zero-key submit to instantTriage and renders instant-triage-card without error wall", async () => {
    renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: MULTILINE_JD } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(mocks.instantTriage).toHaveBeenCalledWith({ text: MULTILINE_JD });
    });
    expect(mocks.composeToAgent).not.toHaveBeenCalled();

    const card = await screen.findByTestId("instant-triage-card");
    expect(card.textContent).toContain("86");
    expect(card.textContent).toContain("今日精修优先");
    expect(card.textContent).toContain("字节跳动");
    expect(card.textContent).toContain("AI Agent 后端实习生");
    expect(card.textContent).toContain("官方直投");
    expect(card.textContent).toContain("JD 未写明薪资范围");
    expect(screen.queryByText(/模型服务还没配好/)).toBeNull();

    const setupLink = within(card).getByRole("link", { name: /去配置 AI 模型，解锁深度改写/ });
    expect(setupLink.getAttribute("href")).toBe("/settings?section=models");
  });

  it("treats active LLM config without API key (non-local) as zero-key", async () => {
    mocks.config = {
      llm_provider: "deepseek",
      llm_model: "deepseek-chat",
      active_llm_config_id: "cfg-1",
      llm_api_configs: [
        { id: "cfg-1", provider_id: "deepseek", service_name: "DeepSeek", base_url: "https://api.deepseek.com/v1", model: "deepseek-chat", api_key: "", is_active: true },
      ],
      disabled_llm_providers: [],
    };
    renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: MULTILINE_JD } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(mocks.instantTriage).toHaveBeenCalledTimes(1));
    expect(mocks.composeToAgent).not.toHaveBeenCalled();
  });

  it("saves parsed job with full multi-line JD when clicking 存为岗位 and calls refreshAll", async () => {
    renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: MULTILINE_JD } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    const card = await screen.findByTestId("instant-triage-card");
    fireEvent.click(within(card).getByRole("button", { name: "存为岗位" }));

    await waitFor(() => {
      expect(mocks.write).toHaveBeenCalledWith("save", {
        type: "job",
        data: expect.objectContaining({
          company: "字节跳动",
          title: "AI Agent 后端实习生",
          city: "杭州",
          status: "saved",
          url: "https://jobs.bytedance.com/campus/position/123",
          jd: MULTILINE_JD,
          score: 86,
        }),
      });
    });
    expect(mocks.refreshAll).toHaveBeenCalled();
    const jobLink = await within(card).findByRole("link", { name: /查看岗位/ });
    expect(jobLink.getAttribute("href")).toBe("/jobs/42");
  });

  it("sends to Agent on Enter when a usable LLM is configured and exposes 0-Token 秒测 button", async () => {
    mocks.config = {
      llm_provider: "deepseek",
      llm_model: "deepseek-chat",
      active_llm_config_id: "cfg-1",
      llm_api_configs: [
        { id: "cfg-1", provider_id: "deepseek", service_name: "DeepSeek", base_url: "https://api.deepseek.com/v1", model: "deepseek-chat", api_key: "sk-a****wxyz", is_active: true },
      ],
      disabled_llm_providers: [],
    };
    renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: MULTILINE_JD } });

    const instantBtn = screen.getByRole("button", { name: /0-Token 秒测/ });
    fireEvent.click(instantBtn);
    await waitFor(() => expect(mocks.instantTriage).toHaveBeenCalledWith({ text: MULTILINE_JD }));
    expect(mocks.composeToAgent).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: "帮我看看字节二面要准备什么" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    expect(mocks.composeToAgent).toHaveBeenCalledWith({ message: "帮我看看字节二面要准备什么" });
  });

  it("treats local Ollama endpoint with model and no key as configured", () => {
    mocks.config = {
      llm_provider: "ollama",
      llm_model: "qwen2.5:7b",
      active_llm_config_id: "cfg-local",
      llm_api_configs: [
        { id: "cfg-local", provider_id: "ollama", service_name: "Ollama", base_url: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b", api_key: "", is_active: true },
      ],
      disabled_llm_providers: [],
    };
    renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "你好" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    expect(mocks.composeToAgent).toHaveBeenCalledWith({ message: "你好" });
    expect(mocks.instantTriage).not.toHaveBeenCalled();
  });

  it("keeps InstantTriageCard mounted when overview updates to jobCount=1 before write('save') resolves", async () => {
    let resolveSave!: (value: unknown) => void;
    const savePromise = new Promise((resolve) => {
      resolveSave = resolve;
    });
    mocks.write.mockImplementation(() => savePromise);

    const { rerender } = renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: MULTILINE_JD } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    const card = await screen.findByTestId("instant-triage-card");
    fireEvent.click(within(card).getByRole("button", { name: "存为岗位" }));

    // Simulate write()'s internal globalMutate(["tool", ...]) updating overview to jobCount=1 BEFORE write() resolves.
    mocks.overview = {
      ...EMPTY_OVERVIEW,
      stage: "preparing",
      jobs: { ...EMPTY_OVERVIEW.jobs, saved: 1 },
    };
    rerender(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <TodayPage />
        </SWRConfig>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("instant-triage-card")).toBeTruthy();

    resolveSave({ record: { id: 42 }, change_id: 1, existed: false });
    const updatedCard = await screen.findByTestId("instant-triage-card");
    expect(await within(updatedCard).findByText("已存为岗位")).toBeTruthy();
    const jobLink = within(updatedCard).getByRole("link", { name: /查看岗位/ });
    expect(jobLink.getAttribute("href")).toBe("/jobs/42");
  });

  it("resets savedJobId and saveError when running a second instant triage", async () => {
    const secondTriage: InstantTriageView = {
      ...SAMPLE_TRIAGE,
      company: "米哈游",
      title: "AI 生态工具链研发实习生",
      city: "上海",
      url: "https://jobs.mihoyo.com/campus/position/999",
      triage_score: 91,
      saved_job_id: null,
      duplicate_job_id: null,
    };

    // First triage fails save once to populate saveError, then succeeds with job id 42.
    mocks.instantTriage.mockResolvedValueOnce(SAMPLE_TRIAGE);
    mocks.write.mockRejectedValueOnce(new Error("保存暂时失败"));
    mocks.write.mockResolvedValueOnce({ record: { id: 42 }, change_id: 1, existed: false });

    renderToday();
    const textarea = screen.getByTestId("home-agent-composer").querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: MULTILINE_JD } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    const firstCard = await screen.findByTestId("instant-triage-card");
    fireEvent.click(within(firstCard).getByRole("button", { name: "存为岗位" }));
    expect(await within(firstCard).findByRole("alert")).toBeTruthy();

    // Triage JD #2 while saveError is showing: error must clear and save button must be fresh.
    mocks.instantTriage.mockResolvedValueOnce(secondTriage);
    fireEvent.change(textarea, { target: { value: "【米哈游】AI 生态工具链研发实习生\n上海" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByTestId("instant-triage-card").textContent).toContain("米哈游");
    });
    const secondCardBeforeSave = screen.getByTestId("instant-triage-card");
    expect(within(secondCardBeforeSave).queryByRole("alert")).toBeNull();

    // Save JD #2 (succeeds as id 42), then triage JD #3: savedJobId 42 must NOT leak to JD #3.
    fireEvent.click(within(secondCardBeforeSave).getByRole("button", { name: "存为岗位" }));
    const savedLink = await within(secondCardBeforeSave).findByRole("link", { name: /查看岗位/ });
    expect(savedLink.getAttribute("href")).toBe("/jobs/42");

    const thirdTriage: InstantTriageView = {
      ...SAMPLE_TRIAGE,
      company: "小红书",
      title: "服务端开发实习生",
      city: "上海",
      url: "https://job.xiaohongshu.com/campus/position/777",
      triage_score: 79,
      saved_job_id: null,
      duplicate_job_id: null,
    };
    mocks.instantTriage.mockResolvedValueOnce(thirdTriage);
    fireEvent.change(textarea, { target: { value: "【小红书】服务端开发实习生\n上海" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(screen.getByTestId("instant-triage-card").textContent).toContain("小红书");
    });
    const thirdCard = screen.getByTestId("instant-triage-card");
    const saveBtn = within(thirdCard).getByRole("button", { name: "存为岗位" });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    expect(within(thirdCard).queryByRole("link", { name: /查看岗位/ })).toBeNull();
    expect(within(thirdCard).queryByRole("alert")).toBeNull();
  });
});

describe("A12: internal __offeru_* system documents are hidden from Today activity feeds", () => {
  const now = new Date("2026-12-24T12:00:00");
  const sampleChanges: Change[] = [
    { id: 1, at: "2026-12-24T10:00:00", actor: "邮箱", summary: "新建笔记「__offeru_inbox_sync_state__」", type: "doc", undone_at: null, batch: "mail-1" },
    { id: 2, at: "2026-12-24T10:00:00", actor: "邮箱", summary: "新建事项「字节跳动二面」", type: "event", undone_at: null, batch: "mail-1" },
    { id: 3, at: "2026-12-24T10:05:00", actor: "助手", summary: "更新文档「__offeru_custom_flag_2__」", type: "doc", undone_at: null },
    { id: 4, at: "2026-12-24T10:10:00", actor: "助手", summary: "新建岗位「米哈游 · AI 生态工具链研发实习生」", type: "job", undone_at: null },
  ];

  it("filters __offeru_inbox_sync_state__ and /^__offeru_[a-z0-9_]+__$/i out of agentChanges", () => {
    const visible = agentChanges(sampleChanges, now);
    expect(visible.map((c) => c.id)).toEqual([2, 4]);
  });

  it("hides __offeru_* entries from Agent 已经替你做了 and TodayMore RecentChanges", () => {
    mocks.profileItems = [{ name: "林沐" }];
    mocks.overview = {
      ...EMPTY_OVERVIEW,
      stage: "preparing",
      jobs: { saved: 1, ready: 0, applied: 0, test: 0, interview: 0, offer: 0, rejected: 0, closed: 0 },
      recent_changes: sampleChanges,
    };
    mocks.changes = sampleChanges;

    renderToday();
    const done = screen.getByTestId("agent-done");
    expect(done.textContent).not.toContain("__offeru_inbox_sync_state__");
    expect(done.textContent).not.toContain("__offeru_custom_flag_2__");
    expect(done.textContent).toContain("字节跳动二面");
    expect(done.textContent).toContain("米哈游");
    expect(done.textContent).not.toContain("共 2 项改动");

    fireEvent.click(screen.getByRole("button", { name: "全部改动" }));
    expect(document.body.textContent).not.toContain("__offeru_inbox_sync_state__");
    expect(document.body.textContent).not.toContain("__offeru_custom_flag_2__");
  });
});
