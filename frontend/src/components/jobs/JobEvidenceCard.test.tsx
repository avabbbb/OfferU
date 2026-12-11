// 岗位详情焦点卡：分数圆环 + 证据细线（2026-12-11）。
// 数据只来自岗位已有的评估结果：匹配分、评估理由（没有出处 → 待验证）、带证据定制的要点和出处、线索核验级别。
// 用例覆盖：有分数 / 无分数、证据条数与文案一致（同一份数据算）、下方「了解岗位」「准备」区块原样还在。
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const detail = vi.hoisted(() => ({ data: null as unknown }));

vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    useTool: vi.fn(() => ({ data: detail.data, error: null, mutate: vi.fn() })),
    tool: vi.fn(async () => ({ items: [] })),
    write: vi.fn(async () => ({ record: { id: 1 } })),
    refreshAll: vi.fn(async () => undefined),
  };
});
vi.mock("@/components/core/ResearchCard", () => ({ ResearchCard: () => <div>评估正文</div> }));

import { JobDetail } from "./JobDetail";
import type { Doc, Job } from "@/lib/core";

const base = { type: "job", job_id: null, created_at: "2026-12-09T10:00:00", updated_at: "2026-12-09T10:00:00" };
const MOCK_REASONS = [
  "JD 的需求调研、数据分析要求在档案里有对应经历（mock 判断）",
  "大模型相关只有课程项目，深度待面试验证（mock 判断）",
  "城市与目标方向相符（mock 判断）",
];
const demoJob = {
  ...base, id: 9, company: "阿里巴巴（演示种子）", title: "AI Agent 产品实习生", status: "saved", city: "杭州",
  jd: "岗位职责：\n1. 参与 Agent 类产品的需求调研与 PRD 撰写", url: "https://demo-seed.offeru.invalid/leads/ali-agent-pm-intern-001",
  verification: "unverified", demo: true, score: 73, reasons: MOCK_REASONS,
} as Job;
const evaluationDoc = { ...base, type: "doc", job_id: 9, id: 21, kind: "evaluation", title: "岗位评估", body: "# 结论\n【演示 mock 模型生成，非真实评估】 可以投" } as Doc;
// 与演示种子 tailor-grounded 产出同形：6 条映射，合并后 4 条要点。
const groundedDoc = {
  ...base, type: "doc", job_id: 9, id: 22, kind: "resume", title: "简历 · 演示", pending_asks: [],
  grounded_evidence: [
    { requirement: "了解大模型应用基本原理", quadrant: "partial_match", bullet: "用开源大模型和提示词做了一个简历问答小工具", memory_ids: [5], memory_titles: ["课程项目 · 基于大模型的简历问答 Demo"] },
    { requirement: "有需求调研、PRD 撰写经验", quadrant: "partial_match", bullet: "负责 PRD 撰写与上线后反馈收集", memory_ids: [4], memory_titles: ["校园二手交易小程序"] },
    { requirement: "有数据分析能力（SQL / Excel）", quadrant: "full_match", bullet: "用 Excel 和 SQL 整理每周销售数据，做成周报", memory_ids: [3], memory_titles: ["某测试电商公司 · 运营实习生"] },
    { requirement: "参与 Agent 类产品的需求调研与 PRD 撰写", quadrant: "partial_match", bullet: "负责 PRD 撰写与上线后反馈收集", memory_ids: [4], memory_titles: ["校园二手交易小程序"] },
    { requirement: "设计并维护 Agent 回答质量的测试问题集", quadrant: "full_match", bullet: "写了 30 条测试问题检查回答是否有出处", memory_ids: [5], memory_titles: ["课程项目 · 基于大模型的简历问答 Demo"] },
    { requirement: "用 SQL / Excel 分析用户反馈数据，提出迭代建议", quadrant: "full_match", bullet: "用 Excel 和 SQL 整理每周销售数据，做成周报", memory_ids: [3], memory_titles: ["某测试电商公司 · 运营实习生"] },
  ],
} as unknown as Doc;

function show(job: Job, docs: Doc[] = []) {
  detail.data = { record: job, events: [], docs };
  return render(<MemoryRouter><JobDetail id={job.id} mode="page" /></MemoryRouter>);
}

/** 数「N 条待验证 / N 条有出处」文案里的 N。 */
function countIn(text: string, label: string): number | null {
  const m = new RegExp(`(\\d+) 条${label}`).exec(text);
  return m ? Number(m[1]) : null;
}

describe("焦点卡：分数圆环", () => {
  it("有分数：画圆环（替代旧的分数圆章），svg 有 aria 标签，注明是 mock 判断、不是录用概率", () => {
    const { container } = show(demoJob, [evaluationDoc]);
    const card = screen.getByTestId("job-evidence-card");
    const ring = within(card).getByRole("img", { name: /匹配分 73/ });
    expect(ring.tagName.toLowerCase()).toBe("svg");
    expect(ring.getAttribute("aria-label")).toContain("不是录用概率");
    expect(ring.getAttribute("aria-label")).not.toMatch(/录用概率\s*73|73\s*%/);
    expect(card.textContent).toContain("mock 判断 · 不是录用概率");
    // 弧走到 73%：弧长 = 周长 × 0.73
    const arc = container.querySelector("[data-testid='job-score-arc']")!;
    const total = Number(arc.getAttribute("stroke-dasharray"));
    const offset = Number(arc.getAttribute("stroke-dashoffset"));
    expect((total - offset) / total).toBeCloseTo(0.73, 2);
    expect(container.querySelector("[data-testid='job-score-dot']")).not.toBeNull();
    expect(container.querySelector(".jb-hero-score")).toBeNull();
  });

  it("不是 mock 的评估也写明「不是录用概率」", () => {
    show({ ...demoJob, demo: false, reasons: ["做过两段相关实习"] } as Job, [{ ...evaluationDoc, body: "# 结论\n可以投" } as Doc]);
    const card = screen.getByTestId("job-evidence-card");
    expect(card.textContent).toContain("不是录用概率");
    expect(card.textContent).not.toContain("mock 判断");
  });

  it("没有分数：不画环，也不出现录用概率之类的说法；下一步照常给", () => {
    const { container } = show({ ...demoJob, score: undefined, reasons: undefined, verification: undefined, demo: false } as Job);
    expect(screen.queryByRole("img", { name: /匹配分/ })).toBeNull();
    expect(container.querySelector("[data-testid='job-score-arc']")).toBeNull();
    expect(container.querySelectorAll("[data-testid='job-evidence-line']").length).toBe(0);
    expect(screen.getByTestId("job-next-step").textContent).toContain("评估这个岗位");
  });

  it("有分数但没有任何证据数据：只画环，不画线", () => {
    const { container } = show({ ...demoJob, reasons: [], verification: "official", demo: false } as Job, [evaluationDoc]);
    expect(screen.getByRole("img", { name: /匹配分 73/ })).toBeTruthy();
    expect(container.querySelectorAll("[data-testid='job-evidence-line']").length).toBe(0);
  });
});

describe("焦点卡：证据细线", () => {
  it("有出处的条目实线深色，评估理由和未核验的线索是灰线并标「待验证」；文案数量 = 画出的线数", () => {
    const { container } = show(demoJob, [evaluationDoc, groundedDoc]);
    const card = screen.getByTestId("job-evidence-card");
    const sourced = card.querySelectorAll("[data-testid='job-evidence-item'][data-kind='sourced']");
    const pending = card.querySelectorAll("[data-testid='job-evidence-item'][data-kind='pending']");
    // 4 条合并后的要点（每条有出处）；3 条评估理由 + 线索本身未核验 = 4 条待验证
    expect(sourced.length).toBe(4);
    expect(pending.length).toBe(4);
    expect(card.textContent).toContain("出处：校园二手交易小程序");
    expect(card.textContent).toContain("线索本身");
    for (const item of pending) expect(item.textContent).toContain("待验证");
    for (const item of sourced) expect(item.textContent).not.toContain("待验证");

    const grayLines = card.querySelectorAll("[data-kind='pending'] [data-testid='job-evidence-line']");
    const inkLines = card.querySelectorAll("[data-kind='sourced'] [data-testid='job-evidence-line']");
    const counts = screen.getByTestId("job-evidence-counts").textContent ?? "";
    expect(countIn(counts, "待验证")).toBe(grayLines.length);
    expect(countIn(counts, "有出处")).toBe(inkLines.length);
    // 线只是装饰
    for (const line of container.querySelectorAll("[data-testid='job-evidence-line']")) expect(line.getAttribute("aria-hidden")).toBe("true");
  });

  it("评估理由很多时最多画 4 条，文案只数画出来的，多出来的另说一句", () => {
    const many = ["理由一", "理由二", "理由三", "理由四", "理由五", "理由六"];
    show({ ...demoJob, reasons: many } as Job, [evaluationDoc]);
    const card = screen.getByTestId("job-evidence-card");
    const grayLines = card.querySelectorAll("[data-kind='pending'] [data-testid='job-evidence-line']");
    expect(grayLines.length).toBe(4);
    expect(countIn(screen.getByTestId("job-evidence-counts").textContent ?? "", "待验证")).toBe(4);
    expect(card.textContent).toContain("另有 3 条");
  });
});

describe("焦点卡下方的区块原样保留", () => {
  it("「了解岗位」和「准备」（带证据定制简历、面试题）都还在", () => {
    show(demoJob, [evaluationDoc, groundedDoc]);
    expect(screen.getByRole("heading", { name: "了解岗位" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "准备" })).toBeTruthy();
    for (const id of ["job-section-lead", "job-section-evaluation", "job-section-jd", "job-section-grounded", "job-section-interview", "job-section-events", "job-section-docs", "job-section-assist", "job-section-notes"]) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }
    expect(screen.getByTestId("job-section-grounded").textContent).toContain("4 条有出处");
    expect(screen.getByTestId("job-section-evaluation").textContent).toContain("73 分");
  });
});
