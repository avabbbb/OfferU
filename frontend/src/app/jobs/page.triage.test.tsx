import { type ReactNode, useRef } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { useSWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "@/lib/core";
import type { DailyTriageReportView, TriagedJobItemView } from "@/lib/api";

const calls = vi.hoisted(() => ({
  jobs: [] as Job[],
  jobsTotal: null as number | null,
  events: [] as Array<Record<string, unknown>>,
  profile: { target: "AI产品经理 / 后端实习生", city: "" } as { target?: string; city?: string },
  triage: null as DailyTriageReportView | null,
  triageReject: null as Error | null,
  triagePending: false,
  releaseTriage: null as (() => void) | null,
  preview: null as unknown,
  previewReject: null as Error | null,
  saveReject: null as Error | null,
  saveResult: null as unknown,
  previewCalls: [] as Array<Record<string, unknown>>,
  saveCalls: [] as Array<Record<string, unknown>>,
  triageArgs: [] as unknown[][],
  writes: [] as Array<[string, Record<string, unknown>]>,
}));

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    useTool: (name: string, args: Record<string, unknown> = {}) => {
      if (name === "list" && args.type === "job") {
        return { data: { total: calls.jobsTotal ?? calls.jobs.length, items: calls.jobs }, error: null };
      }
      if (name === "list" && args.type === "event") {
        return { data: { total: calls.events.length, items: calls.events }, error: null };
      }
      if (name === "get" && args.type === "profile") {
        return { data: { record: calls.profile }, error: null };
      }
      if (name === "overview") {
        return { data: { today: "2026-12-25" }, error: null };
      }
      return { data: { items: [] }, error: null };
    },
    refreshAll: vi.fn(async () => undefined),
    write: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.writes.push([name, args]);
      return { record: { id: 1 } };
    }),
  };
});

vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    careerOsApi: {
      ...real.careerOsApi,
      triage: vi.fn(async (...args: unknown[]) => {
        calls.triageArgs.push(args);
        if (calls.triagePending) {
          return await new Promise<DailyTriageReportView | null>((resolve) => {
            calls.releaseTriage = () => resolve(calls.triage);
          });
        }
        if (calls.triageReject) throw calls.triageReject;
        return calls.triage;
      }),
      triagePreview: vi.fn(async (payload: Record<string, unknown>) => {
        calls.previewCalls.push(payload);
        if (calls.previewReject) throw calls.previewReject;
        return calls.preview;
      }),
      saveTriageRules: vi.fn(async (payload: Record<string, unknown>) => {
        calls.saveCalls.push(payload);
        if (calls.saveReject) throw calls.saveReject;
        return calls.saveResult;
      }),
      backgroundTasks: vi.fn(async () => ({ tasks: [], has_pending: false, pending_task_ids: [], latest_notification_failure: null })),
    },
  };
});

import { defaultState } from "@/lib/jobView";
import { JobsCalendar } from "@/components/jobs/JobsCalendar";
import { triageBucketIds } from "@/components/jobs/TriageBucketBar";
import { ymd } from "@/lib/weekCalendar";
import { calendarEventsFor, default as JobsPage } from "./page";

function FreshSWR({ children }: { children: ReactNode }) {
  const { cache } = useSWRConfig();
  const cleared = useRef(false);
  if (!cleared.current) {
    cleared.current = true;
    const store = cache as unknown as { delete?: (key: string) => boolean };
    if (typeof store.delete === "function") {
      for (const key of [...cache.keys()]) store.delete(key);
    }
  }
  return <>{children}</>;
}

function renderPage() {
  return render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
}

const rules = {
  daily_focus_limit: 3 as const,
  min_monthly_salary: null,
  max_monthly_salary: null,
  min_daily_intern_salary: null,
  work_schedule: "any" as const,
  candidate_degree: null,
  max_intern_days_per_week: null,
  min_company_size: null,
  preferred_cities: ["北京", "上海"] as string[],
  excluded_terms: [] as string[],
  allow_review_categories: [] as string[],
};

function job(id: number, over: Partial<Job> = {}): Job {
  return {
    id, type: "job", job_id: null, created_at: "2026-12-20T10:00:00", updated_at: "2026-12-20T10:00:00",
    company: `公司${id}`, title: `岗位${id}`, status: "saved", city: "北京", url: `https://jobs.example.com/${id}`, ...over,
  };
}

function item(job: Job, bucket: TriagedJobItemView["bucket"]): TriagedJobItemView {
  return {
    job_id: job.id, label: `${job.company} · ${job.title}`, company: job.company ?? "", title: job.title ?? "", city: job.city ?? "",
    status: job.status, triage_score: 80, existing_llm_score: null, bucket, confidence: "high",
    matched_signals: [], risk_flags: [], review_reasons: [], has_tailored_resume: false, expired: false,
    expiry_kind: null, rescued: false, lead_status: null, lead_evidence: [], verification: null,
    duplicate_of_job_id: null, is_official_source: true, salary_summary: null, salary_parsed: null,
    schedule_signal: { status: "unknown", evidence: null },
  };
}

function report(jobs: { focus: Job[]; worth: Job[]; uncertain?: Job[]; low?: Job[] }): DailyTriageReportView {
  const focusToday = jobs.focus.map((j) => item(j, "focus_today"));
  const worth = jobs.worth.map((j) => item(j, "worth_eval"));
  const uncertain = (jobs.uncertain ?? []).map((j) => item(j, "uncertain"));
  const low = (jobs.low ?? []).map((j) => item(j, "low_priority"));
  return {
    daily_focus_limit: 3,
    total_saved_jobs: focusToday.length + worth.length + uncertain.length + low.length,
    signal_level: "full",
    screening_rules: rules,
    review_category_counts: {},
    focus_today: focusToday,
    worth_eval: worth,
    uncertain,
    low_priority: low,
    estimated_token_savings_pct: 0,
    summary: "",
  };
}

function previewResult(jobs: Job[]) {
  const current = report({ focus: [jobs[0]], worth: [jobs[1]] });
  const preview = report({ focus: [], worth: [jobs[0]], low: [jobs[1]] });
  return {
    current,
    preview,
    diff: {
      counts_before: { focus_today: 1, worth_eval: 1, uncertain: 0, low_priority: 0 },
      counts_after: { focus_today: 0, worth_eval: 1, uncertain: 0, low_priority: 1 },
      bucket_deltas: { focus_today: -1, worth_eval: 0, uncertain: 0, low_priority: 1 },
      moved: [{ job_id: jobs[1].id, label: `${jobs[1].company} · ${jobs[1].title}`, from_bucket: "worth_eval", to_bucket: "low_priority", from_score: 80, to_score: 35, reasons: ["月薪上限 12000 低于底线 20000"] }],
    },
  };
}

beforeEach(() => {
  calls.jobs = [];
  calls.jobsTotal = null;
  calls.events = [];
  calls.profile = { target: "AI产品经理 / 后端实习生", city: "" };
  calls.triage = null;
  calls.triageReject = null;
  calls.triagePending = false;
  calls.releaseTriage = null;
  calls.preview = null;
  calls.previewReject = null;
  calls.saveReject = null;
  calls.saveResult = null;
  calls.previewCalls = [];
  calls.saveCalls = [];
  calls.triageArgs = [];
  calls.writes = [];
  window.localStorage.clear();
  window.location.hash = "#/jobs";
});

afterEach(() => {
  window.localStorage.clear();
  window.location.hash = "";
});

describe("岗位页分桶与阶段协调", () => {
  it("点击分桶自动切到想投并过滤；切到非想投清除分桶；空分桶显示当前分桶暂无岗位而不是还没有岗位", async () => {
    const j1 = job(1, { company: "字节跳动", title: "AI产品经理实习生", demo: true, verification: "official", lead_status: "needs_review" });
    const j2 = job(2, { company: "美团", title: "后端实习生" });
    const j3 = job(3, { company: "阿里", title: "运营专员", status: "applied" });
    calls.jobs = [j1, j2, j3];
    calls.triage = report({ focus: [j1], worth: [j2] });
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);

    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("1")).toBeTruthy());
    expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(3);
    expect(screen.getAllByText("演示").length).toBeGreaterThan(0);
    expect(screen.getAllByText("官网已核验").length).toBeGreaterThan(0);
    expect(screen.getAllByText("待复核").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /^进行中/ }).getAttribute("title")).toContain("分桶仅针对“想投”岗位");
    fireEvent.click(screen.getByRole("button", { name: /^进行中/ }));
    await waitFor(() => expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(1));
    expect(screen.getByText("运营专员")).toBeTruthy();

    fireEvent.click(screen.getByTestId("triage-bucket-focus_today"));
    await waitFor(() => {
      expect(within(screen.getByTestId("jobs-stage-filter")).getByRole("button", { name: /^想投/ }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(1);
    });
    expect(screen.getByText("AI产品经理实习生")).toBeTruthy();
    expect(screen.queryByText("后端实习生")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^进行中/ }));
    await waitFor(() => {
      expect(screen.getByTestId("triage-bucket-focus_today").getAttribute("aria-pressed")).toBe("false");
      expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(1);
    });

    fireEvent.click(screen.getByTestId("triage-bucket-low_priority"));
    await waitFor(() => {
      expect(screen.getByTestId("jobs-bucket-empty").textContent).toContain("当前分桶暂无岗位");
    });
    expect(screen.queryByText("还没有岗位")).toBeNull();
  });

  it("规则抽屉修改后先读空试算，不调用保存；点击保存并应用才 PUT", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    calls.preview = previewResult([j1, j2]);
    const savedReport = report({ focus: [j1], worth: [j2] });
    savedReport.daily_focus_limit = 1;
    calls.saveResult = { screening_rules: { ...rules, min_monthly_salary: 20000, daily_focus_limit: 1 }, triage: savedReport };

    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("1")).toBeTruthy());
    expect(calls.triageArgs.every((args) => args.length === 0 || args[0] === undefined)).toBe(true);
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();

    const minSalary = screen.getByLabelText("最低月薪（元/月）");
    fireEvent.change(minSalary, { target: { value: "20000" } });
    await waitFor(() => {
      expect(calls.previewCalls.some((payload) => (payload.screening_rules as Record<string, unknown>)?.min_monthly_salary === 20000)).toBe(true);
    }, { timeout: 2000 });
    expect(screen.getByTestId("triage-moved-item").textContent).toContain("公司2 · 岗位2");
    expect(calls.saveCalls).toHaveLength(0);

    fireEvent.click(screen.getByTestId("triage-rules-save"));
    await waitFor(() => expect(calls.saveCalls).toHaveLength(1));
    const saved = calls.saveCalls[0];
    expect((saved.screening_rules as Record<string, unknown>).min_monthly_salary).toBe(20000);
    expect((saved.screening_rules as Record<string, unknown>).preferred_cities).toEqual(["北京", "上海"]);
    // 未修改目标岗位 / 城市时不下发 patch，避免保存无关规则改写 profile.target / profile.city 格式。
    expect(saved.target_roles).toBeUndefined();
    expect(saved.preferred_cities).toBeUndefined();
    await waitFor(() => expect(screen.getByTestId("triage-bucket-focus_today").textContent).toContain("上限 1"));
  });

  it("日历只保留筛选后岗位事项、匹配搜索的个人事项；日历视图有筛选/搜索/重置", async () => {
    const events = [
      { id: 1, type: "event", job_id: 1, title: "字节面试", at: "2026-12-25T10:00", kind: "interview" },
      { id: 2, type: "event", job_id: 2, title: "美团笔试", at: "2026-12-25T10:00", kind: "test" },
      { id: 3, type: "event", job_id: null, title: "个人复盘", at: "2026-12-26T10:00", kind: "todo" },
    ] as unknown as Array<Record<string, unknown>>;
    const shown = [job(1, { company: "字节跳动", title: "AI产品经理" })];
    const allJobs = [shown[0], job(2, { company: "美团", title: "后端" })];
    const noFilter = { filter: { mode: "and" as const, conditions: [] } };
    expect(calendarEventsFor(events as never, allJobs, noFilter, "").map((e) => e.id)).toEqual([1, 2, 3]);
    expect(calendarEventsFor(events as never, shown, noFilter, "").map((e) => e.id)).toEqual([1, 3]);
    expect(calendarEventsFor(events as never, shown, noFilter, "字节").map((e) => e.id)).toEqual([1]);
    expect(calendarEventsFor(events as never, [] as Job[], noFilter, "个人").map((e) => e.id)).toEqual([3]);
    const withFilter = { filter: { mode: "and" as const, conditions: [{ field: "status" as const, op: "is" as const, value: ["saved"] }] } };
    expect(calendarEventsFor(events as never, allJobs, withFilter, "").map((e) => e.id)).toEqual([1, 2]);

    calls.jobs = allJobs;
    calls.events = events;
    calls.triage = report({ focus: [allJobs[0]], worth: [allJobs[1]] });
    window.localStorage.setItem("offeru.jobs.mode.v1", "calendar");
    window.location.hash = "#/jobs?view=calendar";
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    expect(await screen.findByTestId("jobs-calendar")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /筛选/ }).some((el) => el.getAttribute("aria-haspopup") === "dialog")).toBe(true);
    expect(screen.getByRole("button", { name: /搜索/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /重置/ })).toBeTruthy();
  });

  it("日历筛选后没有事项时显示 filteredCount/totalCount 空态并调用清除筛选，live region 不含按钮", () => {
    const clear = vi.fn();
    render(<JobsCalendar events={[]} totalCount={3} filteredCount={0} filterActive onClearFilter={clear} />);
    const empty = screen.getByTestId("calendar-filter-empty");
    expect(empty.textContent).toContain("0 / 3");
    const status = within(empty).getByRole("status");
    expect(status.textContent).toContain("0 / 3");
    expect(within(status).queryByRole("button")).toBeNull();
    fireEvent.click(within(empty).getByRole("button", { name: "清除筛选" }));
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("没有筛选条件时（加载中或超过 500 岗位）不显示误导性的筛选空态", () => {
    render(<JobsCalendar events={[]} totalCount={3} filteredCount={0} filterActive={false} />);
    expect(screen.queryByTestId("calendar-filter-empty")).toBeNull();
  });

  it("列表切换阶段后批量选择只作用于当前可见岗位", async () => {
    const j1 = job(1, { status: "saved" });
    const j2 = job(2, { status: "applied" });
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(2));
    fireEvent.click(screen.getByLabelText("选中 公司1 岗位1"));
    expect(await screen.findByTestId("jobs-bulk-bar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^进行中/ }));
    await waitFor(() => expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull());
  });

  it("规则抽屉清空目标与城市发送空数组；试算完成前禁止保存；保存后重开为空", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.profile = { target: "AI PM / 后端实习生", city: "北京 / 上海" };
    calls.triage = report({ focus: [j1], worth: [j2] });
    calls.preview = previewResult([j1, j2]);
    const clearedReport = report({ focus: [j1], worth: [j2] });
    clearedReport.screening_rules = { ...rules, preferred_cities: [] };
    calls.saveResult = { screening_rules: clearedReport.screening_rules, triage: clearedReport };

    const view = render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    const targetInput = screen.getByLabelText("目标岗位（用 / 或、分隔）") as HTMLInputElement;
    const cityInput = screen.getByLabelText("意向城市（用 / 或、分隔）") as HTMLInputElement;
    expect(targetInput.value).toBe("AI PM / 后端实习生");
    expect(cityInput.value).toBe("北京 / 上海");

    fireEvent.change(targetInput, { target: { value: "" } });
    fireEvent.change(cityInput, { target: { value: "" } });
    expect((screen.getByTestId("triage-rules-save") as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => {
      expect(calls.previewCalls.some((payload) =>
        Array.isArray(payload.target_roles) && (payload.target_roles as unknown[]).length === 0
        && Array.isArray(payload.preferred_cities) && (payload.preferred_cities as unknown[]).length === 0)).toBe(true);
    }, { timeout: 2000 });
    await waitFor(() => expect((screen.getByTestId("triage-rules-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("triage-rules-save"));
    await waitFor(() => expect(calls.saveCalls).toHaveLength(1));
    expect(calls.saveCalls[0].target_roles).toEqual([]);
    expect(calls.saveCalls[0].preferred_cities).toEqual([]);
    expect((calls.saveCalls[0].screening_rules as Record<string, unknown>).preferred_cities).toEqual([]);
    await waitFor(() => expect(screen.queryByTestId("triage-rules-drawer")).toBeNull());

    calls.profile = { target: "", city: "" };
    view.rerender(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    await waitFor(() => {
      expect((screen.getByLabelText("目标岗位（用 / 或、分隔）") as HTMLInputElement).value).toBe("");
      expect((screen.getByLabelText("意向城市（用 / 或、分隔）") as HTMLInputElement).value).toBe("");
    });
  });

  it("试算失败时清空旧预览并禁用保存，重试成功后恢复", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    calls.preview = previewResult([j1, j2]);
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    const minSalary = screen.getByLabelText("最低月薪（元/月）");
    fireEvent.change(minSalary, { target: { value: "20000" } });
    await waitFor(() => expect(screen.getByTestId("triage-moved-item")).toBeTruthy(), { timeout: 2000 });

    calls.previewReject = new Error("试算服务暂时不可用");
    fireEvent.change(minSalary, { target: { value: "21000" } });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("试算服务暂时不可用"), { timeout: 2000 });
    expect(screen.queryByTestId("triage-moved-item")).toBeNull();
    expect((screen.getByTestId("triage-rules-save") as HTMLButtonElement).disabled).toBe(true);

    calls.previewReject = null;
    fireEvent.click(screen.getByRole("button", { name: "重试试算" }));
    await waitFor(() => expect(screen.getByTestId("triage-moved-item")).toBeTruthy(), { timeout: 2000 });
    await waitFor(() => expect((screen.getByTestId("triage-rules-save") as HTMLButtonElement).disabled).toBe(false));
  });

  it("profile 晚于 triage 返回时回填未编辑过的目标与城市字段", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.profile = {};
    const coldReport = report({ focus: [j1], worth: [j2] });
    coldReport.screening_rules = { ...rules, preferred_cities: [] };
    calls.triage = coldReport;
    calls.preview = previewResult([j1, j2]);

    const view = render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    expect((screen.getByLabelText("目标岗位（用 / 或、分隔）") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("意向城市（用 / 或、分隔）") as HTMLInputElement).value).toBe("");

    calls.profile = { target: "AI产品经理", city: "杭州" };
    view.rerender(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => {
      expect((screen.getByLabelText("目标岗位（用 / 或、分隔）") as HTMLInputElement).value).toBe("AI产品经理");
      expect((screen.getByLabelText("意向城市（用 / 或、分隔）") as HTMLInputElement).value).toBe("杭州");
    });
  });

  it("profile 晚到时已触碰后清空的字段仍按脏字段提交空值，不被旧基线吞掉", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.profile = {};
    const coldReport = report({ focus: [j1], worth: [j2] });
    coldReport.screening_rules = { ...rules, preferred_cities: [] };
    calls.triage = coldReport;
    calls.preview = previewResult([j1, j2]);

    const view = renderPage();
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    const targetInput = screen.getByLabelText("目标岗位（用 / 或、分隔）");
    const cityInput = screen.getByLabelText("意向城市（用 / 或、分隔）");
    fireEvent.change(targetInput, { target: { value: "临时" } });
    fireEvent.change(targetInput, { target: { value: "" } });
    fireEvent.change(cityInput, { target: { value: "临时" } });
    fireEvent.change(cityInput, { target: { value: "" } });
    // 等第一次试算彻底落定，再模拟 profile 晚到，确保测试覆盖「旧预览 vs 新保存载荷」的竞态。
    await waitFor(() => expect((screen.getByTestId("triage-rules-save") as HTMLButtonElement).disabled).toBe(false), { timeout: 2000 });
    const previewsBefore = calls.previewCalls.length;
    calls.saveResult = { screening_rules: { ...rules, preferred_cities: [] }, triage: coldReport };

    calls.profile = { target: "AI产品经理", city: "杭州" };
    view.rerender(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => {
      expect((screen.getByLabelText("目标岗位（用 / 或、分隔）") as HTMLInputElement).value).toBe("");
      expect((screen.getByLabelText("意向城市（用 / 或、分隔）") as HTMLInputElement).value).toBe("");
    }, { timeout: 2000 });
    await waitFor(() => {
      expect(calls.previewCalls.length).toBeGreaterThan(previewsBefore);
      const last = calls.previewCalls[calls.previewCalls.length - 1];
      expect(Array.isArray(last.target_roles) && (last.target_roles as unknown[]).length === 0).toBe(true);
      expect(Array.isArray(last.preferred_cities) && (last.preferred_cities as unknown[]).length === 0).toBe(true);
    }, { timeout: 2000 });
    await waitFor(() => expect((screen.getByTestId("triage-rules-save") as HTMLButtonElement).disabled).toBe(false), { timeout: 2000 });
    fireEvent.click(screen.getByTestId("triage-rules-save"));
    await waitFor(() => expect(calls.saveCalls).toHaveLength(1));
    expect(calls.saveCalls[0].target_roles).toEqual([]);
    expect(calls.saveCalls[0].preferred_cities).toEqual([]);
  });

  it("超过 500 个岗位时说明分桶统计全部岗位，并避免空分桶误导", async () => {
    const shown = job(1);
    const beyond = job(999);
    calls.jobs = [shown];
    calls.jobsTotal = 600;
    calls.triage = report({ focus: [beyond, job(998)], worth: [] });
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("2")).toBeTruthy());
    expect(screen.getByTestId("triage-bucket-bar").textContent).toContain("分桶数量按全部岗位统计，但列表只加载了前 500 个");
    fireEvent.click(screen.getByTestId("triage-bucket-focus_today"));
    await waitFor(() => expect(screen.getByTestId("jobs-bucket-empty").textContent).toContain("当前分桶岗位未出现在已加载列表"));
  });

  it("表格视图渲染徽标并挂载共享批量栏", async () => {
    const j1 = job(1, { demo: true, verification: "official", lead_status: "needs_review" });
    calls.jobs = [j1];
    calls.triage = report({ focus: [j1], worth: [] });
    window.localStorage.setItem("offeru.jobs.mode.v1", "table");
    window.location.hash = "#/jobs?view=table";
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    expect(await screen.findByTestId("jobs-row")).toBeTruthy();
    expect(screen.getByTestId("job-badges").textContent).toContain("演示");
    expect(screen.getByTestId("job-badges").textContent).toContain("官网已核验");
    fireEvent.click(screen.getByLabelText("选中 公司1 岗位1"));
    expect(await screen.findByTestId("jobs-bulk-bar")).toBeTruthy();
  });

  it("行内救回只出现在可救回岗位，重复/截止已过/手动失效给出对应指引", async () => {
    const j1 = job(1);
    const j2 = job(2);
    const j3 = job(3);
    const j4 = job(4);
    calls.jobs = [j1, j2, j3, j4];
    const r = report({ focus: [], worth: [] });
    r.low_priority = [
      { ...item(j1, "low_priority"), duplicate_of_job_id: 9 },
      { ...item(j2, "low_priority"), expiry_kind: "date" },
      { ...item(j3, "low_priority"), expiry_kind: "manual" },
      item(j4, "low_priority"),
    ];
    calls.triage = r;
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(4));
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-low_priority")).getByText("4")).toBeTruthy());
    expect(screen.getAllByTestId("job-row-rescue")).toHaveLength(1);
    expect(screen.getByTestId("job-row-duplicate").textContent).toContain("查看原岗位");
    expect(screen.getByText("更新截止日")).toBeTruthy();
    const rescueButton = screen.getByTestId("job-row-rescue");
    expect(within(rescueButton.closest(".jb-row-wrap") as HTMLElement).getByLabelText("选中 公司4 岗位4")).toBeTruthy();
  });

  it("分桶内搜索无结果按搜索筛选空态展示，且报告缺失时不过滤岗位", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(2));
    fireEvent.click(screen.getByTestId("triage-bucket-focus_today"));
    await waitFor(() => expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("搜索岗位"), { target: { value: "根本不存在的岗位" } });
    await waitFor(() => expect(screen.getByTestId("jobs-filter-empty")).toBeTruthy());
    expect(screen.queryByTestId("jobs-bucket-empty")).toBeNull();
    expect(triageBucketIds(null, "focus_today")).toBeNull();
  });

  it("分桶基线加载失败时抽屉展示错误与重试，不永久卡在正在试算", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.triageReject = new Error("分桶接口故障");
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId("triage-bucket-status").textContent).toContain("分桶加载失败：分桶接口故障"));
    expect((screen.getByTestId("triage-bucket-focus_today") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    const missing = await screen.findByTestId("triage-rules-report-missing");
    const missingAlert = within(missing).getByRole("alert");
    expect(missingAlert.textContent).toContain("分桶接口故障");
    expect(within(missingAlert).queryByRole("button")).toBeNull();
    expect(screen.queryByText("正在试算…")).toBeNull();
    expect((screen.getByLabelText("最低月薪（元/月）") as HTMLInputElement).disabled).toBe(true);

    calls.triageReject = null;
    calls.triage = report({ focus: [j1], worth: [j2] });
    calls.preview = previewResult([j1, j2]);
    fireEvent.click(screen.getByRole("button", { name: "重新加载基线" }));
    await waitFor(() => expect(screen.queryByTestId("triage-rules-report-missing")).toBeNull());
    await waitFor(() => expect(calls.previewCalls.length).toBeGreaterThan(0), { timeout: 2000 });
    expect((screen.getByLabelText("最低月薪（元/月）") as HTMLInputElement).disabled).toBe(false);
  });

  it("只从 profile.city 回退展示城市时，保存无关规则不会把旧城市写进 screening_rules", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.profile = { target: "AI产品经理", city: "北京" };
    const r = report({ focus: [j1], worth: [j2] });
    r.screening_rules = { ...rules, preferred_cities: [] };
    calls.triage = r;
    calls.preview = previewResult([j1, j2]);
    calls.saveResult = { screening_rules: { ...rules, preferred_cities: [], min_monthly_salary: 20000 }, triage: r };

    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(within(screen.getByTestId("triage-bucket-focus_today")).getByText("1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    expect((screen.getByLabelText("意向城市（用 / 或、分隔）") as HTMLInputElement).value).toBe("北京");
    fireEvent.change(screen.getByLabelText("最低月薪（元/月）"), { target: { value: "20000" } });
    await waitFor(() => {
      expect(calls.previewCalls.some((payload) => (payload.screening_rules as Record<string, unknown>).min_monthly_salary === 20000)).toBe(true);
    }, { timeout: 2000 });
    const previewPayload = calls.previewCalls.find((payload) => (payload.screening_rules as Record<string, unknown>).min_monthly_salary === 20000)!;
    expect((previewPayload.screening_rules as Record<string, unknown>).preferred_cities).toEqual([]);
    expect(previewPayload.preferred_cities).toBeUndefined();
    await waitFor(() => expect((screen.getByTestId("triage-rules-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("triage-rules-save"));
    await waitFor(() => expect(calls.saveCalls).toHaveLength(1));
    expect((calls.saveCalls[0].screening_rules as Record<string, unknown>).preferred_cities).toEqual([]);
    expect(calls.saveCalls[0].preferred_cities).toBeUndefined();
  });

  it("分桶加载中展示状态并禁用分桶按钮", async () => {
    calls.triagePending = true;
    calls.jobs = [job(1)];
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId("triage-bucket-status").textContent).toContain("正在加载分桶"));
    const chip = screen.getByTestId("triage-bucket-focus_today") as HTMLButtonElement;
    expect(chip.disabled).toBe(true);
    expect(chip.getAttribute("title")).toBe("正在加载分桶");
    calls.triagePending = false;
    calls.releaseTriage?.();
    await waitFor(() => expect(screen.getByTestId("triage-bucket-status").textContent).not.toContain("正在加载分桶"));
  });

  it("刷新后分桶基线丢失会清除已选分桶，避免保留过期筛选", async () => {
    const j1 = job(1);
    calls.jobs = [j1];
    calls.triage = report({ focus: [j1], worth: [] });
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect(screen.getAllByTestId("jobs-list-row")).toHaveLength(1));
    await waitFor(() => expect((screen.getByTestId("triage-bucket-focus_today") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("triage-bucket-focus_today"));
    await waitFor(() => expect(screen.getByTestId("triage-bucket-focus_today").getAttribute("aria-pressed")).toBe("true"));
    calls.triage = null;
    fireEvent.click(screen.getByTestId("triage-refresh"));
    await waitFor(() => {
      expect(screen.getByTestId("triage-bucket-focus_today").getAttribute("aria-pressed")).toBe("false");
      expect((screen.getByTestId("triage-bucket-focus_today") as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it("已有分桶基线时刷新失败显示错误与重试并保留上次结果", async () => {
    const j1 = job(1);
    calls.jobs = [j1];
    calls.triage = report({ focus: [j1], worth: [] });
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect((screen.getByTestId("triage-bucket-focus_today") as HTMLButtonElement).disabled).toBe(false));
    calls.triageReject = new Error("刷新超时");
    fireEvent.click(screen.getByTestId("triage-refresh"));
    const alert = await screen.findByTestId("triage-bucket-refresh-error");
    expect(alert.textContent).toContain("分桶刷新失败：刷新超时");
    expect(screen.getByTestId("triage-bucket-focus_today").textContent).toContain("1");
    calls.triageReject = null;
    fireEvent.click(within(screen.getByTestId("triage-bucket-bar")).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByTestId("triage-bucket-refresh-error")).toBeNull());
  });

  it("日历展示并按时段排列斜杠与中文日期事项", async () => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const d = now.getDate();
    const j1 = job(1);
    const events = [
      { id: 1, type: "event", job_id: 1, title: "斜杠面试", at: `${y}/${pad(m)}/${pad(d)}T10:00`, kind: "interview" },
      { id: 2, type: "event", job_id: 1, title: "中文笔试", at: `${y}年${m}月${d}日 20:00`, kind: "test" },
      { id: 3, type: "event", job_id: 1, title: "无空格中文面试", at: `${y}年${m}月${d}日14:00`, kind: "interview" },
    ] as unknown as Array<Record<string, unknown>>;
    calls.jobs = [j1];
    calls.events = events;
    calls.triage = report({ focus: [], worth: [j1] });
    window.localStorage.setItem("offeru.jobs.mode.v1", "calendar");
    window.location.hash = "#/jobs?view=calendar";
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    expect(await screen.findByTestId("jobs-calendar")).toBeTruthy();
    expect(screen.getByText("斜杠面试").closest("article")?.textContent).toContain("10:00");
    expect(screen.getByText("中文笔试").closest("article")?.textContent).toContain("20:00");
    expect(screen.getByText("无空格中文面试").closest("article")?.textContent).toContain("14:00");
  });

  it("表格视图切换筛选后剔除不可见选择", async () => {
    const j1 = job(1, { company: "字节跳动", title: "AI产品经理实习生" });
    const j2 = job(2, { company: "美团", title: "后端实习生" });
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    window.localStorage.setItem("offeru.jobs.mode.v1", "table");
    window.location.hash = "#/jobs?view=table";
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    expect(await screen.findAllByTestId("jobs-row")).toHaveLength(2);
    fireEvent.click(screen.getByLabelText("选中 字节跳动 AI产品经理实习生"));
    expect(await screen.findByTestId("jobs-bulk-bar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    fireEvent.change(screen.getByLabelText("搜索岗位"), { target: { value: "美团" } });
    await waitFor(() => expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull());
    fireEvent.change(screen.getByLabelText("搜索岗位"), { target: { value: "" } });
    await waitFor(() => expect(screen.getAllByTestId("jobs-row").length).toBeGreaterThan(0));
    expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull();
    expect((screen.getByLabelText("选中 字节跳动 AI产品经理实习生") as HTMLInputElement).checked).toBe(false);
  });

  it("表格视图折叠分组后剔除不可见选择，展开后不再勾选", async () => {
    const j1 = job(1, { company: "字节跳动", title: "AI产品经理实习生" });
    const j2 = job(2, { company: "美团", title: "后端实习生" });
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    const state = defaultState();
    state.views.table = { ...state.views.table, group: ["company"] };
    window.localStorage.setItem("offeru.jobs.views.v1", JSON.stringify(state));
    window.localStorage.setItem("offeru.jobs.mode.v1", "table");
    window.location.hash = "#/jobs?view=table";
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    expect(await screen.findAllByTestId("jobs-row")).toHaveLength(2);
    fireEvent.click(screen.getByLabelText("选中 字节跳动 AI产品经理实习生"));
    expect(await screen.findByTestId("jobs-bulk-bar")).toBeTruthy();
    const head = screen.getAllByTestId("group-head").find((el) => el.textContent?.includes("字节跳动"));
    expect(head).toBeTruthy();
    fireEvent.click(head!);
    await waitFor(() => expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull());
    fireEvent.click(head!);
    const checkbox = await screen.findByLabelText("选中 字节跳动 AI产品经理实习生") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
  });

  it("保存失败后修改任一字段会清除旧保存错误", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    calls.preview = previewResult([j1, j2]);
    calls.saveReject = new Error("保存服务不可用");
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect((screen.getByTestId("triage-bucket-focus_today") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("triage-moved-item")).toBeTruthy(), { timeout: 2000 });
    fireEvent.click(screen.getByTestId("triage-rules-save"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("保存服务不可用"));
    fireEvent.change(screen.getByLabelText("最低月薪（元/月）"), { target: { value: "20000" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("抽屉打开时基线刷新失败给出提示，基线丢失则清空过期试算结果", async () => {
    const j1 = job(1);
    const j2 = job(2);
    calls.jobs = [j1, j2];
    calls.triage = report({ focus: [j1], worth: [j2] });
    calls.preview = previewResult([j1, j2]);
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    await waitFor(() => expect((screen.getByTestId("triage-bucket-focus_today") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("triage-rules-open"));
    expect(await screen.findByTestId("triage-rules-drawer")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("triage-moved-item")).toBeTruthy(), { timeout: 2000 });
    calls.triageReject = new Error("基线刷新失败");
    fireEvent.click(screen.getByTestId("triage-refresh"));
    await waitFor(() => expect(screen.getByTestId("triage-rules-refresh-error").textContent).toContain("分桶基线刷新失败：基线刷新失败"));
    expect(screen.getByTestId("triage-moved-item")).toBeTruthy();
    calls.triageReject = null;
    calls.triage = null;
    fireEvent.click(screen.getByTestId("triage-refresh"));
    await waitFor(() => expect(screen.getByTestId("triage-rules-report-missing")).toBeTruthy());
    expect(screen.queryByTestId("triage-moved-item")).toBeNull();
    expect(screen.queryByTestId("triage-delta-focus_today")).toBeNull();
  });

  it("日历视图搜索过滤到空态后可一键清除筛选并恢复事项", async () => {
    const j1 = job(1, { company: "字节跳动", title: "AI产品经理实习生" });
    const j2 = job(2, { company: "美团", title: "后端实习生" });
    const day = ymd(new Date());
    const events = [
      { id: 1, type: "event", job_id: 1, title: "字节面试", at: `${day}T10:00`, kind: "interview" },
      { id: 2, type: "event", job_id: 2, title: "美团笔试", at: `${day}T20:00`, kind: "test" },
    ] as unknown as Array<Record<string, unknown>>;
    calls.jobs = [j1, j2];
    calls.events = events;
    calls.triage = report({ focus: [], worth: [j1, j2] });
    window.localStorage.setItem("offeru.jobs.mode.v1", "calendar");
    window.location.hash = "#/jobs?view=calendar";
    render(<MemoryRouter><FreshSWR><JobsPage /></FreshSWR></MemoryRouter>);
    expect(await screen.findByTestId("jobs-calendar")).toBeTruthy();
    expect(screen.getByText("字节面试")).toBeTruthy();
    expect(screen.getByText("美团笔试")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    fireEvent.change(screen.getByLabelText("搜索岗位"), { target: { value: "字节" } });
    await waitFor(() => expect(screen.queryByText("美团笔试")).toBeNull());
    expect(screen.getByText("字节面试")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("搜索岗位"), { target: { value: "不存在" } });
    const empty = await screen.findByTestId("calendar-filter-empty");
    expect(empty.textContent).toContain("0 / 2");
    fireEvent.click(within(empty).getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(screen.getByText("美团笔试")).toBeTruthy());
    expect(screen.getByText("字节面试")).toBeTruthy();
  });
});
