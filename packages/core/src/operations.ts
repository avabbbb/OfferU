import { isDiscoveredAt, isLeadVerification, normalizeVerification } from "./lead-policy";
import { bumpStoreEpoch, epochCached } from "./concurrency";
import { fastSearchRecords } from "./hot-store";
import {
  DOC_KIND,
  EVENT_KIND,
  JOB_FROZEN,
  JOB_ORDER,
  JOB_STATUS,
  MEMORY_KIND,
  RECORD_TYPES,
  TYPE_LABEL,
  USER_ACTOR,
  addDays,
  brief,
  dayOf,
  isRecordType,
  label,
  normalizeTimeZone,
  plain,
  setUserTimeZone,
  stable,
} from "./labels";
import type {
  ChangeView,
  CoreContext,
  CoreStore,
  EventKind,
  JobStatus,
  Json,
  PlainRecord,
  RecordType,
  StoredRecord,
} from "./types";
import { CoreError } from "./types";
import { checkAsks, normalizeResumeDoc } from "./resume/doc";
import { checkStyle, LEGACY_TEMPLATE } from "./resume/style";
import { userSkillUndoGate, userSkillWriteGate } from "./agent/user-skills";

type Args = Record<string, unknown>;

const recordType = (value: unknown): RecordType => {
  if (!isRecordType(value)) throw new CoreError("type 只能是 profile / memory / job / event / doc");
  return value;
};

const numberArg = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new CoreError(`${name} 要是数字`);
  return value;
};

const objectArg = (value: unknown, name: string): Json => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CoreError(`${name} 要是对象`);
  return { ...(value as Json) };
};

const oneOf = (value: unknown, allowed: Record<string, string>, name: string): void => {
  if (value !== undefined && value !== null && (typeof value !== "string" || !(value in allowed))) {
    throw new CoreError(`${name} 只能是 ${Object.keys(allowed).join(", ")}`);
  }
};

const stringValue = (value: unknown): string => (typeof value === "string" ? value : "");

/** 经历性质：简历上全职和实习分节写、全日制和非全日制要写明。 */
export const MEMORY_MODE: Record<string, string[]> = { experience: ["全职", "实习", "兼职"], education: ["全日制", "非全日制"] };
export const MEMORY_SOURCE: Record<string, string> = { user: "用户说的", resume: "用户简历原文", agent: "Agent 推断" };
export const MAIL_ACTOR = "邮箱";
export const REVIEW_QUESTION_KEYS = ["question", "answer", "reflection", "reaction"];

const isPlainObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** doc.questions（面试复盘的题）：数组，每项 {question, answer, reflection, reaction} 都是字符串。 */
export function checkQuestions(questions: unknown): void {
  if (!Array.isArray(questions) || questions.length > 60) throw new CoreError("doc.questions 要是数组，最多 60 道题");
  questions.forEach((item, index) => {
    if (!isPlainObject(item) || Object.keys(item).some((key) => !REVIEW_QUESTION_KEYS.includes(key))) {
      throw new CoreError(`doc.questions[${index}] 只能有 ${REVIEW_QUESTION_KEYS.join(", ")}`);
    }
    if (!Object.values(item).every((value) => typeof value === "string")) {
      throw new CoreError(`doc.questions[${index}] 的值要是字符串`);
    }
  });
}

/** job.tags：最多 12 个不重复的短词，每个 1–20 字，前后不带空格。 */
export function checkTags(value: unknown, field = "job.tags"): void {
  // Python reuses check_tags for auto_tags with the job.tags wording; keep that text.
  void field;
  if (!Array.isArray(value) || value.length > 12) throw new CoreError("job.tags 要是数组，最多 12 个");
  for (const tag of value) {
    if (typeof tag !== "string" || [...tag].length < 1 || [...tag].length > 20 || tag.trim() !== tag) {
      throw new CoreError("job.tags 的每个标签是 1–20 字的字符串，前后不带空格");
    }
  }
  if (new Set(value).size !== value.length) throw new CoreError("job.tags 有重复标签");
}

/**
 * 把 Agent 自动标签并进 job.tags：用户手打的（不在旧 auto_tags 里的）一个不动，
 * 用户删过的（tags_muted）不再加回。Mirrors Python merge_auto_tags.
 */
export function mergeAutoTags(prev: Json | null | undefined, auto: string[]): { tags: string[] | null; auto_tags: string[] | null } {
  const before = prev ?? {};
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : []);
  const oldAuto = strings(before.auto_tags);
  const mine = strings(before.tags).filter((tag) => !oldAuto.includes(tag));
  const muted = new Set(strings(before.tags_muted));
  const fresh = [...new Set(auto)].filter((tag) => !muted.has(tag) && !mine.includes(tag)).slice(0, Math.max(0, 12 - mine.length));
  const tags = [...mine, ...fresh];
  return { tags: tags.length ? tags : null, auto_tags: fresh.length ? fresh : null };
}

/** 库里已有的岗位标签，用得多的在前，给模型当词表。 */
export async function knownTags(store: CoreStore): Promise<string[]> {
  const counts = new Map<string, number>();
  for (const job of await store.all("job")) {
    for (const tag of Array.isArray(job.tags) ? job.tags : []) {
      if (typeof tag === "string") counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  // Stable sort by count desc keeps first-seen order on ties, like Python sorted().
  return [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!);
}

function isIsoDateTime(value: string): boolean {
  // Python datetime.fromisoformat: YYYY-MM-DD[(T| )HH[:MM[:SS[.ffffff]]][offset]]
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
  if (!match) return false;
  const [, y, m, d, hh = "0", mm = "0", ss = "0"] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return date.getUTCMonth() === Number(m) - 1 && date.getUTCDate() === Number(d)
    && Number(hh) < 24 && Number(mm) < 60 && Number(ss) < 60;
}

/** 档案 timezone：IANA 名，null / 空串表示清除（回到环境变量 / 系统时区）。返回规范化后的值。 */
export function checkProfileTimeZone(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && !value.trim()) return null;
  const valid = typeof value === "string" ? normalizeTimeZone(value) : null;
  if (!valid) {
    throw new CoreError(
      `profile.timezone 不是有效的时区：${JSON.stringify(value)}。要填 IANA 时区名，例如 Asia/Shanghai、Asia/Hong_Kong、America/Los_Angeles；传 null 清除`,
    );
  }
  return valid;
}

/**
 * 把档案里的 timezone 同步到当前进程的用户时区（setUserTimeZone）。每个入口启动时、以及每次请求 / 工具调用前都调一次，
 * 所以别的进程（CLI、另一个窗口）改了档案，这边下一次调用就跟上。档案没设或读失败：清掉显式设置，回到 OFFERU_TZ → TZ → 系统。
 */
export async function syncUserTimeZoneFromStore(store: Pick<CoreStore, "first">): Promise<string | null> {
  let timeZone: string | null = null;
  try {
    const profile = await store.first("profile");
    timeZone = normalizeTimeZone(profile?.timezone);
  } catch {
    timeZone = null;
  }
  setUserTimeZone(timeZone);
  return timeZone;
}

async function checkRecord(type: RecordType, data: Json, creating: boolean, store: CoreStore): Promise<void> {
  if (type === "profile" && "timezone" in data) {
    const timezone = checkProfileTimeZone(data.timezone);
    data.timezone = timezone;
  }
  if (type === "job") {
    oneOf(data.status, JOB_STATUS, "job.status");
    if (creating && !stringValue(data.company) && !stringValue(data.title)) {
      throw new CoreError("岗位至少要有 company 或 title");
    }
    if (data.tags !== undefined && data.tags !== null) checkTags(data.tags);
    if (data.verification !== undefined && data.verification !== null && !isLeadVerification(data.verification)) {
      throw new CoreError("job.verification 只能是 official / poster_original / unverified");
    }
    if (data.discovered_at !== undefined && data.discovered_at !== null && data.discovered_at !== "" && !isDiscoveredAt(data.discovered_at)) {
      throw new CoreError("job.discovered_at 要是 YYYY-MM-DD 或 ISO 时间（如 2026-12-09T10:00:00+08:00）");
    }
    const evidence = data.verification_evidence;
    if (evidence !== undefined && evidence !== null && (typeof evidence !== "object" || Array.isArray(evidence))) {
      throw new CoreError("job.verification_evidence 要是对象：{ url, excerpt?, fetched_at? }");
    }
    if (data.lead_evidence !== undefined && data.lead_evidence !== null
      && (!Array.isArray(data.lead_evidence) || !data.lead_evidence.every((item) => typeof item === "string"))) {
      throw new CoreError("job.lead_evidence 要是字符串数组（关闭 / 过期的证据原文）");
    }
    if (data.lead_status === "stale" && !(Array.isArray(data.lead_evidence) && data.lead_evidence.length)) {
      throw new CoreError("把线索标成失效（lead_status=stale）要同时给证据 lead_evidence：JD 原文写了已下线 / 停招，或截止日期已过；只是发现得早就标 needs_review（待复核）");
    }
    if (data.lead_status !== undefined && data.lead_status !== null && data.lead_status !== "stale" && data.lead_status !== "needs_review") {
      throw new CoreError("job.lead_status 只能是 stale（失效，要有证据）或 needs_review（待复核）");
    }
    if (data.demo !== undefined && data.demo !== null && typeof data.demo !== "boolean") {
      throw new CoreError("job.demo 只能是 true 或 false");
    }
    if (data.auto_tags !== undefined && data.auto_tags !== null) checkTags(data.auto_tags, "job.auto_tags");
    const muted = data.tags_muted;
    if (muted !== undefined && muted !== null
      && (!Array.isArray(muted) || muted.length > 100 || !muted.every((tag) => typeof tag === "string" && tag))) {
      throw new CoreError("job.tags_muted 要是非空字符串数组，最多 100 个");
    }
  } else if (type === "event") {
    oneOf(data.kind, EVENT_KIND, "event.kind");
    if (creating && !stringValue(data.title)) throw new CoreError("事项要有 title");
    if (data.at !== undefined && data.at !== null && data.at !== "" && !(typeof data.at === "string" && isIsoDateTime(data.at))) {
      throw new CoreError("event.at 要是 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM");
    }
    if (data.done !== undefined && data.done !== null && typeof data.done !== "boolean") {
      throw new CoreError("event.done 只能是 true 或 false");
    }
    if (data.url !== undefined && data.url !== null && data.url !== ""
      && !(typeof data.url === "string" && /^https?:\/\/\S+$/i.test(data.url))) {
      throw new CoreError("event.url 要是 http(s) 链接");
    }
  } else if (type === "doc") {
    oneOf(data.kind, DOC_KIND, "doc.kind");
    oneOf(data.template, Object.fromEntries(Object.keys(LEGACY_TEMPLATE).map((key) => [key, key])), "doc.template");
    if (data.style !== undefined && data.style !== null) checkStyle(data.style);
    if (data.questions !== undefined && data.questions !== null) checkQuestions(data.questions);
    if (data.pending_asks !== undefined && data.pending_asks !== null) checkAsks(data.pending_asks);
    if (creating && !stringValue(data.kind)) throw new CoreError("文档要有 kind");
  } else if (type === "memory") {
    oneOf(data.kind, MEMORY_KIND, "memory.kind");
    if (creating && !stringValue(data.title) && !stringValue(data.body)) throw new CoreError("记忆要有 title 或 body");
    if (data.said_at && !(typeof data.said_at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.said_at))) {
      throw new CoreError("memory.said_at 是 YYYY-MM-DD");
    }
    oneOf(data.source, MEMORY_SOURCE, "memory.source");
    if (data.confirmed !== undefined && data.confirmed !== null && typeof data.confirmed !== "boolean") {
      throw new CoreError("memory.confirmed 只能是 true 或 false");
    }
    if (data.mode !== undefined && data.mode !== null) {
      const allowed = MEMORY_MODE[stringValue(data.kind)] ?? Object.values(MEMORY_MODE).flat();
      if (typeof data.mode !== "string" || !allowed.includes(data.mode)) {
        throw new CoreError(`memory.mode 只能是 ${allowed.join("/")}`);
      }
    }
  }
  if (data.job_id !== undefined && data.job_id !== null) {
    if (typeof data.job_id !== "number" || !(await store.get("job", data.job_id))) {
      throw new CoreError(`岗位 #${String(data.job_id)} 不存在`, "not_found");
    }
  }
}

export function jobUrlKey(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (!host) return "";
    const path = url.pathname.replace(/\/+$/, "");
    // BOSS 链接里的 lid、securityId 每次打开都不一样，按 job_detail 里的岗位编号认；小红书按笔记编号认。
    const boss = host.endsWith("zhipin.com") ? /job_detail.([0-9A-Za-z_~-]+)/.exec(path) : null;
    if (boss) return `boss:${boss[1]}`;
    const xhs = host.endsWith("xiaohongshu.com") ? /(?:explore|item).([0-9A-Za-z]+)/.exec(path) : null;
    if (xhs) return `xhs:${xhs[1]}`;
    // 智联/51job/猎聘：只认明确的详情页路径，搜索页或未知路径继续走通用 URL key，避免把不同岗位误判成同一个。
    const zhilian = host.endsWith("zhaopin.com")
      ? /^\/(?:jobdetail\/)?((?:CC[0-9A-Z]+J[0-9A-Z]+)|(?:[0-9]{6,}))\.htm$/i.exec(path)
      : null;
    if (zhilian) return `zhilian:${zhilian[1].toLowerCase()}`;
    const job51 = /^(?:jobs\.)?51job\.com$/i.test(host)
      ? /^\/(?!company(?:\/|$))[a-z0-9_-]+\/([0-9]{6,})\.html$/i.exec(path)
      : null;
    if (job51) return `job51:${job51[1]}`;
    const liepin = host.endsWith("liepin.com") ? /\/(?:job|a)\/([0-9]+)\.shtml$/i.exec(path) : null;
    if (liepin) return `liepin:${liepin[1]}`;
    const tracking: Record<string, true> = {
      lid: true, securityid: true, ka: true, spm: true, from: true, share: true,
      sessionid: true, xsec_token: true, xsec_source: true, share_from_user_hidden: true,
    };
    const query = [...url.searchParams.entries()]
      .filter(([key]) => !key.toLowerCase().startsWith("utm_") && !tracking[key.toLowerCase()])
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join("&");
    // 单页招聘站把岗位编号放在 hash 路由里（米哈游 jobs.mihoyo.com/#/position/7783）：#/、#!/ 开头的 hash 是路由，
    // 要算进 key，否则不同岗位会撞成同一个；普通锚点（#apply、#top）不影响是哪个岗位，照旧丢掉。
    // 只有 hash 路由的链接结果变了，tools-parity.json 里的 Python 用例（都不带 hash）不受影响。
    const route = /^#!?\//.test(url.hash) ? url.hash.replace(/\/+$/, "") : "";
    return host + path + (query ? `?${query}` : "") + route;
  } catch {
    return "";
  }
}

/** All jobs saved under the same URL key (normally zero or one). */
export async function jobsByUrl(store: CoreStore, url: unknown): Promise<StoredRecord[]> {
  const key = jobUrlKey(url);
  if (!key) return [];
  return (await store.all("job")).filter((job) => jobUrlKey(job.url) === key);
}

const nameKey = (value: unknown): string =>
  (typeof value === "string" ? value : "").toLowerCase().replace(/[（(][^）)]*[）)]/g, "").replace(/[\s\p{P}\p{S}]+/gu, "");

function bigrams(text: string): Set<string> {
  const chars = [...text];
  const out = new Set<string>();
  for (let index = 0; index < chars.length - 1; index += 1) out.add(chars[index] + chars[index + 1]);
  if (chars.length === 1) out.add(chars[0]);
  return out;
}

/** Two names clearly differ: both present, neither contains the other, and they share under half their character pairs. */
function namesClash(a: unknown, b: unknown): boolean {
  const x = nameKey(a);
  const y = nameKey(b);
  if (!x || !y || x.includes(y) || y.includes(x)) return false;
  const [bx, by] = [bigrams(x), bigrams(y)];
  const shared = [...bx].filter((item) => by.has(item)).length;
  return shared / Math.min(bx.size, by.size) < 0.5;
}

/**
 * Same URL but the incoming company or title clearly is a different job (a shared list page, a URL whose job id
 * the key could not see). Merging would silently answer existed:true with someone else's job, so it is not merged.
 */
export function jobConflicts(existing: Json, data: Json): boolean {
  return namesClash(existing.company, data.company) || namesClash(existing.title, data.title);
}

/** The saved job this URL (and, when given, this company/title) refers to; a same-URL job that clearly conflicts is not it. */
export async function findJobByUrl(store: CoreStore, url: unknown, data?: Json): Promise<StoredRecord | null> {
  const matches = await jobsByUrl(store, url);
  return matches.find((job) => !data || !jobConflicts(job, data)) ?? null;
}

function instantAfter(left: unknown, right: unknown): boolean {
  const a = typeof left === "string" ? left : "";
  const b = typeof right === "string" ? right : "";
  if (!a) return false;
  if (!b) return true;
  const am = Date.parse(a);
  const bm = Date.parse(b);
  if (Number.isFinite(am) && Number.isFinite(bm)) return am > bm;
  return a > b;
}

/** 重复存同一个岗位：只补原来空着的字段，JD 更长才换；不动投递状态。 */
export function mergeSavedJob(existing: Json, data: Json): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === "status" || key === "applied_at" || value === null || value === "" || (Array.isArray(value) && !value.length)) continue;
    const old = existing[key];
    if (old === null || old === undefined || old === "" || (Array.isArray(old) && !old.length)) out[key] = value;
    else if (key === "jd" && String(value).length > String(old).length) out[key] = value;
    else if (key === "last_seen_at" && instantAfter(value, old)) out[key] = value;
    else if (key === "also_seen_on" && Array.isArray(value)) {
      const merged = [...new Set([...(Array.isArray(old) ? old : []), ...value])];
      if (merged.length !== (Array.isArray(old) ? old.length : 0)) out[key] = merged;
    }
    else if ((key === "tags" || key === "auto_tags") && stable(value) !== stable(old)) out[key] = value;
  }
  return out;
}

export function statusMoveError(current: JobStatus | undefined, next: JobStatus): string | null {
  if (next === current) return null;
  if (current && JOB_FROZEN.includes(current)) {
    return `岗位已是 ${current}，只有用户能改回其他状态；请让用户在岗位页手动改`;
  }
  if (next === "rejected" || next === "closed" || !current || !JOB_ORDER.includes(current) || !JOB_ORDER.includes(next)) {
    return null;
  }
  if (JOB_ORDER.indexOf(next) < JOB_ORDER.indexOf(current)) {
    return `岗位状态不能从 ${current} 回退到 ${next}；回退只有用户能做`;
  }
  return null;
}

const ISO_OFFSET_RE = /([Zz]|[+-]\d{2}:?\d{2})$/;

function formatEpochWithOffset(epochMs: number, offsetSuffix: string | null): string {
  const pad2 = (value: number) => String(value).padStart(2, "0");
  const pad3 = (value: number) => String(value).padStart(3, "0");
  if (offsetSuffix === null) {
    const date = new Date(epochMs);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${pad3(date.getMilliseconds())}`;
  }
  if (offsetSuffix === "Z" || offsetSuffix === "z") {
    return new Date(epochMs).toISOString();
  }
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(offsetSuffix);
  if (!match) return new Date(epochMs).toISOString();
  const sign = match[1] === "-" ? -1 : 1;
  const offsetMinutes = sign * (Number(match[2]) * 60 + Number(match[3]));
  const shifted = new Date(epochMs + offsetMinutes * 60_000);
  const normSuffix = offsetSuffix.includes(":") ? offsetSuffix : `${offsetSuffix.slice(0, 3)}:${offsetSuffix.slice(3)}`;
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}T${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}:${pad2(shifted.getUTCSeconds())}.${pad3(shifted.getUTCMilliseconds())}${normSuffix}`;
}

/**
 * Ensure `updated_at` strictly increases in ISO string order on consecutive writes
 * to the same record, even within the same second or millisecond.
 */
function monotonicUpdatedAt(previousUpdatedAt: string | undefined, now: string): string {
  if (!previousUpdatedAt || now > previousUpdatedAt) return now;
  const prevMs = Date.parse(previousUpdatedAt);
  if (Number.isNaN(prevMs)) return `${previousUpdatedAt}.1`;
  const nowMs = Date.parse(now);
  const baseMs = Number.isNaN(nowMs) ? prevMs : Math.max(prevMs, nowMs);
  const offsetSuffix = ISO_OFFSET_RE.exec(previousUpdatedAt)?.[1] ?? null;

  let candidateMs = baseMs + 1;
  let candidate = formatEpochWithOffset(candidateMs, offsetSuffix);
  if (candidate > previousUpdatedAt) return candidate;

  // Unsigned-Z strings without milliseconds ("...SSZ") sort after "...SS.mmmZ" because 'Z' > '.';
  // advance to the next whole second so lexicographic order and epoch time both strictly increase.
  candidateMs = Math.floor(baseMs / 1000) * 1000 + 1000;
  for (let step = 0; step < 10; step += 1) {
    candidate = formatEpochWithOffset(candidateMs, offsetSuffix);
    if (candidate > previousUpdatedAt && Date.parse(candidate) > prevMs) return candidate;
    candidateMs += 1000;
  }
  return `${previousUpdatedAt}.1`;
}

async function logChange(
  store: CoreStore,
  data: { actor: string; summary: string; type: RecordType; record_id: number; before: PlainRecord | null; after: PlainRecord | null; now: string; op?: string },
): Promise<number> {
  const last = await store.lastChange();
  if (
    last
    && last.before !== null
    && last.after !== null
    && !last.undone_at
    && last.actor === data.actor
    && last.summary === data.summary
    && last.type === data.type
    && last.record_id === data.record_id
    && (last.op ?? "") === (data.op ?? "") // an Agent tool call's change stays its own row (resume looks it up by op)
    && Date.parse(data.now) - Date.parse(last.at) < 600_000
  ) {
    await store.updateChange(last.id, { at: data.now, after: data.after });
    return last.id;
  }
  return (await store.addChange({
    at: data.now,
    actor: data.actor,
    summary: data.summary,
    type: data.type,
    record_id: data.record_id,
    before: data.before,
    after: data.after,
    ...(data.op ? { op: data.op } : {}),
  }));
}

export type SaveResult = {
  record: StoredRecord;
  change_id: number | null;
  existed: boolean;
  open_events?: number;
  /** 写入时被规范化的提示（如 official 没证据降为 unverified、演示种子一律 unverified）。 */
  notes?: string[];
};

export type SaveOptions = {
  /** Memories split out of the user's own resume: source=resume, confirmed=true (Python from_resume). */
  fromResume?: boolean;
  /** created_at for a new record (vault import keeps the file's); ignored on update. */
  createdAt?: string;
  /** Acquisition already deduped: keep a distinct cross-source record even when URLs match. */
  skipUrlDedup?: boolean;
};

/** All-or-nothing: the record write and its change-log row commit together. */
export function saveRecord(store: CoreStore, args: Args, ctx: CoreContext, options: SaveOptions = {}): Promise<SaveResult> {
  return store.transaction(() => saveRecordUnsafe(store, args, ctx, options));
}

/**
 * saveRecord for code already inside store.transaction(): transactions never nest
 * (a nested call would queue behind its own outer transaction), so composite
 * writes (evaluation report + score, split resume, mock interview) call this.
 */
export function saveRecordInTx(store: CoreStore, args: Args, ctx: CoreContext, options: SaveOptions = {}): Promise<SaveResult> {
  return saveRecordUnsafe(store, args, ctx, options);
}

async function saveRecordUnsafe(store: CoreStore, args: Args, ctx: CoreContext, options: SaveOptions): Promise<SaveResult> {
  const type = recordType(args.type);
  let data = objectArg(args.data ?? {}, "data");
  let id = args.id === undefined || args.id === null ? undefined : numberArg(args.id, "id");

  if (type === "profile" && id === undefined) {
    const existing = await store.first("profile");
    if (existing) id = existing.id;
  }

  let existed = false;
  if (type === "job" && id === undefined && data.url && !options.skipUrlDedup) {
    const previous = await findJobByUrl(store, data.url, data);
    if (previous) {
      existed = true;
      id = previous.id;
      data = mergeSavedJob(previous, data);
      if (!Object.keys(data).length) return { record: previous, change_id: null, existed: true };
    }
  }

  await checkRecord(type, data, id === undefined, store);
  if (type === "memory" && options.fromResume) {
    data = { ...data, source: "resume", confirmed: true };
  } else if (type === "memory") {
    if (ctx.actor !== USER_ACTOR) {
      if (data.confirmed === true) throw new CoreError("只有用户能确认记忆：Agent 存的记忆是待确认，请用户在档案页点「确认」", "forbidden");
      if (data.source === "user") throw new CoreError("memory.source 不能由 Agent 记成 user：只有用户本人说的才是 user", "forbidden");
    }
    if (id === undefined) {
      data = { source: ctx.actor === USER_ACTOR ? "user" : "agent", confirmed: ctx.actor === USER_ACTOR, ...data };
    }
  }

  const existing = id !== undefined ? (await store.get(type, id)) : null;
  // 线索核验（lead-policy）：演示种子一律 unverified；official 没有官方页面证据就降为 unverified。
  let notes: string[] = [];
  if (type === "job" && ("verification" in data || "verification_evidence" in data || "demo" in data)) {
    const merged = { ...(existing ?? {}), ...data };
    for (const [key, value] of Object.entries(data)) if (value === null) delete merged[key];
    const normalized = normalizeVerification(merged);
    data = { ...data, ...normalized.patch };
    notes = normalized.notes;
  }
  // Security gate (C2): Only USER_ACTOR may mark a doc(kind="skill") as active!
  if (type === "doc" && ctx.actor !== USER_ACTOR) {
    const nextKind = typeof data.kind === "string" ? data.kind : typeof existing?.kind === "string" ? existing.kind : "";
    const nextSpec = data.skill_spec && typeof data.skill_spec === "object" ? (data.skill_spec as Record<string, unknown>) : null;
    if (nextKind === "skill" && nextSpec?.status === "active") {
      throw new CoreError("只有用户本人能启用个人/第三方技能（status=active），Agent 只能创建或更新 draft/verified 草案。", "forbidden");
    }
  }
  // 定制技能（user_skill）：只有用户本人能启用；Agent 改已启用技能的内容会把它停用（agent/user-skills.ts）。
  if (type === "doc") {
    const gate = userSkillWriteGate(data, existing, ctx.actor);
    if (gate.note) notes = [...notes, gate.note];
    data = { ...data, ...gate.patch };
  }
  // Resume docs keep doc.resume as the source of truth and derive body from it (Python _with_resume).
  if (type === "doc") data = normalizeResumeDoc(data, typeof existing?.kind === "string" ? existing.kind : undefined);
  const verb = type === "event" && data.done === true && id !== undefined ? "完成" : id === undefined ? "新建" : "更新";
  const statusNote = type === "job" && id !== undefined && typeof data.status === "string"
    ? `：${JOB_STATUS[data.status as JobStatus]}`
    : "";
  if (
    type === "job"
    && data.status === "applied"
    && !data.applied_at
    && !(existing && existing.applied_at)
  ) {
    data.applied_at = ctx.today;
  }
  if (type === "job" && id !== undefined && typeof data.status === "string" && ctx.actor !== USER_ACTOR) {
    const error = statusMoveError(existing?.status as JobStatus | undefined, data.status as JobStatus);
    if (error) throw new CoreError(error, "forbidden");
  }
  if (type === "job" && id === undefined) data = { status: "saved", ...data };
  // 待确认项（lead-policy 决策 1）：用户本人改了状态（确认已投递或改成别的），或 Agent 按用户原话「我已经投了」记了已投递，待确认项就收掉。
  if (type === "job" && existing?.pending_confirmation && typeof data.status === "string" && data.status !== existing.status
    && (ctx.actor === USER_ACTOR || data.status === "applied")) {
    data.pending_confirmation = null;
  }

  const preview = {
    ...(existing ?? {}),
    ...data,
    type,
    id: id ?? 0,
  } as StoredRecord;
  let openEvents = 0;
  if (type === "job" && id !== undefined && (data.status === "rejected" || data.status === "closed")) {
    openEvents = (await store.all("event", id)).filter((event) => !event.done).length;
  }
  const note = openEvents ? `，还有 ${openEvents} 件未完成事项` : "";
  const summary = `${verb}${TYPE_LABEL[type]}「${label(preview)}」${statusNote}${note}`;
  if (id !== undefined && !existing) throw new CoreError(`${type} #${id} 不存在`, "not_found");
  const before = plain(existing);
  const jobId = typeof data.job_id === "number" || data.job_id === null
    ? (data.job_id as number | null)
    : existing?.job_id ?? null;
  const writeNow = existing ? monotonicUpdatedAt(existing.updated_at, ctx.now) : ctx.now;
  const record = await store.put(type, data, { id, jobId, now: writeNow, createdAt: existing?.created_at ?? options.createdAt });
  const changeId = await logChange(store, {
    actor: ctx.actor,
    summary,
    type,
    record_id: record.id,
    before,
    after: plain(record),
    now: writeNow,
    op: ctx.op,
  });
  bumpStoreEpoch(store);
  if (type === "profile" && "timezone" in data) setUserTimeZone(normalizeTimeZone(record.timezone)); // 改了立即生效
  return { record, change_id: changeId, existed, ...(openEvents ? { open_events: openEvents } : {}), ...(notes.length ? { notes } : {}) };
}

export async function getRecord(store: CoreStore, args: Args): Promise<{ record: StoredRecord | null; events?: StoredRecord[]; docs?: StoredRecord[] }> {
  const type = recordType(args.type);
  const record = type === "profile" ? (await store.first("profile")) : (await store.get(type, numberArg(args.id, "id")));
  if (!record) {
    if (type === "profile") return { record: null };
    throw new CoreError(`${type} #${String(args.id)} 不存在`, "not_found");
  }
  if (type === "job") {
    return {
      record,
      events: (await store.all("event", record.id)).map(brief),
      docs: (await store.all("doc", record.id)).map(brief),
    };
  }
  return { record };
}

export async function listRecords(store: CoreStore, args: Args): Promise<{ total: number; items: Array<StoredRecord & { label: string }> }> {
  const type = recordType(args.type);
  // 拼错的筛选值（interveiw）不报错就会静默返回 0 条，Agent 会据此得出「没有面试」这种错结论
  if (typeof args.status === "string" && args.status) {
    if (type !== "job") throw new CoreError(`status 只能筛岗位（type=job），${type} 没有 status`);
    oneOf(args.status, JOB_STATUS, "status");
  }
  const kinds = type === "event" ? EVENT_KIND : type === "doc" ? DOC_KIND : type === "memory" ? MEMORY_KIND : null;
  if (typeof args.kind === "string" && args.kind) {
    if (!kinds) throw new CoreError(`kind 只能筛 event / doc / memory，${type} 没有 kind`);
    oneOf(args.kind, kinds, "kind");
  }
  let items = await store.all(type);
  if (typeof args.status === "string" && args.status) items = items.filter((item) => item.status === args.status);
  if (typeof args.kind === "string" && args.kind) items = items.filter((item) => item.kind === args.kind);
  if (typeof args.job_id === "number") items = items.filter((item) => item.job_id === args.job_id);
  if (typeof args.done === "boolean") items = items.filter((item) => Boolean(item.done) === args.done);
  if (typeof args.tag === "string" && args.tag) {
    items = items.filter((item) => Array.isArray(item.tags) && item.tags.includes(args.tag));
  }
  if (type === "event") {
    items = [...items].sort((a, b) => Number(Boolean(a.done)) - Number(Boolean(b.done)) || String(a.at ?? "9999").localeCompare(String(b.at ?? "9999")));
  }
  const limit = Math.max(1, Math.min(500, typeof args.limit === "number" ? args.limit : 50));
  const full = args.full === true;
  return { total: items.length, items: items.slice(0, limit).map((item) => (full ? { ...item, label: label(item) } : brief(item))) };
}

/** All-or-nothing: the record write and its change-log row commit together. */
export function deleteRecord(store: CoreStore, args: Args, ctx: CoreContext): Promise<{ change_id: number }> {
  return store.transaction(() => deleteRecordUnsafe(store, args, ctx));
}

/** deleteRecord for code already inside store.transaction() (see saveRecordInTx). */
export function deleteRecordInTx(store: CoreStore, args: Args, ctx: CoreContext): Promise<{ change_id: number }> {
  return deleteRecordUnsafe(store, args, ctx);
}

async function deleteRecordUnsafe(store: CoreStore, args: Args, ctx: CoreContext): Promise<{ change_id: number }> {
  const type = recordType(args.type);
  const id = numberArg(args.id, "id");
  const record = await store.get(type, id);
  if (!record) throw new CoreError(`${type} #${id} 不存在`, "not_found");
  await store.remove(type, id);
  const changeId = await logChange(store, {
    actor: ctx.actor,
    summary: `删除${TYPE_LABEL[type]}「${label(record)}」`,
    type,
    record_id: id,
    before: plain(record),
    after: null,
    now: ctx.now,
    op: ctx.op,
  });
  bumpStoreEpoch(store);
  return { change_id: changeId };
}

/** All-or-nothing: the record write and its change-log row commit together. */
export function undoChange(store: CoreStore, args: Args, ctx: CoreContext, options: { receipt?: boolean } = {}): Promise<{ undone: number; summary: string; actor: string; change_id?: number }> {
  return store.transaction(() => undoChangeUnsafe(store, args, ctx, options));
}

async function undoChangeUnsafe(store: CoreStore, args: Args, ctx: CoreContext, options: { receipt?: boolean } = {}): Promise<{ undone: number; summary: string; actor: string; change_id?: number }> {
  const changeId = numberArg(args.change_id, "change_id");
  const row = await store.getChange(changeId);
  if (!row) throw new CoreError(`改动 #${changeId} 不存在`, "not_found");
  if (row.undone_at) throw new CoreError("这条改动已经撤销过了", "conflict");
  const current = await store.get(row.type, row.record_id);
  if (stable(plain(current)) !== stable(row.after)) {
    throw new CoreError("这条记录在这次改动之后又被改过，撤销会盖掉后面的改动；请先撤销更新的那条", "conflict");
  }
  // 定制技能：撤销不能成为 Agent 绕过「只有用户能启用」的后门。
  if (row.type === "doc") userSkillUndoGate(row.before, current, ctx.actor);
  if (row.before === null) {
    await store.remove(row.type, row.record_id);
  } else {
    const { job_id: jobId = null, ...data } = row.before;
    const undoNow = monotonicUpdatedAt(current?.updated_at ?? (row.after === null ? row.at : undefined), ctx.now);
    await store.put(row.type, data, {
      id: row.record_id,
      jobId: typeof jobId === "number" || jobId === null ? jobId : null,
      now: undoNow,
      createdAt: current?.created_at,
      replace: true,
      restore: true,
    });
  }
  await store.updateChange(changeId, { undone_at: ctx.now });
  // An Agent's undo leaves its own row (the reverse of the undone one) in the same transaction:
  // a receipt in 最近改动, and itself undoable.
  const receipt = options.receipt
    ? await store.addChange({ at: ctx.now, actor: ctx.actor, summary: `撤销：${row.summary}`, type: row.type, record_id: row.record_id, before: row.after, after: row.before, ...(ctx.op ? { op: ctx.op } : {}) })
    : undefined;
  bumpStoreEpoch(store);
  return { undone: changeId, summary: row.summary, actor: ctx.actor, ...(receipt !== undefined ? { change_id: receipt } : {}) };
}

export async function changesView(store: CoreStore, limit = 20): Promise<{ items: ChangeView[] }> {
  return {
    items: (await store.changes(Math.max(1, Math.min(200, limit)))).map((row) => ({
      id: row.id,
      at: row.at,
      actor: row.actor,
      summary: row.summary,
      type: row.type,
      record_id: row.record_id,
      created: row.before === null,
      deleted: row.after === null,
      undone_at: row.undone_at,
    })),
  };
}

export async function searchRecords(store: CoreStore, args: Args): Promise<{ items: Array<{ type: RecordType; id: number; label: string; snippet: string }> }> {
  if (typeof args.query !== "string" || !args.query) throw new CoreError("query 不能为空");
  const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return { items: [] };
  const picked = Array.isArray(args.types) ? args.types.filter(isRecordType) : [];
  const types = picked.length ? picked : (["profile", "memory", "job", "event", "doc"] as RecordType[]);
  const limit = Math.max(1, Math.min(100, typeof args.limit === "number" ? args.limit : 20));
  return { items: await fastSearchRecords(store, terms, types, limit) };
}

export type Overview = {
  today: string;
  stage: string;
  next_step: { title: string; why: string; link: string };
  todos: Record<"overdue" | "today" | "week" | "later" | "undated", Array<StoredRecord & { label: string; job_label?: string }>>;
  jobs: Record<JobStatus, number>;
  recent_changes: ChangeView[];
  mail: { today_changes: number; last_change_at: string | null };
};

/** 邮箱同步的每日进度：今天邮箱写了几条改动、最后一条是什么时候。 */
async function mailToday(store: CoreStore, today: string): Promise<Overview["mail"]> {
  if (store.changeStats) {
    const stats = await store.changeStats(MAIL_ACTOR, today);
    return { today_changes: stats.count, last_change_at: stats.last };
  }
  const rows = (await store.changes(1000)).filter((row) => row.actor === MAIL_ACTOR && row.at >= today);
  return { today_changes: rows.length, last_change_at: rows.reduce<string | null>((last, row) => (!last || row.at > last ? row.at : last), null) };
}

export async function overview(store: CoreStore, ctx: CoreContext): Promise<Overview> {
  return epochCached(store, `overview:${ctx.today}`, async () => {
    const [jobs, rawEvents, profile, docs, recent, mail, memories] = await Promise.all([
      store.all("job"),
      store.all("event"),
      store.first("profile"),
      store.all("doc"),
      changesView(store, 5),
      mailToday(store, ctx.today),
      store.all("memory"),
    ]);
    const jobsById = new Map(jobs.map((job) => [job.id, job]));
    const events = rawEvents
      .filter((event) => !event.done && !["rejected", "closed"].includes(String(jobsById.get(event.job_id ?? -1)?.status)))
      .map((event) => {
        const job = event.job_id !== null ? jobsById.get(event.job_id) : undefined;
        return job ? { ...event, job_label: label(job) } : event;
      })
      .sort((a, b) => String(a.at ?? "9999").localeCompare(String(b.at ?? "9999")));

    const todos: Overview["todos"] = { overdue: [], today: [], week: [], later: [], undated: [] };
    const weekLimit = addDays(ctx.today, 7);
    for (const event of events) {
      const day = dayOf(event.at);
      const bucket = !day
        ? "undated"
        : day < ctx.today
          ? "overdue"
          : day === ctx.today
            ? "today"
            : day <= weekLimit
              ? "week"
              : "later";
      todos[bucket].push(brief(event));
    }

    const statuses = Object.fromEntries(Object.keys(JOB_STATUS).map((status) => [status, [] as StoredRecord[]])) as Record<JobStatus, StoredRecord[]>;
    for (const job of jobs) {
      const status = job.status as JobStatus;
      if (statuses[status]) statuses[status].push(job);
    }
    const inferred = statuses.offer.length
      ? "offer"
      : statuses.interview.length
        ? "interviewing"
        : statuses.test.length
          ? "testing"
          : statuses.applied.length
            ? "applying"
            : jobs.length
              ? "preparing"
              : "not_started";
    const soonLimit = addDays(ctx.today, 2);
    const soon = [...todos.today, ...todos.week].filter((event) =>
      ["test", "interview", "deadline"].includes(String(event.kind))
      && (dayOf(event.at) ?? "9999") <= soonLimit);
    const staleLimit = addDays(ctx.today, -7);
    const stale = statuses.applied.filter((job) => String(job.updated_at).slice(0, 10) <= staleLimit);

    let nextStep: Overview["next_step"];
    if (todos.overdue.length) {
      const event = todos.overdue[0];
      nextStep = { title: `处理逾期的「${event.label}」`, why: `原定 ${String(event.at)}`, link: "/" };
    } else if (soon.length) {
      const event = soon[0];
      nextStep = {
        title: `准备「${event.label}」`,
        why: `${EVENT_KIND[event.kind as EventKind] ?? "事项"}在 ${String(event.at).replace("T", " ")}`,
        link: event.job_id ? `/jobs/${event.job_id}` : "/",
      };
    } else if (!profile?.name) {
      // 经历已经在档案里（导入的简历或确认过的记忆），缺的只是基本信息：别让 Agent 以为要从头建档（冷启动实测 2026-12-05）。
      const hasExperience = memories.some((m) => m.confirmed !== false && ["experience", "project", "education"].includes(String(m.kind)));
      nextStep = hasExperience
        ? { title: "补上姓名和联系方式", why: "经历已经在档案里，简历抬头、网申和投递邮件还缺姓名、电话、邮箱", link: "/profile" }
        : { title: "先建档案", why: "填好基本信息和经历，简历和网申都从这里取", link: "/profile" };
    } else if (!docs.some((doc) => doc.kind === "resume")) {
      nextStep = { title: "写一份简历", why: "从档案生成一份，再按岗位改", link: "/resume" };
    } else if (!jobs.length) {
      nextStep = { title: "存几个想投的岗位", why: "还没有岗位，OfferU 没法帮你安排", link: "/jobs" };
    } else if (statuses.ready.length) {
      const job = statuses.ready[statuses.ready.length - 1];
      nextStep = { title: `投递「${label(job)}」`, why: `有 ${statuses.ready.length} 个岗位材料已备齐、待投（要你本人去投）`, link: `/jobs/${job.id}` };
    } else if (statuses.saved.length) {
      const job = statuses.saved[statuses.saved.length - 1];
      nextStep = { title: `投递「${label(job)}」`, why: `还有 ${statuses.saved.length} 个岗位没投`, link: `/jobs/${job.id}` };
    } else if (stale.length) {
      const job = stale[0];
      nextStep = { title: `跟进「${label(job)}」`, why: "投递超过 7 天没有进展", link: `/jobs/${job.id}` };
    } else {
      nextStep = { title: "今天没有急事", why: "可以再找几个岗位，或者准备面试", link: "/jobs" };
    }

    return {
      today: ctx.today,
      stage: stringValue(profile?.stage) || inferred,
      next_step: nextStep,
      todos,
      jobs: Object.fromEntries(Object.keys(JOB_STATUS).map((status) => [status, statuses[status as JobStatus].length])) as Record<JobStatus, number>,
      recent_changes: recent.items,
      mail,
    };
  });
}
