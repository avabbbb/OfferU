// Goal-Driven Career OS (Hark+):
// Long-term career goals, target directions, strategies, milestones, learning tasks,
// and authorized public opportunity-discovery queries. Stored as undoable doc(kind="goal")
// records in CoreStore (zero schema migration, shared by built-in + external Agents).

import { saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";

export type GoalItemStatus = "todo" | "in_progress" | "done";
export type GoalReviewCadence = "daily" | "weekly" | "biweekly";
export type CareerLifecyclePhase =
  | "daily_intern"
  | "summer_intern"
  | "return_offer_defense"
  | "campus_recruit"
  | "career_growth";

export const CAREER_LIFECYCLE_LABELS: Record<CareerLifecyclePhase, string> = {
  daily_intern: "日常实习冲刺",
  summer_intern: "暑期实习冲刺",
  return_offer_defense: "实习转正答辩与成果沉淀",
  campus_recruit: "秋招 / 春招全周期冲刺",
  career_growth: "入职后 +1 / +2 晋升与终身复利",
};

export interface GoalMilestone {
  id: string;
  title: string;
  status: GoalItemStatus;
  due_at?: string;
  notes?: string;
}

export interface GoalLearningTask {
  id: string;
  title: string;
  skill_gap: string;
  status: GoalItemStatus;
  linked_job_ids?: number[];
  evidence_note?: string;
}

export interface CareerGoalSpec {
  target_roles: string[];
  priority_focus: string[];
  strategy: string;
  review_cadence: GoalReviewCadence;
  /** Lifetime RSI career stage: transitions post-offer into return-offer defense & +1/+2 growth. */
  lifecycle_phase?: CareerLifecyclePhase;
  milestones: GoalMilestone[];
  learning_tasks: GoalLearningTask[];
  /** Authorized public search/career-page queries for proactive opportunity discovery. */
  discovery_queries: string[];
  active: boolean;
}

export interface CareerGoalView {
  id: number;
  title: string;
  body: string;
  spec: CareerGoalSpec;
  created_at: string;
  updated_at: string;
}

const VALID_ITEM_STATUS = new Set<GoalItemStatus>(["todo", "in_progress", "done"]);
const VALID_CADENCE = new Set<GoalReviewCadence>(["daily", "weekly", "biweekly"]);
const VALID_LIFECYCLE = new Set<CareerLifecyclePhase>([
  "daily_intern",
  "summer_intern",
  "return_offer_defense",
  "campus_recruit",
  "career_growth",
]);

function strList(value: unknown, max = 20): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const clean = String(item ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean.slice(0, 120));
    if (out.length >= max) break;
  }
  return out;
}

function normStatus(value: unknown): GoalItemStatus {
  const s = String(value ?? "todo").trim().toLowerCase() as GoalItemStatus;
  return VALID_ITEM_STATUS.has(s) ? s : "todo";
}

function slugId(prefix: string, index: number, raw?: unknown): string {
  const clean = String(raw ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  return clean || `${prefix}_${index + 1}`;
}

export function normalizeGoalSpec(raw: unknown): CareerGoalSpec {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const cadenceRaw = String(obj.review_cadence ?? "weekly").trim().toLowerCase() as GoalReviewCadence;
  const milestones: GoalMilestone[] = Array.isArray(obj.milestones)
    ? obj.milestones
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item, idx) => ({
        id: slugId("ms", idx, item.id),
        title: String(item.title ?? "").trim().slice(0, 200),
        status: normStatus(item.status),
        ...(typeof item.due_at === "string" && item.due_at.trim() ? { due_at: item.due_at.trim().slice(0, 20) } : {}),
        ...(typeof item.notes === "string" && item.notes.trim() ? { notes: item.notes.trim().slice(0, 400) } : {}),
      }))
      .filter((item) => item.title.length > 0)
      .slice(0, 30)
    : [];

  const learningTasks: GoalLearningTask[] = Array.isArray(obj.learning_tasks)
    ? obj.learning_tasks
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item, idx) => ({
        id: slugId("lt", idx, item.id),
        title: String(item.title ?? "").trim().slice(0, 200),
        skill_gap: String(item.skill_gap ?? "").trim().slice(0, 120),
        status: normStatus(item.status),
        ...(Array.isArray(item.linked_job_ids)
          ? { linked_job_ids: item.linked_job_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 20) }
          : {}),
        ...(typeof item.evidence_note === "string" && item.evidence_note.trim() ? { evidence_note: item.evidence_note.trim().slice(0, 400) } : {}),
      }))
      .filter((item) => item.title.length > 0)
      .slice(0, 30)
    : [];

  const lifecycleRaw = String(obj.lifecycle_phase ?? "").trim().toLowerCase() as CareerLifecyclePhase;
  return {
    target_roles: strList(obj.target_roles, 12),
    priority_focus: strList(obj.priority_focus, 12),
    strategy: String(obj.strategy ?? "").trim().slice(0, 1000),
    review_cadence: VALID_CADENCE.has(cadenceRaw) ? cadenceRaw : "weekly",
    ...(VALID_LIFECYCLE.has(lifecycleRaw) ? { lifecycle_phase: lifecycleRaw } : {}),
    milestones,
    learning_tasks: learningTasks,
    discovery_queries: strList(obj.discovery_queries, 10),
    active: obj.active !== false,
  };
}

export function renderGoalMarkdown(title: string, spec: CareerGoalSpec): string {
  const lines: string[] = [`# ${title}`];
  if (spec.target_roles.length) lines.push(`- 目标方向：${spec.target_roles.join(" / ")}`);
  if (spec.priority_focus.length) lines.push(`- 优先事项：${spec.priority_focus.join(" · ")}`);
  if (spec.strategy) lines.push(`- 当前策略：${spec.strategy}`);
  const cadenceLabel = spec.review_cadence === "daily" ? "每日复盘" : spec.review_cadence === "biweekly" ? "双周复盘" : "每周复盘";
  if (spec.lifecycle_phase) lines.push(`- 终身阶段：${CAREER_LIFECYCLE_LABELS[spec.lifecycle_phase]}`);
  lines.push(`- 复盘节奏：${cadenceLabel}`);
  if (spec.milestones.length) {
    lines.push("", "## 阶段里程碑");
    for (const ms of spec.milestones) {
      const box = ms.status === "done" ? "x" : " ";
      const suffix = [ms.status === "in_progress" ? "进行中" : "", ms.due_at ? `截止 ${ms.due_at}` : ""].filter(Boolean).join(" · ");
      lines.push(`- [${box}] ${ms.title}${suffix ? `（${suffix}）` : ""}`);
    }
  }
  if (spec.learning_tasks.length) {
    lines.push("", "## 能力补强与学习任务");
    for (const lt of spec.learning_tasks) {
      const box = lt.status === "done" ? "x" : " ";
      lines.push(`- [${box}] ${lt.title}${lt.skill_gap ? `（补强：${lt.skill_gap}）` : ""}`);
    }
  }
  if (spec.discovery_queries.length) {
    lines.push("", "## 公开岗位发现方向");
    for (const q of spec.discovery_queries) lines.push(`- ${q}`);
  }
  return lines.join("\n");
}

export function goalViewFromRecord(doc: StoredRecord): CareerGoalView {
  const title = String(doc.title ?? "长期职业目标").trim() || "长期职业目标";
  const spec = normalizeGoalSpec(doc.goal_spec);
  return {
    id: doc.id,
    title,
    body: String(doc.body ?? renderGoalMarkdown(title, spec)),
    spec,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

export async function listCareerGoals(store: CoreStore): Promise<CareerGoalView[]> {
  const docs = (await store.all("doc"))
    .filter((doc) => doc.kind === "goal")
    .sort((a, b) => Number(Boolean((b.goal_spec as { active?: boolean } | undefined)?.active !== false))
      - Number(Boolean((a.goal_spec as { active?: boolean } | undefined)?.active !== false))
      || b.updated_at.localeCompare(a.updated_at)
      || b.id - a.id);
  return docs.map(goalViewFromRecord);
}

export async function getActiveCareerGoal(store: CoreStore): Promise<CareerGoalView | null> {
  const goals = await listCareerGoals(store);
  return goals.find((goal) => goal.spec.active) ?? goals[0] ?? null;
}

export interface UpsertCareerGoalInput {
  id?: number | null;
  title: string;
  target_roles?: string[];
  priority_focus?: string[];
  strategy?: string;
  review_cadence?: GoalReviewCadence;
  lifecycle_phase?: CareerLifecyclePhase;
  milestones?: GoalMilestone[];
  learning_tasks?: GoalLearningTask[];
  discovery_queries?: string[];
  active?: boolean;
}

export async function upsertCareerGoal(
  store: CoreStore,
  input: UpsertCareerGoalInput,
  ctx: CoreContext,
): Promise<{ goal: CareerGoalView; change_id: number | null }> {
  const title = String(input.title ?? "").trim();
  if (!title) throw new CoreError("职业目标需要标题（title）", "invalid");

  let existing: CareerGoalView | null = null;
  if (typeof input.id === "number") {
    const row = await store.get("doc", input.id);
    if (!row || row.kind !== "goal") throw new CoreError(`职业目标 #${input.id} 不存在`, "not_found");
    existing = goalViewFromRecord(row);
  }

  const mergedSpec = normalizeGoalSpec({
    ...(existing?.spec ?? {}),
    ...(input.target_roles !== undefined ? { target_roles: input.target_roles } : {}),
    ...(input.priority_focus !== undefined ? { priority_focus: input.priority_focus } : {}),
    ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
    ...(input.review_cadence !== undefined ? { review_cadence: input.review_cadence } : {}),
    ...(input.lifecycle_phase !== undefined ? { lifecycle_phase: input.lifecycle_phase } : {}),
    ...(input.milestones !== undefined ? { milestones: input.milestones } : {}),
    ...(input.learning_tasks !== undefined ? { learning_tasks: input.learning_tasks } : {}),
    ...(input.discovery_queries !== undefined ? { discovery_queries: input.discovery_queries } : {}),
    ...(input.active !== undefined ? { active: input.active } : {}),
  });

  // If this goal becomes active, deactivate previous active goals cleanly (undoable).
  if (mergedSpec.active) {
    const others = await listCareerGoals(store);
    for (const other of others) {
      if (other.id !== existing?.id && other.spec.active) {
        const nextSpec = { ...other.spec, active: false };
        await saveRecord(store, {
          type: "doc",
          id: other.id,
          data: { kind: "goal", title: other.title, goal_spec: nextSpec, body: renderGoalMarkdown(other.title, nextSpec) },
        }, ctx);
      }
    }
  }

  const saved = await saveRecord(store, {
    type: "doc",
    ...(existing ? { id: existing.id } : {}),
    data: {
      kind: "goal",
      title,
      goal_spec: mergedSpec,
      body: renderGoalMarkdown(title, mergedSpec),
    },
  }, ctx);

  return { goal: goalViewFromRecord(saved.record), change_id: saved.change_id };
}

export async function updateGoalItemStatus(
  store: CoreStore,
  goalId: number,
  bucket: "milestones" | "learning_tasks",
  itemId: string,
  status: GoalItemStatus,
  ctx: CoreContext,
): Promise<{ goal: CareerGoalView; change_id: number | null }> {
  const row = await store.get("doc", goalId);
  if (!row || row.kind !== "goal") throw new CoreError(`职业目标 #${goalId} 不存在`, "not_found");
  const current = goalViewFromRecord(row);
  const nextStatus = normStatus(status);
  let matched = false;
  const nextSpec: CareerGoalSpec = {
    ...current.spec,
    [bucket]: current.spec[bucket].map((item) => {
      if (item.id !== itemId) return item;
      matched = true;
      return { ...item, status: nextStatus };
    }),
  };
  if (!matched) throw new CoreError(`目标 #${goalId} 中找不到条目 ${itemId}`, "not_found");
  const saved = await saveRecord(store, {
    type: "doc",
    id: goalId,
    data: { kind: "goal", title: current.title, goal_spec: nextSpec, body: renderGoalMarkdown(current.title, nextSpec) },
  }, ctx);
  return { goal: goalViewFromRecord(saved.record), change_id: saved.change_id };
}

/** Compact active Career Goal block injected into Agent system prompts. */
export async function goalPromptBlock(store: CoreStore): Promise<string> {
  const goal = await getActiveCareerGoal(store);
  if (!goal) return "";
  const parts: string[] = [
    `当前长期职业目标（doc #${goal.id}，所有建议、岗位评估、面试准备与学习安排都要围绕它展开）：`,
    `- 目标：${goal.title}`,
  ];
  if (goal.spec.target_roles.length) parts.push(`- 目标方向：${goal.spec.target_roles.join(" / ")}`);
  if (goal.spec.priority_focus.length) parts.push(`- 优先补强：${goal.spec.priority_focus.join(" · ")}`);
  if (goal.spec.strategy) parts.push(`- 当前策略：${goal.spec.strategy}`);
  const openTasks = goal.spec.learning_tasks.filter((item) => item.status !== "done");
  if (openTasks.length) {
    parts.push(`- 待推进学习任务：${openTasks.slice(0, 5).map((item) => `${item.title}${item.skill_gap ? `(${item.skill_gap})` : ""}`).join("；")}`);
  }
  const openMilestones = goal.spec.milestones.filter((item) => item.status !== "done");
  if (openMilestones.length) {
    parts.push(`- 未完成里程碑：${openMilestones.slice(0, 4).map((item) => item.title).join("；")}`);
  }
  if (goal.spec.lifecycle_phase) {
    parts.push(`- 当前终身进化阶段：${CAREER_LIFECYCLE_LABELS[goal.spec.lifecycle_phase]}`);
  }
  return `${parts.join("\n")}\n`;
}

const DEFAULT_PHASE_MILESTONES: Record<CareerLifecyclePhase, Array<{ id: string; title: string }>> = {
  daily_intern: [
    { id: "ms_daily_1", title: "完成 1 份零编造真实档案与首轮 10 岗初筛" },
    { id: "ms_daily_2", title: "跑通至少 3 场真实面试四维复盘并沉淀首条个人 Skill" },
  ],
  summer_intern: [
    { id: "ms_summer_1", title: "完成目标大厂同级 / +1 Role Intelligence 对标与缺口补齐" },
    { id: "ms_summer_2", title: "拿下至少 1 个核心暑期实习 Offer" },
  ],
  return_offer_defense: [
    { id: "ms_ro_1", title: "每周沉淀 2 条可量化真实业务指标进 Career Vault（防止转正答辩空谈）" },
    { id: "ms_ro_2", title: "完成转正述职 PPT 核心叙事与高压评委三连深挖演练" },
    { id: "ms_ro_3", title: "将实习真实产出无损升级为秋招/正式批旗舰简历" },
  ],
  campus_recruit: [
    { id: "ms_cr_1", title: "聚合实习成果与秋招目标岗 +1 对标，锁定高胜率投递批次" },
    { id: "ms_cr_2", title: "基于过往面经持续进化个人 GEPA 面试专长" },
  ],
  career_growth: [
    { id: "ms_cg_1", title: "按季度沉淀关键业务架构决策与量化产出至个人 Career Vault" },
    { id: "ms_cg_2", title: "对标目标 +1 / +2 职级能力矩阵，规划晋升答辩与跳槽窗口" },
  ],
};

/** Transition the active Career Goal into a new lifetime RSI phase (e.g. Post-Offer return-offer defense). */
export async function transitionCareerLifecycle(
  store: CoreStore,
  phase: CareerLifecyclePhase,
  ctx: CoreContext,
  options: { offerLabel?: string; strategyNote?: string } = {},
): Promise<{ goal: CareerGoalView; change_id: number | null }> {
  if (!VALID_LIFECYCLE.has(phase)) {
    throw new CoreError(`不支持的职业生命周期阶段：${String(phase)}`, "invalid");
  }
  const active = await getActiveCareerGoal(store);
  const existingMilestones = active?.spec.milestones ?? [];
  const existingIds = new Set(existingMilestones.map((m) => m.id));
  const appended: GoalMilestone[] = DEFAULT_PHASE_MILESTONES[phase]
    .filter((m) => !existingIds.has(m.id))
    .map((m) => ({
      id: m.id,
      title: m.title,
      status: "todo" as const,
      ...(options.offerLabel ? { notes: `来源：${options.offerLabel}` } : {}),
    }));

  const title = active?.title || CAREER_LIFECYCLE_LABELS[phase];
  const strategy = [
    active?.spec.strategy,
    options.strategyNote || (options.offerLabel ? `已收获 ${options.offerLabel}，切换至「${CAREER_LIFECYCLE_LABELS[phase]}」持续沉淀真实成果与个人专长。` : ""),
  ].filter(Boolean).join(" ").trim();

  return upsertCareerGoal(store, {
    ...(active ? { id: active.id } : {}),
    title,
    target_roles: active?.spec.target_roles ?? [],
    priority_focus: active?.spec.priority_focus ?? [],
    strategy,
    review_cadence: active?.spec.review_cadence ?? "weekly",
    lifecycle_phase: phase,
    milestones: [...existingMilestones, ...appended],
    learning_tasks: active?.spec.learning_tasks ?? [],
    discovery_queries: active?.spec.discovery_queries ?? [],
    active: true,
  }, ctx);
}
