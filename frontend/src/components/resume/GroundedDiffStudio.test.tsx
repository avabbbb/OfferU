import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  careerOsApi: {
    resumeDiffPreview: vi.fn(),
    applyResumeDiff: vi.fn(),
  },
}));

vi.mock("@/lib/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core")>()),
  refreshAll: vi.fn(),
  write: vi.fn(),
}));

import { careerOsApi } from "@/lib/api";
import type { Job } from "@/lib/core";
import { GroundedDiffStudio } from "./GroundedDiffStudio";

const previewMock = vi.mocked(careerOsApi.resumeDiffPreview);
const applyMock = vi.mocked(careerOsApi.applyResumeDiff);

const jobs = [
  { id: 9, company: "米哈游", title: "Agent 策略运营", jd: "负责玩家社区洞察与防 OOC 策略运营。" },
] as unknown as Job[];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("GroundedDiffStudio original-resume preservation confirmation", () => {
  it("opens a confirmation dialog before writing and clones original master resumes into a job copy instead of mutating in place", async () => {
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
        passed: true,
        total_hunks: 1,
        cited_hunks: 1,
        blocked_hallucinations: 1,
        ai_fluff_cleaned: 1,
        factuality_score: 50,
        checked_hunks: 2,
      },
      role_intelligence: {
        common_ground: [],
        senior_plus_one: [],
        evidence_gaps: [],
      },
      hunks: [
        {
          id: "h1",
          section_id: "work",
          section_title: "实习经历",
          item_id: "w1",
          item_title: "社区运营",
          bullet_index: 0,
          before_text: "参与了部分社区运营工作。",
          after_text: "主导玩家社区反馈聚类与防 OOC 策略运营。",
          quadrant: "full_match",
          quadrant_label: "高度匹配",
          why_changed: "去除空泛词并锚定真实社区经验。",
          jd_keywords_hit: ["社区生态洞察与 Agent 策略运营"],
          fact_gate: { passed: true, factuality_score: 100, blocked_claims: [], ai_fluff_removed: ["参与了部分"] },
          score_gain: 12,
          citations: [],
        },
      ],
    });
    applyMock.mockResolvedValue({
      doc_id: 22,
      source_doc_id: 1,
      cloned: true,
      applied_count: 1,
      change_id: 88,
      resume: { version: 1, basics: { name: "林沐", target: "", contacts: [] }, sections: [] },
    });

    const onApplied = vi.fn(async () => undefined);
    render(<GroundedDiffStudio docId={1} jobId={null} jobs={jobs} disabled={false} onApplied={onApplied} />);

    fireEvent.click(screen.getByTestId("open-diff-studio-btn"));
    await screen.findByTestId("diff-accept-all-btn");
    // 忠实度来自真实核对：2 条候选拦下 1 条，不再写死 100%
    expect(screen.getByText(/事实核对通过 50%（拦下 1 条/)).toBeInTheDocument();
    expect(screen.queryByText(/事实忠实度 100%/)).toBeNull();

    // Clicking apply MUST NOT mutate immediately — confirmation dialog must appear first!
    fireEvent.click(screen.getByTestId("diff-accept-all-btn"));
    expect(applyMock).not.toHaveBeenCalled();
    expect(await screen.findByText(/写进岗位定制版，原版不动/)).toBeInTheDocument();

    // Confirming calls applyResumeDiff with preserveOriginal: true and forwards the cloned doc_id
    fireEvent.click(screen.getByTestId("diff-confirm-apply"));
    await waitFor(() => expect(applyMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("diff-score-live")).toHaveTextContent("简历关键词覆盖分 74 → 86"));
    expect(applyMock).toHaveBeenCalledWith(
      1,
      [
        {
          section_id: "work",
          item_id: "w1",
          bullet_index: 0,
          after_text: "主导玩家社区反馈聚类与防 OOC 策略运营。",
          before_text: "参与了部分社区运营工作。",
        },
      ],
      { jobId: 9, preserveOriginal: true },
    );
    expect(onApplied).toHaveBeenCalledWith(expect.any(Object), 22);
  });

  it("shows truthful verified_ri badge, lifts the 2-item cap and warns on inferred_without_samples", async () => {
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
        passed: true, total_hunks: 0, cited_hunks: 0, blocked_hallucinations: 0, ai_fluff_cleaned: 0,
        factuality_score: null, checked_hunks: 0,
      },
      role_intelligence: {
        common_ground: [
          { skill: "Agent 工作流编排", why: "S1/S2" },
          { skill: "Eval 评测", why: "S1" },
          { skill: "工具调用", why: "S2" },
        ],
        senior_plus_one: [
          { level: "+1", capability: "端到端评测基准", phrasing: "搭建评测体系", inferred_without_samples: true },
          { level: "+1", capability: "工具调用稳定性", phrasing: "建立可观测闭环", inferred_without_samples: true },
          { level: "+2", capability: "跨团队评测治理", phrasing: "主导集团级标准", inferred_without_samples: true },
          { level: "+2", capability: "平台化路线规划", phrasing: "负责平台路线图", inferred_without_samples: true },
        ],
        evidence_gaps: [{ requirement: "线上指标", honest_question: "提升了多少？" }],
        source_mode: "heuristic_fallback",
        sample_count: 1,
        valid_full_jd_count: 0,
        confidence: "low",
        senior_benchmark_mode: "inferred_without_samples",
        peer_benchmark_mode: "target_jd_only",
        doc_id: 33,
      },
      hunks: [],
    });
    render(<GroundedDiffStudio docId={1} jobId={9} jobs={jobs} disabled={false} onApplied={vi.fn()} />);
    fireEvent.click(screen.getByTestId("open-diff-studio-btn"));
    await screen.findByTestId("diff-studio-body");
    // fallback badge when source_mode is heuristic_fallback
    expect(screen.getByTestId("diff-ri-source-badge").textContent).toContain("快速预估 · 未联网对标");
    fireEvent.click(screen.getByTestId("diff-toggle-intel"));
    await screen.findByTestId("diff-role-intel-grid");
    fireEvent.click(screen.getByTestId("diff-intel-tab-senior"));
    expect(screen.getByTestId("diff-senior-inferred-banner").textContent).toContain("无实证高阶样本 · 行业常规推断");
    expect(screen.getByTestId("diff-senior-item-0")).toBeInTheDocument();
    expect(screen.getByTestId("diff-senior-item-3")).toBeInTheDocument();
    cleanup();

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
        passed: true, total_hunks: 0, cited_hunks: 0, blocked_hallucinations: 0, ai_fluff_cleaned: 0,
        factuality_score: null, checked_hunks: 0,
      },
      role_intelligence: {
        common_ground: [{ skill: "实证共性", why: "S1" }],
        senior_plus_one: [
          { level: "+1", capability: "端到端评测基准", phrasing: "搭建自动化 Eval 评测体系" },
          { level: "+1", capability: "工具调用稳定性治理", phrasing: "建立工具调用可观测闭环" },
          { level: "+2", capability: "跨团队评测治理", phrasing: "主导集团级评测标准" },
          { level: "+2", capability: "平台化路线规划", phrasing: "负责平台路线图" },
        ],
        evidence_gaps: [{ requirement: "线上指标", honest_question: "提升了多少？" }],
        source_mode: "verified_ri",
        sample_count: 5,
        valid_full_jd_count: 4,
        confidence: "high",
        senior_benchmark_mode: "grounded",
        peer_benchmark_mode: "grounded",
        doc_id: 34,
        citations: [{ sample_id: "S2", label: "样本", url: "https://jobs.example.com/a", quote: "负责多 Agent 编排" }],
        role_delta: [{ skill: "评测门控", why_differentiating: "高阶强调", is_inference: true }],
      },
      hunks: [],
    });
    render(<GroundedDiffStudio docId={1} jobId={9} jobs={jobs} disabled={false} onApplied={vi.fn()} />);
    fireEvent.click(screen.getByTestId("open-diff-studio-btn"));
    await screen.findByTestId("diff-studio-body");
    expect(screen.getByTestId("diff-ri-source-badge").textContent).toContain("已接入实证三维标尺");
    expect(screen.getByTestId("diff-ri-source-badge").textContent).toContain("4 份完整 JD");
    fireEvent.click(screen.getByTestId("diff-toggle-intel"));
    await screen.findByTestId("diff-role-intel-grid");
    fireEvent.click(screen.getByTestId("diff-intel-tab-senior"));
    expect(screen.queryByTestId("diff-senior-inferred-banner")).toBeNull();
    expect(screen.getByTestId("diff-senior-item-3")).toBeInTheDocument();
  });
});
