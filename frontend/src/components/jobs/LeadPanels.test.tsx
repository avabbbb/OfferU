// 演示闭环 M2：岗位详情的线索来源、演示标记、待确认项、带证据定制、面试题，以及添加框的线索字段。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const calls = vi.hoisted(() => ({ write: [] as Array<[string, Record<string, unknown>]>, tool: [] as Array<[string, Record<string, unknown>]>, tailor: [] as number[] }));

vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: unknown; className?: string }) => <a href={href} className={className}>{children as never}</a> }));
vi.mock("@/lib/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/core")>();
  return {
    ...real,
    write: vi.fn(async (name: string, args: Record<string, unknown>) => { calls.write.push([name, args]); return { record: { id: 1 }, warning: "这个链接之前存过，已合并到原记录" }; }),
    tool: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.tool.push([name, args]);
      return {
        likely_questions_detail: [
          { question: "讲一次需求调研写 PRD 的经历", evidence_jd: "参与 Agent 类产品的需求调研与 PRD 撰写", memory_ids: [3], memory_titles: ["校园二手交易小程序"] },
          { question: "怎么设计测试问题", evidence_jd: "设计并维护 Agent 回答质量的测试问题集", memory_ids: [4], memory_titles: ["课程项目 · 基于大模型的简历问答 Demo"] },
          { question: "SQL / Excel 分析过什么", evidence_jd: "用 SQL / Excel 分析用户反馈数据，提出迭代建议", memory_ids: [2], memory_titles: ["某测试电商公司 · 运营实习生"] },
          { question: "第四题", evidence_jd: null, memory_ids: [] },
        ],
        resume_questions: [
          { claim: "构建基于 LLM-as-a-Judge 的 Agent 评测体系，成功率提升 30%", kind: "number", metric_family: "ratio_pct", question: "简历写「构建基于 LLM-as-a-Judge 的 Agent 评测体系，成功率提升 30%」：这个比例的统计口径和分母是什么？" },
        ],
      };
    }),
    refreshAll: vi.fn(async () => undefined),
  };
});
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return { ...real, careerOsApi: { ...real.careerOsApi, tailorGrounded: vi.fn(async (id: number) => { calls.tailor.push(id); return { socratic_asks: ["你搭过 Agent 评测吗？"] }; }) } };
});

import { GroundedResume, InterviewPrep, LeadBadges, LeadSource, PendingConfirm, questionsMarkdown } from "./LeadPanels";
import { AddJob, leadArgs } from "./AddJob";
import type { Doc, Job } from "@/lib/core";

const base = { type: "job", job_id: null, created_at: "2026-12-09T10:00:00", updated_at: "2026-12-09T10:00:00" };
const demoJob = {
  ...base, id: 7, company: "阿里巴巴（演示种子）", title: "AI Agent 产品实习生", status: "saved", jd: "1. 参与需求调研",
  url: "https://demo-seed.offeru.invalid/leads/ali-agent-pm-intern-001", discovered_at: "2026-12-09T10:00:00+08:00",
  verification: "unverified", demo: true,
} as Job;

beforeEach(() => { calls.write.length = 0; calls.tool.length = 0; calls.tailor.length = 0; });

describe("线索来源与演示标记", () => {
  it("演示种子在页头和来源区都显示，不省略", () => {
    render(<><LeadBadges job={demoJob} /><LeadSource job={demoJob} /></>);
    expect(screen.getByTestId("job-demo-badge").textContent).toBe("演示种子");
    expect(screen.getByTestId("job-demo-note").textContent).toContain("不是真实招聘帖");
    expect(screen.getByTestId("job-lead-source").textContent).toContain("2026-12-09 10:00");
    expect(screen.getAllByText("未核验").length).toBeGreaterThan(0);
  });

  it("official 显示官方证据；待复核 / 失效显示证据原文", () => {
    const job = { ...demoJob, demo: false, verification: "official", verification_evidence: { url: "https://careers.example.invalid/6", excerpt: "产品实习生 · 招聘中" }, lead_status: "needs_review", lead_evidence: ["发现于 2026-09-15，已经 85 天（超过 30 天）"] } as Job;
    render(<><LeadBadges job={job} /><LeadSource job={job} /></>);
    expect(screen.queryByTestId("job-demo-badge")).toBeNull();
    const src = screen.getByTestId("job-lead-source").textContent ?? "";
    expect(src).toContain("摘录：产品实习生 · 招聘中");
    expect(src).toContain("超过 30 天");
    expect(screen.getAllByText("待复核").length).toBeGreaterThan(0);
  });
});

describe("待确认项：投递交还给用户", () => {
  it("没有待确认项不显示", () => {
    const { container } = render(<PendingConfirm job={demoJob} />);
    expect(container.textContent).toBe("");
  });

  it("「我已投递」由用户本人写 applied；「还没投」清掉待确认项", async () => {
    const job = { ...demoJob, status: "ready", pending_confirmation: { kind: "job_status", to: "applied", from: "ready", requested_by: "hark-demo", requested_at: "2026-12-09T12:00:00", user_said: "帮我投" } } as Job;
    render(<PendingConfirm job={job} />);
    expect(screen.getByTestId("job-pending-confirm").textContent).toContain("投递要你本人完成");
    expect(screen.getByTestId("job-pending-confirm").textContent).toContain("帮我投");
    fireEvent.click(screen.getByTestId("job-confirm-applied"));
    await waitFor(() => expect(calls.write).toContainEqual(["save", { type: "job", id: 7, data: { status: "applied" } }]));
    fireEvent.click(screen.getByText("还没投"));
    await waitFor(() => expect(calls.write).toContainEqual(["save", { type: "job", id: 7, data: { pending_confirmation: null } }]));
  });
});

describe("带证据定制简历", () => {
  it("直达按钮调 tailor-grounded；逐条显示 要点 ← JD 要求 ← 经历", async () => {
    const docs = [{ ...base, type: "doc", id: 9, job_id: 7, kind: "resume", title: "简历", grounded_evidence: [
      { requirement: "有需求调研、PRD 撰写经验", bullet: "访谈 20 名同学，输出需求文档和原型", memory_ids: [3], memory_titles: ["校园二手交易小程序"] },
      { requirement: "参与需求调研与 PRD 撰写", bullet: "访谈 20 名同学，输出需求文档和原型", memory_ids: [3], memory_titles: ["校园二手交易小程序"] },
      { requirement: "了解大模型", bullet: "", memory_ids: [4] },
    ] }] as unknown as Doc[];
    render(<GroundedResume job={demoJob} docs={docs} />);
    const list = screen.getByRole("list", { name: "带证据的简历要点" });
    expect(list.textContent).toContain("访谈 20 名同学");
    expect(list.textContent).toContain("对应 JD：有需求调研、PRD 撰写经验；参与需求调研与 PRD 撰写");
    expect(list.textContent).toContain("出处：校园二手交易小程序");
    expect(list.querySelectorAll("li").length).toBe(1);
    fireEvent.click(screen.getByTestId("job-tailor-grounded"));
    await waitFor(() => expect(calls.tailor).toEqual([7]));
    expect(await screen.findByText("你搭过 Agent 评测吗？")).toBeTruthy();
  });
});

describe("面试题", () => {
  it("出 3 道题，带证据存成岗位下的笔记", async () => {
    render(<InterviewPrep job={demoJob} docs={[]} />);
    fireEvent.click(screen.getByTestId("job-interview-generate"));
    await waitFor(() => expect(calls.write.length).toBe(1));
    expect(calls.tool[0]).toEqual(["prepare_interview", { job_id: 7 }]);
    const [, args] = calls.write[0];
    const data = (args as { data: Record<string, unknown> }).data;
    expect(data.kind).toBe("note");
    expect(data.job_id).toBe(7);
    expect((data.interview_questions as unknown[]).length).toBe(3);
    expect((data.resume_questions as unknown[]).length).toBe(1);
    expect(String(data.body)).toContain("JD 原文：参与 Agent 类产品的需求调研与 PRD 撰写");
    expect(String(data.body)).toContain("可用经历：校园二手交易小程序");
    expect(String(data.body)).toContain("## 简历深挖题");
    expect(String(data.body)).toContain("成功率提升 30%");
  });

  it("已存的面试题直接显示证据，并显示已保存的简历深挖题", () => {
    const docs = [{ ...base, type: "doc", id: 11, job_id: 7, kind: "note", title: "面试题（3 道）", interview_questions: [
      { question: "讲一次需求调研写 PRD 的经历", evidence_jd: "参与需求调研", memory_ids: [3], memory_titles: ["校园二手交易小程序"] },
    ], resume_questions: [
      { claim: "负责 200+ 条反馈分类", kind: "number", question: "简历写「负责 200+ 条反馈分类」：这个规模数字怎么统计出来的？" },
    ] }] as unknown as Doc[];
    render(<InterviewPrep job={demoJob} docs={docs} />);
    const list = screen.getByRole("list", { name: "面试题" });
    expect(list.textContent).toContain("JD 原文：参与需求调研");
    expect(list.textContent).toContain("可用经历：校园二手交易小程序");
    const resume = screen.getByRole("list", { name: "简历深挖题" });
    expect(resume.textContent).toContain("负责 200+ 条反馈分类");
    expect(resume.textContent).toContain("简历原句：负责 200+ 条反馈分类");
  });

  it("没有证据的题照实写「没有对应的 JD 原文」", () => {
    expect(questionsMarkdown([{ question: "q", evidence_jd: null, memory_ids: [] }])).toContain("没有对应的 JD 原文");
  });
});

describe("添加框的线索字段", () => {
  it("leadArgs：只传填了的；官方证据只在 official 时带上", () => {
    expect(leadArgs({ sourceUrl: " ", discoveredAt: "", verification: "", evidenceUrl: "x", excerpt: "", demo: false })).toEqual({});
    expect(leadArgs({ sourceUrl: "https://a.invalid/1", discoveredAt: "2026-12-09T10:00", verification: "unverified", evidenceUrl: "https://b.invalid", excerpt: "e", demo: true }))
      .toEqual({ source_url: "https://a.invalid/1", discovered_at: "2026-12-09T10:00", verification: "unverified", demo: true });
    expect(leadArgs({ sourceUrl: "", discoveredAt: "", verification: "official", evidenceUrl: "https://careers.invalid/1", excerpt: "招聘中", demo: false }))
      .toEqual({ verification: "official", verification_evidence: { url: "https://careers.invalid/1", excerpt: "招聘中" } });
  });

  it("添加框默认折叠来源与核验选项；展开后填写并提交，载荷不变且显示 warning", async () => {
    render(<AddJob />);
    expect(screen.queryByLabelText("来源链接")).toBeNull();
    expect(screen.queryByRole("switch", { name: "演示种子" })).toBeNull();
    fireEvent.change(screen.getByLabelText("岗位链接或 JD"), { target: { value: "某测试公司 产品实习生\n任职要求：\n1. 写 PRD" } });
    fireEvent.click(screen.getByRole("button", { name: /来源与核验选项（可选）/ }));
    expect(screen.getByLabelText("来源链接")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("来源链接"), { target: { value: "https://demo-seed.offeru.invalid/x" } });
    fireEvent.change(screen.getByLabelText("发现时间"), { target: { value: "2026-12-09T10:00" } });
    fireEvent.click(screen.getByRole("switch", { name: "演示种子" }));
    expect(screen.getByLabelText("核验级别")).toBeTruthy();
    fireEvent.click(screen.getByText("添加"));
    await waitFor(() => expect(calls.write[0]?.[0]).toBe("add_job"));
    expect(calls.write[0][1]).toEqual({
      text: "某测试公司 产品实习生\n任职要求：\n1. 写 PRD",
      source_url: "https://demo-seed.offeru.invalid/x",
      discovered_at: "2026-12-09T10:00",
      verification: "unverified",
      demo: true,
    });
    expect((await screen.findByTestId("jobs-add-notice")).textContent).toContain("已合并到原记录");
  });

  it("添加框折叠时直接提交也带默认来源时间与未核验级别", async () => {
    render(<AddJob />);
    fireEvent.change(screen.getByLabelText("岗位链接或 JD"), { target: { value: "某测试公司 产品实习生" } });
    fireEvent.click(screen.getByText("添加"));
    await waitFor(() => expect(calls.write[0]?.[0]).toBe("add_job"));
    expect(calls.write[0][1]).toEqual({
      text: "某测试公司 产品实习生",
      discovered_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}/),
      verification: "unverified",
    });
  });
});
