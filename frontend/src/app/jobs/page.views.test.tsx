// 岗位页去掉「画廊」视图：切换器里不再有它；以前存过 gallery（本机 localStorage、导入的档案偏好、#/jobs?view=gallery 链接）
// 的人打开岗位页要回到默认的「列表」，不能白屏。
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core")>()),
  useTool: () => ({ data: { items: [] }, error: null, loading: false, reload: vi.fn() }),
  refreshAll: vi.fn(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...mod,
    careerOsApi: {
      ...mod.careerOsApi,
      backgroundTasks: vi.fn(async () => ({ tasks: [] })),
      triage: vi.fn(async () => ({
        daily_focus_limit: 3, total_saved_jobs: 0, signal_level: "none",
        screening_rules: {
          daily_focus_limit: 3, min_monthly_salary: null, max_monthly_salary: null, min_daily_intern_salary: null,
          work_schedule: "any", candidate_degree: null, max_intern_days_per_week: null, min_company_size: null,
          preferred_cities: [], excluded_terms: [], allow_review_categories: [],
        },
        review_category_counts: {}, focus_today: [], worth_eval: [], uncertain: [], low_priority: [],
        estimated_token_savings_pct: 0, summary: "",
      })),
    },
  };
});

import JobsPage from "./page";

const MODE_KEY = "offeru.jobs.mode.v1";
const VIEWS_KEY = "offeru.jobs.views.v1";

function renderPage() {
  return render(<MemoryRouter><JobsPage /></MemoryRouter>);
}

function modeTabs() {
  const group = screen.getByTestId("jobs-mode");
  return within(group).getAllByRole("radio");
}

describe("岗位页视图切换", () => {
  beforeEach(() => { window.localStorage.clear(); window.location.hash = "#/jobs"; });
  afterEach(() => { window.localStorage.clear(); window.location.hash = ""; });

  it("切换器只有 列表 / 表格 / 看板 / 甘特 / 日历，没有画廊", async () => {
    renderPage();
    expect(modeTabs().map((tab) => tab.textContent)).toEqual(["列表", "表格", "看板", "甘特", "日历"]);
    expect(screen.queryByText("画廊")).toBeNull();
  });

  it("本机记着 gallery 时回到列表，不白屏", async () => {
    window.localStorage.setItem(MODE_KEY, "gallery");
    window.localStorage.setItem(VIEWS_KEY, JSON.stringify({ active: "gallery", views: { gallery: { group: [] } } }));
    renderPage();
    const checked = await within(await screen.findByTestId("jobs-mode")).findByRole("radio", { checked: true });
    expect(checked.textContent).toBe("列表");
    expect(screen.getByPlaceholderText("搜索公司、岗位、城市、标签")).toBeTruthy();
    expect(window.localStorage.getItem(MODE_KEY)).toBe("list");
  });

  it("#/jobs?view=gallery 的旧链接也回到列表", async () => {
    window.localStorage.setItem(MODE_KEY, "board");
    window.location.hash = "#/jobs?view=gallery";
    renderPage();
    const checked = await within(await screen.findByTestId("jobs-mode")).findByRole("radio", { checked: true });
    expect(checked.textContent).toBe("列表");
  });
});
