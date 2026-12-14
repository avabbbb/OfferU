import { demoPrefix } from "./lead-policy";
import type { DocKind, EventKind, JobStatus, MemoryKind, PlainRecord, RecordType, StoredRecord } from "./types";

/** Canonical 5-type order (matches Python store.TYPES). */
export const RECORD_TYPES: readonly RecordType[] = ["profile", "memory", "job", "event", "doc"];
/** Canonical actor name for direct user edits/actions. */
export const USER_ACTOR = "你";

export const JOB_STATUS: Record<JobStatus, string> = {
  saved: "想投",
  // 待投（演示闭环 M2，2026-12-09）：材料齐了、等用户自己去投。saved 保留原义「想投」，不迁移、不改名。
  ready: "待投",
  applied: "已投递",
  test: "笔试 / 测评",
  interview: "面试中",
  offer: "offer",
  rejected: "未通过",
  closed: "不投了",
};

export const EVENT_KIND: Record<EventKind, string> = {
  todo: "待办",
  deadline: "截止",
  test: "笔试 / 测评",
  interview: "面试",
};

export const DOC_KIND: Record<DocKind, string> = {
  resume: "简历",
  apply_chat: "官网投递对话",
  email: "投递邮件",
  review: "面试复盘",
  research: "调研",
  evaluation: "岗位评估",
  note: "笔记",
  goal: "职业目标",
  panel: "动态面板",
  skill: "个人技能",
  user_skill: "定制技能",
  insight: "主动洞察",
};

export const MEMORY_KIND: Record<MemoryKind, string> = {
  experience: "实习 / 工作",
  project: "项目",
  education: "教育",
  skill: "技能",
  award: "奖项 / 证书",
  preference: "偏好",
  note: "其他",
};

export const TYPE_LABEL: Record<RecordType, string> = {
  profile: "档案",
  memory: "记忆",
  job: "岗位",
  event: "事项",
  doc: "文档",
};

export const JOB_ORDER: JobStatus[] = ["saved", "ready", "applied", "test", "interview", "offer"];
export const JOB_FROZEN: JobStatus[] = ["offer", "rejected", "closed"];

export function isRecordType(value: unknown): value is RecordType {
  return value === "profile" || value === "memory" || value === "job" || value === "event" || value === "doc";
}

export function label(record: Pick<StoredRecord, "id" | "type"> & Record<string, unknown>): string {
  const kind = record.type;
  if (kind === "job") {
    const name = [record.company, record.title].filter((value) => typeof value === "string" && value.trim()).join(" · ");
    return demoPrefix(record) + (name || `岗位 #${record.id}`);
  }
  if (kind === "profile") return typeof record.name === "string" && record.name ? record.name : "我的档案";
  if (kind === "doc") {
    return typeof record.title === "string" && record.title
      ? record.title
      : DOC_KIND[record.kind as DocKind] ?? "文档";
  }
  const title = typeof record.title === "string" ? record.title : "";
  const body = typeof record.body === "string" ? record.body : "";
  return title || body.slice(0, 30) || `${TYPE_LABEL[kind]} #${record.id}`;
}

export function plain(record: StoredRecord | null): PlainRecord | null {
  if (!record) return null;
  const { id: _id, type: _type, created_at: _created, updated_at: _updated, ...rest } = record;
  return rest;
}

export function withoutMeta(record: StoredRecord | null): PlainRecord | null {
  if (!record) return null;
  const { id: _id, type: _type, job_id: _job, created_at: _created, updated_at: _updated, ...data } = record;
  return data;
}

export function brief(record: StoredRecord): StoredRecord & { label: string } {
  // Python _brief: resume and messages never go into list/brief views; jd/body are cut to 160.
  const { resume: _resume, messages: _messages, ...rest } = record;
  const out = { ...rest, label: label(record) } as StoredRecord & { label: string };
  for (const key of ["jd", "body"] as const) {
    const value = record[key];
    if (typeof value === "string" && value) {
      out[key] = value.slice(0, 160) + (value.length > 160 ? "…" : "");
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 用户时区。「今天」「现在几点」是给用户看的墙钟，不能跟着进程时区走（容器 / CI / 远端 Agent 常是 UTC，
// 香港凌晨 01:17 会被算成前一天）。解析顺序（userTimeZoneSource() 给出命中的是哪一级）：
//   profile  档案 profile.timezone（入口启动 / 每次调用经 syncUserTimeZoneFromStore → setUserTimeZone 同步）
//   env      OFFERU_TZ → TZ
//   system   Intl 默认（进程 / 浏览器的系统时区）
//   default  以上都没有或都无效 → UTC
// 存储用的 toISOString() UTC 时间戳不走这里。

let explicitTimeZone: string | null = null;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, formatter);
    return formatter;
  } catch {
    return null;
  }
}

function validTimeZone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (value.startsWith(":")) value = value.slice(1); // POSIX TZ=":Asia/Hong_Kong"
  if (!value) return null;
  return zonedFormatter(value) ? value : null;
}

/** 规范化一个 IANA 时区名（去空白、去 POSIX 前导冒号）；无效返回 null。 */
export function normalizeTimeZone(raw: unknown): string | null {
  return validTimeZone(raw);
}

/** 显式设置用户时区（如来自设置 / 档案）；传 null 清除，回到环境变量解析。无效值返回 false 且不生效。 */
export function setUserTimeZone(timeZone: string | null): boolean {
  if (timeZone === null) {
    explicitTimeZone = null;
    return true;
  }
  const valid = validTimeZone(timeZone);
  if (!valid) return false;
  explicitTimeZone = valid;
  return true;
}

/**
 * 浏览器上报的时区（前端每个请求带 X-OfferU-TZ）。排在档案之后、环境变量之前：
 * 档案没设时区时，服务端跑在 UTC（容器、云端）也按用户浏览器所在时区算「今天」。传 null 清除。
 */
let reportedTimeZone: string | null = null;

export function setReportedTimeZone(timeZone: string | null): boolean {
  if (timeZone === null) {
    reportedTimeZone = null;
    return true;
  }
  const valid = validTimeZone(timeZone);
  if (!valid) return false;
  reportedTimeZone = valid;
  return true;
}

export type UserTimeZoneSource = "profile" | "browser" | "env" | "system" | "default";

function resolveUserTimeZone(): { timeZone: string; source: UserTimeZoneSource } {
  if (explicitTimeZone) return { timeZone: explicitTimeZone, source: "profile" };
  if (reportedTimeZone) return { timeZone: reportedTimeZone, source: "browser" };
  const env = typeof process !== "undefined" && process?.env ? process.env : {};
  const fromEnv = validTimeZone(env.OFFERU_TZ) ?? validTimeZone(env.TZ);
  if (fromEnv) return { timeZone: fromEnv, source: "env" };
  let system: string | null = null;
  try {
    system = validTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    system = null;
  }
  if (system) return { timeZone: system, source: "system" };
  return { timeZone: "UTC", source: "default" };
}

/** 当前用户时区（IANA 名）。 */
export function userTimeZone(): string {
  return resolveUserTimeZone().timeZone;
}

/** 当前用户时区来自哪一级：profile（档案设置）| browser（浏览器上报）| env（OFFERU_TZ / TZ）| system（系统默认）| default（兜底 UTC）。 */
export function userTimeZoneSource(): UserTimeZoneSource {
  return resolveUserTimeZone().source;
}

/** date 在 timeZone 里的墙钟各字段。 */
export function zonedParts(date: Date, timeZone = userTimeZone()): { year: string; month: string; day: string; hour: string; minute: string; second: string } {
  const formatter = zonedFormatter(timeZone) ?? zonedFormatter("UTC")!;
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value;
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === "24" ? "00" : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/** 用户时区里的今天，YYYY-MM-DD。 */
export function todayIso(now = new Date(), timeZone = userTimeZone()): string {
  const p = zonedParts(now, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

export function dayOf(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return value.slice(0, 10);
}

/** 纯日历加减天数（YYYY-MM-DD 进、YYYY-MM-DD 出），与时区无关。 */
export function addDays(iso: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  const date = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : new Date(`${todayIso()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** 用户时区里的当前墙钟，YYYY-MM-DDTHH:mm:ss（不带偏移）。 */
export function nowIso(date = new Date(), timeZone = userTimeZone()): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/** timeZone 在 date 时刻相对 UTC 的偏移（分钟，东正西负）。 */
export function timeZoneOffsetMinutes(date = new Date(), timeZone = userTimeZone()): number {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

export function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stable(object[key])}`).join(",")}}`;
}
