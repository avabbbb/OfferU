import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { describe, expect, it, vi } from "vitest";

const { goalsMock, saveGoalMock, panelsMock, generatePanelMock } = vi.hoisted(() => ({
  goalsMock: vi.fn(),
  saveGoalMock: vi.fn(),
  panelsMock: vi.fn(),
  generatePanelMock: vi.fn(),
}));

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    careerOsApi: {
      ...actual.careerOsApi,
      goals: goalsMock,
      saveGoal: saveGoalMock,
      panels: panelsMock,
      generatePanel: generatePanelMock,
    },
  };
});

import { CareerGoalCard } from "./CareerGoalCard";
import { DynamicPanelsSection } from "./DynamicPanelsSection";

describe("Hark+ Career OS UI components", () => {
  it("renders active CareerGoalCard with roles, priority focus, and learning tasks", async () => {
    goalsMock.mockResolvedValue({
      active: {
        id: 10,
        title: "进入一线 AI Agent 产品团队",
        body: "",
        created_at: "2026-11-29T10:00:00",
        updated_at: "2026-11-29T10:00:00",
        spec: {
          target_roles: ["Agent 产品", "FDE"],
          priority_focus: ["Agent Eval 与数据集"],
          strategy: "聚焦高匹配岗位并补齐真实工作流评测案例",
          review_cadence: "weekly",
          milestones: [],
          learning_tasks: [{ id: "lt_1", title: "补齐 50 案例 Eval 基准", skill_gap: "Eval 数据集", status: "todo" }],
          discovery_queries: ["AI Agent 产品经理 官网招聘"],
          active: true,
        },
      },
      goals: [],
    });

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <CareerGoalCard />
      </SWRConfig>,
    );

    await waitFor(() => expect(screen.getByText("进入一线 AI Agent 产品团队")).toBeTruthy());
    expect(screen.getByText("Agent 产品")).toBeTruthy();
    expect(screen.getByText("重点：Agent Eval 与数据集")).toBeTruthy();
    expect(screen.getByText("补齐 50 案例 Eval 基准")).toBeTruthy();
  });

  it("renders live DynamicPanelsSection and submits natural-language panel generation", async () => {
    panelsMock.mockResolvedValue({
      panels: [
        {
          id: 21,
          title: "我的职业能力差距",
          subtitle: "实时对比",
          computed_at: "2026-11-29T12:00:00",
          active_tag: "",
          available_tags: ["Agent"],
          headline_insight: "当前优先补强：「Eval 与评测数据集」（证据强度 40 / 岗位需求 90，差距 50 分）",
          source_counts: { jobs: 3, memories: 4, reviews: 2, evaluations: 2, docs: 8 },
          spec: { version: 1, kind: "competency_gap", auto_refresh: true, pinned: true },
          data: {
            kind: "competency_gap",
            rows: [
              { dimension: "Eval 与评测数据集", evidence_score: 40, demand_score: 90, gap: 50, evidence_ids: [], job_ids: [1, 2], review_mentions: 2 },
            ],
          },
        },
      ],
    });
    generatePanelMock.mockResolvedValue({
      panel: { id: 22, title: "最近五次面试短板统计" },
      reasoning: { executor: "agy", origin: "external_agent", duration_ms: 1200, tokens_used: 450 },
    });

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <DynamicPanelsSection />
      </SWRConfig>,
    );

    await waitFor(() => expect(screen.getByText("我的职业能力差距")).toBeTruthy());
    expect(screen.getByText("Eval 与评测数据集")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("自然语言生成动态面板"), {
      target: { value: "帮我做一个最近五次面试的能力短板统计面板" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成动态面板" }));
    await waitFor(() => expect(generatePanelMock).toHaveBeenCalledWith("帮我做一个最近五次面试的能力短板统计面板"));
  });
});
