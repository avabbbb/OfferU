// 设置 › 技能：列出、启停、新建（粘贴 Markdown）、添加示例、删除（先确认）。先写的测试，旧代码没有这个面板。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import type { ReactNode } from "react";

const apiMock = vi.hoisted(() => ({ unifiedSkills: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/api")>();
  return { ...real, careerOsApi: { ...real.careerOsApi, unifiedSkills: apiMock.unifiedSkills } };
});

vi.mock("@/lib/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/core")>()),
  tool: vi.fn(),
  write: vi.fn(),
}));

import { tool, write } from "@/lib/core";
import { UserSkillsPanel } from "./UserSkillsPanel";

const read = vi.mocked(tool);
const mutateTool = vi.mocked(write);

const PM = {
  id: 7, name: "PM 简历撰写", description: "产品岗简历写法", applies_to: ["tailor_resume", "apply_answer"],
  match: { company: [], role: ["产品经理"] }, version: "2", body: "- 先写问题", enabled: true, example_id: null,
  updated_at: "2026-12-13T10:00:00", markdown: "---\nname: PM 简历撰写\napplies_to: [tailor_resume, apply_answer]\nversion: 2\n---\n- 先写问题\n",
};
const EXAMPLE = { example_id: "bytedance-interview", name: "字节跳动面试准备（示例）", description: "出题侧重点", applies_to: ["prepare_interview", "mock_interview"], markdown: "---\nname: x\n---\n" };

const wrap = (node: ReactNode) => render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{node}</SWRConfig>);

function mockReads(skills = [PM]) {
  apiMock.unifiedSkills.mockResolvedValue({
    skills: skills.map((skill) => ({
      id: `user_skill:${skill.id}`,
      source: "user_skill",
      doc_id: skill.id,
      title: skill.name,
      description: skill.description,
      body: skill.body,
      version: skill.version,
      status: skill.enabled ? "active" : "disabled",
      enabled: skill.enabled,
      applies_to: skill.applies_to,
      match: skill.match,
      keywords: [],
      when: "",
      updated_at: skill.updated_at,
      factuality_score: null,
    })),
    total: skills.length,
  });
  read.mockImplementation(async (_name: string, args?: Record<string, unknown>) => {
    if (args?.action === "list") return { skills, steps: [] } as never;
    if (args?.action === "examples") return { examples: [EXAMPLE] } as never;
    return {} as never;
  });
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("UserSkillsPanel", () => {
  it("列出技能：名字、启用状态、版本、挂到哪些步骤、对哪些岗位生效", async () => {
    mockReads();
    wrap(<UserSkillsPanel />);
    expect(await screen.findByText("PM 简历撰写")).toBeInTheDocument();
    expect(screen.getByText("已启用")).toBeInTheDocument();
    expect(screen.getByText("v2")).toBeInTheDocument();
    expect(screen.getByText("定制简历")).toBeInTheDocument();
    expect(screen.getByText("网申回答")).toBeInTheDocument();
    expect(screen.getByText(/岗位含 产品经理/)).toBeInTheDocument();
  });

  it("开关停用一份技能", async () => {
    mockReads();
    mutateTool.mockResolvedValue({ skill: { ...PM, enabled: false } } as never);
    wrap(<UserSkillsPanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "启用技能「PM 简历撰写」" }));
    await waitFor(() => expect(mutateTool).toHaveBeenCalledWith("user_skills", { action: "set_enabled", id: 7, enabled: false }));
    expect(await screen.findByText("已停用「PM 简历撰写」。")).toBeInTheDocument();
  });

  it("新建：粘贴 Markdown 保存；解析出错就在对话框里显示原因", async () => {
    mockReads([]);
    mutateTool.mockRejectedValueOnce(new Error("frontmatter 缺 applies_to"));
    wrap(<UserSkillsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /新建/ }));
    const box = screen.getByLabelText("技能 Markdown");
    fireEvent.change(box, { target: { value: "---\nname: 我的\n---\n- x" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("frontmatter 缺 applies_to")).toBeInTheDocument();
    mutateTool.mockResolvedValueOnce({ skill: { ...PM, name: "我的", version: "1" }, change_id: 3 } as never);
    fireEvent.change(box, { target: { value: "---\nname: 我的\napplies_to: [tailor_resume]\n---\n- x" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(mutateTool).toHaveBeenLastCalledWith("user_skills", { action: "save", markdown: "---\nname: 我的\napplies_to: [tailor_resume]\n---\n- x" }));
    expect(await screen.findByText(/已保存「我的」v1/)).toBeInTheDocument();
  });

  it("示例技能可以添加；删除要先确认", async () => {
    mockReads();
    mutateTool.mockResolvedValue({ skill: { ...PM, name: "字节跳动面试准备（示例）" } } as never);
    wrap(<UserSkillsPanel />);
    expect(await screen.findByText("字节跳动面试准备（示例）")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /添加/ }));
    await waitFor(() => expect(mutateTool).toHaveBeenCalledWith("user_skills", { action: "save", example_id: "bytedance-interview" }));

    fireEvent.click(screen.getByRole("button", { name: "删除技能「PM 简历撰写」" }));
    expect(mutateTool).not.toHaveBeenCalledWith("user_skills", { action: "delete", id: 7 });
    fireEvent.click(await screen.findByRole("button", { name: "删除" }));
    await waitFor(() => expect(mutateTool).toHaveBeenCalledWith("user_skills", { action: "delete", id: 7 }));
  });
});
