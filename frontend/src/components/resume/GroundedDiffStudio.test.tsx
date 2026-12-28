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
});
