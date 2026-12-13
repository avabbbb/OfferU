// user_skills：管理「设置 › 技能」里的定制技能（列出、读、存、启停、删、导出、示例、预览会选中哪几份）。
// 设置页、CLI、外部 Agent 和内置 Agent 走同一个工具。只有用户本人能启用 / 删除；Agent 存的技能一律是停用的草稿。

import { USER_ACTOR } from "../labels";
import { deleteRecord, saveRecord } from "../operations";
import { CoreError, type Json } from "../types";
import {
  exampleSkills,
  jobTarget,
  listUserSkills,
  normalizeStep,
  parseSkillMarkdown,
  selectSkills,
  serializeSkillMarkdown,
  SKILL_STEP_LABEL,
  SKILL_STEPS,
  skillUsage,
  userSkillData,
  userSkillFromRecord,
  type ParsedSkill,
  type UserSkill,
} from "../agent/user-skills";
import type { ToolDeps } from "./deps";

type Args = Record<string, unknown>;

const STEPS = SKILL_STEPS.map((id) => ({ id, label: SKILL_STEP_LABEL[id] }));

async function getSkill(deps: ToolDeps, id: unknown): Promise<UserSkill> {
  const num = Number(id);
  const doc = Number.isInteger(num) && num > 0 ? await deps.store.get("doc", num) : null;
  const skill = doc ? userSkillFromRecord(doc) : null;
  if (!skill) throw new CoreError(`技能 #${String(id)} 不存在：先 user_skills(action=list) 拿 id`, "not_found");
  return skill;
}

const view = (skill: UserSkill): Json => ({ ...skill, markdown: serializeSkillMarkdown(skill) });

/** 内容变了、版本号没改、而且版本号是整数：自动 +1，这样 trace 里的版本能区分两次不同的写法。 */
function nextVersion(previous: UserSkill | null, parsed: ParsedSkill): string {
  if (!previous || parsed.version !== previous.version) return parsed.version;
  const same = previous.body.trim() === parsed.body.trim()
    && JSON.stringify([previous.applies_to, previous.match, previous.description, previous.name]) === JSON.stringify([parsed.applies_to, parsed.match, parsed.description, parsed.name]);
  if (same || !/^\d+$/.test(parsed.version)) return parsed.version;
  return String(Number(parsed.version) + 1);
}

async function saveSkill(deps: ToolDeps, args: Args): Promise<Json> {
  const previous = args.id !== undefined && args.id !== null ? await getSkill(deps, args.id) : null;
  let markdown = typeof args.markdown === "string" ? args.markdown : "";
  let exampleId: string | null | undefined;
  if (!markdown && typeof args.example_id === "string") {
    const example = exampleSkills().find((item) => item.example_id === args.example_id);
    if (!example) throw new CoreError(`没有示例「${args.example_id}」：user_skills(action=examples) 看可用的`, "not_found");
    markdown = example.markdown;
    exampleId = example.example_id;
  }
  if (!markdown.trim()) throw new CoreError("save 要给 markdown（整份技能：frontmatter + 正文）或 example_id", "invalid");
  const parsed = parseSkillMarkdown(markdown);
  parsed.version = nextVersion(previous, parsed);
  const clash = (await listUserSkills(deps.store)).find((skill) => skill.name === parsed.name && skill.id !== previous?.id);
  if (clash) throw new CoreError(`已经有一份叫「${parsed.name}」的技能（#${clash.id}）：改名，或传 id=${clash.id} 更新它`, "conflict");
  const isUser = deps.ctx.actor === USER_ACTOR;
  let enabled: boolean | undefined;
  if (typeof args.enabled === "boolean") enabled = args.enabled;
  else if (!previous) enabled = isUser; // 用户自己建的默认启用；Agent 建的是停用草稿（写入门也会兜底）
  const saved = await saveRecord(deps.store, {
    type: "doc",
    ...(previous ? { id: previous.id } : {}),
    data: userSkillData(parsed, { enabled, ...(exampleId !== undefined ? { example_id: exampleId } : {}) }),
  }, deps.ctx);
  const skill = userSkillFromRecord(saved.record)!;
  return {
    skill: view(skill),
    change_id: saved.change_id,
    ...(saved.notes?.length ? { notes: saved.notes } : {}),
    ...(!skill.enabled && !isUser ? { next: "技能已存成停用草稿：请用户在「设置 › 技能」里看过后打开开关" } : {}),
  };
}

export async function userSkillsTool(args: Args, deps: ToolDeps): Promise<Json> {
  const action = String(args.action ?? "list");
  const isUser = deps.ctx.actor === USER_ACTOR;
  switch (action) {
    case "list": {
      const skills = await listUserSkills(deps.store);
      return { skills: skills.map(view), steps: STEPS };
    }
    case "get":
    case "export": {
      const skill = await getSkill(deps, args.id);
      return action === "get" ? { skill: view(skill) } : { name: skill.name, version: skill.version, markdown: serializeSkillMarkdown(skill) };
    }
    case "examples":
      return { examples: exampleSkills().map(({ markdown, ...rest }) => ({ ...rest, markdown })) };
    case "preview": {
      const step = normalizeStep(args.step);
      if (!step) throw new CoreError(`preview 要给 step：${SKILL_STEPS.join("、")}`, "invalid");
      let target = { company: String(args.company ?? ""), role: String(args.role ?? "") };
      if (typeof args.job_id === "number") {
        const job = await deps.store.get("job", args.job_id);
        if (!job) throw new CoreError(`岗位 #${args.job_id} 不存在`, "not_found");
        target = { company: jobTarget(job).company ?? "", role: jobTarget(job).role ?? "" };
      }
      const skills = await listUserSkills(deps.store);
      const candidates = skills.filter((skill) => skill.applies_to.includes(step));
      return {
        step,
        target,
        selected: skillUsage(selectSkills(skills, step, target)),
        candidates: candidates.map((skill) => ({ id: skill.id, name: skill.name, version: skill.version, enabled: skill.enabled })),
      };
    }
    case "save":
      return saveSkill(deps, args);
    case "set_enabled": {
      const skill = await getSkill(deps, args.id);
      if (typeof args.enabled !== "boolean") throw new CoreError("set_enabled 要给 enabled: true / false", "invalid");
      const saved = await saveRecord(deps.store, { type: "doc", id: skill.id, data: { enabled: args.enabled } }, deps.ctx);
      return { skill: view(userSkillFromRecord(saved.record)!), change_id: saved.change_id };
    }
    case "delete": {
      if (!isUser) throw new CoreError("删除技能要用户本人在「设置 › 技能」里点删除", "forbidden");
      const skill = await getSkill(deps, args.id);
      const out = await deleteRecord(deps.store, { type: "doc", id: skill.id }, deps.ctx);
      return { deleted: skill.id, change_id: out.change_id };
    }
    default:
      throw new CoreError(`不认识的 action：${action}（list / get / save / set_enabled / delete / export / examples / preview）`, "invalid");
  }
}
