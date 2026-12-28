import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  careerOsApi: {
    autonomy: vi.fn(),
    roleIntelligence: vi.fn(),
  },
}));

vi.mock("@/lib/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core")>()),
  refreshAll: vi.fn(async () => undefined),
  useTool: vi.fn(),
  tool: vi.fn(async () => ({ items: [] })),
  write: vi.fn(async () => ({ record: { id: 1 } })),
}));

vi.mock("@/components/core/ResearchCard", () => ({ ResearchCard: () => <div>调研正文</div> }));

import { careerOsApi, type RoleIntelligenceSpecView } from "@/lib/api";
import { refreshAll, useTool, type Doc, type Job } from "@/lib/core";
import { splitResearchDocs, RoleIntelligencePanel } from "./RoleIntelligencePanel";
import { JobDetail } from "./JobDetail";

const autonomyMock = vi.mocked(careerOsApi.autonomy);
const riMock = vi.mocked(careerOsApi.roleIntelligence);
const refreshMock = vi.mocked(refreshAll);
const useToolMock = vi.mocked(useTool);

const job = { id: 7, company: "星河数据", title: "数据分析实习生", status: "saved", jd: "负责经营报表与 SQL 分析。" } as Job;
const base = { type: "doc", job_id: 7, created_at: "2026-12-25T10:00:00", updated_at: "2026-12-25T10:00:00" };

const riSpec: RoleIntelligenceSpecView = {
  version: 2,
  job_id: 7,
  target_role: "星河数据 · 数据分析实习生",
  sample_count: 1,
  confidence: "low",
  common_ground: [{ skill: "SQL 与指标分析", evidence_note: "S1" }],
  role_delta: [{ skill: "自动化看板", why_differentiating: "高阶强调", is_inference: true }],
  senior_benchmark: [{ level: "+1", capability: "指标体系搭建", authentic_phrasing: "搭建指标体系", inferred_without_samples: true }],
  evidence_gaps: [{ requirement: "线上指标", priority: "high", mining_question: "你提升过哪些指标？" }],
  senior_benchmark_mode: "inferred_without_samples",
  peer_benchmark_mode: "target_jd_only",
  sample_quality: {
    valid_full_jd_count: 0, snippet_only_count: 0, excluded_sample_count: 1,
    peer_count: 0, plus1_count: 0, plus2_count: 0, web_search_used: false, backfill_rounds: 0,
    confidence_reasons: ["未启用联网搜索，且本地有效对照岗位不足。"],
  },
  capability_matrix: [{
    capability: "SQL 与指标分析", peer_frequency: "0/0（无同级样本）", senior_frequency: "0/0（无实证高阶样本）",
    tier_signal: "common_ground",
    citations: [{ sample_id: "S1", label: "目标岗位", url: "https://jobs.example.com/1", quote: "负责经营报表与 SQL 分析", is_target_jd: true }],
  }],
};
const riDoc = { ...base, id: 31, kind: "research", title: "岗位情报对标", body: "", role_intelligence: riSpec } as unknown as Doc;
const companyDoc = { ...base, id: 32, kind: "research", title: "公司调研", body: "# 公司调研" } as unknown as Doc;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("RoleIntelligencePanel", () => {
  it("renders real sample counts, inferred warning, citations and grounded controls", async () => {
    autonomyMock.mockResolvedValue({ active_executor: { origin: "builtin_llm", name: "fake", model: "m" } } as never);
    render(<MemoryRouter><RoleIntelligencePanel job={job} docs={[riDoc]} /></MemoryRouter>);
    const panel = await screen.findByTestId("role-intel-panel");
    await waitFor(() => expect(autonomyMock).toHaveBeenCalled());
    expect(panel.textContent).toContain("有效完整 JD 0 份");
    expect(panel.textContent).toContain("同级 0");
    expect(panel.textContent).toContain("+1 0");
    expect(panel.textContent).toContain("无实证高阶样本 · 行业常规推断");
    expect(panel.textContent).toContain("0/0（无同级样本）");
    expect(panel.textContent).toContain("负责经营报表与 SQL 分析");
    expect(screen.getByTestId("role-intel-inferred-banner")).toBeInTheDocument();
    expect(screen.getByTestId("role-intel-refresh")).toBeEnabled();
    expect(screen.queryByTestId("role-intel-model-cta")).toBeNull();
  });

  it("submits pasted 1-2 senior peer JDs via careerOsApi with extra_samples and refreshes", async () => {
    autonomyMock.mockResolvedValue({ active_executor: { origin: "builtin_llm", name: "fake", model: "m" } } as never);
    riMock.mockResolvedValue({ doc_id: 40, spec: riSpec, duration_ms: 50 } as never);
    render(<MemoryRouter><RoleIntelligencePanel job={job} docs={[]} /></MemoryRouter>);
    await screen.findByTestId("role-intel-empty");
    await waitFor(() => expect(screen.getByTestId("role-intel-refresh")).toBeEnabled());
    fireEvent.click(screen.getByTestId("role-intel-paste-open"));
    const textarea = await screen.findByTestId("role-intel-paste-textarea");
    const jd = "高级数据分析师 岗位职责：负责电商经营报表、库存预测、门店选址评估与转化实验复盘，搭建自动化看板并推动业务指标改善。任职要求：3-5 年数据分析经验，精通 SQL 与 Excel，具备完整指标体系搭建经验。";
    fireEvent.change(textarea, { target: { value: jd } });
    const submit = screen.getByTestId("role-intel-paste-submit");
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(riMock).toHaveBeenCalledWith(7, { extra_samples: [jd] }));
    expect(refreshMock).toHaveBeenCalled();
  });

  it("without an executor shows model-setup CTA instead of submitting into 501 and keeps pasted draft on error", async () => {
    autonomyMock.mockResolvedValue({ active_executor: null } as never);
    render(<MemoryRouter><RoleIntelligencePanel job={job} docs={[]} /></MemoryRouter>);
    await waitFor(() => expect(autonomyMock).toHaveBeenCalled());
    expect(await screen.findByTestId("role-intel-model-cta")).toHaveTextContent("前往配置 AI 模型");
    expect(screen.getByTestId("role-intel-refresh")).toBeDisabled();
    fireEvent.click(screen.getByTestId("role-intel-paste-open"));
    const textarea = await screen.findByTestId("role-intel-paste-textarea");
    const jd = "高级数据分析师 岗位职责：负责电商经营报表、库存预测、门店选址评估与转化实验复盘，搭建自动化看板并推动业务指标改善。任职要求：3-5 年数据分析经验，精通 SQL 与 Excel，具备完整指标体系搭建经验。";
    fireEvent.change(textarea, { target: { value: jd } });
    expect(screen.getByTestId("role-intel-paste-model-cta")).toHaveTextContent("前往配置 AI 模型");
    expect(screen.getByTestId("role-intel-paste-submit")).toBeDisabled();
    fireEvent.click(screen.getByTestId("role-intel-paste-submit"));
    expect(riMock).not.toHaveBeenCalled();
    expect((textarea as HTMLTextAreaElement).value).toBe(jd);
  });

  it("preserves pasted draft when generation fails", async () => {
    autonomyMock.mockResolvedValue({ active_executor: { origin: "builtin_llm", name: "fake", model: "m" } } as never);
    riMock.mockRejectedValue(new Error("模型服务出错"));
    render(<MemoryRouter><RoleIntelligencePanel job={job} docs={[]} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId("role-intel-refresh")).toBeEnabled());
    fireEvent.click(screen.getByTestId("role-intel-paste-open"));
    const textarea = await screen.findByTestId("role-intel-paste-textarea");
    const jd = "高级数据分析师 岗位职责：负责电商经营报表、库存预测、门店选址评估与转化实验复盘，搭建自动化看板并推动业务指标改善。任职要求：3-5 年数据分析经验，精通 SQL 与 Excel，具备完整指标体系搭建经验。";
    fireEvent.change(textarea, { target: { value: jd } });
    await waitFor(() => expect(screen.getByTestId("role-intel-paste-submit")).toBeEnabled());
    fireEvent.click(screen.getByTestId("role-intel-paste-submit"));
    expect(await screen.findByTestId("role-intel-paste-error")).toHaveTextContent("模型服务出错");
    expect((textarea as HTMLTextAreaElement).value).toBe(jd);
  });

  it("splitResearchDocs partitions RI docs vs company research and JobDetail renders each section once with zero double-render", () => {
    expect(splitResearchDocs([riDoc, companyDoc])).toEqual({ riDocs: [riDoc], companyResearch: [companyDoc] });
    expect(splitResearchDocs([riDoc])).toEqual({ riDocs: [riDoc], companyResearch: [] });

    // 1 RI doc + 0 company research docs: role-intel section present, no 公司调研 section.
    useToolMock.mockReturnValue({ data: { record: job, events: [], docs: [riDoc] }, error: null, mutate: vi.fn() } as never);
    const first = render(<MemoryRouter><JobDetail id={7} mode="page" /></MemoryRouter>);
    expect(screen.getByTestId("job-section-role-intel")).toBeInTheDocument();
    expect(first.container.querySelector('[data-testid="job-section-role-intel"] button')?.textContent).toContain("岗位三维标尺");
    expect(first.container.textContent).not.toContain("公司调研");
    cleanup();

    // 1 RI doc + 1 company research doc: both sections present exactly once.
    useToolMock.mockReturnValue({ data: { record: job, events: [], docs: [riDoc, companyDoc] }, error: null, mutate: vi.fn() } as never);
    const second = render(<MemoryRouter><JobDetail id={7} mode="page" /></MemoryRouter>);
    const titles = [...second.container.querySelectorAll(".jb-section-title")].map((el) => el.textContent);
    expect(titles.filter((t) => t === "岗位三维标尺")).toHaveLength(1);
    expect(titles.filter((t) => t === "公司调研")).toHaveLength(1);
  });

  it("blocks javascript: and data: citation URLs while keeping valid https:// links as anchors", async () => {
    autonomyMock.mockResolvedValue({ active_executor: { origin: "builtin_llm", name: "fake", model: "m" } } as never);
    const unsafeSpec: RoleIntelligenceSpecView = {
      ...riSpec,
      capability_matrix: [{
        capability: "SQL 与指标分析",
        peer_frequency: "1/1",
        senior_frequency: "0/0（无实证高阶样本）",
        tier_signal: "common_ground",
        citations: [
          { sample_id: "S1", label: "目标岗位", url: "javascript:alert(1)", quote: "危险脚本引用", is_target_jd: true },
          { sample_id: "S2", label: "恶意样本", url: "data:text/html,<script>alert(1)</script>", quote: "数据协议引用" },
          { sample_id: "S3", label: "安全样本", url: "https://example.com/jd", quote: "安全链接引用" },
        ],
      }],
    };
    const unsafeDoc = { ...base, id: 33, kind: "research", title: "岗位情报对标", body: "", role_intelligence: unsafeSpec } as unknown as Doc;
    const { container } = render(<MemoryRouter><RoleIntelligencePanel job={job} docs={[unsafeDoc]} /></MemoryRouter>);
    await screen.findByTestId("role-intel-panel");
    const anchors = [...container.querySelectorAll("a")];
    expect(anchors).toHaveLength(1);
    expect(anchors[0].getAttribute("href")).toBe("https://example.com/jd");
    expect(anchors[0].textContent).toContain("样本 S3 原话");
    expect(container.textContent).toContain("目标 JD 原文");
    expect(container.textContent).toContain("样本 S2 原话");
    expect(container.innerHTML).not.toContain("javascript:");
    expect(container.innerHTML).not.toContain("data:text/html");
  });
});
