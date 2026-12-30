// 网页一侧的邮箱插件契约（插件那一侧：extension/src/content/mail-bridge.test.ts）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

import {
  createExtensionMail,
  fileToAttachment,
  handoffPrompt,
  useExtensionMail,
  WEBMAIL_LABEL,
  WEBMAIL_OPTIONS,
  type ExtensionMailWindow,
} from "./extensionMail";

const ORIGIN = "https://offeru.avabbbb.com";
type Ev = Record<string, unknown>;

function fakeWindow(handler?: (msg: Ev, emit: (data: Ev) => void) => void) {
  const listeners = new Set<(event: MessageEvent) => void>();
  const sent: Ev[] = [];
  const win: ExtensionMailWindow = {
    location: { origin: ORIGIN },
    addEventListener: (_t, l) => { listeners.add(l); },
    removeEventListener: (_t, l) => { listeners.delete(l); },
    postMessage: (message) => {
      const msg = message as Ev;
      if (msg.source !== "offeru-page") return;
      sent.push(msg);
      queueMicrotask(() => handler?.(msg, emit));
    },
  };
  function emit(data: Ev) {
    const event = { data: { source: "offeru-ext", ...data }, source: win, origin: ORIGIN } as unknown as MessageEvent;
    [...listeners].forEach((l) => l(event));
  }
  return { win, sent, emit };
}

const CAPS = { protocol: 1, version: "0.1.0", providers: [{ id: "gmail", label: "Gmail" }], provider: "gmail", compose: true, handoff: true };

describe("extension mail contract", () => {
  it("detects the extension and its default webmail; no answer means no extension", async () => {
    const { win } = fakeWindow((msg, emit) => {
      if (msg.type === "mail-hello") emit({ type: "mail-hello-ack", id: msg.id, ok: true, mail: CAPS });
    });
    expect(await createExtensionMail(win, { helloTimeoutMs: 50 }).detect()).toMatchObject({ protocol: 1, provider: "gmail" });
    expect(await createExtensionMail(fakeWindow().win, { helloTimeoutMs: 20 }).detect()).toBeNull();
    const old = fakeWindow((msg, emit) => emit({ type: "mail-hello-ack", id: msg.id, ok: true, mail: { ...CAPS, protocol: 0 } }));
    expect(await createExtensionMail(old.win, { helloTimeoutMs: 50 }).detect()).toBeNull();
  });

  it("sends the compose request in the shape the extension validates and surfaces its error", async () => {
    const { win, sent } = fakeWindow((msg, emit) => {
      const compose = msg.compose as { to: string };
      emit({ type: "mail-compose-ack", id: msg.id, ...(compose.to.includes("@") ? { ok: true, provider: "gmail" } : { ok: false, error: "收件人邮箱不对" }) });
    });
    const mail = createExtensionMail(win, { requestTimeoutMs: 50 });
    const request = { provider: "gmail" as const, to: "hr@example.com", cc: [], bcc: [], subject: "应聘", body: "您好", attachment: { name: "a.pdf", type: "application/pdf", base64: "JVBERg==" } };
    await mail.compose(request);
    expect(sent[0]).toMatchObject({ source: "offeru-page", type: "mail-compose", compose: request });
    await expect(mail.compose({ ...request, to: "bad" })).rejects.toThrow("收件人邮箱不对");
    await expect(createExtensionMail(fakeWindow().win, { requestTimeoutMs: 20 }).compose(request)).rejects.toThrow("插件没有回应");
  });

  it("takes handed-off mail after a mail-incoming ping", async () => {
    const message = { provider: "qq", from: "HR <hr@x.com>", subject: "面试邀请", date: "明天", text: "请参加面试", links: ["https://m.example.com/1"], url: "https://wx.mail.qq.com/" };
    const { win, emit } = fakeWindow((msg, reply) => {
      if (msg.type === "mail-inbox-take") reply({ type: "mail-inbox-ack", id: msg.id, ok: true, messages: [message] });
    });
    const mail = createExtensionMail(win, { requestTimeoutMs: 50 });
    let pinged = 0;
    mail.onIncoming(() => { pinged += 1; });
    emit({ type: "mail-incoming" });
    expect(pinged).toBe(1);
    const [taken] = await mail.takeInbox();
    const prompt = handoffPrompt(taken);
    expect(prompt).toContain("QQ 邮箱");
    expect(prompt).toContain("主题：面试邀请");
    expect(prompt).toContain("- https://m.example.com/1");
  });

  it("turns a picked PDF into base64 and refuses files over 5 MB", async () => {
    const att = await fileToAttachment(new File([new Uint8Array([37, 80, 68, 70])], "简历.pdf", { type: "application/pdf" }));
    expect(att).toEqual({ name: "简历.pdf", type: "application/pdf", base64: "JVBERg==" });
    await expect(fileToAttachment(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.pdf"))).rejects.toThrow("5 MB");
  });

  it("scans open webmail inbox and drains queued web jobs on job-incoming ping", async () => {
    const { win, emit } = fakeWindow((msg, reply) => {
      if (msg.type === "mail-scan-inbox") {
        reply({
          type: "mail-scan-inbox-ack",
          id: msg.id,
          ok: true,
          scanned_tabs: 1,
          messages: [{ provider: "gmail", from: "HR <hr@x.com>", subject: "一面邀请", date: "今天", text: "会议链接", links: [], url: "https://mail.google.com/" }],
        });
      }
      if (msg.type === "job-inbox-take") {
        reply({
          type: "job-inbox-ack",
          id: msg.id,
          ok: true,
          jobs: [{ data: { title: "AI 产品", company: "飞书" }, deadline: "2026-12-30", queued_at: 123 }],
        });
      }
    });
    const mail = createExtensionMail(win, { requestTimeoutMs: 50 });
    let jobPing = 0;
    mail.onJobIncoming(() => { jobPing += 1; });
    emit({ type: "job-incoming" });
    expect(jobPing).toBe(1);

    const scan = await mail.scanInbox({ limit: 15, openIfNone: true });
    expect(scan.ok).toBe(true);
    expect(scan.scanned_tabs).toBe(1);
    expect(scan.messages[0].subject).toBe("一面邀请");

    const jobs = await mail.takeJobInbox();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data.title).toBe("AI 产品");
  });

  it("syncs upcoming events for background chrome.alarms reminders and reads status", async () => {
    const status = { enabled: true, tracked_count: 1, next_alarm_at: 999999, inbox_nudge_minutes: 180, last_synced_at: 123456 };
    const { win, sent } = fakeWindow((msg, reply) => {
      if (msg.type === "reminders-sync") reply({ type: "reminders-sync-ack", id: msg.id, ok: true, status });
      if (msg.type === "reminders-status") reply({ type: "reminders-status-ack", id: msg.id, ok: true, status });
    });
    const mail = createExtensionMail(win, { requestTimeoutMs: 50 });
    const synced = await mail.syncReminders({
      events: [{ id: 7, title: "字节一面", kind: "interview", at: "2026-12-10T14:00" }],
    });
    expect(synced).toEqual(status);
    expect(sent[0]).toMatchObject({ source: "offeru-page", type: "reminders-sync" });
    expect(await mail.remindersStatus()).toEqual(status);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("extension mail v2：Outlook、严格深度读取、投递交接与钩子兜底", () => {
  it("includes Outlook in webmail labels / options while keeping protocol 1", () => {
    expect(WEBMAIL_LABEL.outlook).toBe("Outlook");
    expect(WEBMAIL_OPTIONS.map((item) => item.value)).toContain("outlook");
    const { win } = fakeWindow((msg, emit) => {
      if (msg.type === "mail-hello") {
        emit({
          type: "mail-hello-ack",
          id: msg.id,
          ok: true,
          mail: { ...CAPS, providers: [...CAPS.providers, { id: "outlook", label: "Outlook" }], provider: "outlook" },
        });
      }
    });
    return createExtensionMail(win, { helloTimeoutMs: 50 }).detect().then((caps) => {
      expect(caps?.protocol).toBe(1);
      expect(caps?.provider).toBe("outlook");
    });
  });

  it("defaults scan to snippets only and only reads full bodies on explicit opt-in", async () => {
    const { win, sent } = fakeWindow((msg, emit) => {
      if (msg.type === "mail-scan-inbox") emit({ type: "mail-scan-inbox-ack", id: msg.id, ok: true, scanned_tabs: 1, messages: [] });
    });
    const mail = createExtensionMail(win, { requestTimeoutMs: 50 });
    await mail.scanInbox({ limit: 10 });
    expect(sent[0]).toMatchObject({ type: "mail-scan-inbox", fetch_full_body: false });
    await mail.scanInbox({ limit: 10, fetchFullBody: true });
    expect(sent[1]).toMatchObject({ type: "mail-scan-inbox", fetch_full_body: true });
  });

  it("hands the job and bound resume to the extension and reports missing extensions as false", async () => {
    const handoff = {
      job_id: 7,
      company: "DemoCo",
      title: "Agent 产品实习生",
      url: "https://jobs.democo.example/apply/7",
      resume_id: 12,
      resume_title: "简历 · DemoCo",
      resume_pdf_url: "/api/resume/12/pdf",
    };
    const { win, sent } = fakeWindow((msg, emit) => {
      if (msg.type === "apply-handoff") emit({ type: "apply-handoff-ack", id: msg.id, ok: true });
    });
    const mail = createExtensionMail(win, { requestTimeoutMs: 50, handoffTimeoutMs: 50 });
    await expect(mail.handoffApply(handoff)).resolves.toBe(true);
    expect(sent[0]).toMatchObject({ source: "offeru-page", type: "apply-handoff", handoff });
    await expect(createExtensionMail(fakeWindow().win, { handoffTimeoutMs: 20 }).handoffApply(handoff)).resolves.toBe(false);
  });

  it("useExtensionMail settles to missing within 1.6s without an extension and recheck() retries", () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useExtensionMail(true));
    expect(result.current[0].status).toBe("checking");
    act(() => { vi.advanceTimersByTime(1600); });
    expect(result.current[0].status).toBe("missing");
    act(() => { result.current[2](); });
    expect(result.current[0].status).toBe("checking");
    act(() => { vi.advanceTimersByTime(1600); });
    expect(result.current[0].status).toBe("missing");
    unmount();
  });
});
