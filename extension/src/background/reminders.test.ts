import { describe, expect, it } from "vitest";

import {
  handleReminderAlarm,
  handleReminderMessage,
  handleReminderNotificationClick,
  recoverAutomationOnStartup,
  REMINDER_AUTO_NOTIF_PREFIX,
  REMINDER_EVENT_ALARM_PREFIX,
  REMINDER_EVENT_NOTIF_PREFIX,
  REMINDER_NUDGE_NOTIF_PREFIX,
  REMINDER_RETRY_ALARM,
  REMINDER_TICK_ALARM,
  type RemindersDeps,
} from "./reminders.js";
import { AUTO_INBOX_QUEUE_KEY, type MailSender } from "./mail.js";
import { stableMessageId } from "../mail/contract.js";
import { scanWebmailTwoStage } from "../mail/webmail-content.js";
import { adapterFor } from "../mail/providers/index.js";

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

  it("defaults auto_sync off, includes outlook in providers, and keeps background scans passive", async () => {
    const h = setup("2026-12-10T10:00:00");
    const status = await handleReminderMessage({ type: "OFFERU_REMINDERS_STATUS" }, offeruSender, h.deps) as {
      ok: boolean;
      status: { auto_sync_enabled: boolean; auto_sync_providers: string[] };
    };
    expect(status.ok).toBe(true);
    expect(status.status.auto_sync_enabled).toBe(false);
    expect(status.status.auto_sync_providers).toEqual(["gmail", "qq", "163", "outlook"]);

    const requests: Array<Record<string, unknown>> = [];
    h.deps.requestTab = async (_tabId, msg) => {
      requests.push(msg as Record<string, unknown>);
      return {
        ok: true,
        url: "https://outlook.office.com/mail/inbox",
        messages: [
          { messageId: "owa-1", from: "米哈游招聘 <hr@mihoyo.com>", subject: "【米哈游】一面面试邀请", date: "10:15", text: "会议链接 https://meeting.tencent.com/dm/1", links: ["https://meeting.tencent.com/dm/1"], bodyScope: "snippet" },
        ],
      };
    };
    h.setWebmailTabs([{ id: 8, url: "https://outlook.office.com/mail/inbox" }]);
    await handleReminderMessage({ type: "OFFERU_REMINDERS_SYNC", events: [], enabled: true, auto_sync_enabled: true }, offeruSender, h.deps);
    const run = await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps);
    expect(run.auto_synced).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ type: "OFFERU_MAIL_SCAN_PAGE", fetchFullBody: false });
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
    expect(first).toEqual({ fired: 1, nudged: false, auto_synced: 0 });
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

  it("nudges user when auto_sync is off and sync is stale, and focuses/opens OfferU on click", async () => {
    const h = setup("2026-12-10T10:00:00");
    await handleReminderMessage({
      type: "OFFERU_REMINDERS_SYNC",
      events: [],
      auto_sync_enabled: false,
      inbox_nudge_minutes: 60,
    }, offeruSender, h.deps);
    h.setWebmailTabs([{ id: 7, url: "https://mail.google.com/mail/u/0/#inbox" }]);

    // Too soon (30 min): no nudge
    h.advanceMs(30 * 60_000);
    expect(await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps)).toEqual({ fired: 0, nudged: false, auto_synced: 0 });

    // Past 60 min: fires gentle inbox sync nudge
    h.advanceMs(35 * 60_000);
    expect(await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps)).toEqual({ fired: 0, nudged: true, auto_synced: 0 });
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

  it("autonomously syncs new job emails in background, deduplicates by stable ID, retries on failure, and recovers on startup", async () => {
    const h = setup("2026-12-10T10:00:00");
    const notifiedTabs: number[] = [];
    const scanRequests: Array<Record<string, unknown>> = [];
    let shouldFail = true;
    h.deps.notifyTab = async (tabId) => { notifiedTabs.push(tabId); return true; };
    h.deps.requestTab = async (_tabId, msg) => {
      scanRequests.push(msg as Record<string, unknown>);
      if (shouldFail) return null;
      const req = msg as { skipMessageIds?: string[] };
      const all = [
        { messageId: "gm-101", from: "米哈游招聘 <hr@mihoyo.com>", subject: "【米哈游】AI Agent 一面面试邀请", date: "10:15", text: "会议链接 https://meeting.tencent.com/dm/888", links: ["https://meeting.tencent.com/dm/888"], bodyScope: "full" },
        { messageId: "gm-102", from: "广告 <promo@shop.example>", subject: "双十二促销优惠券", date: "10:16", text: "满 300 减 50", links: [], bodyScope: "snippet" },
      ];
      return {
        ok: true,
        url: "https://mail.google.com/mail/u/0/#inbox",
        messages: all.filter((m) => !(req.skipMessageIds ?? []).includes(`gmail:msg:${m.messageId}`)),
      };
    };

    await handleReminderMessage({
      type: "OFFERU_REMINDERS_SYNC",
      events: [],
      enabled: true,
      auto_sync_enabled: true,
      auto_sync_interval_minutes: 15,
    }, offeruSender, h.deps);
    h.setWebmailTabs([{ id: 7, url: "https://mail.google.com/mail/u/0/#inbox" }]);
    h.setOfferuTabs([{ id: 9, url: "https://offeru.avabbbb.com/#/" }]);

    // 1) Transient tab failure schedules retry alarm and records retrying status
    const failRun = await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps);
    expect(failRun.auto_synced).toBe(0);
    expect(h.alarms.has(REMINDER_RETRY_ALARM)).toBe(true);

    // 2) Retry succeeds -> queues job email (filters out promo), notifies user with outcome, pings live OfferU tab
    shouldFail = false;
    h.advanceMs(2 * 60_000);
    const okRun = await handleReminderAlarm(REMINDER_RETRY_ALARM, h.deps);
    expect(okRun.auto_synced).toBe(1);
    expect(scanRequests.length).toBeGreaterThanOrEqual(2);
    expect(scanRequests.every((request) => request.fetchFullBody === false)).toBe(true);
    expect(notifiedTabs).toEqual([9]);
    expect(h.notifications[0].id.startsWith(REMINDER_AUTO_NOTIF_PREFIX)).toBe(true);
    expect(h.notifications[0].title).toContain("自动更新了 1 条求职进展");
    const queued = await h.deps.local.get(AUTO_INBOX_QUEUE_KEY) as Array<{ messageId?: string }>;
    expect(queued).toHaveLength(1);
    expect(queued[0].messageId).toBe("gmail:msg:gm-101");

    // 3) Repeat tick skips already-processed ID (idempotent, 0 duplicate notifications!)
    h.advanceMs(20 * 60_000);
    const secondRun = await handleReminderAlarm(REMINDER_TICK_ALARM, h.deps);
    expect(secondRun.auto_synced).toBe(0);
    expect(h.notifications).toHaveLength(1);

    // 4) Startup recovery restores alarms & re-notifies OfferU tab for any queued emails
    h.alarms.clear();
    await recoverAutomationOnStartup(h.deps);
    expect(h.alarms.has(REMINDER_TICK_ALARM)).toBe(true);
    expect(notifiedTabs).toEqual([9, 9]);
  });

  it("performs two-stage webmail scan (only clicks job-relevant rows, stable IDs immune to row shift)", async () => {
    const id1 = stableMessageId({ provider: "gmail", from: "HR <hr@a.com>", subject: "一面邀请", date: "10:00" });
    const id2 = stableMessageId({ provider: "gmail", from: "HR <hr@a.com>", subject: "一面邀请", date: "10:00" });
    expect(id1).toBe(id2);

    let clickedPromo = false;
    let returned = false;
    document.body.innerHTML = `
      <table>
        <tr class="zA" data-legacy-message-id="m-promo"><td class="yX"><div class="yW"><span class="yP" email="news@shop.com">商城</span></div></td><td class="y6"><span class="bog">周末优惠券</span><span class="y2"> - 满减</span></td><td class="xW"><span>10:01</span></td></tr>
        <tr class="zA" data-legacy-message-id="m-job"><td class="yX"><div class="yW"><span class="yP" email="hr@bytedance.com">字节校招</span></div></td><td class="y6"><span class="bog">【字节跳动】AI 产品一面邀请</span><span class="y2"> - 请点击查看会议详情</span></td><td class="xW"><span>10:00</span></td></tr>
      </table>
      <div id="reader"></div>
      <div aria-label="返回收件箱" id="back-btn"></div>
    `;
    document.querySelector('[data-legacy-message-id="m-promo"] span.bog')!.addEventListener("click", () => { clickedPromo = true; });
    document.querySelector('[data-legacy-message-id="m-job"] span.bog')!.addEventListener("click", () => {
      document.getElementById("reader")!.innerHTML = `
        <h2 class="hP">【字节跳动】AI 产品一面邀请</h2>
        <span class="gD" email="hr@bytedance.com" name="字节校招">字节校招</span>
        <span class="g3">2026-12-10 10:00</span>
        <div class="a3s">请于 2026-12-12 15:00 加入 <a href="https://vc.feishu.cn/j/9988">飞书会议</a></div>
      `;
    });
    document.getElementById("back-btn")!.addEventListener("click", () => {
      returned = true;
      document.getElementById("reader")!.innerHTML = "";
    });

    const scan = await scanWebmailTwoStage(
      { document, location: { href: "https://mail.google.com/mail/u/0/#inbox" } as Location, history: { back: () => undefined } as History },
      adapterFor("gmail"),
      { fetchFullBody: true, jobOnly: true, settleMs: 0, sleep: async () => undefined },
    );
    expect(clickedPromo).toBe(false);
    expect(returned).toBe(true);
    expect(scan.stage2_fetched).toBe(1);
    expect(scan.messages).toHaveLength(1);
    expect(scan.messages[0].messageId).toBe("gmail:msg:m-job");
    expect(scan.messages[0].bodyScope).toBe("full");
    expect(scan.messages[0].links).toEqual(["https://vc.feishu.cn/j/9988"]);
  });

  it("clears all reminder alarms when both reminders and auto_sync are disabled", async () => {
    const h = setup("2026-12-10T10:00:00");
    await handleReminderMessage({
      type: "OFFERU_REMINDERS_SYNC",
      events: [{ id: 1, title: "笔试", kind: "test", at: "2026-12-10T15:00" }],
      enabled: true,
      auto_sync_enabled: true,
    }, offeruSender, h.deps);
    expect(h.alarms.size).toBe(2);

    await handleReminderMessage({ type: "OFFERU_REMINDERS_SYNC", events: [], enabled: false, auto_sync_enabled: false }, offeruSender, h.deps);
    expect(h.alarms.size).toBe(0);
  });
});
