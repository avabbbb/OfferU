// 岗位详情焦点卡：分数圆环 + 证据细线（2026-12-11）。
// 数据只来自岗位已有的评估结果：匹配分、评估理由（没有出处 → 待验证）、带证据定制的要点和出处、线索核验级别。
// 用例覆盖：有分数 / 无分数、数量胶囊 = 总数（与下方区块一致）、画线 = min(总数,3)、另有行 = 总数-3、线圈环每屏一组且在竖卡顶部、下方「了解岗位」「准备」区块原样还在。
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
import { EVIDENCE_PER_SIDE, evidenceTextWidth, shortEvidenceTitle } from "./JobEvidenceCard";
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

describe("短标题 shortEvidenceTitle（纯函数，确定性）", () => {
  it("去掉开头的「有 / 具备 / 熟悉 / 了解 / 掌握」和结尾的「经验 / 能力」", () => {
    expect(shortEvidenceTitle("了解大模型应用基本原理")).toBe("大模型应用基本原理");
    expect(shortEvidenceTitle("具备良好的沟通能力")).toBe("良好的沟通");
    expect(shortEvidenceTitle("熟悉 Python 的能力")).toBe("Python");
    expect(shortEvidenceTitle("掌握产品设计方法")).toBe("产品设计方法");
  });
  it("按「；，、/和与」切开，取前两段用「 · 」连起来", () => {
    expect(shortEvidenceTitle("有需求调研、PRD 撰写经验；参与 Agent 类产品的需求调研与 PRD 撰写")).toBe("需求调研 · PRD 撰写");
    expect(shortEvidenceTitle("文档/汇报")).toBe("文档 · 汇报");
    expect(shortEvidenceTitle("城市与目标方向相符（mock 判断）")).toBe("城市 · 目标方向相符");
  });
  it("括号里的限定词挪到前面，mock / 判断之类的注释直接去掉；英文之间的「/」不切", () => {
    expect(shortEvidenceTitle("有数据分析能力（SQL / Excel）；用 SQL / Excel 分析用户反馈数据，提出迭代建议")).toBe("SQL / Excel 数据分析");
    expect(shortEvidenceTitle("大模型相关只有课程项目，深度待面试验证（mock 判断）")).toBe("大模型相关只有课程项目");
  });
  it("总长不超过 12 个汉字宽（英文算半个）：先去「的」，还超就截断加省略号", () => {
    expect(shortEvidenceTitle("设计并维护 Agent 回答质量的测试问题集")).toBe("Agent 回答质量测试问题集");
    const long = shortEvidenceTitle("负责搭建端到端的企业级多模态检索增强生成平台架构");
    expect(long.endsWith("…")).toBe(true);
    expect(evidenceTextWidth(long)).toBeLessThanOrEqual(12);
    for (const t of ["了解大模型应用基本原理", "有需求调研、PRD 撰写经验", "JD 的需求调研、数据分析要求在档案里有对应经历（mock 判断）", "x".repeat(60), "汉".repeat(40)]) {
      expect(evidenceTextWidth(shortEvidenceTitle(t))).toBeLessThanOrEqual(12);
      expect(shortEvidenceTitle(t)).toBe(shortEvidenceTitle(t));
    }
  });
  it("空串和只有前缀的不会被削成空", () => {
    expect(shortEvidenceTitle("")).toBe("");
    expect(shortEvidenceTitle("有经验")).toBe("有经验");
  });
});

describe("焦点卡：证据细线", () => {
  it("每侧最多 3 条：左边有出处（深色实线），右边待验证（灰线）；短标题 + 出处行 + 细节行，完整原文在 title 和读屏文字里", () => {
    const { container } = show(demoJob, [evaluationDoc, groundedDoc]);
    const card = screen.getByTestId("job-evidence-card");
    expect(EVIDENCE_PER_SIDE).toBe(3);
    const left = card.querySelector<HTMLElement>("[data-side='left']")!;
    const right = card.querySelector("[data-side='right']")!;
    const leftItems = left.querySelectorAll("[data-testid='job-evidence-item']");
    const rightItems = right.querySelectorAll("[data-testid='job-evidence-item']");
    expect(leftItems.length).toBe(3);
    expect(rightItems.length).toBe(3);
    for (const item of leftItems) expect(item.getAttribute("data-kind")).toBe("sourced");
    for (const item of rightItems) expect(item.getAttribute("data-kind")).toBe("pending");
    // 短标题
    const titles = [...card.querySelectorAll(".jb-sig-title")].map((el) => el.textContent);
    expect(titles).toContain("需求调研 · PRD 撰写");
    expect(titles).toContain("SQL / Excel 数据分析");
    expect(titles).toContain("线索本身");
    const prd = [...card.querySelectorAll(".jb-sig-title")].find((el) => el.textContent === "需求调研 · PRD 撰写")!;
    expect(prd.getAttribute("title")).toContain("有需求调研、PRD 撰写经验");
    expect(card.textContent).toContain("出处：校园二手交易小程序");
    expect(card.textContent).toContain("负责 PRD 撰写与上线后反馈收集");
    // 读屏：完整原文
    expect(within(left).getAllByText(/有需求调研、PRD 撰写经验/).length).toBeGreaterThan(0);
    // 线和圆点只是装饰
    for (const line of container.querySelectorAll("[data-testid='job-evidence-line']")) expect(line.getAttribute("aria-hidden")).toBe("true");
    // 每条待验证的都标了
    for (const item of rightItems) expect(item.textContent).toContain("待验证");
    for (const item of leftItems) expect(item.textContent).not.toContain("待验证");
  });

  it("数量胶囊显示总数，与下方「带证据定制简历」一致；两侧各画 min(总数,3) 条，多出来的另起一行「另有 总数-3 条…」", () => {
    show(demoJob, [evaluationDoc, groundedDoc]);
    const card = screen.getByTestId("job-evidence-card");
    const grayLines = card.querySelectorAll("[data-kind='pending'] [data-testid='job-evidence-line']");
    const inkLines = card.querySelectorAll("[data-kind='sourced'] [data-testid='job-evidence-line']");
    const counts = screen.getByTestId("job-evidence-counts").textContent ?? "";
    // 4 条要点 → 胶囊 4、画 3、另有 1；3 条评估理由 + 线索本身 = 4 条待验证 → 胶囊 4、画 3（线索本身留位）、另有 1
    expect(countIn(counts, "有出处")).toBe(4);
    expect(countIn(counts, "待验证")).toBe(4);
    expect(counts).toContain("4 条有出处");
    expect(counts).toContain("4 条待验证");
    // 与下方区块的数字一致
    expect(countIn(screen.getByTestId("job-section-grounded").textContent ?? "", "有出处")).toBe(countIn(counts, "有出处"));
    expect(inkLines.length).toBe(3);
    expect(grayLines.length).toBe(3);
    const more = [...card.querySelectorAll("[data-testid='job-evidence-more']")].map((el) => el.textContent ?? "");
    expect(more.some((t) => t.includes("另有 1 条有出处"))).toBe(true);
    expect(more.some((t) => t.includes("另有 1 条待验证"))).toBe(true);
  });

  it("评估理由很多时：胶囊是总数 7，右边只画 3 条，另有 4 条", () => {
    const many = ["理由一", "理由二", "理由三", "理由四", "理由五", "理由六"];
    show({ ...demoJob, reasons: many } as Job, [evaluationDoc]);
    const card = screen.getByTestId("job-evidence-card");
    const grayLines = card.querySelectorAll("[data-kind='pending'] [data-testid='job-evidence-line']");
    expect(grayLines.length).toBe(3);
    // 6 条理由 + 线索本身 = 7
    expect(countIn(screen.getByTestId("job-evidence-counts").textContent ?? "", "待验证")).toBe(7);
    expect(card.textContent).toContain("另有 4 条待验证");
  });

  it.each([1, 2, 3, 4, 5, 6])("待验证共 %i 条：胶囊 = 总数，灰线 = min(总数,3)，另有行 = 总数-3", (n) => {
    const reasons = Array.from({ length: n }, (_, i) => `理由${i + 1}`);
    show({ ...demoJob, reasons, verification: "official", demo: false } as Job, [evaluationDoc]);
    const card = screen.getByTestId("job-evidence-card");
    expect(countIn(screen.getByTestId("job-evidence-counts").textContent ?? "", "待验证")).toBe(n);
    expect(card.querySelectorAll("[data-kind='pending'] [data-testid='job-evidence-line']").length).toBe(Math.min(n, 3));
    const more = card.querySelector("[data-side='right'] [data-testid='job-evidence-more']");
    if (n > 3) expect(more?.textContent).toContain(`另有 ${n - 3} 条待验证`);
    else expect(more).toBeNull();
  });

  it.each([1, 2, 3, 4, 5, 6])("有出处共 %i 条（待验证已满 3 条）：胶囊 = 总数，深色线 = min(总数,3)，另有行 = 总数-3", (n) => {
    const rows = Array.from({ length: n }, (_, i) => ({ requirement: `要求${i + 1}`, quadrant: "full_match", bullet: `要点${i + 1}`, memory_ids: [i + 1], memory_titles: [`经历${i + 1}`] }));
    const doc = { ...groundedDoc, grounded_evidence: rows } as unknown as Doc;
    show({ ...demoJob, reasons: ["理由一", "理由二", "理由三"], verification: "official", demo: false } as Job, [evaluationDoc, doc]);
    const card = screen.getByTestId("job-evidence-card");
    expect(countIn(screen.getByTestId("job-evidence-counts").textContent ?? "", "有出处")).toBe(n);
    expect(countIn(screen.getByTestId("job-section-grounded").textContent ?? "", "有出处")).toBe(n);
    expect(card.querySelectorAll("[data-kind='sourced'] [data-testid='job-evidence-line']").length).toBe(Math.min(n, 3));
    const more = card.querySelector("[data-side='left'] [data-testid='job-evidence-more']");
    if (n > 3) expect(more?.textContent).toContain(`另有 ${n - 3} 条有出处`);
    else expect(more).toBeNull();
  });

  it("待验证不到 3 条时，多出来的有出处条目放到右边、仍是深色", () => {
    show({ ...demoJob, reasons: ["城市与目标方向相符（mock 判断）"], verification: "official", demo: false } as Job, [evaluationDoc, groundedDoc]);
    const card = screen.getByTestId("job-evidence-card");
    const right = card.querySelector("[data-side='right']")!;
    const kinds = [...right.querySelectorAll("[data-testid='job-evidence-item']")].map((el) => el.getAttribute("data-kind"));
    expect(kinds).toEqual(["sourced", "pending"]);
    const counts = screen.getByTestId("job-evidence-counts").textContent ?? "";
    expect(countIn(counts, "有出处")).toBe(4);
    expect(countIn(counts, "待验证")).toBe(1);
    expect(card.querySelectorAll("[data-testid='job-evidence-more']").length).toBe(0);
  });

  it("主操作按钮放在卡里最下方，卡下面不再重复「还没拆出岗位要点」", () => {
    show(demoJob, [evaluationDoc, groundedDoc]);
    const card = screen.getByTestId("job-evidence-card");
    expect(within(card).getByTestId("job-next-step").textContent).toContain("出 3 道面试题");
    expect(screen.getAllByTestId("job-next-step").length).toBe(1);
    expect(screen.queryByText("还没拆出岗位要点")).toBeNull();
    expect(within(card).getByText("匹配评估")).toBeTruthy();
  });
});

describe("焦点卡：线圈环", () => {
  it("有证据卡时：OfferU 线圈环（复用 ou-spiral-rings）挂在中间竖卡顶部，整屏只有这一组", () => {
    const { container } = show(demoJob, [evaluationDoc, groundedDoc]);
    const rings = container.querySelectorAll(".ou-spiral-rings");
    expect(rings.length).toBe(1);
    const cardBody = container.querySelector(".jb-sig-card")!;
    expect(cardBody.classList.contains("ou-spiral-card")).toBe(true);
    expect(rings[0].parentElement).toBe(cardBody);
    expect(cardBody.firstElementChild).toBe(rings[0]);
    expect(rings[0].getAttribute("aria-hidden")).toBe("true");
    expect(rings[0].querySelectorAll(".ou-spiral-ring").length).toBe(4);
  });

  it("只有分数、没有证据时也在竖卡顶部，仍只有一组", () => {
    const { container } = show({ ...demoJob, reasons: [], verification: "official", demo: false } as Job, [evaluationDoc]);
    const rings = container.querySelectorAll(".ou-spiral-rings");
    expect(rings.length).toBe(1);
    expect(rings[0].parentElement?.classList.contains("jb-sig-card")).toBe(true);
  });

  it("没有分数也没有证据（不画竖卡）：线圈环留在外层焦点卡上，仍只有一组", () => {
    const { container } = show({ ...demoJob, score: undefined, reasons: undefined, verification: undefined, demo: false } as Job);
    const rings = container.querySelectorAll(".ou-spiral-rings");
    expect(rings.length).toBe(1);
    expect(rings[0].parentElement?.classList.contains("jb-hero")).toBe(true);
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
