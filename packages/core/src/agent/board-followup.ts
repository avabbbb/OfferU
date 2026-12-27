// Clean-room MIT domestic 4-board (BOSS / Zhilian / 51job / Liepin) activity reconciler,
// follow-up queue and grounded copy-only drafts.
//
// Pure core: zero node:* / DOM / React / fetch. The reconciler never sends anything to a
// board, never silently rejects a job, and attributes every write to "插件" with an
// `ext_board_sync:<batch>` op so the regular change-log Undo reverts the whole sync.

import { companyKey, isEndedStatus, newBatchId, titleKey } from "../job-identity";
import { JOB_ORDER } from "../labels";
import { jobConflicts, jobUrlKey, saveRecord } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type JobStatus, type Json, type StoredRecord } from "../types";

export const BOARD_PLATFORMS = ["boss", "zhilian", "job51", "liepin"] as const;
export type BoardPlatform = (typeof BOARD_PLATFORMS)[number];

export const BOARD_ACTIVITY_STATUSES = ["greeted", "delivered", "viewed", "replied", "interview", "rejected"] as const;
export type BoardActivityStatus = (typeof BOARD_ACTIVITY_STATUSES)[number];

export const BOARD_SYNC_MAX_ITEMS = 50;
export const BOARD_SYNC_MAX_BODY_BYTES = 128 * 1024;
export const BOARD_SYNC_MAX_HR_NAME = 80;
export const BOARD_SYNC_MAX_LAST_MESSAGE = 500;
export const BOARD_SYNC_MAX_HISTORY = 20;
export const BOARD_SYNC_MAX_UNMATCHED_CREATED = 10;
export const BOARD_SYNC_MAX_COMPANY = 200;
export const BOARD_SYNC_MAX_TITLE = 200;
export const BOARD_SYNC_MAX_URL = 2000;
export const BOARD_SYNC_ACTOR = "插件";
export const BOARD_SYNC_OP_PREFIX = "ext_board_sync:";
/** Unmatched jobs are only created for real delivery / HR reply / interview progress. */
export const BOARD_SYNC_CREATE_STATUSES: readonly BoardActivityStatus[] = ["delivered", "replied", "interview"];

export const BOARD_FOLLOWUP_STALE_APPLIED_MS = 3 * 24 * 60 * 60 * 1000;
export const BOARD_FOLLOWUP_UPCOMING_INTERVIEW_MS = 48 * 60 * 60 * 1000;
export const BOARD_FOLLOWUP_QUEUE_LIMIT = 50;

export const BOARD_ACTIVITY_ITEM_KEYS = [
  "platform",
  "board_status",
  "company",
  "title",
  "url",
  "job_id",
  "hr_name",
  "last_message",
  "interview_at",
  "occurred_at",
] as const;

export interface BoardActivityItem {
  platform: BoardPlatform;
  board_status: BoardActivityStatus;
  company: string;
  title: string;
  url?: string;
  job_id?: number;
  hr_name?: string;
  last_message?: string;
  interview_at?: string;
  occurred_at?: string;
}

const PLATFORM_SET = new Set<string>(BOARD_PLATFORMS);
const ACTIVITY_STATUS_SET = new Set<string>(BOARD_ACTIVITY_STATUSES);
const ITEM_KEY_SET = new Set<string>(BOARD_ACTIVITY_ITEM_KEYS);
const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function isJsonObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIsoDateTime(value: string): boolean {
  const match = ISO_DATETIME_RE.exec(value);
  if (!match) return false;
  const [, year, month, day, hh = "0", mm = "0", ss = "0"] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.getUTCMonth() === Number(month) - 1
    && date.getUTCDate() === Number(day)
    && Number(hh) < 24
    && Number(mm) < 60
    && Number(ss) < 60;
}

/** UTF-8 byte length without TextEncoder/Buffer so the same bound runs on every core target. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function boundedRequired(value: unknown, name: string, maxLength: number, index: number): string {
  if (typeof value !== "string") throw new CoreError(`items[${index}].${name} 必须是字符串`, "invalid");
  const trimmed = value.trim();
  if (!trimmed) throw new CoreError(`items[${index}].${name} 不能为空`, "invalid");
  if (trimmed.length > maxLength) throw new CoreError(`items[${index}].${name} 长度不能超过 ${maxLength}`, "invalid");
  return trimmed;
}

function boundedOptional(value: unknown, name: string, maxLength: number, index: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new CoreError(`items[${index}].${name} 必须是字符串`, "invalid");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) throw new CoreError(`items[${index}].${name} 长度不能超过 ${maxLength}`, "invalid");
  return trimmed;
}

function optionalDateTime(value: unknown, name: string, index: number): string | undefined {
  const text = boundedOptional(value, name, 40, index);
  if (!text) return undefined;
  if (!isValidIsoDateTime(text)) throw new CoreError(`items[${index}].${name} 要是 YYYY-MM-DD 或 ISO 时间`, "invalid");
  return text;
}

/** Strict validation/normalization for incoming board activity items (shared by route + reconciler). */
export function validateBoardActivityItems(raw: unknown): BoardActivityItem[] {
  if (!Array.isArray(raw)) throw new CoreError("items 必须是数组", "invalid");
  if (raw.length > BOARD_SYNC_MAX_ITEMS) {
    throw new CoreError(`items 数量不能超过 ${BOARD_SYNC_MAX_ITEMS}`, "invalid");
  }
  const items: BoardActivityItem[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isJsonObject(entry)) throw new CoreError(`items[${index}] 必须是对象`, "invalid");
    const unknownKeys = Object.keys(entry).filter((key) => !ITEM_KEY_SET.has(key));
    if (unknownKeys.length) {
      throw new CoreError(`items[${index}] 含未知字段：${unknownKeys.join(", ")}`, "invalid");
    }
    if (typeof entry.platform !== "string" || !PLATFORM_SET.has(entry.platform)) {
      throw new CoreError(`items[${index}].platform 只能是 ${BOARD_PLATFORMS.join(" / ")}`, "invalid");
    }
    if (typeof entry.board_status !== "string" || !ACTIVITY_STATUS_SET.has(entry.board_status)) {
      throw new CoreError(`items[${index}].board_status 只能是 ${BOARD_ACTIVITY_STATUSES.join(" / ")}`, "invalid");
    }
    let url: string | undefined;
    if (entry.url !== undefined && entry.url !== null && entry.url !== "") {
      if (typeof entry.url !== "string") throw new CoreError(`items[${index}].url 必须是字符串`, "invalid");
      url = entry.url.trim();
      if (!url) url = undefined;
      else {
        if (url.length > BOARD_SYNC_MAX_URL) throw new CoreError(`items[${index}].url 长度不能超过 ${BOARD_SYNC_MAX_URL}`, "invalid");
        if (!/^https?:\/\/\S+$/i.test(url)) throw new CoreError(`items[${index}].url 要是 http(s) 链接`, "invalid");
      }
    }
    let jobId: number | undefined;
    if (entry.job_id !== undefined && entry.job_id !== null) {
      if (typeof entry.job_id !== "number" || !Number.isInteger(entry.job_id) || entry.job_id <= 0) {
        throw new CoreError(`items[${index}].job_id 必须是正整数`, "invalid");
      }
      jobId = entry.job_id;
    }
    const item: BoardActivityItem = {
      platform: entry.platform as BoardPlatform,
      board_status: entry.board_status as BoardActivityStatus,
      company: boundedRequired(entry.company, "company", BOARD_SYNC_MAX_COMPANY, index),
      title: boundedRequired(entry.title, "title", BOARD_SYNC_MAX_TITLE, index),
      ...(url ? { url } : {}),
      ...(jobId !== undefined ? { job_id: jobId } : {}),
    };
    const hrName = boundedOptional(entry.hr_name, "hr_name", BOARD_SYNC_MAX_HR_NAME, index);
    if (hrName) item.hr_name = hrName;
    const lastMessage = boundedOptional(entry.last_message, "last_message", BOARD_SYNC_MAX_LAST_MESSAGE, index);
    if (lastMessage) item.last_message = lastMessage;
    const interviewAt = optionalDateTime(entry.interview_at, "interview_at", index);
    if (interviewAt) item.interview_at = interviewAt;
    const occurredAt = optionalDateTime(entry.occurred_at, "occurred_at", index);
    if (occurredAt) item.occurred_at = occurredAt;
    items.push(item);
  }
  if (utf8ByteLength(JSON.stringify(items)) > BOARD_SYNC_MAX_BODY_BYTES) {
    throw new CoreError("items 序列化后不能超过 128 KB", "invalid");
  }
  return items;
}

export interface BoardSyncHistoryEntry {
  at: string;
  platform: BoardPlatform;
  board_status: BoardActivityStatus;
  hr_name?: string;
  last_message?: string;
  interview_at?: string;
  occurred_at?: string;
}

export interface BoardSyncSummary {
  platform: BoardPlatform;
  board_status: BoardActivityStatus;
  synced_at: string;
  hr_name?: string;
  last_message?: string;
  interview_at?: string;
  history: BoardSyncHistoryEntry[];
}

export type BoardSyncAction = "created" | "updated" | "unchanged" | "pending_confirmation" | "skipped";

export interface BoardSyncItemOutcome {
  platform: BoardPlatform;
  board_status: BoardActivityStatus;
  company: string;
  title: string;
  job_id: number | null;
  action: BoardSyncAction;
  change_id: number | null;
  status: string | null;
  created: boolean;
  pending_confirmation: boolean;
  interview_event_id?: number;
  reason?: string;
}

export interface BoardSyncResult {
  ok: true;
  total: number;
  created: number;
  updated: number;
  unchanged: number;
  pending_confirmation: number;
  skipped: number;
  op: string;
  change_ids: number[];
  items: BoardSyncItemOutcome[];
}

function readHistory(previous: unknown): BoardSyncHistoryEntry[] {
  if (!isJsonObject(previous) || !Array.isArray(previous.history)) return [];
  return previous.history
    .filter((entry): entry is Json => isJsonObject(entry) && typeof entry.at === "string")
    .slice(0, BOARD_SYNC_MAX_HISTORY)
    .map((entry) => ({ ...entry } as unknown as BoardSyncHistoryEntry));
}

function buildBoardSyncSummary(previousRaw: unknown, item: BoardActivityItem, at: string): BoardSyncSummary {
  const previous = isJsonObject(previousRaw) ? previousRaw : {};
  const entry: BoardSyncHistoryEntry = {
    at,
    platform: item.platform,
    board_status: item.board_status,
    ...(item.hr_name ? { hr_name: item.hr_name } : {}),
    ...(item.last_message ? { last_message: item.last_message } : {}),
    ...(item.interview_at ? { interview_at: item.interview_at } : {}),
    ...(item.occurred_at ? { occurred_at: item.occurred_at } : {}),
  };
  const hrName = item.hr_name ?? (typeof previous.hr_name === "string" && previous.hr_name ? previous.hr_name : undefined);
  const lastMessage = item.last_message ?? (typeof previous.last_message === "string" && previous.last_message ? previous.last_message : undefined);
  const interviewAt = item.interview_at ?? (typeof previous.interview_at === "string" && previous.interview_at ? previous.interview_at : undefined);
  return {
    platform: item.platform,
    board_status: item.board_status,
    synced_at: at,
    ...(hrName ? { hr_name: hrName } : {}),
    ...(lastMessage ? { last_message: lastMessage } : {}),
    ...(interviewAt ? { interview_at: interviewAt } : {}),
    history: [entry, ...readHistory(previous)].slice(0, BOARD_SYNC_MAX_HISTORY),
  };
}

function matchJob(jobs: StoredRecord[], item: BoardActivityItem): StoredRecord | null {
  if (item.job_id !== undefined) {
    const direct = jobs.find((job) => job.id === item.job_id);
    if (direct) return direct;
  }
  const urlKey = item.url ? jobUrlKey(item.url) : "";
  if (urlKey) {
    const byUrl = jobs
      .filter((job) => jobUrlKey(job.url) === urlKey && !jobConflicts(job, { company: item.company, title: item.title }))
      .sort((left, right) => left.id - right.id);
    if (byUrl.length) return byUrl[0]!;
  }
  const company = companyKey(item.company);
  const title = titleKey(item.title);
  if (!company || !title) return null;
  const identity = jobs.filter((job) => companyKey(job.company) === company && titleKey(job.title) === title);
  return identity.find((job) => !isEndedStatus(job.status)) ?? identity[0] ?? null;
}

const JOB_RANK = new Map<JobStatus, number>(JOB_ORDER.map((status, index) => [status, index]));

function targetStatusFor(activity: BoardActivityStatus): JobStatus | null {
  if (activity === "rejected") return "rejected";
  if (activity === "interview") return "interview";
  if (activity === "delivered" || activity === "viewed" || activity === "replied") return "applied";
  return null;
}

/** Non-terminal forward moves only; frozen statuses and backwards moves stay untouched. */
function forwardStatus(current: unknown, target: JobStatus): JobStatus | null {
  if (target === "rejected") return "rejected";
  const currentStatus = typeof current === "string" ? (current as JobStatus) : "saved";
  if (currentStatus === "offer" || currentStatus === "rejected" || currentStatus === "closed") return null;
  const currentRank = JOB_RANK.get(currentStatus) ?? 0;
  const targetRank = JOB_RANK.get(target) ?? 0;
  return targetRank > currentRank ? target : null;
}

function batchOp(ctx: CoreContext): string {
  if (!ctx.op) return `${BOARD_SYNC_OP_PREFIX}${newBatchId("sync")}`;
  return ctx.op.startsWith(BOARD_SYNC_OP_PREFIX) ? ctx.op : `${BOARD_SYNC_OP_PREFIX}${ctx.op}`;
}

function findInterviewEvent(events: StoredRecord[], at: string): StoredRecord | null {
  const targetMs = Date.parse(at);
  return events.find((event) => {
    if (event.kind !== "interview") return false;
    const existingMs = typeof event.at === "string" ? Date.parse(event.at) : Number.NaN;
    return Number.isFinite(existingMs) && Math.abs(existingMs - targetMs) <= 30 * 60_000;
  }) ?? null;
}

/**
 * Reconcile domestic board activity items into the local store.
 * - Matches jobs by explicit id, normalized source URL, then normalized company + role.
 * - Advances non-terminal statuses forward (`saved/ready -> applied -> interview`); never regresses/frozen.
 * - Routes `rejected` through `saveRecord`'s terminal gate so it only attaches a pending_confirmation.
 * - Creates/deduplicates `interview` events within ±30 minutes when `interview_at` is present.
 * - Creates at most 10 unmatched jobs per call, only for delivered / replied / interview.
 * - Writes `board_sync` summary + history (capped at 20) as actor "插件" under op `ext_board_sync:<id>`.
 */
export async function reconcileBoardActivities(
  store: CoreStore,
  items: readonly BoardActivityItem[] | unknown,
  ctx: CoreContext,
): Promise<BoardSyncResult> {
  const normalized = validateBoardActivityItems(items);
  const op = batchOp(ctx);
  const writeCtx: CoreContext = { ...ctx, actor: BOARD_SYNC_ACTOR, op };
  let jobs = await store.all("job");
  const outcomes: BoardSyncItemOutcome[] = [];
  const changeIds: number[] = [];
  let createdCount = 0;
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let pendingCount = 0;
  let skipped = 0;

  for (const item of normalized) {
    const base = {
      platform: item.platform,
      board_status: item.board_status,
      company: item.company,
      title: item.title,
    };
    const existing = matchJob(jobs, item);
    const summary = buildBoardSyncSummary(existing ? existing.board_sync : null, item, ctx.now);
    const target = targetStatusFor(item.board_status);
    const interviewAt = item.board_status !== "rejected" ? item.interview_at : undefined;

    if (!existing) {
      if (!BOARD_SYNC_CREATE_STATUSES.includes(item.board_status)) {
        skipped += 1;
        outcomes.push({
          ...base,
          job_id: null,
          action: "skipped",
          change_id: null,
          status: null,
          created: false,
          pending_confirmation: false,
          reason: "unmatched_not_created",
        });
        continue;
      }
      if (createdCount >= BOARD_SYNC_MAX_UNMATCHED_CREATED) {
        skipped += 1;
        outcomes.push({
          ...base,
          job_id: null,
          action: "skipped",
          change_id: null,
          status: null,
          created: false,
          pending_confirmation: false,
          reason: "unmatched_creation_cap",
        });
        continue;
      }
      const initialStatus: JobStatus = item.board_status === "interview" ? "interview" : "applied";
      const saved = await saveRecord(store, {
        type: "job",
        data: {
          company: item.company,
          title: item.title,
          ...(item.url ? { url: item.url } : {}),
          status: initialStatus,
          source: item.platform,
          applied_at: ctx.today,
          board_sync: summary,
        },
      }, writeCtx, { skipUrlDedup: true });
      createdCount += 1;
      created += 1;
      if (saved.change_id !== null) changeIds.push(saved.change_id);
      const createdJob = saved.record;
      jobs = [...jobs, createdJob];
      let interviewEventId: number | undefined;
      if (interviewAt) {
        const events = await store.all("event", createdJob.id);
        const match = findInterviewEvent(events, interviewAt);
        if (match) interviewEventId = match.id;
        else {
          const savedEvent = await saveRecord(store, {
            type: "event",
            data: {
              title: `面试：${item.company} · ${item.title}`.slice(0, 200),
              kind: "interview",
              at: interviewAt,
              job_id: createdJob.id,
            },
          }, writeCtx);
          if (savedEvent.change_id !== null) changeIds.push(savedEvent.change_id);
          interviewEventId = savedEvent.record.id;
        }
      }
      outcomes.push({
        ...base,
        job_id: createdJob.id,
        action: "created",
        change_id: saved.change_id,
        status: typeof createdJob.status === "string" ? createdJob.status : initialStatus,
        created: true,
        pending_confirmation: false,
        ...(interviewEventId !== undefined ? { interview_event_id: interviewEventId } : {}),
      });
      continue;
    }

    const patch: Json = { board_sync: summary };
    let nextStatus: JobStatus | null = null;
    if (target === "rejected") {
      const currentStatus = typeof existing.status === "string" ? (existing.status as JobStatus) : "saved";
      // Frozen jobs (offer / rejected / closed) stay untouched; saveRecord refuses non-user moves anyway.
      if (currentStatus !== "offer" && currentStatus !== "rejected" && currentStatus !== "closed") {
        patch.status = "rejected";
      }
    } else if (target) {
      const forward = forwardStatus(existing.status, target);
      if (forward) {
        patch.status = forward;
        nextStatus = forward;
      }
    }
    const existingAppliedAt = typeof existing.applied_at === "string" && existing.applied_at.trim();
    if (nextStatus && (nextStatus === "applied" || nextStatus === "interview") && !existingAppliedAt) {
      patch.applied_at = ctx.today;
    }
    const saved = await saveRecord(store, { type: "job", id: existing.id, data: patch }, writeCtx);
    if (saved.change_id !== null) changeIds.push(saved.change_id);
    const updatedJob = saved.record;
    jobs = jobs.map((job) => (job.id === updatedJob.id ? updatedJob : job));
    const action: BoardSyncAction = saved.needs_confirmation
      ? "pending_confirmation"
      : saved.change_id === null
        ? "unchanged"
        : "updated";
    if (action === "pending_confirmation") pendingCount += 1;
    else if (action === "unchanged") unchanged += 1;
    else updated += 1;
    let interviewEventId: number | undefined;
    if (interviewAt) {
      const events = await store.all("event", updatedJob.id);
      const match = findInterviewEvent(events, interviewAt);
      if (match) interviewEventId = match.id;
      else {
        const savedEvent = await saveRecord(store, {
          type: "event",
          data: {
            title: `面试：${item.company} · ${item.title}`.slice(0, 200),
            kind: "interview",
            at: interviewAt,
            job_id: updatedJob.id,
          },
        }, writeCtx);
        if (savedEvent.change_id !== null) changeIds.push(savedEvent.change_id);
        interviewEventId = savedEvent.record.id;
      }
    }
    outcomes.push({
      ...base,
      job_id: updatedJob.id,
      action,
      change_id: saved.change_id,
      status: typeof updatedJob.status === "string" ? updatedJob.status : null,
      created: false,
      pending_confirmation: action === "pending_confirmation",
      ...(interviewEventId !== undefined ? { interview_event_id: interviewEventId } : {}),
    });
  }

  return {
    ok: true,
    total: normalized.length,
    created,
    updated,
    unchanged,
    pending_confirmation: pendingCount,
    skipped,
    op,
    change_ids: changeIds,
    items: outcomes,
  };
}

export type BoardFollowupKind = "hr_replied" | "stale_applied" | "upcoming_interview";
export type FollowupDraftKind = "greet" | "followup" | "interview_confirm";
export const FOLLOWUP_DRAFT_KINDS: readonly FollowupDraftKind[] = ["greet", "followup", "interview_confirm"];

export interface BoardFollowupItem {
  id: string;
  kind: BoardFollowupKind;
  job_id: number;
  company: string;
  title: string;
  status: string;
  platform: BoardPlatform | null;
  board_status: BoardActivityStatus | null;
  reason: string;
  draft_kind: FollowupDraftKind;
  hr_name?: string;
  last_message?: string;
  since?: string;
  event_id?: number;
  due_at?: string;
  last_sync_at?: string;
}

const TERMINAL_QUEUE_STATUSES = new Set<string>(["offer", "rejected", "closed"]);

function parsePlatform(value: unknown): BoardPlatform | null {
  return typeof value === "string" && PLATFORM_SET.has(value) ? (value as BoardPlatform) : null;
}

function parseBoardStatus(value: unknown): BoardActivityStatus | null {
  return typeof value === "string" && ACTIVITY_STATUS_SET.has(value) ? (value as BoardActivityStatus) : null;
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function boardSyncOf(job: StoredRecord): {
  platform: BoardPlatform | null;
  board_status: BoardActivityStatus | null;
  hr_name?: string;
  last_message?: string;
  interview_at?: string;
  synced_at?: string;
} | null {
  if (!isJsonObject(job.board_sync)) return null;
  const sync = job.board_sync;
  return {
    platform: parsePlatform(sync.platform),
    board_status: parseBoardStatus(sync.board_status),
    ...(textField(sync.hr_name) ? { hr_name: textField(sync.hr_name) } : {}),
    ...(textField(sync.last_message) ? { last_message: textField(sync.last_message) } : {}),
    ...(textField(sync.interview_at) ? { interview_at: textField(sync.interview_at) } : {}),
    ...(textField(sync.synced_at) ? { synced_at: textField(sync.synced_at) } : {}),
  };
}

/**
 * Surface actionable domestic board follow-ups bounded to BOARD_FOLLOWUP_QUEUE_LIMIT:
 * upcoming interviews (<= 48h), HR replies, and stale applications (>= 3 days).
 */
export function computeBoardFollowupQueue(
  jobs: readonly StoredRecord[],
  events: readonly StoredRecord[],
  nowIsoValue: string,
): BoardFollowupItem[] {
  const nowMs = Date.parse(nowIsoValue);
  if (!Number.isFinite(nowMs)) throw new CoreError("nowIso 不是有效时间", "invalid");
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  const hrReplied = new Set<number>();
  const hrItems: BoardFollowupItem[] = [];
  const staleItems: BoardFollowupItem[] = [];
  const upcomingItems: BoardFollowupItem[] = [];

  for (const job of jobs) {
    if (TERMINAL_QUEUE_STATUSES.has(String(job.status))) continue;
    const sync = boardSyncOf(job);
    if (sync?.board_status !== "replied") continue;
    hrReplied.add(job.id);
    hrItems.push({
      id: `hr_replied:${job.id}`,
      kind: "hr_replied",
      job_id: job.id,
      company: textField(job.company),
      title: textField(job.title),
      status: String(job.status ?? "saved"),
      platform: sync.platform,
      board_status: sync.board_status,
      draft_kind: "followup",
      reason: sync.last_message
        ? `HR 回复：${sync.last_message.slice(0, 80)}`
        : sync.hr_name
          ? `${sync.hr_name} 已回复`
          : "HR 已回复",
      ...(sync.hr_name ? { hr_name: sync.hr_name } : {}),
      ...(sync.last_message ? { last_message: sync.last_message } : {}),
      ...(sync.synced_at ? { last_sync_at: sync.synced_at } : {}),
    });
  }

  for (const job of jobs) {
    if (job.status !== "applied" || hrReplied.has(job.id)) continue;
    const appliedAt = textField(job.applied_at);
    if (!appliedAt) continue;
    const appliedMs = Date.parse(appliedAt);
    if (!Number.isFinite(appliedMs)) continue;
    if (nowMs - appliedMs < BOARD_FOLLOWUP_STALE_APPLIED_MS) continue;
    const sync = boardSyncOf(job);
    staleItems.push({
      id: `stale_applied:${job.id}`,
      kind: "stale_applied",
      job_id: job.id,
      company: textField(job.company),
      title: textField(job.title),
      status: "applied",
      platform: sync?.platform ?? null,
      board_status: sync?.board_status ?? null,
      draft_kind: "followup",
      since: appliedAt,
      reason: "投递已超过 3 天还没有进展",
    });
  }

  for (const event of events) {
    if (event.kind !== "interview" || event.done === true) continue;
    const at = textField(event.at);
    if (!at) continue;
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs)) continue;
    if (atMs < nowMs || atMs - nowMs > BOARD_FOLLOWUP_UPCOMING_INTERVIEW_MS) continue;
    const jobId = typeof event.job_id === "number" ? event.job_id : null;
    const job = jobId !== null ? jobsById.get(jobId) : undefined;
    if (!job || TERMINAL_QUEUE_STATUSES.has(String(job.status))) continue;
    const sync = boardSyncOf(job);
    upcomingItems.push({
      id: `upcoming_interview:${event.id}`,
      kind: "upcoming_interview",
      job_id: job.id,
      company: textField(job.company),
      title: textField(job.title),
      status: String(job.status ?? "saved"),
      platform: sync?.platform ?? null,
      board_status: sync?.board_status ?? null,
      draft_kind: "interview_confirm",
      event_id: event.id,
      due_at: at,
      reason: `面试安排在 ${at.replace("T", " ").slice(0, 16)}`,
    });
  }

  upcomingItems.sort((left, right) => Date.parse(left.due_at ?? "") - Date.parse(right.due_at ?? ""));
  hrItems.sort((left, right) => Date.parse(right.last_sync_at ?? "") - Date.parse(left.last_sync_at ?? ""));
  staleItems.sort((left, right) => Date.parse(left.since ?? "") - Date.parse(right.since ?? ""));
  return [...upcomingItems, ...hrItems, ...staleItems].slice(0, BOARD_FOLLOWUP_QUEUE_LIMIT);
}

export interface FollowupDraft {
  kind: FollowupDraftKind;
  job_id: number;
  platform: BoardPlatform | null;
  company: string;
  title: string;
  hr_name: string | null;
  subject: string;
  body: string;
  /** Always copy-only: the user pastes it into the board themselves; OfferU never sends it. */
  copy_only: true;
  auto_send: false;
  grounded_fields: string[];
}

const MAX_DRAFT_FIELD = 80;
const MAX_DRAFT_BODY = 1200;

function cleanDraftField(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

/** 0-Token, grounded Chinese copy-only follow-up draft built strictly from real job/profile fields. */
export function buildFollowupDraft(
  job: StoredRecord,
  profile: StoredRecord | null,
  kind: FollowupDraftKind,
): FollowupDraft {
  if (!FOLLOWUP_DRAFT_KINDS.includes(kind)) {
    throw new CoreError("kind 只能是 greet / followup / interview_confirm", "invalid");
  }
  const sync = isJsonObject(job.board_sync) ? job.board_sync : {};
  const companyField = cleanDraftField(job.company, MAX_DRAFT_FIELD);
  const titleField = cleanDraftField(job.title, MAX_DRAFT_FIELD);
  const profileName = cleanDraftField(profile?.name, 40);
  const hrName = cleanDraftField(sync.hr_name, MAX_DRAFT_FIELD);
  const lastMessage = cleanDraftField(sync.last_message, 200);
  const rawInterviewAt = cleanDraftField(sync.interview_at, 40);
  const interviewAt = rawInterviewAt && isValidIsoDateTime(rawInterviewAt) ? rawInterviewAt.replace(" ", "T") : "";
  const platform = parsePlatform(sync.platform);
  const grounded: string[] = [];

  const company = companyField || "贵公司";
  if (companyField) grounded.push("job.company");
  const title = titleField || "该岗位";
  if (titleField) grounded.push("job.title");
  const salutation = hrName ? `${hrName}您好：` : "您好：";
  if (hrName) grounded.push("job.board_sync.hr_name");
  const intro = profileName ? `我是${profileName}，` : "";
  if (profileName) grounded.push("profile.name");

  let subject: string;
  let body: string;
  if (kind === "greet") {
    subject = `应聘：${company} · ${title}`;
    body = `${salutation}\n${intro}想应聘${company}的${title}岗位。方便的话想请您看下我的简历，期待有机会进一步沟通。谢谢！`;
  } else if (kind === "followup") {
    subject = `跟进投递进展：${company} · ${title}`;
    const reference = lastMessage ? `看到您的消息「${lastMessage}」，` : "";
    if (lastMessage) grounded.push("job.board_sync.last_message");
    body = `${salutation}\n${intro}之前已投递${company}的${title}岗位。${reference}想跟进一下目前的进展；如果需要补充材料，请告诉我。谢谢！`;
  } else {
    subject = `面试确认：${company} · ${title}`;
    const schedule = interviewAt ? `（${interviewAt}）` : "";
    if (interviewAt) grounded.push("job.board_sync.interview_at");
    body = `${salutation}\n${intro}关于${company}的${title}岗位的面试安排${schedule}，想和您确认一下时间和需要提前准备的材料。麻烦您有空时回复，谢谢！`;
  }

  return {
    kind,
    job_id: typeof job.id === "number" ? job.id : 0,
    platform,
    company: companyField,
    title: titleField,
    hr_name: hrName || null,
    subject: subject.slice(0, 200),
    body: body.slice(0, MAX_DRAFT_BODY),
    copy_only: true,
    auto_send: false,
    grounded_fields: [...new Set(grounded)],
  };
}
