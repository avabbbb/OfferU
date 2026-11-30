// Goal-Driven Career OS (Hark+):
// Long-term career goals, target directions, strategies, milestones, learning tasks,
// and authorized public opportunity-discovery queries. Stored as undoable doc(kind="goal")
// records in CoreStore (zero schema migration, shared by built-in + external Agents).

import { saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";

export type GoalItemStatus = "todo" | "in_progress" | "done";
export type GoalReviewCadence = "daily" | "weekly" | "biweekly";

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

  return {
    target_roles: strList(obj.target_roles, 12),
    priority_focus: strList(obj.priority_focus, 12),
    strategy: String(obj.strategy ?? "").trim().slice(0, 1000),
    review_cadence: VALID_CADENCE.has(cadenceRaw) ? cadenceRaw : "weekly",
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
  return `${parts.join("\n")}\n`;
}
