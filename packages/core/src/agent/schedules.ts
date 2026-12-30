// Hark Pro++ Scheduled Career Tasks (Pure TS, zero node:* deps):
// Lets users create natural-language recurring career briefings & proactive checks
// (daily triage focus, morning briefing, interview countdown, weekly funnel review, or custom prompt),
// persisted cleanly in existing `doc(kind="note", schedule_spec: {...})` — zero schema migration,
// works identically in Browser IndexedDB, Companion SQLite, S3/R2 Sync, and Obsidian Career Vault.

import { nowIso as localNowIso } from "../labels";
import { deleteRecord, overview, saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type StoredRecord } from "../types";
import type { ReasoningEngine } from "./autonomy";
import { getActiveCareerGoal } from "./goals";
import { buildInterviewPrepPlan } from "./interview-evolution";
import { listEvaluatedPanels } from "./panels";
import { runZeroTokenJobTriage } from "./triage";

export type ScheduleCadence = "daily" | "weekdays" | "weekly" | "interval_hours";
export type ScheduleActionKind =
  | "daily_briefing"
  | "triage_focus"
  | "interview_countdown"
  | "weekly_review"
  | "custom_prompt";

export interface CareerScheduleSpec {
  cadence: ScheduleCadence;
  /** HH:mm local schedule time for daily/weekdays/weekly (default "09:00"). */
  time_of_day: string;
  /** 1 (Mon) .. 7 (Sun) for weekly schedules. */
  day_of_week?: number | null;
  /** Interval hours for interval_hours schedules (1..168). */
  interval_hours?: number | null;
  action_kind: ScheduleActionKind;
  instruction: string;
  enabled: boolean;
  daily_focus_limit?: 1 | 2 | 3;
  run_count: number;
  last_run_at: string | null;
  next_run_at: string;
  last_summary: string | null;
  /** Last completed/failed run receipt (persisted so retries survive restarts). */
  last_run_status?: "ok" | "failed" | null;
  last_run_error?: string | null;
  consecutive_failures?: number;
  retry_after?: string | null;
}

/** Only custom_prompt schedules need an LLM; these four run deterministically at L0. */
export function isZeroLlmSchedule(spec: Pick<CareerScheduleSpec, "action_kind">): boolean {
  return spec.action_kind === "daily_briefing"
    || spec.action_kind === "triage_focus"
    || spec.action_kind === "interview_countdown"
    || spec.action_kind === "weekly_review";
}

function wallIsoOf(value: string): string {
  const raw = String(value ?? "");
  if (/([Zz]|[+-]\d{2}:?\d{2})$/.test(raw) && !Number.isNaN(Date.parse(raw))) return localNowIso(new Date(raw));
  return raw;
}

function addMinutesWall(wall: string, minutes: number): string {
  const base = new Date(`${wall.slice(0, 16)}:00Z`);
  if (Number.isNaN(base.getTime())) return wall.slice(0, 16);
  base.setUTCMinutes(base.getUTCMinutes() + Math.max(1, Math.round(minutes)));
  return base.toISOString().slice(0, 16);
}

export interface CareerScheduleView {
  id: number;
  title: string;
  spec: CareerScheduleSpec;
  created_at: string;
  updated_at: string;
}

const WEEKDAY_MAP: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7,
};

function pad2(n: number): string {
  return String(Math.max(0, Math.trunc(n))).padStart(2, "0");
}

function normalizeTime(raw: string | null | undefined, fallback = "09:00"): string {
  const m = /(\d{1,2})\s*[:：点时]\s*(\d{0,2})/.exec(String(raw ?? ""));
  if (!m) return fallback;
  const parsedHour = Number(m[1]);
  const parsedMin = m[2] ? Number(m[2]) : 0;
  let hh = Math.min(23, Math.max(0, Number.isFinite(parsedHour) ? parsedHour : 9));
  const mm = Math.min(59, Math.max(0, Number.isFinite(parsedMin) ? parsedMin : 0));
  if (/下午|晚上|傍晚/.test(String(raw ?? "")) && hh >= 1 && hh < 12) hh += 12;
  return `${pad2(hh)}:${pad2(mm)}`;
}

/** Deterministic next-run calculator (ISO local YYYY-MM-DDTHH:mm). */
export function computeNextRunIso(
  spec: Pick<CareerScheduleSpec, "cadence" | "time_of_day" | "day_of_week" | "interval_hours">,
  nowIso: string,
): string {
  // nowIso 是用户时区的墙钟；这里只做墙钟上的日历运算，统一按 UTC 字段算，跟进程时区无关。
  const raw = String(nowIso ?? "");
  const wall = /([Zz]|[+-]\d{2}:?\d{2})$/.test(raw) && !Number.isNaN(Date.parse(raw)) ? localNowIso(new Date(raw)) : raw;
  const base = new Date(`${wall.includes("T") ? wall.slice(0, 19) : `${wall}T09:00:00`}Z`);
  if (Number.isNaN(base.getTime())) return `${raw.slice(0, 10)}T${spec.time_of_day || "09:00"}`;
  const fmt = (d: Date) => d.toISOString().slice(0, 16);

  if (spec.cadence === "interval_hours") {
    const hrs = Math.max(1, Math.min(168, Math.trunc(Number(spec.interval_hours) || 6)));
    return fmt(new Date(base.getTime() + hrs * 3600_000));
  }

  const [hh, mm] = (spec.time_of_day || "09:00").split(":").map((v) => Number(v) || 0);
  const candidate = new Date(base.getTime());
  candidate.setUTCHours(hh, mm, 0, 0);
  if (candidate.getTime() <= base.getTime()) candidate.setUTCDate(candidate.getUTCDate() + 1);

  if (spec.cadence === "weekdays") {
    while (candidate.getUTCDay() === 0 || candidate.getUTCDay() === 6) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
  } else if (spec.cadence === "weekly") {
    const wantedIsoDay = Math.max(1, Math.min(7, Math.trunc(Number(spec.day_of_week) || 5)));
    const wantedJsDay = wantedIsoDay === 7 ? 0 : wantedIsoDay;
    for (let i = 0; i < 7 && candidate.getUTCDay() !== wantedJsDay; i += 1) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
  }

  return fmt(candidate);
}

/** Natural-language parser turning a plain Chinese/English instruction into a structured schedule spec. */
export function parseScheduleInstruction(
  instruction: string,
  nowIso: string,
  overrides: Partial<CareerScheduleSpec> = {},
): { title: string; spec: CareerScheduleSpec } {
  const text = String(instruction ?? "").trim();
  if (!text) throw new CoreError("请用一句话描述定时任务内容（例如：每天早上 9 点给我做今日求职简报）", "invalid");

  let cadence: ScheduleCadence = overrides.cadence ?? "daily";
  let dayOfWeek: number | null = overrides.day_of_week ?? null;
  let intervalHours: number | null = overrides.interval_hours ?? null;

  if (!overrides.cadence) {
    const intervalMatch = /每\s*(\d{1,2})\s*(?:个)?小时/.exec(text);
    const weekMatch = /每(?:周|星期)([一二三四五六日天])/.exec(text);
    if (intervalMatch) {
      cadence = "interval_hours";
      intervalHours = Math.max(1, Math.min(168, Number(intervalMatch[1]) || 6));
    } else if (/工作日|周一到周五|weekdays/i.test(text)) {
      cadence = "weekdays";
    } else if (weekMatch || /每周|weekly/i.test(text)) {
      cadence = "weekly";
      dayOfWeek = weekMatch ? (WEEKDAY_MAP[weekMatch[1]] ?? 5) : 5;
    } else {
      cadence = "daily";
    }
  }

  const timeOfDay = normalizeTime(overrides.time_of_day ?? text, /晚上|傍晚/.test(text) ? "20:00" : "09:00");

  let actionKind: ScheduleActionKind = overrides.action_kind ?? "daily_briefing";
  if (!overrides.action_kind) {
    if (/初筛|最值得投|聚焦|triage/i.test(text)) actionKind = "triage_focus";
    else if (/面试倒计时|笔试|提醒|准备面试|countdown/i.test(text)) actionKind = "interview_countdown";
    else if (/周报|每周复盘|漏斗|短板|能力差距|weekly/i.test(text)) actionKind = "weekly_review";
    else if (/简报|早报|晚报|进展|日报|briefing/i.test(text)) actionKind = "daily_briefing";
    else actionKind = "custom_prompt";
  }

  const focusMatch = /(\d+)\s*个?岗位/.exec(text);
  const dailyFocusLimit = (overrides.daily_focus_limit
    ?? (focusMatch ? Math.min(3, Math.max(1, Number(focusMatch[1]))) : undefined)) as 1 | 2 | 3 | undefined;

  const spec: CareerScheduleSpec = {
    cadence,
    time_of_day: timeOfDay,
    day_of_week: dayOfWeek,
    interval_hours: intervalHours,
    action_kind: actionKind,
    instruction: text,
    enabled: overrides.enabled !== false,
    ...(dailyFocusLimit !== undefined ? { daily_focus_limit: dailyFocusLimit } : {}),
    run_count: overrides.run_count ?? 0,
    last_run_at: overrides.last_run_at ?? null,
    next_run_at: computeNextRunIso({ cadence, time_of_day: timeOfDay, day_of_week: dayOfWeek, interval_hours: intervalHours }, nowIso),
    last_summary: overrides.last_summary ?? null,
    last_run_status: overrides.last_run_status ?? null,
    last_run_error: overrides.last_run_error ?? null,
    consecutive_failures: overrides.consecutive_failures ?? 0,
    retry_after: overrides.retry_after ?? null,
  };

  const titlePrefix: Record<ScheduleActionKind, string> = {
    daily_briefing: "每日求职简报",
    triage_focus: "今日高价值岗位聚焦",
    interview_countdown: "笔面试倒计时与准备提醒",
    weekly_review: "周期投递与能力复盘",
    custom_prompt: text.slice(0, 22),
  };
  const cadenceTag = cadence === "interval_hours"
    ? `每 ${intervalHours ?? 6} 小时`
    : cadence === "weekdays"
      ? `工作日 ${timeOfDay}`
      : cadence === "weekly"
        ? `每周 ${timeOfDay}`
        : `每天 ${timeOfDay}`;
  const title = `${titlePrefix[actionKind]}（${cadenceTag}）`;
  return { title, spec };
}

export function scheduleFromRecord(doc: StoredRecord): CareerScheduleView | null {
  if (doc.kind !== "note" || !doc.schedule_spec || typeof doc.schedule_spec !== "object") return null;
  const raw = doc.schedule_spec as Partial<CareerScheduleSpec>;
  if (!raw.instruction && !raw.action_kind) return null;
  const cadence: ScheduleCadence = (["daily", "weekdays", "weekly", "interval_hours"].includes(String(raw.cadence))
    ? raw.cadence
    : "daily") as ScheduleCadence;
  const actionKind: ScheduleActionKind = (["daily_briefing", "triage_focus", "interview_countdown", "weekly_review", "custom_prompt"].includes(String(raw.action_kind))
    ? raw.action_kind
    : "daily_briefing") as ScheduleActionKind;
  return {
    id: doc.id,
    title: String(doc.title ?? "定时求职任务"),
    spec: {
      cadence,
      time_of_day: String(raw.time_of_day ?? "09:00"),
      day_of_week: typeof raw.day_of_week === "number" ? raw.day_of_week : null,
      interval_hours: typeof raw.interval_hours === "number" ? raw.interval_hours : null,
      action_kind: actionKind,
      instruction: String(raw.instruction ?? doc.title ?? ""),
      enabled: raw.enabled !== false,
      ...([1, 2, 3].includes(Number(raw.daily_focus_limit)) ? { daily_focus_limit: Number(raw.daily_focus_limit) as 1 | 2 | 3 } : {}),
      run_count: Math.max(0, Math.trunc(Number(raw.run_count) || 0)),
      last_run_at: typeof raw.last_run_at === "string" ? raw.last_run_at : null,
      next_run_at: String(raw.next_run_at ?? ""),
      last_summary: typeof raw.last_summary === "string" ? raw.last_summary : null,
      last_run_status: raw.last_run_status === "ok" || raw.last_run_status === "failed" ? raw.last_run_status : null,
      last_run_error: typeof raw.last_run_error === "string" ? raw.last_run_error : null,
      consecutive_failures: Math.max(0, Math.trunc(Number(raw.consecutive_failures) || 0)),
      retry_after: typeof raw.retry_after === "string" ? raw.retry_after : null,
    },
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

export async function listCareerSchedules(store: CoreStore): Promise<CareerScheduleView[]> {
  const docs = await store.all("doc");
  return docs
    .map(scheduleFromRecord)
    .filter((item): item is CareerScheduleView => Boolean(item))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
}

export async function upsertCareerSchedule(
  store: CoreStore,
  input: {
    id?: number | null;
    title?: string | null;
    instruction: string;
    cadence?: ScheduleCadence;
    time_of_day?: string;
    day_of_week?: number | null;
    interval_hours?: number | null;
    action_kind?: ScheduleActionKind;
    daily_focus_limit?: 1 | 2 | 3;
    enabled?: boolean;
  },
  ctx: CoreContext,
): Promise<{ schedule: CareerScheduleView; change_id: number | null }> {
  const parsed = parseScheduleInstruction(input.instruction, ctx.now, {
    cadence: input.cadence,
    time_of_day: input.time_of_day,
    day_of_week: input.day_of_week,
    interval_hours: input.interval_hours,
    action_kind: input.action_kind,
    daily_focus_limit: input.daily_focus_limit,
    enabled: input.enabled,
  });
  const title = String(input.title ?? "").trim() || parsed.title;
  const saved = await saveRecord(store, {
    type: "doc",
    ...(typeof input.id === "number" && input.id > 0 ? { id: input.id } : {}),
    data: {
      kind: "note",
      title,
      body: `定时求职任务：${parsed.spec.instruction}\n计划频率：${parsed.spec.cadence} · 下次执行：${parsed.spec.next_run_at}`,
      schedule_spec: parsed.spec,
    },
  }, ctx);
  return { schedule: scheduleFromRecord(saved.record)!, change_id: saved.change_id };
}

export async function toggleCareerSchedule(
  store: CoreStore,
  id: number,
  enabled: boolean,
  ctx: CoreContext,
): Promise<{ schedule: CareerScheduleView; change_id: number | null }> {
  const row = await store.get("doc", id);
  const current = row ? scheduleFromRecord(row) : null;
  if (!current) throw new CoreError(`定时任务 #${id} 不存在`, "not_found");
  const nextSpec: CareerScheduleSpec = {
    ...current.spec,
    enabled,
    next_run_at: enabled ? computeNextRunIso(current.spec, ctx.now) : current.spec.next_run_at,
  };
  const saved = await saveRecord(store, {
    type: "doc",
    id,
    data: { kind: "note", title: current.title, body: String(row?.body ?? ""), schedule_spec: nextSpec },
  }, ctx);
  return { schedule: scheduleFromRecord(saved.record)!, change_id: saved.change_id };
}

export async function deleteCareerSchedule(
  store: CoreStore,
  id: number,
  ctx: CoreContext,
): Promise<{ deleted: number; change_id: number }> {
  const row = await store.get("doc", id);
  if (!row || !scheduleFromRecord(row)) throw new CoreError(`定时任务 #${id} 不存在`, "not_found");
  const res = await deleteRecord(store, { type: "doc", id }, ctx);
  return { deleted: id, change_id: res.change_id };
}

/** Execute one scheduled career task now (deterministic zero-LLM for core kinds, optional LLM for custom prompts). */
export async function runCareerScheduleNow(
  store: CoreStore,
  id: number,
  ctx: CoreContext,
  options: { engine?: ReasoningEngine | null } = {},
): Promise<{ schedule: CareerScheduleView; summary: string; details: Record<string, unknown>; change_id: number | null }> {
  const row = await store.get("doc", id);
  const current = row ? scheduleFromRecord(row) : null;
  if (!current) throw new CoreError(`定时任务 #${id} 不存在`, "not_found");

  let summary = "";
  let details: Record<string, unknown> = {};

  if (current.spec.action_kind === "triage_focus") {
    const triage = await runZeroTokenJobTriage(store, {
      today: ctx.today,
      ...(typeof current.spec.daily_focus_limit === "number" ? { dailyFocusLimit: current.spec.daily_focus_limit } : {}),
    });
    const topLabels = triage.focus_today.map((j) => j.label).join("、") || "暂无新聚焦岗位";
    summary = `今日聚焦 ${triage.focus_today.length} 个岗位（${topLabels}）；不确定待确认 ${triage.uncertain.length} 个，已过滤低优 ${triage.low_priority.length} 个。`;
    details = { focus_today: triage.focus_today.map((j) => ({ id: j.job_id, label: j.label, score: j.triage_score })), uncertain_count: triage.uncertain.length };
  } else if (current.spec.action_kind === "interview_countdown") {
    const view = await overview(store, ctx);
    const upcoming = [...view.todos.overdue, ...view.todos.today, ...view.todos.week].filter((e) =>
      ["interview", "test", "deadline"].includes(String(e.kind)),
    );
    const firstJobId = upcoming.find((e) => typeof e.job_id === "number")?.job_id ?? null;
    const prep = firstJobId ? await buildInterviewPrepPlan(store, firstJobId).catch(() => null) : null;
    summary = upcoming.length
      ? `近期有 ${upcoming.length} 项笔面试/截止安排，最近一项为「${upcoming[0].label}」（${String(upcoming[0].at ?? "").replace("T", " ")}）${prep ? `，已复用 ${prep.confirmed_evidence_ids.length} 条已确认证据就绪面试准备。` : "。"}`
      : "未来 7 天暂无临近笔面试或截止安排，建议按每日聚焦推进简历投递。";
    details = { upcoming_count: upcoming.length, next_event: upcoming[0] ?? null, prep_job_id: prep?.job_id ?? null };
  } else if (current.spec.action_kind === "weekly_review") {
    const [view, panels, goal] = await Promise.all([
      overview(store, ctx),
      listEvaluatedPanels(store, ctx),
      getActiveCareerGoal(store),
    ]);
    const activeJobs = Object.entries(view.jobs).filter(([k, v]) => v > 0 && k !== "rejected" && k !== "closed").map(([k, v]) => `${k}:${v}`).join(" / ") || "暂无在跟岗位";
    summary = `周期复盘：在跟分布（${activeJobs}），当前面板 ${panels.length} 个，${goal ? `目标「${goal.title}」待完成学习任务 ${goal.spec.learning_tasks.filter((t) => t.status !== "done").length} 项。` : "尚未设定长期目标。"}`;
    details = { jobs: view.jobs, panel_count: panels.length };
  } else if (current.spec.action_kind === "custom_prompt" && options.engine) {
    const view = await overview(store, ctx);
    const res = await options.engine.complete({
      systemPrompt: "你是 OfferU 个人求职定时助理。结合用户真实求职概况，用 3 句以内的中文简明汇报结论与下一步建议，不编造事实。",
      userPrompt: `定时任务指令：${current.spec.instruction}\n当前概况：stage=${view.stage}，下一步=${view.next_step.title}，岗位分布=${JSON.stringify(view.jobs)}`,
      maxTokens: 400,
    });
    summary = res.text.trim().slice(0, 320) || `已完成定时任务：${current.title}`;
    details = { executor: res.executor, tokens_used: res.tokens_used };
  } else {
    // daily_briefing (and zero-LLM fallback for custom_prompt)
    const [view, triage, goal] = await Promise.all([
      overview(store, ctx),
      runZeroTokenJobTriage(store, {
        today: ctx.today,
        ...(typeof current.spec.daily_focus_limit === "number" ? { dailyFocusLimit: current.spec.daily_focus_limit } : {}),
      }),
      getActiveCareerGoal(store),
    ]);
    const upcomingCount = view.todos.overdue.length + view.todos.today.length;
    summary = `今日求职简报：建议优先「${view.next_step.title}」；今日高优聚焦 ${triage.focus_today.length} 岗，今日/逾期安排 ${upcomingCount} 项${goal ? `，紧扣目标「${goal.title}」` : ""}。`;
    details = { stage: view.stage, next_step: view.next_step, focus_count: triage.focus_today.length, upcoming_count: upcomingCount };
  }

  const nextSpec: CareerScheduleSpec = {
    ...current.spec,
    run_count: current.spec.run_count + 1,
    last_run_at: ctx.now,
    next_run_at: computeNextRunIso(current.spec, ctx.now),
    last_summary: summary,
    last_run_status: "ok",
    last_run_error: null,
    consecutive_failures: 0,
    retry_after: null,
  };
  const saved = await saveRecord(store, {
    type: "doc",
    id,
    data: {
      kind: "note",
      title: current.title,
      body: `定时求职任务：${nextSpec.instruction}\n最近运行（${ctx.now}）：${summary}`,
      schedule_spec: nextSpec,
    },
  }, ctx);

  return { schedule: scheduleFromRecord(saved.record)!, summary, details, change_id: saved.change_id };
}

/** Persist a failed run receipt + retry backoff on the schedule doc. */
export async function recordCareerScheduleFailure(
  store: CoreStore,
  id: number,
  error: string,
  ctx: CoreContext,
): Promise<CareerScheduleView | null> {
  const row = await store.get("doc", id);
  const current = row ? scheduleFromRecord(row) : null;
  if (!current) return null;
  const failures = Math.max(0, current.spec.consecutive_failures ?? 0) + 1;
  const backoffMinutes = Math.min(60, 5 * 2 ** Math.min(4, failures - 1));
  const nowWall = wallIsoOf(ctx.now);
  const nextSpec: CareerScheduleSpec = {
    ...current.spec,
    last_run_at: ctx.now,
    last_run_status: "failed",
    last_run_error: String(error || "运行失败").slice(0, 400),
    consecutive_failures: failures,
    retry_after: addMinutesWall(nowWall, backoffMinutes),
  };
  const saved = await saveRecord(store, {
    type: "doc",
    id,
    data: {
      kind: "note",
      title: current.title,
      body: `${String(row?.body ?? "")}\n最近失败（${ctx.now}）：${nextSpec.last_run_error}`.trim(),
      schedule_spec: nextSpec,
    },
  }, ctx);
  return scheduleFromRecord(saved.record);
}

export interface ScheduleCatchUpResult {
  now: string;
  executed: Array<{
    schedule_id: number;
    title: string;
    action_kind: ScheduleActionKind;
    summary: string;
    change_id: number | null;
    next_run_at: string;
  }>;
  skipped: Array<{ schedule_id: number; title: string; reason: string }>;
}

const catchUpLocks = new WeakMap<CoreStore, Promise<unknown>>();

/**
 * Browser-only / local-web catch-up: run each overdue enabled 0-LLM schedule ONCE and advance
 * next_run_at directly past now. Serialized per store and idempotent (a second call runs 0).
 */
export async function catchUpCareerSchedules(store: CoreStore, ctx: CoreContext): Promise<ScheduleCatchUpResult> {
  const previous = catchUpLocks.get(store) ?? Promise.resolve();
  const work = previous.catch(() => undefined).then(async (): Promise<ScheduleCatchUpResult> => {
    const now = wallIsoOf(ctx.now).slice(0, 16);
    const executed: ScheduleCatchUpResult["executed"] = [];
    const skipped: ScheduleCatchUpResult["skipped"] = [];
    for (const schedule of await listCareerSchedules(store)) {
      if (!schedule.spec.enabled) {
        skipped.push({ schedule_id: schedule.id, title: schedule.title, reason: "已暂停" });
        continue;
      }
      if (!schedule.spec.next_run_at || schedule.spec.next_run_at > now) continue;
      if (!isZeroLlmSchedule(schedule.spec)) {
        skipped.push({ schedule_id: schedule.id, title: schedule.title, reason: "需要模型的定时任务只在伴侣后台执行" });
        continue;
      }
      try {
        const ran = await runCareerScheduleNow(store, schedule.id, ctx);
        executed.push({
          schedule_id: ran.schedule.id,
          title: ran.schedule.title,
          action_kind: ran.schedule.spec.action_kind,
          summary: ran.summary,
          change_id: ran.change_id,
          next_run_at: ran.schedule.spec.next_run_at,
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        await recordCareerScheduleFailure(store, schedule.id, message, ctx).catch(() => null);
        skipped.push({ schedule_id: schedule.id, title: schedule.title, reason: message });
      }
    }
    return { now, executed, skipped };
  });
  catchUpLocks.set(store, work.catch(() => undefined));
  return work;
}
