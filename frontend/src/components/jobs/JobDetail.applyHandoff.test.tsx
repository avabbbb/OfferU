// 岗位详情：去官网投递交接、mailto 兜底辅助、国内招聘站站内进度与只读跟进话术。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const detail = vi.hoisted(() => ({ data: null as unknown }));
const core = vi.hoisted(() => ({
  write: vi.fn() as any,
  tool: vi.fn() as any,
  refreshAll: vi.fn(async () => undefined),
}));
const ext = vi.hoisted(() => ({
  state: { status: "ready", caps: { protocol: 1, version: "0.2.0", providers: [{ id: "gmail", label: "Gmail" }], provider: "gmail" } } as Record<string, unknown>,
  handoffApply: vi.fn(async () => true),
}));
const api = vi.hoisted(() => ({
  draft: vi.fn(),
  list: vi.fn(async () => ({ items: [], counts: { hr_replied: 0, stale_applied: 0, upcoming_interview: 0 }, generated_at: "" })),
}));
const resumeExport = vi.hoisted(() => ({ exportResume: vi.fn(async () => "downloaded") }));

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    useTool: vi.fn((name: string, args?: { id?: number }) => ({
      data: name === "get" && args?.id === 99
        ? { record: { id: 99, kind: "email", to: "hr@democo.example", subject: "应聘 DemoCo", body: "您好，附件是我的简历。", resume_id: 31 } }
        : detail.data,
      error: null, mutate: vi.fn(),
    })),
    tool: core.tool,
    write: core.write,
    refreshAll: core.refreshAll,
  };
});
vi.mock("@/lib/api", () => ({
  request: vi.fn(async () => ({})),
  boardFollowupApi: { draft: api.draft, list: api.list },
  careerOsApi: {},
  extensionApprovalsApi: {},
  submissionReceiptApi: {},
}));
vi.mock("@/lib/local/extensionMail", () => ({
  useExtensionMail: () => [ext.state, vi.fn(async () => undefined), vi.fn()],
  getExtensionMail: () => ({ handoffApply: ext.handoffApply }),
  WEBMAIL_LABEL: { gmail: "Gmail", qq: "QQ 邮箱", "163": "网易 163 邮箱", outlook: "Outlook" },
  WEBMAIL_OPTIONS: [
    { value: "gmail", label: "Gmail" },
    { value: "qq", label: "QQ 邮箱" },
    { value: "163", label: "网易 163 邮箱" },
    { value: "outlook", label: "Outlook" },
  ],
  fileToAttachment: vi.fn(async () => null),
  stableEmailFingerprint: vi.fn(() => "fp"),
}));
vi.mock("@/lib/mailClient", () => ({
  mailApi: { status: vi.fn(async () => ({ connected: false, account: null, providers: [] })) },
  isMailUnsupported: () => false,
}));
vi.mock("@/lib/resumeExport", () => ({ exportResume: resumeExport.exportResume }));
vi.mock("@/components/core/ResearchCard", () => ({ ResearchCard: () => <div>评估正文</div> }));

import { JobDetail } from "./JobDetail";
import type { Doc, Job } from "@/lib/core";

const base = { type: "job", job_id: null, created_at: "2026-12-10T10:00:00", updated_at: "2026-12-10T10:00:00" };
const evaluationDoc = { ...base, id: 21, type: "doc", job_id: 5, kind: "evaluation", title: "岗位评估", body: "可以投" } as Doc;
const resumeDoc = { ...base, id: 31, type: "doc", job_id: 5, kind: "resume", title: "简历 · DemoCo", body: "简历" } as Doc;
const baseJob = {
  ...base, id: 5, company: "DemoCo", title: "AI 产品实习生", status: "saved",
  url: "https://jobs.democo.example/apply/5",
  jd: "岗位职责：负责产品设计\n投递邮箱：hr@democo.example",
} as Job;

function show(job: Job = baseJob, docs: Doc[] = [evaluationDoc, resumeDoc]) {
  detail.data = { record: job, events: [], docs };
  return render(<MemoryRouter><JobDetail id={job.id} mode="page" /></MemoryRouter>);
}

const openSpy = vi.fn(() => null);

beforeEach(() => {
  ext.state = { status: "ready", caps: { protocol: 1, version: "0.2.0", providers: [{ id: "gmail", label: "Gmail" }], provider: "gmail" } };
  ext.handoffApply = vi.fn(async () => true);
  api.draft.mockReset();
  resumeExport.exportResume.mockClear();
  core.write.mockReset();
  core.write.mockResolvedValue({ record: { id: 1 } });
  core.tool.mockReset();
  core.tool.mockResolvedValue({ items: [] });
  vi.stubGlobal("open", openSpy);
  openSpy.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("JobDetail · 去官网投递交接（F02）", () => {
  it("hands the job and bound resume to the extension when ready", async () => {
    show();
    fireEvent.click(screen.getByTestId("job-next-step"));
    await waitFor(() => expect(ext.handoffApply).toHaveBeenCalledWith({
      job_id: 5,
      company: "DemoCo",
      title: "AI 产品实习生",
      url: "https://jobs.democo.example/apply/5",
      resume_id: 31,
      resume_title: "简历 · DemoCo",
      resume_pdf_url: "/api/resume/31/pdf",
    }));
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("prefers applied_resume_id when set", async () => {
    const master = { ...resumeDoc, id: 30, job_id: null, title: "主简历" } as Doc;
    show({ ...baseJob, applied_resume_id: 31 }, [evaluationDoc, master, resumeDoc]);
    fireEvent.click(screen.getByTestId("job-next-step"));
    await waitFor(() => expect(ext.handoffApply).toHaveBeenCalledWith(expect.objectContaining({
      resume_id: 31,
      resume_title: "简历 · DemoCo",
      resume_pdf_url: "/api/resume/31/pdf",
    })));
  });

  it("resolves applied_resume_id to a master resume that is not included in data.docs", async () => {
    const masterDoc = { ...resumeDoc, id: 30, job_id: null, title: "主简历" } as Doc;
    core.tool.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "get" && args?.type === "doc" && args?.id === 30) return { record: masterDoc };
      return { items: [] };
    });
    // get(job) 只返回本岗位文档；主简历（job_id: null）不在 data.docs 里。
    show({ ...baseJob, applied_resume_id: 30 }, [evaluationDoc, resumeDoc]);
    fireEvent.click(screen.getByTestId("job-next-step"));
    await waitFor(() => expect(ext.handoffApply).toHaveBeenCalledWith({
      job_id: 5,
      company: "DemoCo",
      title: "AI 产品实习生",
      url: "https://jobs.democo.example/apply/5",
      resume_id: 30,
      resume_title: "主简历",
      resume_pdf_url: "/api/resume/30/pdf",
    }));
    expect(core.tool).toHaveBeenCalledWith("get", { type: "doc", id: 30 });
  });

  it("falls back to opening the job URL when the extension is absent", async () => {
    ext.state = { status: "missing" };
    show();
    fireEvent.click(screen.getByTestId("job-next-step"));
    expect(openSpy).toHaveBeenCalledWith("https://jobs.democo.example/apply/5", "_blank", "noopener,noreferrer");
    expect(ext.handoffApply).not.toHaveBeenCalled();
  });

  it("also falls back when the extension refuses the handoff", async () => {
    ext.handoffApply = vi.fn(async () => false);
    show();
    fireEvent.click(screen.getByTestId("job-next-step"));
    await waitFor(() => expect(openSpy).toHaveBeenCalledWith("https://jobs.democo.example/apply/5", "_blank", "noopener,noreferrer"));
  });
});

describe("JobDetail · mailto 兜底（F07）", () => {
  it("shows inline resume PDF download (normalized name) and copy-recipient/body helpers", async () => {
    core.write.mockResolvedValue({
      doc_id: 99, to: "hr@democo.example", cc: [], subject: "应聘 DemoCo", body: "您好，附件是我的简历。",
      attachment: null, rules: [], missing: [], resume_id: 31,
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show();
    fireEvent.click(within(screen.getByTestId("job-section-assist")).getByRole("button"));
    const draftButton = await screen.findByRole("button", { name: "写投递邮件" });
    await waitFor(() => expect(draftButton).not.toBeDisabled());
    fireEvent.click(draftButton);
    const download = await screen.findByTestId("mailto-download-resume");
    expect(download.textContent).toBe("一键下载绑定简历 PDF（规范命名）");
    expect(screen.getByTestId("mailto-copy").textContent).toBe("复制正文与收件人");
    fireEvent.click(download);
    await waitFor(() => expect(resumeExport.exportResume).toHaveBeenCalledWith(31, "pdf"));
    fireEvent.click(screen.getByTestId("mailto-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("收件人：hr@democo.example")));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("您好，附件是我的简历。"));
    expect(await screen.findByText("已复制正文与收件人")).toBeTruthy();
  });
});

describe("JobDetail · 国内招聘站站内进度与跟进话术（F08）", () => {
  it.each([
    ["viewed", "HR 已读", "followup"],
    ["interview", "已约面", "interview_confirm"],
    ["replied", "待跟进", "followup"],
  ] as const)("shows %s as「%s」 and generates a copy-only follow-up draft", async (boardStatus, label, kind) => {
    api.draft.mockResolvedValue({
      kind, job_id: 5, platform: "boss", company: "DemoCo", title: "AI 产品实习生", hr_name: "王 HR",
      subject: "跟进投递进展：DemoCo · AI 产品实习生",
      body: "王 HR 您好：之前已投递 DemoCo 的 AI 产品实习生岗位，想跟进一下进展。",
      copy_only: true, auto_send: false, grounded_fields: ["job.company", "job.title"],
    });
    show({
      ...baseJob,
      status: "applied",
      board_sync: {
        platform: "boss", board_status: boardStatus, synced_at: "2026-12-27T10:00:00",
        hr_name: "王 HR", last_message: "方便聊聊吗", interview_at: boardStatus === "interview" ? "2026-12-28T14:00" : undefined,
      },
    });
    const panel = screen.getByTestId("job-board-progress");
    expect(within(panel).getByTestId("job-board-pill").textContent).toBe(label);
    expect(panel.textContent).toContain("BOSS 直聘");
    fireEvent.click(within(panel).getByRole("button", { name: "生成跟进话术（复制后手动发送）" }));
    await waitFor(() => expect(api.draft).toHaveBeenCalledWith(5, kind));
    const draft = await screen.findByTestId("job-board-followup-draft");
    expect(draft.textContent).toContain("跟进投递进展：DemoCo · AI 产品实习生");
    expect(draft.textContent).toContain("OfferU 不会替你发消息");
  });

  it("does not render the board panel when there is no synced board progress", () => {
    show({ ...baseJob, status: "applied" });
    expect(screen.queryByTestId("job-board-progress")).toBeNull();
    expect(api.draft).not.toHaveBeenCalled();
  });

  it("does not offer follow-up generation for a rejected board sync", () => {
    show({
      ...baseJob,
      status: "applied",
      board_sync: { platform: "boss", board_status: "rejected", synced_at: "2026-12-27T10:00:00", last_message: "不合适" },
    });
    const panel = screen.getByTestId("job-board-progress");
    expect(within(panel).getByTestId("job-board-pill").textContent).toBe("流程已结束");
    expect(within(panel).queryByTestId("job-board-followup-generate")).toBeNull();
    expect(panel.textContent).toContain("不再生成跟进话术");
    expect(api.draft).not.toHaveBeenCalled();
  });
});
