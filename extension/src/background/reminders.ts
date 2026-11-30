// 扩展后台自主执行与离线提醒引擎（chrome.alarms + chrome.storage.local 持久化账本 + chrome.notifications）。
// 1) 离线日程提醒：面试/笔试前 30 分钟及截止日当天 09:00 弹系统通知（去重不骚扰）。
// 2) 授权范围后台自动邮箱同步（Personal Agent 自动化）：
//    - 仅在用户开启 auto_sync_enabled 且限定的邮箱范围内，定时对已打开的 Gmail/QQ/163 标签页执行两阶段扫描
//      （先零 Token 预筛求职邮件，再仅对新发现的求职邮件提取正文与链接，跳过已处理 messageId 游标）。
//    - 发现新求职进展后写入持久化队列（浏览器重启不丢失）：若 OfferU 网页已开则立即推过去自动更新看板，
//      若 OfferU 网页未开则在下次打开时自动入库，并直接通知用户「OfferU 已自动为你发现/处理了什么」而非催促用户自己点。
//    - MV3 Service Worker 休眠/重启安全：进度、游标、重试计数和最近执行日志全部持久化在 chrome.storage.local。
//    - 诚实边界：浏览器彻底关闭时插件无法运行，重开浏览器后 chrome.alarms 自动恢复未完成队列与重试。

import {
  isJobRelevantEmail,
  isWebmailId,
  normalizeHandoff,
  type ExtensionTaskLogItem,
  type HandoffMessage,
  type ReminderEventItem,
  type ReminderStatus,
  type WebmailId,
} from "../mail/contract.js";
import { adapterForHost } from "../mail/providers/index.js";
import { isOfferUOrigin, OFFERU_WEB_ORIGINS } from "./llm-relay.js";
import { AUTO_INBOX_QUEUE_KEY, WEB_ORIGIN_KEY, type KeyValueStore, type MailSender } from "./mail.js";

export const REMINDER_MESSAGE_TYPES = [
  "OFFERU_REMINDERS_SYNC",
  "OFFERU_REMINDERS_STATUS",
] as const;
export type ReminderMessageType = (typeof REMINDER_MESSAGE_TYPES)[number];

export const REMINDERS_STORE_KEY = "offeruRemindersV1";
export const REMINDER_TICK_ALARM = "offeru-reminders-tick";
export const REMINDER_RETRY_ALARM = "offeru-autosync-retry";
export const REMINDER_EVENT_ALARM_PREFIX = "offeru-event-";
export const REMINDER_EVENT_NOTIF_PREFIX = "offeru-evt-";
export const REMINDER_AUTO_NOTIF_PREFIX = "offeru-auto-";
export const REMINDER_NUDGE_NOTIF_PREFIX = "offeru-nudge-";

export const REMINDER_LEAD_MS = 30 * 60 * 1000;
export const REMINDER_WINDOW_MS = 35 * 60 * 1000;
export const REMINDER_PAST_GRACE_MS = 10 * 60 * 1000;
export const REMINDER_TICK_MINUTES = 15;
export const DEFAULT_INBOX_NUDGE_MINUTES = 180;
export const DEFAULT_AUTO_SYNC_INTERVAL_MINUTES = 15;
const MAX_TRACKED_EVENTS = 50;
const MAX_NOTIFIED_IDS = 120;
const MAX_PROCESSED_IDS = 300;
const MAX_DURABLE_QUEUE = 40;
const MAX_TASK_LOG = 20;
const MAX_AUTO_SYNC_RETRIES = 3;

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
  requestTab?(tabId: number, message: unknown): Promise<Record<string, unknown> | null>;
  notifyTab?(tabId: number, message: unknown): Promise<boolean>;
  openTab(url: string): Promise<{ id?: number }>;
  focusTab(tabId: number): Promise<void>;
  now(): number;
}

interface StoredRemindersState {
  version: 2;
  enabled: boolean;
  inbox_nudge_minutes: number;
  auto_sync_enabled: boolean;
  auto_sync_interval_minutes: number;
  auto_sync_providers: WebmailId[];
  auto_sync_consecutive_failures: number;
  last_synced_at: number | null;
  last_auto_sync_at: number | null;
  last_nudge_at: number | null;
  events: ReminderEventItem[];
  notified_ids: string[];
  processed_message_ids: string[];
  recent_runs: ExtensionTaskLogItem[];
}

const DEFAULT_PROVIDERS: WebmailId[] = ["gmail", "qq", "163"];

const DEFAULT_STATE: StoredRemindersState = {
  version: 2,
  enabled: true,
  inbox_nudge_minutes: DEFAULT_INBOX_NUDGE_MINUTES,
  auto_sync_enabled: true,
  auto_sync_interval_minutes: DEFAULT_AUTO_SYNC_INTERVAL_MINUTES,
  auto_sync_providers: [...DEFAULT_PROVIDERS],
  auto_sync_consecutive_failures: 0,
  last_synced_at: null,
  last_auto_sync_at: null,
  last_nudge_at: null,
  events: [],
  notified_ids: [],
  processed_message_ids: [],
  recent_runs: [],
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
  const providers = Array.isArray(s.auto_sync_providers)
    ? s.auto_sync_providers.filter(isWebmailId)
    : [...DEFAULT_PROVIDERS];
  return {
    version: 2,
    enabled: typeof s.enabled === "boolean" ? s.enabled : true,
    inbox_nudge_minutes: Number.isFinite(Number(s.inbox_nudge_minutes))
      ? Math.max(0, Math.min(1440, Math.round(Number(s.inbox_nudge_minutes))))
      : DEFAULT_INBOX_NUDGE_MINUTES,
    auto_sync_enabled: typeof s.auto_sync_enabled === "boolean" ? s.auto_sync_enabled : true,
    auto_sync_interval_minutes: Number.isFinite(Number(s.auto_sync_interval_minutes))
      ? Math.max(5, Math.min(720, Math.round(Number(s.auto_sync_interval_minutes))))
      : DEFAULT_AUTO_SYNC_INTERVAL_MINUTES,
    auto_sync_providers: providers.length ? providers : [...DEFAULT_PROVIDERS],
    auto_sync_consecutive_failures: Number.isFinite(Number(s.auto_sync_consecutive_failures))
      ? Math.max(0, Math.round(Number(s.auto_sync_consecutive_failures)))
      : 0,
    last_synced_at: typeof s.last_synced_at === "number" ? s.last_synced_at : null,
    last_auto_sync_at: typeof s.last_auto_sync_at === "number" ? s.last_auto_sync_at : null,
    last_nudge_at: typeof s.last_nudge_at === "number" ? s.last_nudge_at : null,
    events: Array.isArray(s.events) ? s.events.map(sanitizeEvent).filter((e): e is ReminderEventItem => e !== null) : [],
    notified_ids: Array.isArray(s.notified_ids) ? s.notified_ids.map(String).slice(-MAX_NOTIFIED_IDS) : [],
    processed_message_ids: Array.isArray(s.processed_message_ids) ? s.processed_message_ids.map(String).slice(-MAX_PROCESSED_IDS) : [],
    recent_runs: Array.isArray(s.recent_runs) ? (s.recent_runs as ExtensionTaskLogItem[]).slice(-MAX_TASK_LOG) : [],
  };
}

async function computeStatus(state: StoredRemindersState, deps: Pick<RemindersDeps, "alarms" | "local">): Promise<ReminderStatus> {
  const [all, queued] = await Promise.all([
    deps.alarms.getAll(),
    deps.local.get(AUTO_INBOX_QUEUE_KEY),
  ]);
  const upcoming = all
    .filter((a) => a.name.startsWith(REMINDER_EVENT_ALARM_PREFIX) && typeof a.scheduledTime === "number")
    .map((a) => a.scheduledTime!)
    .sort((a, b) => a - b);
  const queuedCount = Array.isArray(queued) ? queued.length : 0;
  return {
    enabled: state.enabled,
    tracked_count: state.events.length,
    next_alarm_at: upcoming[0] ?? null,
    inbox_nudge_minutes: state.inbox_nudge_minutes,
    last_synced_at: state.last_synced_at,
    auto_sync_enabled: state.auto_sync_enabled,
    auto_sync_interval_minutes: state.auto_sync_interval_minutes,
    auto_sync_providers: [...state.auto_sync_providers],
    queued_emails_count: queuedCount,
    processed_count: state.processed_message_ids.length,
    last_auto_sync_at: state.last_auto_sync_at,
    recent_runs: state.recent_runs.slice(-8),
  };
}

async function rebuildAlarms(state: StoredRemindersState, deps: Pick<RemindersDeps, "alarms" | "now">): Promise<void> {
  const existing = await deps.alarms.getAll();
  for (const alarm of existing) {
    if (
      alarm.name === REMINDER_TICK_ALARM
      || alarm.name === REMINDER_RETRY_ALARM
      || alarm.name.startsWith(REMINDER_EVENT_ALARM_PREFIX)
    ) {
      await deps.alarms.clear(alarm.name);
    }
  }
  if (!state.enabled && !state.auto_sync_enabled) return;

  const period = state.auto_sync_enabled
    ? Math.min(REMINDER_TICK_MINUTES, state.auto_sync_interval_minutes)
    : REMINDER_TICK_MINUTES;
  await deps.alarms.create(REMINDER_TICK_ALARM, { periodInMinutes: Math.max(5, period) });

  if (!state.enabled) return;
  const now = deps.now();
  const notified = new Set(state.notified_ids);
  for (const ev of state.events) {
    if (notified.has(notifKey(ev))) continue;
    const parsed = parseEventTimestamp(ev.at);
    if (!parsed) continue;
    const fireAt = parsed.dateOnly ? parsed.ms : parsed.ms - REMINDER_LEAD_MS;
    if (parsed.ms + REMINDER_PAST_GRACE_MS < now) continue;
    const when = Math.max(now + 60_000, fireAt);
    if (when - now > 14 * 24 * 60 * 60 * 1000) continue;
    await deps.alarms.create(`${REMINDER_EVENT_ALARM_PREFIX}${ev.id}`, { when });
  }
}

/** 浏览器/Service Worker 重启恢复：重新确保持久化定时器和未送达队列在醒来后继续运转。 */
export async function recoverAutomationOnStartup(deps: Pick<RemindersDeps, "local" | "alarms" | "now" | "offeruTabs" | "notifyTab">): Promise<void> {
  const state = await readState(deps);
  if (state.enabled || state.auto_sync_enabled) {
    await rebuildAlarms(state, deps);
  }
  const queued = (await deps.local.get(AUTO_INBOX_QUEUE_KEY)) as HandoffMessage[] | undefined;
  if (Array.isArray(queued) && queued.length > 0 && deps.notifyTab) {
    const tabs = await deps.offeruTabs().catch(() => []);
    for (const tab of tabs) {
      if (await deps.notifyTab(tab.id, { type: "OFFERU_MAIL_INCOMING" })) break;
    }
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
  const autoSyncEnabled = typeof message.auto_sync_enabled === "boolean"
    ? message.auto_sync_enabled
    : prev.auto_sync_enabled;
  const autoSyncInterval = typeof message.auto_sync_interval_minutes === "number" && Number.isFinite(message.auto_sync_interval_minutes)
    ? Math.max(5, Math.min(720, Math.round(message.auto_sync_interval_minutes)))
    : prev.auto_sync_interval_minutes;
  const autoSyncProviders = Array.isArray(message.auto_sync_providers)
    ? (message.auto_sync_providers.filter(isWebmailId) as WebmailId[])
    : prev.auto_sync_providers;
  const nudgeRaw = message.inbox_nudge_minutes;
  const inboxNudge = typeof nudgeRaw === "number" && Number.isFinite(nudgeRaw)
    ? Math.max(0, Math.min(1440, Math.round(nudgeRaw)))
    : prev.inbox_nudge_minutes;

  const activeKeys = new Set(events.map(notifKey));
  const preservedNotified = prev.notified_ids.filter((id) => activeKeys.has(id)).slice(-MAX_NOTIFIED_IDS);

  const next: StoredRemindersState = {
    ...prev,
    version: 2,
    enabled,
    inbox_nudge_minutes: inboxNudge,
    auto_sync_enabled: autoSyncEnabled,
    auto_sync_interval_minutes: autoSyncInterval,
    auto_sync_providers: autoSyncProviders.length ? autoSyncProviders : [...DEFAULT_PROVIDERS],
    last_synced_at: deps.now(),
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

function summarizeAutoSyncedOutcome(messages: readonly HandoffMessage[], deliveredLive: boolean): string {
  const interviewOrTest = messages.filter((m) => /(面试|笔试|测评|interview|assessment)/i.test(`${m.subject} ${m.text}`)).length;
  const offerCount = messages.filter((m) => /(录用|offer)/i.test(`${m.subject} ${m.text}`)).length;
  const highlights: string[] = [];
  if (offerCount > 0) highlights.push(`${offerCount} 份录用通知`);
  if (interviewOrTest > 0) highlights.push(`${interviewOrTest} 封面试/笔试`);
  const rest = messages.length - offerCount - interviewOrTest;
  if (rest > 0) highlights.push(`${rest} 封求职进度`);
  const detail = highlights.join("、") || `${messages.length} 封求职进展`;
  return deliveredLive
    ? `已自动处理 ${detail} 并同步到 OfferU 看板（含原文依据，可一键撤销）。`
    : `后台已自动抓取 ${detail} 并安全暂存，点此打开 OfferU 即自动写入看板。`;
}

export async function handleReminderAlarm(
  alarmName: string,
  deps: RemindersDeps,
): Promise<{ fired: number; nudged: boolean; auto_synced: number }> {
  if (
    alarmName !== REMINDER_TICK_ALARM
    && alarmName !== REMINDER_RETRY_ALARM
    && !alarmName.startsWith(REMINDER_EVENT_ALARM_PREFIX)
  ) {
    return { fired: 0, nudged: false, auto_synced: 0 };
  }
  const state = await readState(deps);
  if (!state.enabled && !state.auto_sync_enabled) return { fired: 0, nudged: false, auto_synced: 0 };

  const now = deps.now();
  const iconUrl = deps.iconUrl || DEFAULT_NOTIFICATION_ICON;
  const notified = new Set(state.notified_ids);
  const processed = new Set(state.processed_message_ids);
  const runs = [...state.recent_runs];
  let fired = 0;

  if (state.enabled) {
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
      runs.push({
        id: `evt-${ev.id}-${now}`,
        kind: "event_reminder",
        status: "ok",
        attempts: 1,
        summary: `已推送「${ev.title}」提醒`,
        at: now,
      });
    }
  }

  // ---- Personal Agent 后台自主邮箱同步（两阶段扫描 + 增量去重游标 + 持久化队列 + 失败退避重试）----
  let autoSynced = 0;
  let lastAutoSyncAt = state.last_auto_sync_at;
  let consecutiveFailures = state.auto_sync_consecutive_failures;
  const autoDue = state.auto_sync_enabled
    && (alarmName === REMINDER_TICK_ALARM || alarmName === REMINDER_RETRY_ALARM)
    && (alarmName === REMINDER_RETRY_ALARM
      || lastAutoSyncAt === null
      || now - lastAutoSyncAt >= state.auto_sync_interval_minutes * 60_000);

  if (autoDue && deps.requestTab) {
    const allowed = new Set<WebmailId>(state.auto_sync_providers);
    const tabs = (await deps.webmailTabs().catch(() => [])).filter((tab) => {
      try {
        const adapter = adapterForHost(new URL(tab.url).hostname);
        return Boolean(adapter && allowed.has(adapter.id));
      } catch {
        return false;
      }
    });

    if (tabs.length > 0) {
      const discovered: HandoffMessage[] = [];
      let tabSuccess = 0;
      let lastError = "";
      for (const tab of tabs) {
        try {
          const reply = await deps.requestTab(tab.id, {
            type: "OFFERU_MAIL_SCAN_PAGE",
            limit: 20,
            fetchFullBody: true,
            jobOnly: true,
            skipMessageIds: [...processed],
          });
          if (!reply || !reply.ok || !Array.isArray(reply.messages)) {
            lastError = String(reply?.error || "邮箱标签页暂未响应");
            continue;
          }
          tabSuccess += 1;
          const adapter = adapterForHost(new URL(tab.url).hostname);
          if (!adapter) continue;
          for (const raw of reply.messages as Array<Partial<HandoffMessage>>) {
            const norm = normalizeHandoff({
              provider: adapter.id,
              from: String(raw.from ?? ""),
              subject: String(raw.subject ?? ""),
              date: String(raw.date ?? ""),
              text: String(raw.text ?? ""),
              links: Array.isArray(raw.links) ? raw.links.map(String) : [],
              url: typeof reply.url === "string" ? reply.url : tab.url,
              ...(raw.messageId ? { messageId: String(raw.messageId) } : {}),
              ...(raw.threadId ? { threadId: String(raw.threadId) } : {}),
              ...(raw.bodyScope === "full" || raw.bodyScope === "snippet" ? { bodyScope: raw.bodyScope } : {}),
            });
            if (!norm.messageId || processed.has(norm.messageId)) continue;
            if (!isJobRelevantEmail(norm)) continue;
            processed.add(norm.messageId);
            discovered.push(norm);
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : "扫描异常";
        }
      }

      if (tabSuccess === 0 && lastError) {
        consecutiveFailures += 1;
        const retrying = consecutiveFailures < MAX_AUTO_SYNC_RETRIES;
        if (retrying) {
          const backoffMs = consecutiveFailures * 2 * 60_000;
          await deps.alarms.create(REMINDER_RETRY_ALARM, { when: now + backoffMs });
        }
        runs.push({
          id: `sync-${now}`,
          kind: "auto_inbox_sync",
          status: retrying ? "retrying" : "failed",
          attempts: consecutiveFailures,
          summary: retrying ? `邮箱自动同步将重试（第 ${consecutiveFailures} 次）` : "邮箱自动同步连续失败",
          at: now,
          error: lastError,
        });
      } else {
        consecutiveFailures = 0;
        lastAutoSyncAt = now;
        if (discovered.length > 0) {
          autoSynced = discovered.length;
          const existingQueue = ((await deps.local.get(AUTO_INBOX_QUEUE_KEY)) as HandoffMessage[] | undefined) ?? [];
          const nextQueue = [...existingQueue, ...discovered].slice(-MAX_DURABLE_QUEUE);
          await deps.local.set(AUTO_INBOX_QUEUE_KEY, nextQueue);

          let deliveredLive = false;
          if (deps.notifyTab) {
            const known = await deps.local.get(WEB_ORIGIN_KEY);
            const webOrigin = typeof known === "string" && isOfferUOrigin(known) ? known : OFFERU_WEB_ORIGINS[0];
            const offeruList = (await deps.offeruTabs().catch(() => [])).filter((t) => {
              try { return new URL(t.url).origin === webOrigin; } catch { return false; }
            });
            for (const tab of offeruList) {
              if (await deps.notifyTab(tab.id, { type: "OFFERU_MAIL_INCOMING" })) {
                deliveredLive = true;
                break;
              }
            }
          }

          const summary = summarizeAutoSyncedOutcome(discovered, deliveredLive);
          await deps.notifications.create(`${REMINDER_AUTO_NOTIF_PREFIX}${now}`, {
            type: "basic",
            iconUrl,
            title: `OfferU 自动更新了 ${discovered.length} 条求职进展`,
            message: summary,
            priority: 2,
          });
          runs.push({
            id: `sync-${now}`,
            kind: "auto_inbox_sync",
            status: "ok",
            attempts: 1,
            summary,
            at: now,
          });
        }
      }
    }
  }

  // Fallback gentle nudge ONLY when auto_sync_enabled is explicitly turned OFF by user
  let nudged = false;
  let lastNudgeAt = state.last_nudge_at;
  if (!state.auto_sync_enabled && alarmName === REMINDER_TICK_ALARM && state.inbox_nudge_minutes > 0) {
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

  const changed = fired > 0 || nudged || autoSynced > 0 || lastAutoSyncAt !== state.last_auto_sync_at || consecutiveFailures !== state.auto_sync_consecutive_failures;
  if (changed) {
    const updated: StoredRemindersState = {
      ...state,
      last_auto_sync_at: lastAutoSyncAt,
      last_nudge_at: lastNudgeAt,
      auto_sync_consecutive_failures: consecutiveFailures,
      notified_ids: [...notified].slice(-MAX_NOTIFIED_IDS),
      processed_message_ids: [...processed].slice(-MAX_PROCESSED_IDS),
      recent_runs: runs.slice(-MAX_TASK_LOG),
    };
    await deps.local.set(REMINDERS_STORE_KEY, updated);
  }
  return { fired, nudged, auto_synced: autoSynced };
}

export async function handleReminderNotificationClick(
  notificationId: string,
  deps: Pick<RemindersDeps, "local" | "offeruTabs" | "focusTab" | "openTab" | "notifications">,
): Promise<boolean> {
  if (
    !notificationId.startsWith(REMINDER_EVENT_NOTIF_PREFIX)
    && !notificationId.startsWith(REMINDER_AUTO_NOTIF_PREFIX)
    && !notificationId.startsWith(REMINDER_NUDGE_NOTIF_PREFIX)
  ) {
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
