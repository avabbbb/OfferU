// 按岗位改写时的技能选择：有技能才出选择；可以这次不用 / 只用某一份；结果里标出用了哪份哪个版本、事实门删了什么。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import type { ReactNode } from "react";

vi.mock("@/lib/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core")>()),
  tool: vi.fn(),
}));
vi.mock("@/lib/tailor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tailor")>()),
  tailorResume: vi.fn(),
}));

import { tool, type Job } from "@/lib/core";
import { tailorResume, type TailorEvent } from "@/lib/tailor";
import { TailorBar } from "./TailorBar";

const call = vi.mocked(tool);
const run = vi.mocked(tailorResume);
const jobs = [{ id: 3, company: "示例科技", title: "产品经理实习", jd: "负责需求调研" }] as unknown as Job[];
const wrap = (node: ReactNode) => render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{node}</SWRConfig>);

const used = [{ id: 7, name: "PM 简历撰写", version: "2", reason: "匹配岗位：产品经理" }];
function done(): Extract<TailorEvent, { type: "done" }> {
  return {
    type: "done", doc_id: 40, body: "# 张三", resume: {}, change_id: 1, pages: 1, rounds: [], notes: {}, grounding: [],
    checks: { block: [], warn: [], unchecked: "", skill_gate: { removed: ["带来用户增长 300%"] } },
    skills_used: used,
  };
}

beforeEach(() => {
  if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false;
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("TailorBar · 技能", () => {
  it("没有已启用的技能就不显示技能选择，按原样调用", async () => {
    call.mockResolvedValue({ selected: [], candidates: [] } as never);
    run.mockImplementation(async (_d, _j, _s, onEvent) => { onEvent({ ...done(), skills_used: [], checks: undefined }); });
    wrap(<TailorBar docId={40} jobId={3} jobs={jobs} disabled={false} onDone={async () => undefined} />);
    await waitFor(() => expect(call).toHaveBeenCalledWith("user_skills", { action: "preview", step: "tailor_resume", job_id: 3 }));
    expect(screen.queryByRole("combobox", { name: "这次用哪些技能" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "按岗位改写" }));
    await waitFor(() => expect(run).toHaveBeenCalledWith(40, 3, expect.any(AbortSignal), expect.any(Function), { reviewOnly: false }));
  });

  it("显示自动选中的技能；结果里标注用了哪份、哪个版本，以及事实门删掉的说法", async () => {
    call.mockResolvedValue({ selected: used, candidates: [{ id: 7, name: "PM 简历撰写", version: "2", enabled: true }] } as never);
    run.mockImplementation(async (_d, _j, _s, onEvent) => { onEvent(done()); });
    wrap(<TailorBar docId={40} jobId={3} jobs={jobs} disabled={false} onDone={async () => undefined} />);
    const picker = await screen.findByRole("combobox", { name: "这次用哪些技能" });
    expect(picker).toHaveTextContent("技能：自动");
    fireEvent.click(screen.getByRole("button", { name: "按岗位改写" }));
    await waitFor(() => expect(run).toHaveBeenCalledWith(40, 3, expect.any(AbortSignal), expect.any(Function), { reviewOnly: false }));
    expect(await screen.findByTestId("tailor-skills-used")).toHaveTextContent("用了技能：PM 简历撰写 v2（匹配岗位：产品经理）");
    expect(screen.getByTestId("tailor-skill-gate")).toHaveTextContent("带来用户增长 300%");
  });

  it("没挂技能也显示事实门：删掉的无出处说法、换回档案原话的拔高句（2026-12-14）", async () => {
    call.mockResolvedValue({ selected: [], candidates: [] } as never);
    run.mockImplementation(async (_d, _j, _s, onEvent) => {
      onEvent({
        ...done(), skills_used: [],
        checks: {
          block: [], warn: [], unchecked: "",
          fact_gate: {
            removed: ["知识检索命中率提升 25%", "运用 Context Engineering 优化上下文组织"],
            reverted: [{ from: "精通 Python、SQL", to: "Python（基础）、SQL（基础）", detail: "档案写的是入门 / 基础：Python、SQL" }],
            items: [],
          },
        },
      });
    });
    wrap(<TailorBar docId={40} jobId={3} jobs={jobs} disabled={false} onDone={async () => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "按岗位改写" }));
    await waitFor(() => expect(run).toHaveBeenCalled());
    expect(await screen.findByTestId("tailor-fact-gate-removed")).toHaveTextContent("知识检索命中率提升 25%");
    expect(screen.getByTestId("tailor-fact-gate-removed")).toHaveTextContent("Context Engineering");
    expect(screen.getByTestId("tailor-fact-gate-reverted")).toHaveTextContent("已换回档案原话：「Python（基础）、SQL（基础）」");
    expect(screen.queryByTestId("tailor-skill-gate")).toBeNull();
  });

  it("换回档案原话的那一行：同一行一起删掉的无出处数字、岗位关键词都列出来，不整句复述（2026-12-14 录屏后）", async () => {
    call.mockResolvedValue({ selected: [], candidates: [] } as never);
    const from = "主导企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条，按业务线打标签后导入知识库，知识检索命中率提升 25%，运用 任务拆解 优化上下文组织";
    run.mockImplementation(async (_d, _j, _s, onEvent) => {
      onEvent({
        ...done(), skills_used: [],
        checks: {
          block: [], warn: [], unchecked: "",
          fact_gate: {
            removed: [],
            reverted: [{
              from, to: "参与企业 AI 客服知识库项目，整理和清洗 FAQ 约 300 条，按业务线打标签后导入知识库", detail: "档案里这件事没有这个说法：主导",
              dropped: [{ kind: "number", text: "知识检索命中率提升 25%" }, { kind: "keyword", text: "任务拆解" }],
            }],
            items: [],
          },
        },
      });
    });
    wrap(<TailorBar docId={40} jobId={3} jobs={jobs} disabled={false} onDone={async () => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "按岗位改写" }));
    const row = await screen.findByTestId("tailor-fact-gate-reverted");
    expect(row).toHaveTextContent("已换回档案原话：「参与企业 AI 客服知识库项目");
    expect(row).toHaveTextContent("「主导」");
    expect(row).toHaveTextContent("知识检索命中率提升 25%");
    expect(row).toHaveTextContent("任务拆解");
    expect(row.textContent ?? "").not.toContain(from);
  });

  it("这一次可以关掉技能（skills: []）", async () => {
    call.mockResolvedValue({ selected: used, candidates: [{ id: 7, name: "PM 简历撰写", version: "2", enabled: true }] } as never);
    run.mockImplementation(async (_d, _j, _s, onEvent) => { onEvent({ ...done(), skills_used: [] }); });
    wrap(<TailorBar docId={40} jobId={3} jobs={jobs} disabled={false} onDone={async () => undefined} />);
    const picker = await screen.findByRole("combobox", { name: "这次用哪些技能" });
    fireEvent.click(picker);
    fireEvent.keyDown(picker, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: /这次不用/ }));
    fireEvent.click(screen.getByRole("button", { name: "按岗位改写" }));
    await waitFor(() => expect(run).toHaveBeenCalledWith(40, 3, expect.any(AbortSignal), expect.any(Function), { reviewOnly: false, skills: [] }));
    expect(screen.queryByTestId("tailor-skills-used")).toBeNull();
  });
});
