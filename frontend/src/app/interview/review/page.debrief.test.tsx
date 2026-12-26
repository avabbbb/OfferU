import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const api = vi.hoisted(() => ({
  debriefEvolve: vi.fn(),
  confirmMemory: vi.fn(async () => ({ record: { id: 42, confirmed: true }, change_id: 5 })),
  reviews: [{
    id: 1,
    job_id: 5,
    company: "字节跳动",
    role: "后端实习生",
    round_label: "一面",
    interviewed_on: "2026-12-20",
    outcome: "failed",
    summary: "整体还行",
    transcript: "",
    questions: [{ question: "讲一个优化项目", answer: "我做了缓存", reflection: "没讲数据", reaction: "追问" }],
    created_at: "2026-12-20T10:00:00",
    updated_at: "2026-12-20T10:00:00",
  }],
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...real,
    careerOsApi: { ...real.careerOsApi, debriefEvolve: api.debriefEvolve, confirmMemory: api.confirmMemory },
  };
});

vi.mock("@/lib/interviewReviews", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/interviewReviews")>();
  return {
    ...real,
    listReviews: vi.fn(async () => api.reviews),
  };
});

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    useTool: () => ({
      data: { items: [{ id: 42, type: "memory", kind: "project", title: "Redis 缓存延迟优化", body: "P99 延迟降低 30%", confirmed: false }] },
      mutate: async () => undefined,
    }),
  };
});

import InterviewReviewPage from "./page";

const LONG_TASK = "系统设计：先复盘失败案例并画出链路图，再补 3 个可复现的压测实验，最后用一版可验证报告收尾。";

beforeEach(() => {
  api.debriefEvolve.mockReset();
  api.confirmMemory.mockClear();
});
afterEach(cleanup);

describe("/interview/review 四维深度复盘", () => {
  it("calls debrief-evolve once, renders all four quadrants + full learning task, and confirms facts via confirmMemory", async () => {
    api.debriefEvolve.mockResolvedValue({
      review_id: 1,
      job_id: 5,
      expression_gaps: [{ topic: "项目结构", observation: "结论先行不够", drill: "用 STAR 重讲一遍" }],
      evidence_gaps: [{ requirement: "线上压测数据", missing_proof: "缺少 P99 延迟数据", question_for_candidate: "有压测报告吗？" }],
      skill_gaps: [{ skill: "系统设计", severity: "high", learning_action: LONG_TASK }],
      external_factors: ["HC 冻结"],
      proposed_fact_memory_ids: [42],
      added_learning_tasks: [LONG_TASK],
      executor: "fake-engine",
    });
    render(
      <MemoryRouter initialEntries={["/interview/review?id=1"]}>
        <InterviewReviewPage />
      </MemoryRouter>,
    );
    const run = await screen.findByTestId("review-debrief-run");
    fireEvent.click(run);
    await waitFor(() => expect(api.debriefEvolve).toHaveBeenCalledWith(1));
    expect(await screen.findByTestId("review-debrief-result")).toBeTruthy();
    expect(screen.getByTestId("debrief-expression-gaps").textContent).toContain("项目结构");
    expect(screen.getByTestId("debrief-expression-gaps").textContent).toContain("结论先行不够");
    expect(screen.getByTestId("debrief-evidence-gaps").textContent).toContain("线上压测数据");
    expect(screen.getByTestId("debrief-skill-gaps").textContent).toContain(LONG_TASK);
    expect(screen.getByTestId("debrief-external-factors").textContent).toContain("HC 冻结");
    expect(screen.getByTestId("debrief-learning-tasks").textContent).toContain(LONG_TASK);
    expect(screen.getByTestId("debrief-candidate-facts").textContent).toContain("Redis 缓存延迟优化");
    fireEvent.click(screen.getByTestId("debrief-confirm-42"));
    await waitFor(() => expect(api.confirmMemory).toHaveBeenCalledWith(42));
    expect(await screen.findByText("已确认")).toBeTruthy();
  });
});
