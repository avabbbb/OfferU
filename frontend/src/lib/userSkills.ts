// 定制技能（设置 › 技能）：前端只通过 user_skills 工具读写（packages/core/src/agent/user-skills.ts）。
import { tool, write } from "@/lib/core";

export type SkillStep = "tailor_resume" | "evaluate_jobs" | "apply_answer" | "prepare_interview" | "mock_interview";

export type UserSkill = {
  id: number;
  name: string;
  description: string;
  applies_to: SkillStep[];
  match: { company: string[]; role: string[] };
  version: string;
  body: string;
  enabled: boolean;
  example_id: string | null;
  updated_at: string;
  markdown: string;
};

/** 结果里的技能标注（skills_used）。 */
export type SkillUsage = { id: number; name: string; version: string; reason: string };

export type SkillExample = { example_id: string; name: string; description: string; applies_to: SkillStep[]; markdown: string };

export const STEP_LABEL: Record<SkillStep, string> = {
  tailor_resume: "定制简历",
  evaluate_jobs: "岗位评估与打招呼语",
  apply_answer: "网申回答",
  prepare_interview: "面试准备",
  mock_interview: "模拟面试出题",
};

export const SKILL_TEMPLATE = `---
name: 我的技能
description: 一句话说明这份技能管什么
applies_to: [tailor_resume]
match:
  company: []
  role: []
version: 1
---
- 写法 / 思路要点，一条一行。
- 只写「怎么写、先写什么、突出什么」，不写事实；事实只来自你的档案。
`;

export const userSkillsApi = {
  list: () => tool<{ skills: UserSkill[]; steps: Array<{ id: SkillStep; label: string }> }>("user_skills", { action: "list" }),
  examples: () => tool<{ examples: SkillExample[] }>("user_skills", { action: "examples" }),
  save: (payload: { id?: number; markdown?: string; example_id?: string; enabled?: boolean }) =>
    write<{ skill: UserSkill; change_id: number | null }>("user_skills", { action: "save", ...payload }),
  setEnabled: (id: number, enabled: boolean) => write<{ skill: UserSkill }>("user_skills", { action: "set_enabled", id, enabled }),
  remove: (id: number) => write<{ deleted: number; change_id: number }>("user_skills", { action: "delete", id }),
  preview: (step: SkillStep, jobId: number) =>
    tool<{ selected: SkillUsage[]; candidates: Array<{ id: number; name: string; version: string; enabled: boolean }> }>("user_skills", { action: "preview", step, job_id: jobId }),
};

/** 「用了技能：PM 简历撰写 v2（匹配岗位：产品经理）」 */
export function describeSkillsUsed(used: SkillUsage[] | undefined | null): string {
  if (!used?.length) return "";
  return "用了技能：" + used.map((s) => `${s.name} v${s.version}${s.reason ? `（${s.reason}）` : ""}`).join("、");
}
