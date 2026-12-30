import { describe, expect, it } from "vitest";

import { COMPOSE_TTL_MS, composeKey, enqueueWebJob, handleMailMessage, INBOX_KEY, JOB_INBOX_KEY, PROVIDER_KEY, type MailBackgroundDeps, type MailSender } from "./mail.js";
import { normalizeHandoff, stableMessageId } from "../mail/contract.js";

function memory() {
  const data = new Map<string, unknown>();
  return { data, get: async (key: string) => data.get(key), set: async (key: string, value: unknown) => { data.set(key, value); }, remove: async (key: string) => { data.delete(key); } };
}

function setup(options: { offeruTabs?: Array<{ id: number; url: string }>; delivered?: boolean } = {}) {
  const local = memory();
  const session = memory();
  const opened: string[] = [];
  const notified: number[] = [];
  let clock = 1_000;
  const deps: MailBackgroundDeps = {
    extensionId: "ext",
    version: "0.1.0",
    local,
    session,
    openTab: async (url) => { opened.push(url); return { id: 40 + opened.length }; },
    offeruTabs: async () => options.offeruTabs ?? [],
    notifyTab: async (tabId) => { notified.push(tabId); return options.delivered ?? true; },
    focusTab: async () => undefined,
    now: () => clock,
  };
  return { deps, local, session, opened, notified, advance: (ms: number) => { clock += ms; } };
}

const page: MailSender = { id: "ext", origin: "http://localhost:7410", url: "http://localhost:7410/jobs/1", frameId: 0, tab: { id: 7 } };
const gmailTab = (tabId: number): MailSender => ({ id: "ext", url: "https://mail.google.com/mail/?view=cm&fs=1", frameId: 0, tab: { id: tabId } });
const compose = { provider: "gmail", to: "hr@example.com", cc: [], bcc: [], subject: "应聘-前端-张三", body: "您好", attachment: { name: "简历.pdf", type: "application/pdf", base64: "JVBERg==" } };

describe("mail background", () => {
  it("answers the OfferU page handshake with the saved provider and remembers the page origin", async () => {
    const { deps, local } = setup();
    expect(await handleMailMessage({ type: "OFFERU_MAIL_HELLO" }, page, deps)).toMatchObject({ ok: true, mail: { protocol: 1, provider: null, compose: true } });
    // Outlook is a supported webmail provider now; unknown providers stay rejected.
    expect(await handleMailMessage({ type: "OFFERU_MAIL_SET_PROVIDER", provider: "outlook" }, page, deps)).toMatchObject({ ok: true, provider: "outlook" });
    expect(await handleMailMessage({ type: "OFFERU_MAIL_SET_PROVIDER", provider: "yahoo" }, page, deps)).toMatchObject({ ok: false });
    expect(await handleMailMessage({ type: "OFFERU_MAIL_SET_PROVIDER", provider: "qq" }, page, deps)).toMatchObject({ ok: true, provider: "qq" });
    expect(local.data.get(PROVIDER_KEY)).toBe("qq");
    expect(local.data.get("offeruWebOrigin")).toBe("http://localhost:7410");
  });

  it("refuses page messages from other sites and webmail messages from other pages", async () => {
    const { deps } = setup();
    expect(await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE", compose }, { ...page, origin: "https://evil.example", url: "https://evil.example/" }, deps)).toMatchObject({ ok: false });
    expect(await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE_TAKE" }, { ...page }, deps)).toMatchObject({ ok: false });
    expect(await handleMailMessage({ type: "OFFERU_MAIL_HELLO" }, { ...page, id: "other-extension" }, deps)).toMatchObject({ ok: false });
    expect(await handleMailMessage({ type: "SOMETHING_ELSE" }, page, deps)).toBeUndefined();
  });

  it("opens the webmail compose tab and hands the draft only to that tab, until done or expired", async () => {
    const { deps, opened, session, advance } = setup();
    expect(await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE", compose }, page, deps)).toEqual({ ok: true, provider: "gmail" });
    expect(opened[0]).toMatch(/^https:\/\/mail\.google\.com\/mail\/\?view=cm/);
    expect(await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE_TAKE" }, gmailTab(99), deps)).toEqual({ ok: true, compose: null });
    const taken = await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE_TAKE" }, gmailTab(41), deps) as { compose: { attachment: { name: string } } };
    expect(taken.compose.attachment.name).toBe("简历.pdf");
    // 换成 163 的页面（同一个标签跳走了）不填。
    expect(await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE_TAKE" }, { ...gmailTab(41), url: "https://mail.163.com/js6/main.jsp" }, deps)).toEqual({ ok: true, compose: null });
    await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE_DONE" }, gmailTab(41), deps);
    expect(session.data.has(composeKey(41))).toBe(false);

    await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE", compose }, page, deps);
    advance(COMPOSE_TTL_MS + 1);
    expect(await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE_TAKE" }, gmailTab(42), deps)).toEqual({ ok: true, compose: null });
  });

  it("rejects an invalid compose request with a Chinese reason", async () => {
    const { deps, opened } = setup();
    expect(await handleMailMessage({ type: "OFFERU_MAIL_COMPOSE", compose: { ...compose, to: "not-an-email" } }, page, deps)).toEqual({ ok: false, error: "收件人邮箱不对" });
    expect(opened).toEqual([]);
  });

  it("queues a handed-off mail and pings the open OfferU tab; opens OfferU when none is open", async () => {
    const message = { from: "HR <hr@x.com>", subject: "面试邀请", date: "今天", text: "请参加面试", links: ["https://m.example.com/1", "javascript:alert(1)"] };
    const withTab = setup({ offeruTabs: [{ id: 3, url: "http://localhost:8766/api" }, { id: 5, url: "http://localhost:7410/" }] });
    await handleMailMessage({ type: "OFFERU_MAIL_HELLO" }, page, withTab.deps);
    expect(await handleMailMessage({ type: "OFFERU_MAIL_HANDOFF", message }, gmailTab(9), withTab.deps)).toEqual({ ok: true, delivered: "tab" });
    expect(withTab.notified).toEqual([5]);
    const inbox = await handleMailMessage({ type: "OFFERU_MAIL_INBOX_TAKE" }, page, withTab.deps) as { messages: Array<{ provider: string; links: string[]; url: string }> };
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]).toMatchObject({ provider: "gmail", links: ["https://m.example.com/1"] });
    expect(withTab.session.data.has(INBOX_KEY)).toBe(false);

    const noTab = setup();
    expect(await handleMailMessage({ type: "OFFERU_MAIL_HANDOFF", message }, gmailTab(9), noTab.deps)).toEqual({ ok: true, delivered: "opened" });
    expect(noTab.opened).toEqual(["https://offeru.avabbbb.com/"]);
  });

  it("scans open webmail tabs read-only and drains queued web jobs for online OfferU", async () => {
    const { deps, session, notified, opened } = setup({ offeruTabs: [{ id: 5, url: "http://localhost:7410/" }] });
    await handleMailMessage({ type: "OFFERU_MAIL_HELLO" }, page, deps);

    const scanRequests: Array<Record<string, unknown>> = [];
    deps.webmailTabs = async () => [
      { id: 12, url: "https://mail.google.com/mail/u/0/#inbox" },
      { id: 13, url: "https://outlook.office.com/mail/inbox" },
    ];
    deps.requestTab = async (_tabId, msg) => {
      scanRequests.push(msg as Record<string, unknown>);
      return {
        ok: true,
        url: "https://mail.google.com/mail/u/0/#inbox",
        messages: [
          { from: "米哈游招聘 <hr@mihoyo.com>", subject: "【米哈游】一面视频面试邀请", date: "10:20", text: "时间 2026-12-10 14:00", links: ["https://meeting.tencent.com/dm/123"] },
        ],
      };
    };
    // Strict opt-in: no fetch_full_body flag (or false) → passive scan only.
    const scanned = await handleMailMessage({ type: "OFFERU_MAIL_SCAN_INBOX", limit: 15 }, page, deps) as { ok: boolean; scanned_tabs: number; messages: Array<{ provider: string; subject: string }> };
    expect(scanned.ok).toBe(true);
    expect(scanned.scanned_tabs).toBe(2);
    expect(scanned.messages[0]).toMatchObject({ provider: "gmail", subject: "【米哈游】一面视频面试邀请" });
    expect(scanned.messages.some((item) => item.provider === "outlook")).toBe(true);
    expect(scanRequests.every((request) => request.fetchFullBody === false)).toBe(true);

    await handleMailMessage({ type: "OFFERU_MAIL_SCAN_INBOX", limit: 15, fetch_full_body: true }, page, deps);
    expect(scanRequests.slice(-2).every((request) => request.fetchFullBody === true)).toBe(true);
    await handleMailMessage({ type: "OFFERU_MAIL_SCAN_INBOX", limit: 15, fetch_full_body: "yes" }, page, deps);
    expect(scanRequests.slice(-2).every((request) => request.fetchFullBody === false)).toBe(true);

    // No open webmail tabs + open_if_none opens user's chosen provider tab cleanly
    deps.webmailTabs = async () => [];
    const openedRes = await handleMailMessage({ type: "OFFERU_MAIL_SCAN_INBOX", open_if_none: true, open_provider: "qq" }, page, deps) as { ok: boolean; opened: boolean };
    expect(openedRes.ok).toBe(true);
    expect(openedRes.opened).toBe(true);
    expect(opened).toContain("https://mail.qq.com/");
    const openedOutlook = await handleMailMessage({ type: "OFFERU_MAIL_SCAN_INBOX", open_if_none: true, open_provider: "outlook" }, page, deps) as { ok: boolean; opened: boolean };
    expect(openedOutlook.ok).toBe(true);
    expect(openedOutlook.opened).toBe(true);
    expect(opened).toContain("https://outlook.live.com/mail/");

    // Web job queue: delivers to open OfferU tab and drains on OFFERU_JOB_INBOX_TAKE
    const enq = await enqueueWebJob({ data: { title: "AI Agent 产品", company: "飞书", url: "https://jobs.bytedance.com/1" }, deadline: "2026-12-30" }, deps);
    expect(enq).toEqual({ ok: true, delivered: "tab" });
    expect(notified).toContain(5);
    const taken = await handleMailMessage({ type: "OFFERU_JOB_INBOX_TAKE" }, page, deps) as { ok: boolean; jobs: Array<{ data: { title: string }; deadline: string }> };
    expect(taken.ok).toBe(true);
    expect(taken.jobs).toHaveLength(1);
    expect(taken.jobs[0].data.title).toBe("AI Agent 产品");
    expect(taken.jobs[0].deadline).toBe("2026-12-30");
    expect(session.data.has(JOB_INBOX_KEY)).toBe(false);
  });

  it("keeps stableMessageId idempotent across repeated normalizeHandoff and inbox take", async () => {
    const raw = {
      provider: "gmail" as const,
      from: "HR <hr@example.com>",
      subject: "面试邀请",
      date: "今天",
      text: "请参加一面",
      links: [],
      url: "https://mail.google.com/mail/u/0/#inbox/msg123",
      messageId: "msg123",
    };
    const once = normalizeHandoff(raw);
    const twice = normalizeHandoff(once);
    expect(once.messageId).toBe("gmail:msg:msg123");
    expect(twice.messageId).toBe("gmail:msg:msg123");
    expect(stableMessageId(twice)).toBe("gmail:msg:msg123");

    const { deps } = setup({ offeruTabs: [{ id: 5, url: "http://localhost:7410/" }] });
    await handleMailMessage({ type: "OFFERU_MAIL_HELLO" }, page, deps);
    await handleMailMessage({ type: "OFFERU_MAIL_HANDOFF", message: raw }, gmailTab(9), deps);
    const inbox = await handleMailMessage({ type: "OFFERU_MAIL_INBOX_TAKE" }, page, deps) as { messages: Array<{ messageId?: string }> };
    expect(inbox.messages[0]?.messageId).toBe("gmail:msg:msg123");
  });
});
