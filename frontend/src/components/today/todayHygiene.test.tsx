import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SWRConfig } from "swr";

import type { DailyTriageReportView, ProactiveSnapshot } from "@/lib/api";
import type { Change, Overview } from "@/lib/core";

const mocks = vi.hoisted(() => ({
  changes: [] as Change[],
  overview: null as Overview | null,
  proactive: null as ProactiveSnapshot | null,
  triage: null as DailyTriageReportView | null,
}));

vi.mock("@/lib/core", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...mod,
    write: vi.fn(async () => ({ ok: true })),
    refreshAll: vi.fn(async () => undefined),
    useTool: (name: string) => {
      if (name === "changes") return { data: { items: mocks.changes }, error: undefined, mutate: vi.fn() };
      if (name === "overview") return { data: mocks.overview, error: undefined, mutate: vi.fn() };
      return { data: { items: [] }, error: undefined, mutate: vi.fn() };
    },
  };
});

vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...mod,
    agentSupportApi: {
      ...mod.agentSupportApi,
      proactive: vi.fn(async () => mocks.proactive),
    },
    careerOsApi: {
      ...mod.careerOsApi,
      triage: vi.fn(async () => mocks.triage),
    },
  };
});

import { AgentDoneList, agentChanges, isInternalSystemChange } from "./AgentDoneList";
import { TodayTasks } from "./TodayTasks";
import { buildTodayQueue } from "./useTodayActions";

const SAMPLE_OVERVIEW: Overview = {
  today: "2026-12-24",
  stage: "interviewing",
  next_step: { title: "继续推进面试", why: "有待办岗位", link: "/jobs" },
  todos: {
    overdue: [],
    today: [],
    week: [
      {
        id: 101,
        type: "event",
        kind: "interview",
        title: "字节跳动后端一面",
        at: "2026-12-25T14:00:00",
        done: false,
        job_id: 1,
        created_at: "2026-12-24T10:00:00",
        updated_at: "2026-12-24T10:00:00",
      },
    ],
    later: [],
    undated: [],
  },
  jobs: { saved: 2, ready: 0, applied: 1, test: 1, interview: 0, offer: 0, rejected: 0, closed: 0 },
  recent_changes: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.overview = { ...SAMPLE_OVERVIEW };
  mocks.changes = [];
  mocks.proactive = { actions: [], insights: [] } as unknown as ProactiveSnapshot;
  mocks.triage = { focus_today: [] } as unknown as DailyTriageReportView;
});

afterEach(() => {
  cleanup();
});

describe("A12: AgentDoneList sample-workspace hygiene", () => {
  it("detects internal __offeru_* system document changes by title or summary", () => {
    expect(isInternalSystemChange({ summary: "更新笔记「__offeru_inbox_sync_state__」" })).toBe(true);
    expect(isInternalSystemChange({ summary: "更新文档", title: "__offeru_cache_v2__" })).toBe(true);
    expect(isInternalSystemChange({ summary: "新建岗位「米哈游 · AI 生态工具链研发实习生」" })).toBe(false);
  });

  it("renders >= 1 real activity item with 0 __offeru_* entries", () => {
    const now = new Date("2026-12-24T12:00:00");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
    mocks.changes = [
      {
        id: 1,
        at: "2026-12-24T10:00:00",
        actor: "邮箱",
        summary: "新建笔记「__offeru_inbox_sync_state__」",
        type: "doc",
        undone_at: null,
        batch: "mail-sync-1",
      },
      {
        id: 2,
        at: "2026-12-24T10:00:00",
        actor: "邮箱",
        summary: "新建事项「字节跳动后端一面」",
        type: "event",
        undone_at: null,
        batch: "mail-sync-1",
      },
      {
        id: 3,
        at: "2026-12-24T10:15:00",
        actor: "助手",
        summary: "更新文档「__offeru_internal_meta_1__」",
        type: "doc",
        undone_at: null,
      },
      {
        id: 4,
        at: "2026-12-24T10:20:00",
        actor: "助手",
        summary: "新建岗位「米哈游 · AI 生态工具链研发实习生」",
        type: "job",
        undone_at: null,
      },
    ];

    const visible = agentChanges(mocks.changes, now);
    expect(visible.length).toBeGreaterThanOrEqual(1);
    expect(visible.map((item) => item.id)).toEqual([2, 4]);

    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <AgentDoneList />
        </SWRConfig>
      </MemoryRouter>,
    );

    const section = screen.getByTestId("agent-done");
    const rows = section.querySelectorAll("li.ou-done");
    expect(rows.length).toBe(2);
    expect(section.textContent).not.toMatch(/__offeru_[a-z0-9_]+__/i);
    expect(section.textContent).toContain("字节跳动后端一面");
    expect(section.textContent).toContain("米哈游 · AI 生态工具链研发实习生");
    expect(section.textContent).not.toContain("共 2 项改动");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders nothing when only internal __offeru_* changes exist", () => {
    mocks.changes = [
      {
        id: 1,
        at: "2026-12-24T10:00:00",
        actor: "邮箱",
        summary: "新建笔记「__offeru_inbox_sync_state__」",
        type: "doc",
        undone_at: null,
      },
    ];
    const { container } = render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <AgentDoneList />
        </SWRConfig>
      </MemoryRouter>,
    );
    expect(container.firstChild).toBeNull();
  });
});

describe("A12: TodayTasks / useTodayActions duplicate-todo hygiene", () => {
  it("renders >= 1 distinct todo with 0 duplicate titles for sample-like proactive + triage data", async () => {
    mocks.proactive = {
      actions: [
        {
          id: "tailor_top_job:2",
          kind: "tailor_top_job",
          priority: "normal",
          title: "为「米哈游 · AI 生态工具链研发实习生」定制简历",
          reason: "匹配度 91 分，建议先做定制简历",
          button_label: "定制简历",
          prompt: "为岗位 2 定制简历",
          route: "/jobs/2",
          job_id: 2,
        },
        {
          id: "stale_application:1",
          kind: "stale_application",
          priority: "normal",
          title: "跟进「字节跳动 · 后端开发实习生」投递进度",
          reason: "已投递 9 天，建议发礼貌跟进",
          button_label: "起草跟进",
          prompt: "起草跟进邮件",
          route: "/jobs/1",
          job_id: 1,
        },
      ],
      insights: [],
    } as unknown as ProactiveSnapshot;
    mocks.triage = {
      focus_today: [
        {
          job_id: 2,
          label: "米哈游 · AI 生态工具链研发实习生",
          triage_score: 91,
          matched_signals: ["KV 前缀缓存", "评测体系"],
        },
      ],
    } as unknown as DailyTriageReportView;

    const queue = buildTodayQueue(SAMPLE_OVERVIEW, mocks.proactive, mocks.triage);
    expect(queue.length).toBeGreaterThanOrEqual(1);
    const queueTitles = queue.map((item) => item.title.trim());
    expect(new Set(queueTitles).size).toBe(queueTitles.length);

    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <TodayTasks overview={SAMPLE_OVERVIEW} />
        </SWRConfig>
      </MemoryRouter>,
    );

    let titles: string[] = [];
    await waitFor(() => {
      const tasks = screen.getAllByTestId("today-task");
      expect(tasks.length).toBe(3);
      titles = tasks.map((row) => row.querySelector(".ou-task-title")?.textContent?.trim() ?? "");
      expect(titles).toContain("准备「字节跳动后端一面」");
      expect(titles).toContain("为「米哈游 · AI 生态工具链研发实习生」定制简历");
      expect(titles).toContain("跟进「字节跳动 · 后端开发实习生」投递进度");
    });
    expect(titles.every(Boolean)).toBe(true);
    expect(new Set(titles).size).toBe(titles.length);
  });
});
