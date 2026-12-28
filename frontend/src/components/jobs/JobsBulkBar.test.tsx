import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Job } from "@/lib/core";
import type { TriagedJobItemView } from "@/lib/api";

const calls = vi.hoisted(() => ({
  writes: [] as Array<[string, Record<string, unknown>]>,
  refreshAll: vi.fn(async () => undefined),
  evaluate: vi.fn(),
  configGet: vi.fn(),
  addJobResult: null as Record<string, unknown> | null,
  blockAddJob: null as Promise<void> | null,
}));

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    write: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.writes.push([name, args]);
      if (name === "add_job" && calls.blockAddJob) await calls.blockAddJob;
      if (name === "add_job" && calls.addJobResult) return calls.addJobResult;
      return { change_id: 1 };
    }),
    refreshAll: calls.refreshAll,
  };
});

vi.mock("@/lib/evaluate", () => ({ evaluateJobs: calls.evaluate }));
vi.mock("@/lib/configApi", () => ({ configApi: { get: calls.configGet } }));

import { JobsBulkBar } from "./JobsBulkBar";

function job(id: number, over: Partial<Job> = {}): Job {
  return {
    id, type: "job", job_id: null, created_at: "2026-12-20T10:00:00", updated_at: "2026-12-20T10:00:00",
    company: `公司${id}`, title: `岗位${id}`, status: "saved", jd: "完整 JD 正文".repeat(12), url: `https://jobs.example.com/${id}`, ...over,
  };
}

function triageItem(id: number, bucket: TriagedJobItemView["bucket"]): TriagedJobItemView {
  return {
    job_id: id, label: `公司${id} · 岗位${id}`, company: `公司${id}`, title: `岗位${id}`, city: "北京", status: "saved",
    triage_score: 50, existing_llm_score: null, bucket, confidence: "high", matched_signals: [], risk_flags: [],
    review_reasons: [], has_tailored_resume: false, expired: false, expiry_kind: null, rescued: false,
    lead_status: null, lead_evidence: [], verification: null, duplicate_of_job_id: null, is_official_source: true,
    salary_summary: null, salary_parsed: null, schedule_signal: { status: "unknown", evidence: null },
  };
}

beforeEach(() => {
  calls.writes = [];
  calls.refreshAll.mockClear();
  calls.evaluate.mockReset();
  calls.configGet.mockReset();
  calls.addJobResult = null;
  calls.blockAddJob = null;
});

describe("JobsBulkBar 安全批量操作", () => {
  it("没有模型时批量评估禁用并给出 0-Token 分桶提示", async () => {
    const jobs = [job(1)];
    render(<JobsBulkBar jobs={jobs} selectedIds={[1]} llmConfigured={false} onClear={() => undefined} />);
    const button = screen.getByTestId("bulk-evaluate") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await waitFor(() => expect(screen.getByTestId("bulk-llm-hint").textContent).toContain("需先配置 AI 模型，当前可用 0-Token 分桶"));
  });

  it("有模型时先确认并自动跳过已评估/低优先/失效岗，再评估剩余未评估岗位", async () => {
    const jobs = [
      job(1, { score: undefined }),
      job(2, { score: 88 }),
      job(3, { lead_status: "stale" }),
      job(4, { score: undefined }),
      job(5, { jd: "" }),
    ];
    const triage = new Map<number, TriagedJobItemView>([[1, triageItem(1, "worth_eval")], [3, triageItem(3, "low_priority")], [4, triageItem(4, "focus_today")]]);
    calls.evaluate.mockImplementation(async (ids: number[], signal: AbortSignal, onEvent: (event: Record<string, unknown>) => void) => {
      expect(ids).toEqual([1, 4]);
      expect(signal.aborted).toBe(false);
      onEvent({ type: "start", total: 2 });
      onEvent({ type: "job_start", id: 1, label: "公司1 · 岗位1", index: 1, total: 2 });
      onEvent({ type: "job", index: 1, total: 2, id: 1, label: "公司1 · 岗位1", score: 80, reasons: [], greeting: "", doc_id: 1 });
      onEvent({ type: "done", count: 1, change_ids: [1], items: [], failed: ["公司4 · 岗位4：模型超时"] });
    });
    const onDone = vi.fn();
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2, 3, 4, 5]} triageByJobId={triage} llmConfigured onClear={() => undefined} onDone={onDone} />);
    fireEvent.click(screen.getByTestId("bulk-evaluate"));
    expect(screen.getByTestId("bulk-eval-confirm").textContent).toContain("将调用 AI 评估 2 个未评估岗位（已自动跳过 3 个低优先/已评估/已结束/失效/缺 JD 岗位）");
    fireEvent.click(screen.getByTestId("bulk-eval-start"));
    await waitFor(() => expect(calls.evaluate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("失败 1 个"));
    expect(screen.getByTestId("bulk-summary").textContent).toContain("公司4 · 岗位4：模型超时");
    expect(onDone).toHaveBeenCalled();
  });

  it("评估中可中止并显示已取消摘要", async () => {
    const jobs = [job(1)];
    calls.evaluate.mockImplementation((_ids: number[], signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    render(<JobsBulkBar jobs={jobs} selectedIds={[1]} llmConfigured onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-evaluate"));
    fireEvent.click(screen.getByTestId("bulk-eval-start"));
    await waitFor(() => expect(screen.getByTestId("bulk-eval-cancel")).toBeTruthy());
    fireEvent.click(screen.getByTestId("bulk-eval-cancel"));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("已取消评估"));
  });

  it("分桶报告未加载时禁用批量评估并说明原因", () => {
    render(<JobsBulkBar jobs={[job(1)]} selectedIds={[1]} llmConfigured triageReady={false} onClear={() => undefined} />);
    expect((screen.getByTestId("bulk-evaluate") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("bulk-triage-hint").textContent).toContain("分桶结果尚未加载");
  });

  it("整批选中被刷新裁剪为空时仍保留结果摘要，并可手动关闭", async () => {
    const jobs = [job(1), job(2)];
    let releaseRefresh!: () => void;
    calls.refreshAll.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { releaseRefresh = resolve; });
      return undefined;
    });
    const { rerender } = render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-stale"));
    await waitFor(() => expect(calls.writes).toHaveLength(2));
    rerender(<JobsBulkBar jobs={jobs} selectedIds={[]} llmConfigured={false} onClear={() => undefined} />);
    releaseRefresh();
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("已标为可能已失效 2 个"));
    expect(screen.queryByTestId("bulk-evaluate")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(screen.queryByTestId("jobs-bulk-bar")).toBeNull();
  });

  it("批量完成后列表刷新裁剪选中项时保留结果摘要", async () => {
    const jobs = [job(1), job(2)];
    let releaseRefresh!: () => void;
    calls.refreshAll.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { releaseRefresh = resolve; });
      return undefined;
    });
    const { rerender } = render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-stale"));
    await waitFor(() => expect(calls.writes).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("已标为可能已失效 2 个"));
    rerender(<JobsBulkBar jobs={jobs} selectedIds={[2]} llmConfigured={false} onClear={() => undefined} />);
    releaseRefresh();
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("已标为可能已失效 2 个"));
  });

  it("批量补 JD 成功按返回记录的 JD 变化计入补齐", async () => {
    const jobs = [job(1, { jd: "旧正文" }), job(2, { jd: "已有足够长的正文".repeat(12) })];
    calls.addJobResult = { existed: true, record: { id: 1, jd: "抓取到的新正文".repeat(20) } };
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-enrich"));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("补齐 1 个，跳过已有正文/无链接 1 个"));
    expect(calls.writes).toEqual([["add_job", { text: jobs[0].url, skip_llm: true }]]);
  });

  it("批量标失效带 lead_evidence，解除清空，救回写 triage_override，删除共享同一 batch", async () => {
    const jobs = [job(1), job(2)];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const onClear = vi.fn();
    calls.writes = [];
    const triage = new Map<number, TriagedJobItemView>([
      [1, triageItem(1, "low_priority")],
      [2, triageItem(2, "low_priority")],
    ]);
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured={false} triageByJobId={triage} onClear={onClear} />);

    fireEvent.click(screen.getByTestId("bulk-stale"));
    await waitFor(() => expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(2));
    for (const [, args] of calls.writes) {
      const data = args.data as Record<string, unknown>;
      expect(data.lead_status).toBe("stale");
      expect(Array.isArray(data.lead_evidence) && (data.lead_evidence as string[]).length > 0).toBe(true);
    }

    calls.writes = [];
    fireEvent.click(screen.getByTestId("bulk-clear-stale"));
    await waitFor(() => expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(2));
    for (const [, args] of calls.writes) {
      const data = args.data as Record<string, unknown>;
      expect(data.lead_status).toBeNull();
      expect(data.lead_evidence).toBeNull();
    }

    calls.writes = [];
    fireEvent.click(screen.getByTestId("bulk-rescue"));
    await waitFor(() => expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(2));
    for (const [, args] of calls.writes) expect((args.data as Record<string, unknown>).triage_override).toBe("rescue");

    calls.writes = [];
    fireEvent.click(screen.getByTestId("bulk-delete"));
    await waitFor(() => expect(calls.writes.filter(([name]) => name === "delete")).toHaveLength(2));
    const deletes = calls.writes.filter(([name]) => name === "delete").map(([, args]) => args);
    expect(typeof deletes[0].batch).toBe("string");
    expect(deletes[0].batch).toBe(deletes[1].batch);
    await waitFor(() => expect(onClear).toHaveBeenCalled());
    confirm.mockRestore();
  });

  it("救回跳过重复、已过截止日、手动失效和无分桶结果的岗位并说明原因", async () => {
    const jobs = [job(1), job(2), job(3), job(4)];
    const duplicate = { ...triageItem(1, "low_priority"), duplicate_of_job_id: 9 };
    const dateExpired = { ...triageItem(2, "low_priority"), expiry_kind: "date" as const };
    const manualStale = { ...triageItem(3, "low_priority"), expiry_kind: "manual" as const };
    const triage = new Map<number, TriagedJobItemView>([[1, duplicate], [2, dateExpired], [3, manualStale]]);
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2, 3, 4]} llmConfigured={false} triageByJobId={triage} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-rescue"));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("已移回待评估（救回）0 个，跳过 4 个（重复岗位 1、截止日期已过 1、已手动标记失效 1、暂无分桶结果 1）"));
    expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(0);
  });

  it("triage 报告未加载时批量评估仍用 job.triage_bucket 跳过低优先岗位", async () => {
    const jobs = [job(1, { triage_bucket: "low_priority" }), job(2)];
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-evaluate"));
    expect(screen.getByTestId("bulk-eval-confirm").textContent).toContain("将调用 AI 评估 1 个未评估岗位（已自动跳过 1 个低优先/已评估/已结束/失效/缺 JD 岗位）");
  });

  it("批量评估确认框可按 opt-in 把低优先/已评估岗位纳入，且关闭后不会残留旧预览", async () => {
    const jobs = [job(1, { score: 88 }), job(2, { score: undefined })];
    const triage = new Map<number, TriagedJobItemView>([
      [1, triageItem(1, "worth_eval")],
      [2, triageItem(2, "low_priority")],
    ]);
    calls.evaluate.mockImplementation(async (ids: number[]) => {
      expect(ids).toEqual([1, 2]);
    });
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured triageByJobId={triage} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-evaluate"));
    expect(screen.getByTestId("bulk-eval-confirm").textContent).toContain("将调用 AI 评估 0 个未评估岗位（已自动跳过 2 个低优先/已评估/已结束/失效/缺 JD 岗位）");
    fireEvent.click(screen.getByRole("switch", { name: "同时评估低优先和已评估岗位" }));
    expect(screen.getByTestId("bulk-eval-confirm").textContent).toContain("已选择同时评估低优先/已评估岗位：将调用 AI 评估 2 个（已自动跳过 0 个已结束/失效/缺 JD 岗位）");
    fireEvent.click(screen.getByTestId("bulk-eval-start"));
    await waitFor(() => expect(calls.evaluate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByTestId("bulk-evaluate") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("bulk-evaluate"));
    expect(screen.getByTestId("bulk-eval-confirm").textContent).toContain("将调用 AI 评估 0 个未评估岗位（已自动跳过 2 个低优先/已评估/已结束/失效/缺 JD 岗位）");
    expect(screen.getByRole("switch", { name: "同时评估低优先和已评估岗位" }).getAttribute("aria-checked")).toBe("false");
  });

  it("卸载时中止正在进行的批量评估并停止后续补 JD 写入", async () => {
    let signalCaptured: AbortSignal | null = null;
    calls.evaluate.mockImplementation((_ids: number[], signal: AbortSignal) => new Promise((_resolve, reject) => {
      signalCaptured = signal;
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const view = render(<JobsBulkBar jobs={[job(1)]} selectedIds={[1]} llmConfigured onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-evaluate"));
    fireEvent.click(screen.getByTestId("bulk-eval-start"));
    await waitFor(() => expect(signalCaptured).toBeTruthy());
    expect(signalCaptured!.aborted).toBe(false);
    view.unmount();
    expect(signalCaptured!.aborted).toBe(true);

    const enrichJobs = [job(1, { jd: "短 JD" }), job(2, { jd: "短 JD" })];
    let release!: () => void;
    calls.writes = [];
    calls.blockAddJob = new Promise<void>((resolve) => { release = resolve; });
    const enrichView = render(<JobsBulkBar jobs={enrichJobs} selectedIds={[1, 2]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-enrich"));
    await waitFor(() => expect(calls.writes.filter(([name]) => name === "add_job")).toHaveLength(1));
    enrichView.unmount();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.writes.filter(([name]) => name === "add_job")).toHaveLength(1);
  });

  it("中止补 JD 单独报告取消数量，不把剩余岗位误报成跳过已有正文", async () => {
    const jobs = [job(1, { jd: "短 JD" }), job(2, { jd: "短 JD" }), job(3, { jd: "短 JD" })];
    let release!: () => void;
    calls.blockAddJob = new Promise<void>((resolve) => { release = resolve; });
    calls.addJobResult = { existed: true, record: { id: 1, jd: "抓取到的新正文".repeat(20) } };
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2, 3]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-enrich"));
    await waitFor(() => expect(calls.writes.filter(([name]) => name === "add_job")).toHaveLength(1));
    fireEvent.click(screen.getByTestId("bulk-enrich-cancel"));
    release();
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("取消 2 个（当前任务完成后停止）"));
    expect(screen.getByTestId("bulk-summary").textContent).toContain("补齐 1 个，跳过已有正文/无链接 0 个");
  });

  it("批量打标跳过已有标签或已满 12 个标签的岗位", async () => {
    const full = job(1, { tags: Array.from({ length: 12 }, (_, i) => `旧标签${i}`) });
    const space = job(2, { tags: ["Go"] });
    render(<JobsBulkBar jobs={[full, space]} selectedIds={[1, 2]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-tag"));
    const input = await screen.findByRole("combobox", { name: "批量打标" });
    fireEvent.change(input, { target: { value: "新标签" } });
    fireEvent.click(await screen.findByText(/创建标签：/));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("批量打标完成：1 个岗位已加「新标签」，跳过 1 个（已有标签或标签已满 12 个）"), { timeout: 2000 });
    const saves = calls.writes.filter(([name]) => name === "save");
    expect(saves).toHaveLength(1);
    expect((saves[0][1].data as Record<string, unknown>).tags).toEqual(["Go", "新标签"]);
  });

  it("批量打标保持已应用标签的选中态，重复点击不会再次发起批量写入", async () => {
    const jobs = [job(1), job(2, { tags: ["Go"] })];
    render(<JobsBulkBar jobs={jobs} selectedIds={[1]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-tag"));
    const option = await screen.findByRole("option", { name: /Go/ });
    fireEvent.click(option);
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("批量打标完成：1 个岗位已加「Go」"));
    expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(1);
    expect(screen.getByRole("option", { name: /Go/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("option", { name: /Go/ }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(1);
  });

  it("批量改终态只确认一次再逐岗写入", async () => {
    const jobs = [job(1), job(2)];
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-status"));
    fireEvent.click(await screen.findByRole("option", { name: /未通过/ }));
    await waitFor(() => expect(calls.writes.filter(([name]) => name === "save")).toHaveLength(2));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect((calls.writes[0][1].data as Record<string, unknown>).status).toBe("rejected");
    confirm.mockRestore();
  });

  it("批量补 JD 遇到链接对应其它岗位时记为失败且不改当前岗位", async () => {
    const jobs = [job(1, { jd: "旧正文" })];
    calls.addJobResult = { existed: true, record: { id: 99, jd: "抓取到的新正文".repeat(20) } };
    render(<JobsBulkBar jobs={jobs} selectedIds={[1]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-enrich"));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("补齐 0 个，跳过已有正文/无链接 0 个，无法直抓 1 个"));
    expect(screen.getByTestId("bulk-summary").textContent).toContain("链接对应到另一个岗位 #99，未改当前岗位");
  });

  it("批量补 JD 链接对应其它岗位时撤销新建的重复记录", async () => {
    const jobs = [job(1, { jd: "旧正文" })];
    calls.addJobResult = { existed: true, record: { id: 99, jd: "抓取到的新正文".repeat(20) }, change_ids: [7] };
    render(<JobsBulkBar jobs={jobs} selectedIds={[1]} llmConfigured={false} onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-enrich"));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("已撤销新建的重复记录"));
    expect(calls.writes).toContainEqual(["undo", { change_id: 7 }]);
  });

  it("评估流异常时保留已评估数量、显示错误并刷新列表", async () => {
    const jobs = [job(1), job(2)];
    calls.evaluate.mockImplementation(async (_ids: number[], _signal: AbortSignal, onEvent: (event: Record<string, unknown>) => void) => {
      onEvent({ type: "start", total: 2 });
      onEvent({ type: "job", index: 1, total: 2, id: 1, label: "公司1 · 岗位1", score: 80, reasons: [], greeting: "", doc_id: 1 });
      throw new Error("模型额度用尽");
    });
    render(<JobsBulkBar jobs={jobs} selectedIds={[1, 2]} llmConfigured onClear={() => undefined} />);
    fireEvent.click(screen.getByTestId("bulk-evaluate"));
    fireEvent.click(screen.getByTestId("bulk-eval-start"));
    await waitFor(() => expect(screen.getByTestId("bulk-summary").textContent).toContain("批量评估中断：已评估 1 个，跳过 0 个"));
    expect(screen.getByRole("alert").textContent).toContain("模型额度用尽");
    await waitFor(() => expect(calls.refreshAll).toHaveBeenCalled());
  });

  it("读取模型配置失败时显示独立错误并可重试，不误报未配置模型", async () => {
    calls.configGet
      .mockRejectedValueOnce(new Error("配置服务不可用"))
      .mockResolvedValueOnce({ active_llm_summary: { model: "gpt-test" } });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <JobsBulkBar jobs={[job(1)]} selectedIds={[1]} onClear={() => undefined} />
      </SWRConfig>,
    );
    const alert = await screen.findByTestId("bulk-config-error");
    const alertText = alert.querySelector("[role='alert']");
    expect(alertText?.textContent).toContain("读取模型配置失败");
    expect(alertText?.querySelector("button")).toBeNull();
    expect(alert.textContent).toContain("读取模型配置失败");
    expect(screen.queryByTestId("bulk-llm-hint")).toBeNull();
    const evaluate = screen.getByTestId("bulk-evaluate") as HTMLButtonElement;
    expect(evaluate.disabled).toBe(true);
    expect(evaluate.getAttribute("title")).toContain("读取模型配置失败");
    fireEvent.click(screen.getByRole("button", { name: "重试读取配置" }));
    await waitFor(() => expect(screen.queryByTestId("bulk-config-error")).toBeNull());
    expect(screen.queryByTestId("bulk-llm-hint")).toBeNull();
    expect((screen.getByTestId("bulk-evaluate") as HTMLButtonElement).disabled).toBe(false);
    expect(calls.configGet).toHaveBeenCalledTimes(2);
  });

  it("缓存过模型配置但刷新失败时仍禁用批量评估并提示重试", async () => {
    calls.configGet.mockRejectedValue(new Error("配置服务不可用"));
    const cache = new Map<string, unknown>([["/api/config/", { active_llm_summary: { model: "cached-model" } }]]);
    render(
      <SWRConfig value={{ provider: () => cache as never, dedupingInterval: 0 }}>
        <JobsBulkBar jobs={[job(1)]} selectedIds={[1]} onClear={() => undefined} />
      </SWRConfig>,
    );
    const alert = await screen.findByTestId("bulk-config-error");
    expect(alert.textContent).toContain("读取模型配置失败");
    expect((screen.getByTestId("bulk-evaluate") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId("bulk-llm-hint")).toBeNull();
  });
});
