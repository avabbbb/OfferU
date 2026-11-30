// 扩展后台日程提醒与邮箱同步轻提醒（chrome.alarms + chrome.notifications）。
// 关掉 OfferU 网页标签页后，仍能在面试/笔试开始前 30 分钟和截止日当天弹系统通知，
// 并在检测到已打开 Gmail / QQ / 163 邮箱且长时间未同步时给出轻提醒（绝不自动发信或读密码）。

import type { ReminderEventItem, ReminderStatus } from "../mail/contract.js";
import { isOfferUOrigin, OFFERU_WEB_ORIGINS } from "./llm-relay.js";
import { WEB_ORIGIN_KEY, type KeyValueStore, type MailSender } from "./mail.js";

export const REMINDER_MESSAGE_TYPES = [
  "OFFERU_REMINDERS_SYNC",
  "OFFERU_REMINDERS_STATUS",
] as const;
export type ReminderMessageType = (typeof REMINDER_MESSAGE_TYPES)[number];

export const REMINDERS_STORE_KEY = "offeruRemindersV1";
export const REMINDER_TICK_ALARM = "offeru-reminders-tick";
export const REMINDER_EVENT_ALARM_PREFIX = "offeru-event-";
export const REMINDER_EVENT_NOTIF_PREFIX = "offeru-evt-";
export const REMINDER_NUDGE_NOTIF_PREFIX = "offeru-nudge-";

export const REMINDER_LEAD_MS = 30 * 60 * 1000;
export const REMINDER_WINDOW_MS = 35 * 60 * 1000;
export const REMINDER_PAST_GRACE_MS = 10 * 60 * 1000;
export const REMINDER_TICK_MINUTES = 15;
export const DEFAULT_INBOX_NUDGE_MINUTES = 180;
const MAX_TRACKED_EVENTS = 50;
const MAX_NOTIFIED_IDS = 120;

// 1x1 valid solid ink PNG data URI (works cleanly in both Chrome MV3 & Firefox notifications).
export const DEFAULT_NOTIFICATION_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==";

export interface AlarmsApi {
  create(name: string, info: { when?: number; periodInMinutes?: number }): Promise<void> | void;
  clear(name: string): Promise<boolean> | boolean;
  getAll(): Promise<Array<{ name: string; scheduledTime?: number }>>;
}

export interface NotificationsApi {
  create(
    id: string,
    options: { type: "basic"; iconUrl: string; title: string; message: string; priority?: number },
  ): Promise<string | void> | void;
  clear?(id: string): Promise<boolean> | void;
}

export interface RemindersDeps {
  extensionId: string;
  iconUrl?: string;
  local: KeyValueStore;
  alarms: AlarmsApi;
  notifications: NotificationsApi;
  offeruTabs(): Promise<Array<{ id: number; url: string }>>;
  webmailTabs(): Promise<Array<{ id: number; url: string }>>;
  openTab(url: string): Promise<{ id?: number }>;
  focusTab(tabId: number): Promise<void>;
  now(): number;
}

interface StoredRemindersState {
  version: 1;
  enabled: boolean;
  inbox_nudge_minutes: number;
  last_synced_at: number | null;
  last_nudge_at: number | null;
  events: ReminderEventItem[];
  notified_ids: string[];
}

const DEFAULT_STATE: StoredRemindersState = {
  version: 1,
  enabled: true,
  inbox_nudge_minutes: DEFAULT_INBOX_NUDGE_MINUTES,
  last_synced_at: null,
  last_nudge_at: null,
  events: [],
  notified_ids: [],
};

export function isReminderMessage(message: unknown): message is { type: ReminderMessageType } & Record<string, unknown> {
  const type = (message as { type?: unknown } | null)?.type;
  return typeof type === "string" && (REMINDER_MESSAGE_TYPES as readonly string[]).includes(type);
}

function originOf(sender: MailSender): string {
  if (sender.origin) return sender.origin;
  try { return sender.url ? new URL(sender.url).origin : ""; } catch { return ""; }
}

function sanitizeEvent(raw: unknown): ReminderEventItem | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Partial<ReminderEventItem>;
  const id = Number(row.id);
  const title = String(row.title ?? "").trim().slice(0, 140);
  const at = String(row.at ?? "").trim().slice(0, 40);
  const kind = row.kind === "interview" || row.kind === "test" || row.kind === "deadline" || row.kind === "todo"
    ? row.kind
    : "todo";
  if (!Number.isFinite(id) || id <= 0 || !title || !at) return null;
  const jobLabel = typeof row.job_label === "string" ? row.job_label.trim().slice(0, 100) : undefined;
  const url = typeof row.url === "string" && /^https?:\/\//i.test(row.url.trim()) ? row.url.trim().slice(0, 500) : null;
  return { id: Math.round(id), title, kind, at, ...(jobLabel ? { job_label: jobLabel } : {}), url };
}

/** Parse "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm[:ss]" as local time; ISO with explicit Z/offset uses Date.parse. */
export function parseEventTimestamp(at: string): { ms: number; dateOnly: boolean } | null {
  const clean = at.trim();
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (dateOnlyMatch) {
    const ms = new Date(Number(dateOnlyMatch[1]), Number(dateOnlyMatch[2]) - 1, Number(dateOnlyMatch[3]), 9, 0, 0, 0).getTime();
    return Number.isFinite(ms) ? { ms, dateOnly: true } : null;
  }
  const localDtMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(clean);
  if (localDtMatch) {
    const ms = new Date(
      Number(localDtMatch[1]),
      Number(localDtMatch[2]) - 1,
      Number(localDtMatch[3]),
      Number(localDtMatch[4]),
      Number(localDtMatch[5]),
      Number(localDtMatch[6] ?? 0),
      0,
    ).getTime();
    return Number.isFinite(ms) ? { ms, dateOnly: false } : null;
  }
  const parsed = Date.parse(clean);
  return Number.isFinite(parsed) ? { ms: parsed, dateOnly: false } : null;
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function notifKey(ev: ReminderEventItem): string {
  return `${ev.id}@${ev.at}`;
}

async function readState(deps: Pick<RemindersDeps, "local">): Promise<StoredRemindersState> {
  const raw = await deps.local.get(REMINDERS_STORE_KEY);
  if (!raw || typeof raw !== "object") return { ...DEFAULT_STATE };
  const s = raw as Partial<StoredRemindersState>;
  return {
    version: 1,
    enabled: typeof s.enabled === "boolean" ? s.enabled : true,
    inbox_nudge_minutes: Number.isFinite(Number(s.inbox_nudge_minutes))
      ? Math.max(0, Math.min(1440, Math.round(Number(s.inbox_nudge_minutes))))
      : DEFAULT_INBOX_NUDGE_MINUTES,
    last_synced_at: typeof s.last_synced_at === "number" ? s.last_synced_at : null,
    last_nudge_at: typeof s.last_nudge_at === "number" ? s.last_nudge_at : null,
    events: Array.isArray(s.events) ? s.events.map(sanitizeEvent).filter((e): e is ReminderEventItem => e !== null) : [],
    notified_ids: Array.isArray(s.notified_ids) ? s.notified_ids.map(String).slice(-MAX_NOTIFIED_IDS) : [],
  };
}

async function computeStatus(state: StoredRemindersState, deps: Pick<RemindersDeps, "alarms">): Promise<ReminderStatus> {
  const all = await deps.alarms.getAll();
  const upcoming = all
    .filter((a) => a.name.startsWith(REMINDER_EVENT_ALARM_PREFIX) && typeof a.scheduledTime === "number")
    .map((a) => a.scheduledTime!)
    .sort((a, b) => a - b);
  return {
    enabled: state.enabled,
    tracked_count: state.events.length,
    next_alarm_at: upcoming[0] ?? null,
    inbox_nudge_minutes: state.inbox_nudge_minutes,
    last_synced_at: state.last_synced_at,
  };
}

async function rebuildAlarms(state: StoredRemindersState, deps: Pick<RemindersDeps, "alarms" | "now">): Promise<void> {
  const existing = await deps.alarms.getAll();
  for (const alarm of existing) {
    if (alarm.name === REMINDER_TICK_ALARM || alarm.name.startsWith(REMINDER_EVENT_ALARM_PREFIX)) {
      await deps.alarms.clear(alarm.name);
    }
  }
  if (!state.enabled) return;

  await deps.alarms.create(REMINDER_TICK_ALARM, { periodInMinutes: REMINDER_TICK_MINUTES });

  const now = deps.now();
  const notified = new Set(state.notified_ids);
  for (const ev of state.events) {
    if (notified.has(notifKey(ev))) continue;
    const parsed = parseEventTimestamp(ev.at);
    if (!parsed) continue;
    const fireAt = parsed.dateOnly ? parsed.ms : parsed.ms - REMINDER_LEAD_MS;
    if (parsed.ms + REMINDER_PAST_GRACE_MS < now) continue;
    const when = Math.max(now + 60_000, fireAt);
    // Avoid scheduling alarms more than 14 days out; heartbeat tick picks them up closer to the date.
    if (when - now > 14 * 24 * 60 * 60 * 1000) continue;
    await deps.alarms.create(`${REMINDER_EVENT_ALARM_PREFIX}${ev.id}`, { when });
  }
}

export async function handleReminderMessage(
  message: unknown,
  sender: MailSender,
  deps: RemindersDeps,
): Promise<unknown> {
  if (!isReminderMessage(message)) return undefined;
  if (sender.id !== deps.extensionId) return { ok: false, error: "forbidden" };
  const origin = originOf(sender);
  if (!isOfferUOrigin(origin) || sender.frameId) return { ok: false, error: "只接受 OfferU 网页的请求" };

  if (message.type === "OFFERU_REMINDERS_STATUS") {
    const state = await readState(deps);
    return { ok: true, status: await computeStatus(state, deps) };
  }

  // OFFERU_REMINDERS_SYNC
  await deps.local.set(WEB_ORIGIN_KEY, origin);
  const prev = await readState(deps);
  const rawEvents = Array.isArray(message.events) ? message.events : prev.events;
  const events = rawEvents
    .map(sanitizeEvent)
    .filter((item): item is ReminderEventItem => item !== null)
    .slice(0, MAX_TRACKED_EVENTS);
  const enabled = typeof message.enabled === "boolean" ? message.enabled : prev.enabled;
  const nudgeRaw = message.inbox_nudge_minutes;
  const inboxNudge = typeof nudgeRaw === "number" && Number.isFinite(nudgeRaw)
    ? Math.max(0, Math.min(1440, Math.round(nudgeRaw)))
    : prev.inbox_nudge_minutes;

  const activeKeys = new Set(events.map(notifKey));
  const preservedNotified = prev.notified_ids.filter((id) => activeKeys.has(id)).slice(-MAX_NOTIFIED_IDS);

  const next: StoredRemindersState = {
    version: 1,
    enabled,
    inbox_nudge_minutes: inboxNudge,
    last_synced_at: deps.now(),
    last_nudge_at: prev.last_nudge_at,
    events,
    notified_ids: preservedNotified,
  };
  await deps.local.set(REMINDERS_STORE_KEY, next);
  await rebuildAlarms(next, deps);
  return { ok: true, status: await computeStatus(next, deps) };
}

const KIND_LABEL: Record<ReminderEventItem["kind"], string> = {
  interview: "面试提醒",
  test: "笔试 / 测评提醒",
  deadline: "投递截止提醒",
  todo: "求职待办提醒",
};

function formatReminderMessage(ev: ReminderEventItem, parsed: { ms: number; dateOnly: boolean }, now: number): string {
  const parts: string[] = [];
  if (ev.job_label) parts.push(ev.job_label);
  parts.push(ev.title);
  if (parsed.dateOnly) {
    parts.push("今天截止，点击打开 OfferU 查看");
  } else {
    const mins = Math.round((parsed.ms - now) / 60_000);
    if (mins > 1) parts.push(`还有约 ${mins} 分钟开始`);
    else if (mins >= 0) parts.push("即将开始");
    else parts.push("已到开始时间");
  }
  return parts.join(" · ");
}

export async function handleReminderAlarm(
  alarmName: string,
  deps: RemindersDeps,
): Promise<{ fired: number; nudged: boolean }> {
  if (alarmName !== REMINDER_TICK_ALARM && !alarmName.startsWith(REMINDER_EVENT_ALARM_PREFIX)) {
    return { fired: 0, nudged: false };
  }
  const state = await readState(deps);
  if (!state.enabled) return { fired: 0, nudged: false };

  const now = deps.now();
  const iconUrl = deps.iconUrl || DEFAULT_NOTIFICATION_ICON;
  const notified = new Set(state.notified_ids);
  let fired = 0;

  for (const ev of state.events) {
    const key = notifKey(ev);
    if (notified.has(key)) continue;
    const parsed = parseEventTimestamp(ev.at);
    if (!parsed) continue;

    let due = false;
    if (parsed.dateOnly) {
      const todayKey = localDateKey(now);
      const eventDay = ev.at.slice(0, 10);
      const hour = new Date(now).getHours();
      if (eventDay === todayKey && hour >= 9) due = true;
    } else {
      const delta = parsed.ms - now;
      if (delta <= REMINDER_WINDOW_MS && delta >= -REMINDER_PAST_GRACE_MS) due = true;
    }

    if (!due) continue;
    await deps.notifications.create(`${REMINDER_EVENT_NOTIF_PREFIX}${ev.id}`, {
      type: "basic",
      iconUrl,
      title: `OfferU ${KIND_LABEL[ev.kind]}`,
      message: formatReminderMessage(ev, parsed, now),
      priority: ev.kind === "interview" || ev.kind === "test" ? 2 : 1,
    });
    notified.add(key);
    fired += 1;
  }

  let nudged = false;
  let lastNudgeAt = state.last_nudge_at;
  if (alarmName === REMINDER_TICK_ALARM && state.inbox_nudge_minutes > 0) {
    const intervalMs = state.inbox_nudge_minutes * 60_000;
    const syncStale = state.last_synced_at === null || now - state.last_synced_at >= intervalMs;
    const nudgeReady = lastNudgeAt === null || now - lastNudgeAt >= intervalMs;
    if (syncStale && nudgeReady) {
      const mailTabs = await deps.webmailTabs().catch(() => []);
      if (mailTabs.length > 0) {
        await deps.notifications.create(`${REMINDER_NUDGE_NOTIF_PREFIX}${now}`, {
          type: "basic",
          iconUrl,
          title: "OfferU 邮箱同步提醒",
          message: `检测到已打开 ${mailTabs.length} 个邮箱网页，点此打开 OfferU 一键扫描笔试/面试邀约。`,
          priority: 0,
        });
        lastNudgeAt = now;
        nudged = true;
      }
    }
  }

  if (fired > 0 || nudged) {
    const updated: StoredRemindersState = {
      ...state,
      last_nudge_at: lastNudgeAt,
      notified_ids: [...notified].slice(-MAX_NOTIFIED_IDS),
    };
    await deps.local.set(REMINDERS_STORE_KEY, updated);
  }
  return { fired, nudged };
}

export async function handleReminderNotificationClick(
  notificationId: string,
  deps: Pick<RemindersDeps, "local" | "offeruTabs" | "focusTab" | "openTab" | "notifications">,
): Promise<boolean> {
  if (!notificationId.startsWith(REMINDER_EVENT_NOTIF_PREFIX) && !notificationId.startsWith(REMINDER_NUDGE_NOTIF_PREFIX)) {
    return false;
  }
  const known = await deps.local.get(WEB_ORIGIN_KEY);
  const webOrigin = typeof known === "string" && isOfferUOrigin(known) ? known : OFFERU_WEB_ORIGINS[0];
  const tabs = (await deps.offeruTabs()).filter((tab) => {
    try { return new URL(tab.url).origin === webOrigin; } catch { return false; }
  });
  if (tabs.length > 0) {
    await deps.focusTab(tabs[0].id);
  } else {
    await deps.openTab(`${webOrigin}/#/`);
  }
  await deps.notifications.clear?.(notificationId);
  return true;
}
