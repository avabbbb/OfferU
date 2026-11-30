import { describe, expect, it } from "vitest";

import {
  handleReminderAlarm,
  handleReminderMessage,
  handleReminderNotificationClick,
  REMINDER_EVENT_ALARM_PREFIX,
  REMINDER_EVENT_NOTIF_PREFIX,
  REMINDER_NUDGE_NOTIF_PREFIX,
  REMINDER_TICK_ALARM,
  type RemindersDeps,
} from "./reminders.js";
import type { MailSender } from "./mail.js";

function setup(startIso = "2026-12-10T10:00:00") {
  const data = new Map<string, unknown>();
  const alarms = new Map<string, { when?: number; periodInMinutes?: number }>();
  const notifications: Array<{ id: string; title: string; message: string }> = [];
  const clearedNotifs: string[] = [];
  const opened: string[] = [];
  const focused: number[] = [];
  let clock = new Date(startIso).getTime();
  let offeruTabsList: Array<{ id: number; url: string }> = [];
  let webmailTabsList: Array<{ id: number; url: string }> = [];

  const deps: RemindersDeps = {
    extensionId: "ext",
    local: {
      get: async (key) => data.get(key),
      set: async (key, value) => { data.set(key, value); },
      remove: async (key) => { data.delete(key); },
    },
    alarms: {
      create: async (name, info) => { alarms.set(name, info); },
      clear: async (name) => alarms.delete(name),
      getAll: async () => [...alarms.entries()].map(([name, info]) => ({
        name,
        scheduledTime: info.when ?? (clock + (info.periodInMinutes ?? 15) * 60_000),
      })),
    },
    notifications: {
      create: async (id, options) => {
        notifications.push({ id, title: options.title, message: options.message });
        return id;
      },
      clear: async (id) => {
        clearedNotifs.push(id);
        return true;
      },
    },
    offeruTabs: async () => offeruTabsList,
    webmailTabs: async () => webmailTabsList,
    openTab: async (url) => { opened.push(url); return { id: 99 }; },
    focusTab: async (tabId) => { focused.push(tabId); },
    now: () => clock,
  };

  return {
    deps,
    alarms,
    notifications,
    clearedNotifs,
    opened,
    focused,
    setClock: (iso: string) => { clock = new Date(iso).getTime(); },
    advanceMs: (ms: number) => { clock += ms; },
    setOfferuTabs: (tabs: Array<{ id: number; url: string }>) => { offeruTabsList = tabs; },
    setWebmailTabs: (tabs: Array<{ id: number; url: string }>) => { webmailTabsList = tabs; },
  };
}

const offeruSender: MailSender = {
  id: "ext",
  origin: "https://offeru.avabbbb.com",
  url: "https://offeru.avabbbb.com/#/",
  frameId: 0,
  tab: { id: 1 },
};

describe("extension background reminders (chrome.alarms + notifications)", () => {
  it("enforces OfferU origin, top frame, and extension id", async () => {
    const { deps } = setup();
    expect(await handleReminderMessage({ type: "OFFERU_REMINDERS_STATUS" }, { ...offeruSender, origin: "https://evil.example", url: "https://evil.example/" }, deps))
      .toMatchObject({ ok: false });
    expect(await handleReminderMessage({ type: "OFFERU_REMINDERS_STATUS" }, { ...offeruSender, frameId: 2 }, deps))
      .toMatchObject({ ok: false });
    expect(await handleReminderMessage({ type: "OFFERU_REMINDERS_STATUS" }, { ...offeruSender, id: "other" }, deps))
      .toMatchObject({ ok: false });
  });

  it("schedules alarms 30 min ahead, notifies once, deduplicates repeats, and fires deadline at 09:00", async () => {
    const h = setup("2026-12-10T10:00:00");
    const sync = await handleReminderMessage({
      type: "OFFERU_REMINDERS_SYNC",
      events: [
        { id: 11, title: "米哈游一面", kind: "interview", at: "2026-12-10T14:00", job_label: "米哈游 · AI Agent" },
        { id: 12, title: "飞书网申截止", kind: "deadline", at: "2026-12-11" },
      ],
      inbox_nudge_minutes: 120,
    }, offeruSender, h.deps) as { ok: boolean; status: { enabled: boolean; tracked_count: number; next_alarm_at: number | null } };

    expect(sync.ok).toBe(true);
    expect(sync.status.enabled).toBe(true);
    expect(sync.status.tracked_count).toBe(2);
    expect(h.alarms.has(REMINDER_TICK_ALARM)).toBe(true);
    expect(h.alarms.has(`${REMINDER_EVENT_ALARM_PREFIX}11`)).toBe(true);
    expect(h.alarms.has(`${REMINDER_EVENT_ALARM_PREFIX}12`)).toBe(true);

    // 13:30 (30 min before interview): fires interview notification once
    h.setClock("2026-12-10T13:30:00");
    const first = await handleReminderAlarm(`${REMINDER_EVENT_ALARM_PREFIX}11`, h.deps);
    expect(first).toEqual({ fired: 1, nudged: false });
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].id).toBe(`${REMINDER_EVENT_NOTIF_PREFIX}11`);
    expect(h.notifications[0].title).toContain("面试提醒");
    expect(h.notifications[0].message).toContain("米哈游 · AI Agent");

    // Repeat tick 10 min later does NOT re-notify the same interview
    h.setClock("2026-12-10T13:40:00");
    const repeat = await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps);
    expect(repeat.fired).toBe(0);
    expect(h.notifications).toHaveLength(1);

    // Next morning 09:05: fires deadline notification once
    h.setClock("2026-12-11T09:05:00");
    const nextDay = await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps);
    expect(nextDay.fired).toBe(1);
    expect(h.notifications[1].id).toBe(`${REMINDER_EVENT_NOTIF_PREFIX}12`);
    expect(h.notifications[1].title).toContain("投递截止提醒");
  });

  it("nudges user when a webmail tab is open and sync is stale, and focuses/opens OfferU on click", async () => {
    const h = setup("2026-12-10T10:00:00");
    await handleReminderMessage({ type: "OFFERU_REMINDERS_SYNC", events: [], inbox_nudge_minutes: 60 }, offeruSender, h.deps);
    h.setWebmailTabs([{ id: 7, url: "https://mail.google.com/mail/u/0/#inbox" }]);

    // Too soon (30 min): no nudge
    h.advanceMs(30 * 60_000);
    expect(await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps)).toEqual({ fired: 0, nudged: false });

    // Past 60 min: fires gentle inbox sync nudge
    h.advanceMs(35 * 60_000);
    expect(await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps)).toEqual({ fired: 0, nudged: true });
    expect(h.notifications[0].id.startsWith(REMINDER_NUDGE_NOTIF_PREFIX)).toBe(true);
    expect(h.notifications[0].title).toContain("邮箱同步提醒");

    // Click when OfferU tab is closed -> opens OfferU
    expect(await handleReminderNotificationClick(h.notifications[0].id, h.deps)).toBe(true);
    expect(h.opened).toEqual(["https://offeru.avabbbb.com/#/"]);

    // Click when OfferU tab is already open -> focuses existing tab instead of opening duplicate
    h.setOfferuTabs([{ id: 22, url: "https://offeru.avabbbb.com/#/jobs" }]);
    expect(await handleReminderNotificationClick(`${REMINDER_EVENT_NOTIF_PREFIX}11`, h.deps)).toBe(true);
    expect(h.focused).toEqual([22]);
    expect(h.clearedNotifs).toContain(`${REMINDER_EVENT_NOTIF_PREFIX}11`);
  });

  it("clears all reminder alarms when disabled", async () => {
    const h = setup("2026-12-10T10:00:00");
    await handleReminderMessage({
      type: "OFFERU_REMINDERS_SYNC",
      events: [{ id: 1, title: "笔试", kind: "test", at: "2026-12-10T15:00" }],
      enabled: true,
    }, offeruSender, h.deps);
    expect(h.alarms.size).toBe(2);

    await handleReminderMessage({ type: "OFFERU_REMINDERS_SYNC", events: [], enabled: false }, offeruSender, h.deps);
    expect(h.alarms.size).toBe(0);
  });
});
