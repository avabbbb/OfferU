// Module E Wave 2 · Part E-5 验收：简历编辑器副本血缘、解锁入口去重、纯文本前缀去重、
// 版本分组标记、投递简历切换、Diff 原版保护与 TailorBar A4 预览。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { SWRConfig } from "swr";
import type { ReactNode } from "react";

const h = vi.hoisted(() => {
  const state = {
    docs: [] as any[],
    jobs: [] as any[],
    profile: null as any,
    jobDetail: null as any,
    badResumeList: false,
  };
  const write = vi.fn(async (name: string, args: any) => {
    if (name === "save" && args?.type === "doc") {
      const record = { id: 31, kind: "resume", job_id: args.data?.job_id ?? null, ...args.data };
      state.docs = [...state.docs, record];
      return { record };
    }
    return { record: { id: 1 } };
  });
  const tool = vi.fn(async (name: string, args: any = {}) => {
    if (name === "user_skills") return { selected: [], candidates: [] };
    if (name === "save" && args?.type === "doc") {
      return { record: { id: 31, kind: "resume", job_id: args.data?.job_id ?? null, ...args.data } };
    }
    return { items: [] };
  });
  const useTool = vi.fn((name: string, args: any = {}) => {
    if (name === "list" && args.type === "doc" && args.kind === "resume") {
      return { data: state.badResumeList ? { items: null } : { items: state.docs }, error: null, mutate: async () => undefined };
    }
    if (name === "list" && args.type === "job") {
      return { data: { items: state.jobs }, error: null, mutate: async () => undefined };
    }
    if (name === "get" && args.type === "profile") {
      return { data: { record: state.profile }, error: null, mutate: async () => undefined };
    }
    if (name === "get" && args.type === "job" && state.jobDetail) {
      return { data: state.jobDetail, error: null, mutate: async () => undefined };
    }
    return { data: undefined, error: null, mutate: async () => undefined };
  });
  return { state, write, tool, useTool };
});

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    useTool: h.useTool,
    tool: h.tool,
    write: h.write,
    refreshAll: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  careerOsApi: {
    resumeDiffPreview: vi.fn(),
    applyResumeDiff: vi.fn(),
  },
}));

vi.mock("@/lib/resumeExport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/resumeExport")>()),
  renderResumeHtml: vi.fn(async (payload: { body?: string }) =>
    `<!doctype html><html><body><main class="resume">${payload.body ?? "简历预览"}</main></body></html>`),
}));

vi.mock("@/lib/tailor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tailor")>()),
  tailorResume: vi.fn(),
  commitTailor: vi.fn(),
}));

import { careerOsApi } from "@/lib/api";
import { type Doc, type Job } from "@/lib/core";
import { renderResumeHtml } from "@/lib/resumeExport";
import { normalizeResume } from "@/lib/resumeModel";
import { resolveStyle } from "@/lib/resumeStyle";
import { resumeToText } from "@/lib/resumeText";
import { tailorResume, type TailorEvent } from "@/lib/tailor";
import { GroundedDiffStudio } from "@/components/resume/GroundedDiffStudio";
import { TailorBar } from "@/components/resume/TailorBar";
import { VersionList } from "@/components/resume/VersionList";
import { JobDetail } from "@/components/jobs/JobDetail";
import ResumePage from "@/app/resume/page";

const base = { type: "doc", created_at: "2026-12-26T10:00:00", updated_at: "2026-12-26T10:00:00" };
const simpleResume = { version: 1, basics: { name: "张三", target: "数据分析", contacts: [] }, sections: [] };

function makeDoc(id: number, patch: Partial<Doc> = {}): Doc {
  return { ...base, id, kind: "resume", job_id: null, title: "主简历", resume: simpleResume, ...patch } as Doc;
}

const jobBase = { type: "job", job_id: null, created_at: "2026-12-26T10:00:00", updated_at: "2026-12-26T10:00:00" };
const jobs = [
  { ...jobBase, id: 9, company: "米哈游", title: "Agent 策略运营", jd: "负责玩家社区洞察与防 OOC 策略运营。", score: 80 },
] as unknown as Job[];

const wrap = (node: ReactNode) => render(
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{node}</SWRConfig>,
);

beforeEach(() => {
  h.state.docs = [];
  h.state.jobs = [];
  h.state.profile = { name: "张三" };
  h.state.jobDetail = null;
  h.state.badResumeList = false;
  if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false;
  if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => {};
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ResumePage · 副本血缘与原版锁", () => {
  it("复制原版时写入 source_resume_id / origin: tailored_copy，跳转到副本后不再锁定", async () => {
    h.state.docs = [makeDoc(1, { title: "主简历" })];
    h.state.jobs = [];
    wrap(
      <MemoryRouter initialEntries={["/resume/1"]}>
        <Routes>
          <Route path="/resume/:id" element={<ResumePage />} />
          <Route path="/resume" element={<div>简历列表</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("original-lock-badge")).toHaveTextContent("原版已锁定 · 只读预览");
    fireEvent.click(screen.getByTestId("lock-copy-btn"));

    await waitFor(() => expect(h.write).toHaveBeenCalledWith("save", {
      type: "doc",
      data: expect.objectContaining({
        kind: "resume",
        title: "主简历 副本",
        source_resume_id: 1,
        origin: "tailored_copy",
        job_id: null,
      }),
    }));

    // 跳到新副本：刷新语境下按血缘判定不是原版，不能误锁成只读原版。
    await waitFor(() => expect(screen.queryByTestId("original-lock-badge")).toBeNull());
    expect(screen.getByTestId("inspector-toggle")).toBeInTheDocument();
    expect(screen.queryByText(/原版已锁定/)).toBeNull();
  });

  it("原版只保留一个解锁入口：页头只读徽章 + 编辑栏 lock-unlock-btn，没有 header-unlock-btn", async () => {
    h.state.docs = [makeDoc(1, { title: "主简历" })];
    h.state.jobs = [];
    wrap(
      <MemoryRouter initialEntries={["/resume/1"]}>
        <Routes><Route path="/resume/:id" element={<ResumePage />} /></Routes>
      </MemoryRouter>,
    );

    await screen.findByTestId("original-lock-badge");
    expect(screen.queryByTestId("header-unlock-btn")).toBeNull();
    expect(screen.getAllByRole("button", { name: /解锁编辑原版/ })).toHaveLength(1);
    expect(screen.getByTestId("lock-unlock-btn")).toHaveTextContent("解锁编辑原版");

    // 窄容器默认折叠编辑栏，点「编辑 / 排版」展开；点击 A4 里的块也会展开。
    const inspector = document.getElementById("resume-inspector")!;
    expect(inspector).not.toHaveAttribute("data-open");
    fireEvent.click(screen.getByTestId("inspector-toggle"));
    expect(inspector).toHaveAttribute("data-open");

    const iframe = document.querySelector<HTMLIFrameElement>("iframe.rp-paper");
    if (iframe?.contentDocument) {
      iframe.contentDocument.body.innerHTML = '<main class="resume"><p data-path="basics">姓名</p></main>';
      fireEvent.load(iframe);
      fireEvent.click(iframe.contentDocument.querySelector("[data-path='basics']")!);
      expect(inspector).toHaveAttribute("data-open");
    }
  });
});

describe("resumeToText · 求职意向前缀去重", () => {
  it("target 已带「求职意向：」时只输出一次", () => {
    const resume = normalizeResume({
      basics: { name: "欧非秀", target: "求职意向：数据分析", contacts: [] },
      sections: [],
    });
    const text = resumeToText(resume);
    expect(text).toContain("求职意向：数据分析");
    expect(text).not.toContain("求职意向：求职意向");
  });
});

describe("VersionList · 分组与版本标记", () => {
  it("分为「原版主简历」与「按岗位定制」，标出已投此版 / 当前主版并保留完整标题 tooltip", () => {
    const master = makeDoc(1, { title: "主简历" });
    const masterCopy = makeDoc(2, { title: "主简历 副本", source_resume_id: 1, origin: "tailored_copy" });
    const oldJob = makeDoc(5, { title: "百度定制 旧", job_id: 9 });
    const newJob = makeDoc(6, { title: "百度定制 新", job_id: 9 });
    const versionJobs = [{ ...jobBase, id: 9, company: "百度", title: "产品实习生", label: "百度 · 产品实习生", status: "applied", applied_resume_id: 6 }] as unknown as Job[];
    render(
      <MemoryRouter>
        <VersionList docs={[master, masterCopy, oldJob, newJob]} current={master} jobs={versionJobs} title="主简历"
          onRename={vi.fn()} onCreate={vi.fn()} onCopy={vi.fn()} onDelete={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { name: /原版主简历/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /按岗位定制/ })).toBeInTheDocument();
    expect(screen.getByTestId("rv-current-2")).toHaveTextContent("当前主版");
    expect(screen.queryByTestId("rv-current-1")).toBeNull();
    expect(screen.getByTestId("rv-current-6")).toHaveTextContent("当前主版");
    expect(screen.queryByTestId("rv-current-5")).toBeNull();
    expect(screen.getByTestId("rv-applied-6")).toHaveTextContent("已投此版");
    expect(screen.queryByTestId("rv-applied-5")).toBeNull();
    expect(screen.getByTitle("主简历 副本")).toBeInTheDocument();
  });
});

describe("JobDetail · 投递用的简历（applied_resume_id）", () => {
  it("展示当前投递简历，只列出主简历 / 本岗位定制版 / 当前已投，切换后 write save 岗位", async () => {
    h.state.docs = [
      makeDoc(1, { title: "主简历" }),
      makeDoc(2, { title: "别的岗位定制", job_id: 99 }),
      makeDoc(5, { title: "百度定制版", job_id: 9 }),
      makeDoc(6, { title: "百度定制版 2", job_id: 9 }),
    ];
    const job = { ...jobBase, id: 9, company: "百度", title: "产品实习生", status: "applied", applied_resume_id: 5, jd: "负责需求调研" };
    h.state.jobDetail = { record: job, events: [], docs: [] };
    wrap(
      <MemoryRouter>
        <JobDetail id={9} mode="page" />
      </MemoryRouter>,
    );

    const row = await screen.findByTestId("job-applied-resume");
    const picker = within(row).getByRole("combobox", { name: "投递用的简历" });
    expect(picker).toHaveTextContent("百度定制版");

    fireEvent.click(picker);
    await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(0));
    expect(screen.queryByText("别的岗位定制")).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /百度定制版 2/ }));

    await waitFor(() => expect(h.write).toHaveBeenCalledWith("save", {
      type: "job", id: 9, data: { applied_resume_id: 6 },
    }));
  });

  it("简历列表不是数组时安全兜底（不崩溃、不显示选择器）", async () => {
    const job = { ...jobBase, id: 9, company: "百度", title: "产品实习生", status: "saved", applied_resume_id: null };
    h.state.jobDetail = { record: job, events: [], docs: [] };
    h.state.badResumeList = true;
    wrap(
      <MemoryRouter>
        <JobDetail id={9} mode="page" />
      </MemoryRouter>,
    );
    await screen.findByTestId("job-detail");
    expect(screen.queryByTestId("job-applied-resume")).toBeNull();
  });
});

describe("GroundedDiffStudio · 原版锁定与另存克隆", () => {
  it("锁定原版提示另存定制副本，采纳确认后以 preserveOriginal: true 克隆写入岗位定制版", async () => {
    const previewMock = vi.mocked(careerOsApi.resumeDiffPreview);
    const applyMock = vi.mocked(careerOsApi.applyResumeDiff);
    previewMock.mockResolvedValue({
      doc_id: 1,
      job_id: 9,
      job_label: "米哈游 · Agent 策略运营",
      company: "米哈游",
      role_title: "Agent 策略运营",
      score_before: 74,
      score_after_all: 86,
      tokens_used: 0,
      elapsed_ms: 8,
      factuality_summary: {
        passed: true, total_hunks: 1, cited_hunks: 1, blocked_hallucinations: 0, ai_fluff_cleaned: 0, factuality_score: 100, checked_hunks: 1,
      },
      role_intelligence: { common_ground: [], senior_plus_one: [], evidence_gaps: [] },
      hunks: [{
        id: "h1", section_id: "work", section_title: "实习经历", item_id: "w1", item_title: "社区运营", bullet_index: 0,
        before_text: "参与了社区运营。", after_text: "主导玩家社区反馈聚类与防 OOC 策略运营。",
        quadrant: "full_match", quadrant_label: "高度匹配", why_changed: "锚定真实经验。",
        jd_keywords_hit: ["社区洞察"], fact_gate: { passed: true, factuality_score: 100, blocked_claims: [], ai_fluff_removed: [] },
        score_gain: 12, citations: [],
      }],
    });
    applyMock.mockResolvedValue({
      doc_id: 22, source_doc_id: 1, cloned: true, applied_count: 1, change_id: 88,
      resume: { version: 1, basics: { name: "林沐", target: "", contacts: [] }, sections: [] },
    });
    const onApplied = vi.fn(async () => undefined);
    wrap(
      <SWRConfig value={{ provider: () => new Map() }}>
        <GroundedDiffStudio docId={1} jobId={null} jobs={jobs} disabled={false} onApplied={onApplied} />
      </SWRConfig>,
    );
    expect(screen.getByTestId("diff-lock-hint")).toHaveTextContent("采纳后将另存定制副本，原版不动");

    fireEvent.click(screen.getByTestId("open-diff-studio-btn"));
    expect(await screen.findByTestId("diff-score-live")).toHaveTextContent("简历关键词覆盖分 74 → 74");
    fireEvent.click(screen.getByTestId("diff-accept-all-btn"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("原版不动");
    fireEvent.click(screen.getByTestId("diff-confirm-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledWith(1, [expect.objectContaining({ after_text: "主导玩家社区反馈聚类与防 OOC 策略运营。" })],
      { jobId: 9, preserveOriginal: true }));
    expect(onApplied).toHaveBeenCalledWith(expect.any(Object), 22);
  });
});

describe("TailorBar · A4 iframe 预览", () => {
  it("预览终稿用真实 A4 HTML iframe（保留 tailor-preview-body 挂载），不是纯 <pre>", async () => {
    const preview: TailorEvent = {
      type: "preview", target_doc_id: 77, base_body: "# 张三\n", body: "# 张三\n\n## 经历\n- 做了 A",
      pages: 1, rounds: [], notes: {}, grounding: [], asks: [],
      checks: { block: [], warn: [], unchecked: "" }, blocked: false, review_only: false,
    };
    vi.mocked(tailorResume).mockImplementation(async (_doc, _job, _signal, onEvent) => { onEvent(preview); });
    const onDone = vi.fn(async () => undefined);
    wrap(
      <TailorBar docId={77} jobId={9} jobs={jobs} style={resolveStyle()} disabled={false} onDone={onDone} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "按岗位改写" }));
    const body = await screen.findByTestId("tailor-preview-body");
    expect(body.tagName).toBe("DIV");
    const frame = await waitFor(() => {
      const found = body.querySelector("iframe");
      expect(found).not.toBeNull();
      return found as HTMLIFrameElement;
    });
    expect(frame.getAttribute("srcdoc")).toContain('<main class="resume">');
    expect(frame.getAttribute("srcdoc")).toContain("# 张三");
    expect(vi.mocked(renderResumeHtml)).toHaveBeenCalledWith(expect.objectContaining({ body: preview.body, resume: null }));
  });
});
