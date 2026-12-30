// The mail tool and 设置 › 邮箱 routes with an in-memory mailbox (no real IMAP / SMTP server):
// list / read shapes, draft → Drafts + email doc, the send gate (only the user sends), the
// read-only sandbox, credentials staying in the local file, and the web runtime answering 501.

import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_ACTOR,
  applySandbox,
  setUserTimeZone,
  type AgentTool,
  type LlmClient,
  type MailAccount,
  type MailClient,
  type MailDraftRef,
  type MailMessage,
  type MailSummary,
  type OutgoingMail,
} from "@offeru/core";

import { createApp, type AppDeps } from "../src/app";
import { nodeMail } from "../src/routes/companion/mail";
import type { MailTestResult } from "../src/routes/mail";
import { SqliteCoreStore } from "../src/store";
import { callTool, type ToolRuntime } from "../src/tools";

type Box = MailClient & {
  drafts: Array<{ mail: OutgoingMail; replace: MailDraftRef | null }>;
  sent: Array<{ mail: OutgoingMail; draft: MailDraftRef | null }>;
  lists: Array<{ sinceDays: number; cursor: string | null; max: number }>;
};

const INBOX: MailSummary[] = [
  { id: "12", from: "DemoCo招聘 <hr@democo.com>", subject: "【DemoCo】笔试邀请", date: "2026-11-25T02:00:00.000Z", preview: "请于 11 月 28 日前完成在线笔试", seen: false, message_id: "<invite-12@democo.com>", has_attachments: false, attachment_names: [] },
  { id: "11", from: "Moka <noreply@mokahr.com>", subject: "投递成功", date: "2026-11-24T02:00:00.000Z", preview: "你已成功投递 产品经理实习生", seen: true, message_id: "<receipt-11@mokahr.com>", has_attachments: false, attachment_names: [] },
  { id: "10", from: "newsletter@example.com", subject: "Weekly", date: "2026-11-23T02:00:00.000Z", preview: "news", seen: true, message_id: null, has_attachments: false, attachment_names: [] },
];

function fakeBox(message: Partial<MailMessage> = {}): Box {
  const box: Box = {
    address: "me@qq.com",
    drafts: [],
    sent: [],
    lists: [],
    async list(query) {
      box.lists.push(query);
      const page = INBOX.slice(0, query.max);
      return {
        messages: page,
        cursor: "7:12",
        next_before_uid: page.length ? page[page.length - 1].id : null,
        has_more: INBOX.length > page.length,
      };
    },
    async read(id) {
      return {
        id,
        from: "hr@democo.com",
        to: ["me@qq.com"],
        cc: [],
        subject: "【DemoCo】笔试邀请",
        date: "2026-11-25T02:00:00.000Z",
        text: "",
        html: null,
        attachments: [],
        message_id: `<mail-${id}@democo.com>`,
        in_reply_to: null,
        references: [],
        attachment_meta: [],
        calendar_ics: null,
        ...message,
      };
    },
    async saveDraft(mail, replace) {
      box.drafts.push({ mail, replace });
      return { folder: "Drafts", message_id: `<draft-${box.drafts.length}@offeru>` };
    },
    async send(mail, draft) {
      box.sent.push({ mail, draft });
      return { message_id: "<sent-1@qq.com>", accepted: mail.to, rejected: [], draft_removed: Boolean(draft) };
    },
  };
  return box;
}

let store: SqliteCoreStore;
let tmp: string;
beforeEach(async () => {
  store = new SqliteCoreStore(":memory:");
  // callTool re-reads the user's time zone from profile.timezone on every call, so pin it in the
  // store (not just setUserTimeZone) — otherwise CI (TZ=UTC) labels the 10:00 +08 mails as 02:00.
  await callTool("save", { type: "profile", data: { timezone: "Asia/Shanghai" } }, store);
  setUserTimeZone("Asia/Shanghai");
  tmp = mkdtempSync(join(tmpdir(), "offeru-mail-"));
});
afterEach(() => {
  setUserTimeZone(null);
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

const runtime = (mail: ToolRuntime["mail"], extra: Partial<ToolRuntime> = {}): ToolRuntime => ({ store, mail, ...extra });
const mailCall = (rt: ToolRuntime, args: Record<string, unknown>, actor = "你") => callTool("mail", args, rt, actor) as Promise<Record<string, any>>;

async function job(data: Record<string, unknown> = {}) {
  return (await callTool("save", { type: "job", data: { company: "DemoCo", title: "产品经理实习生", jd: "简历投递至 hr@democo.com", ...data } }, store)) as { record: { id: number } };
}

describe("mail tool (fake mailbox)", () => {
  it("list passes days / cursor, filters by query and returns the next cursor", async () => {
    const box = fakeBox();
    const all = await mailCall(runtime(() => box), { action: "list", days: 3, limit: 2 });
    expect(all).toMatchObject({ account: "me@qq.com", count: 2, cursor: "7:12", next_before_uid: "11", has_more: true });
    expect(all.messages.map((m: MailSummary) => m.id)).toEqual(["12", "11"]);
    expect(all.messages[0]).toMatchObject({ message_id: "<invite-12@democo.com>", has_attachments: false, attachment_names: [] });
    expect(all.messages[0].date_local).toBe("2026-11-25T10:00");
    expect(all.messages[0].date_label).toContain("10:00");
    expect(box.lists[0]).toEqual({ sinceDays: 3, cursor: null, beforeUid: null, max: 2 });

    const invites = await mailCall(runtime(() => box), { action: "list", query: "DemoCo 笔试", cursor: "7:9" });
    expect(invites.messages.map((m: MailSummary) => m.id)).toEqual(["12"]);
    // a query searches a wider window than limit, then cuts to limit
    expect(box.lists[1]).toEqual({ sinceDays: 7, cursor: "7:9", beforeUid: null, max: 200 });

    await mailCall(runtime(() => box), { action: "list", days: 90, before_uid: "10" });
    // the tool forwards the older-page boundary and accepts the 90-day window
    expect(box.lists[2]).toEqual({ sinceDays: 90, cursor: null, beforeUid: "10", max: 20 });
  });

  it("pages query matches by the last returned match instead of the unfiltered page boundary", async () => {
    const rows: MailSummary[] = Array.from({ length: 30 }, (_, index) => ({
      ...INBOX[0],
      id: String(500 - index),
      subject: "match",
      message_id: `<match-${500 - index}@test>`,
    }));
    const box = fakeBox();
    box.list = async (query) => {
      box.lists.push(query);
      const filtered = rows
        .filter((row) => !query.beforeUid || Number(row.id) < Number(query.beforeUid))
        .sort((a, b) => Number(b.id) - Number(a.id));
      const page = filtered.slice(0, query.max);
      return {
        messages: page,
        cursor: "7:500",
        next_before_uid: page.length ? page[page.length - 1].id : null,
        has_more: filtered.length > page.length,
      };
    };

    const first = await mailCall(runtime(() => box), { action: "list", query: "match", limit: 20 });
    expect(first.messages.map((message: MailSummary) => message.id)).toEqual(Array.from({ length: 20 }, (_, index) => String(500 - index)));
    expect(first.next_before_uid).toBe("481");
    expect(first.has_more).toBe(true);

    const second = await mailCall(runtime(() => box), { action: "list", query: "match", limit: 20, before_uid: first.next_before_uid });
    expect(second.messages.map((message: MailSummary) => message.id)).toEqual(Array.from({ length: 10 }, (_, index) => String(480 - index)));
    expect(second.has_more).toBe(false);
  });

  it("read keeps the full latest message, sections only past 6000 chars and returns structured links", async () => {
    const long = "笔试链接：https://exam.democo.com/t/abc123 。" + "说明".repeat(4000);
    const box = fakeBox({ text: long, html: '<a href="https://exam.democo.com/t/abc123">进入</a><a href="https://jobs.democo.com/faq?a=1&amp;b=2">FAQ</a>' });
    const out = await mailCall(runtime(() => box), { action: "read", id: "12" });
    expect(out.latest_message).toHaveLength(long.length);
    expect(out.body_coverage).toBe("sectioned");
    expect(out.truncated).toBe(true);
    expect(out.can_escalate).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(8_000);
    expect(out.text).toContain("https://exam.democo.com/t/abc123");
    expect(out.date_local).toBe("2026-11-25T10:00");
    expect(out.date_label).toContain("10:00");
    expect(out.message_id).toBe("<mail-12@democo.com>");
    expect(out.links).toEqual([
      { url: "https://exam.democo.com/t/abc123", kind: "assessment", label: "进入" },
      { url: "https://jobs.democo.com/faq?a=1&b=2", kind: "portal", label: "FAQ" },
    ]);

    const htmlOnly = await mailCall(runtime(() => fakeBox({ html: "<style>p{}</style><p>面试时间：11 月 30 日 14:00</p><p>腾讯会议 https://meeting.tencent.com/dm/xyz</p>" })), { action: "read", id: "12" });
    expect(htmlOnly.text).toBe("面试时间：11 月 30 日 14:00\n腾讯会议 https://meeting.tencent.com/dm/xyz");
    expect(htmlOnly.body_coverage).toBe("full");
    expect(htmlOnly.links).toEqual([{ url: "https://meeting.tencent.com/dm/xyz", kind: "meeting" }]);
  });

  it("draft appends to Drafts and saves an email doc; drafting it again replaces the old draft", async () => {
    const box = fakeBox();
    const { record } = await job();
    const exported: number[] = [];
    const rt = runtime(() => box, { exportResumePdf: async (id) => { exported.push(id); return { path: `/tmp/exports/简历-${id}.pdf` }; } });
    const resume = (await callTool("save", { type: "doc", data: { kind: "resume", title: "主简历", body: "# 王小明" } }, store)) as { record: { id: number } };
    const first = await mailCall(rt, { action: "draft", job_id: record.id, to: "hr@democo.com", subject: "王小明-产品经理实习生", body: "您好", resume_id: resume.record.id }, AGENT_ACTOR);
    expect(first).toMatchObject({ job_id: record.id, draft: { folder: "Drafts", message_id: "<draft-1@offeru>" }, to: ["hr@democo.com"], attachments: [`简历-${resume.record.id}.pdf`] });
    expect(box.drafts[0]).toEqual({
      mail: { to: ["hr@democo.com"], cc: [], bcc: [], subject: "王小明-产品经理实习生", text: "您好", attachments: [{ path: `/tmp/exports/简历-${resume.record.id}.pdf` }] },
      replace: null,
    });
    expect(exported).toEqual([resume.record.id]);
    const doc = (await callTool("get", { type: "doc", id: first.doc_id }, store)) as { record: Record<string, unknown> };
    expect(doc.record).toMatchObject({ kind: "email", job_id: record.id, draft: { folder: "Drafts", message_id: "<draft-1@offeru>" } });
    expect(doc.record.sent_at).toBeUndefined();

    await mailCall(rt, { action: "draft", doc_id: first.doc_id, subject: "王小明-北大-产品经理实习生" }, AGENT_ACTOR);
    expect(box.drafts[1].replace).toEqual({ folder: "Drafts", message_id: "<draft-1@offeru>" });
    expect(box.drafts[1].mail.subject).toBe("王小明-北大-产品经理实习生");
  });

  it("draft_email saves the extra JD addresses as cc, and draft keeps bcc", async () => {
    const box = fakeBox();
    const { record } = await job({ jd: "简历投递至 hr@democo.com，抄送 lead@democo.com" });
    const drafted = await callTool("draft_email", { job_id: record.id }, store) as Record<string, any>;
    const doc = (await callTool("get", { type: "doc", id: drafted.doc_id }, store)) as { record: Record<string, unknown> };
    expect(doc.record).toMatchObject({ to: "hr@democo.com", cc: ["lead@democo.com"] });
    const rt = runtime(() => box);
    const saved = await mailCall(rt, { action: "draft", doc_id: drafted.doc_id, bcc: "secret@democo.com", subject: "王小明-产品经理实习生", body: "您好" }, AGENT_ACTOR);
    expect(saved).toMatchObject({ cc: ["lead@democo.com"], bcc: ["secret@democo.com"] });
    expect(box.drafts[0].mail).toMatchObject({ cc: ["lead@democo.com"], bcc: ["secret@democo.com"] });
    const again = (await callTool("get", { type: "doc", id: drafted.doc_id }, store)) as { record: Record<string, unknown> };
    expect(again.record).toMatchObject({ cc: ["lead@democo.com"], bcc: ["secret@democo.com"] });
    await callTool("save", { type: "doc", id: drafted.doc_id, data: { sent_at: "2026-12-01T00:00:00+08:00", bcc: ["old@democo.com"] } }, store);
    await callTool("draft_email", { job_id: record.id }, store);
    const redrafted = (await callTool("get", { type: "doc", id: drafted.doc_id }, store)) as { record: Record<string, unknown> };
    expect(redrafted.record).toMatchObject({ cc: ["lead@democo.com"], bcc: [] });
    expect(redrafted.record.sent_at).toBeUndefined();
  });

  it("draft refuses a message the server would reject", async () => {
    const rt = runtime(() => fakeBox());
    await expect(mailCall(rt, { action: "draft", to: "not-an-address", subject: "x", body: "" })).rejects.toThrow("收件人地址不对");
    await expect(mailCall(rt, { action: "draft", to: "hr@democo.com", subject: " ", body: "" })).rejects.toThrow("没有标题");
  });

  it("without a mailbox: unsupported on the web runtime, not_configured on desktop before connecting", async () => {
    await expect(mailCall({ store }, { action: "list" })).rejects.toMatchObject({ code: "unsupported" });
    await expect(mailCall(runtime(() => null), { action: "list" })).rejects.toMatchObject({ code: "not_configured" });
  });
});

describe("send gate", () => {
  async function drafted(box: Box) {
    const { record } = await job();
    const out = await mailCall(runtime(() => box), { action: "draft", job_id: record.id, to: "hr@democo.com", subject: "王小明-产品经理实习生", body: "您好" }, AGENT_ACTOR);
    return { jobId: record.id, docId: out.doc_id as number };
  }

  it("an Agent (or any non-user caller) gets needs_confirmation: nothing is sent or written", async () => {
    const box = fakeBox();
    const { docId } = await drafted(box);
    const before = await store.changes(100);
    for (const actor of [AGENT_ACTOR, "agent", "Claude Code"]) {
      const out = await mailCall(runtime(() => box), { action: "send", doc_id: docId }, actor);
      expect(out).toMatchObject({ status: "needs_confirmation", sent: false, doc_id: docId, to: ["hr@democo.com"] });
    }
    expect(box.sent).toEqual([]);
    expect(await store.changes(100)).toHaveLength(before.length);
  });

  it("the user's 确认发送 sends once, removes the draft, marks the doc sent and moves the job to 已投递", async () => {
    const box = fakeBox();
    const { jobId, docId } = await drafted(box);
    const out = await mailCall(runtime(() => box), { action: "send", doc_id: docId });
    expect(out).toMatchObject({ status: "sent", sent: true, message_id: "<sent-1@qq.com>", draft_removed: true, job_status: "applied" });
    expect(box.sent).toEqual([{ mail: expect.objectContaining({ to: ["hr@democo.com"], subject: "王小明-产品经理实习生" }), draft: { folder: "Drafts", message_id: "<draft-1@offeru>" } }]);
    const doc = (await callTool("get", { type: "doc", id: docId }, store)) as { record: Record<string, unknown> };
    expect(doc.record).toMatchObject({ message_id: "<sent-1@qq.com>" });
    expect(doc.record.draft).toBeUndefined();
    expect(typeof doc.record.sent_at).toBe("string");
    const saved = (await callTool("get", { type: "job", id: jobId }, store)) as { record: Record<string, unknown> };
    expect(saved.record).toMatchObject({ status: "applied" });
    await expect(mailCall(runtime(() => box), { action: "send", doc_id: docId })).rejects.toMatchObject({ code: "conflict" });
    await expect(mailCall(runtime(() => box), { action: "draft", doc_id: docId, subject: "重写" })).rejects.toMatchObject({ code: "conflict" });
    expect(box.sent).toHaveLength(1);
  });

  it("a cancelled draft cannot be sent", async () => {
    const box = fakeBox();
    const { docId } = await drafted(box);
    await callTool("save", { type: "doc", id: docId, data: { cancelled_at: "2026-12-13T09:00:00+08:00" } }, store);
    await expect(mailCall(runtime(() => box), { action: "send", doc_id: docId })).rejects.toThrow("已取消");
    expect(box.sent).toEqual([]);
  });

  it("send carries the card's latest fields and persists them with the sent stamp", async () => {
    const box = fakeBox();
    const { jobId, docId } = await drafted(box);
    const out = await mailCall(runtime(() => box), {
      action: "send", doc_id: docId,
      to: "new@democo.com", cc: "cc@democo.com", bcc: "secret@democo.com", subject: "改过的标题", body: "改过的正文",
    });
    expect(out).toMatchObject({ status: "sent", to: ["new@democo.com"], cc: ["cc@democo.com"], bcc: ["secret@democo.com"], subject: "改过的标题" });
    expect(box.sent[0].mail).toMatchObject({ to: ["new@democo.com"], cc: ["cc@democo.com"], bcc: ["secret@democo.com"], subject: "改过的标题", text: "改过的正文" });
    const doc = (await callTool("get", { type: "doc", id: docId }, store)) as { record: Record<string, unknown> };
    expect(doc.record).toMatchObject({ to: "new@democo.com", cc: ["cc@democo.com"], bcc: ["secret@democo.com"], subject: "改过的标题", body: "改过的正文" });
    expect(typeof doc.record.sent_at).toBe("string");
    const savedJob = (await callTool("get", { type: "job", id: jobId }, store)) as { record: Record<string, unknown> };
    expect(savedJob.record).toMatchObject({ status: "applied" });
  });

  it("concurrent sends hit SMTP once; the second returns conflict", async () => {
    const box = fakeBox();
    const { docId } = await drafted(box);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const sendEntered = new Promise<void>((resolve) => { entered = resolve; });
    const base = box.send;
    box.send = async (mail, draft) => { entered(); await gate; return base(mail, draft); };
    const first = mailCall(runtime(() => box), { action: "send", doc_id: docId });
    await sendEntered;
    await expect(mailCall(runtime(() => box), { action: "send", doc_id: docId })).rejects.toMatchObject({ code: "conflict" });
    release();
    await expect(first).resolves.toMatchObject({ status: "sent" });
    expect(box.sent).toHaveLength(1);
  });

  it("read-only sandbox lets list / read through and blocks draft / send", async () => {
    const calls: string[] = [];
    const tool: AgentTool = {
      name: "mail", description: "mail", parameters: {},
      async execute(args) { calls.push(String(args.action)); return { text: "{}", isError: false }; },
    };
    const [guarded] = applySandbox([tool], "read_only");
    for (const action of ["list", "read", "draft", "send"]) {
      const result = await guarded.execute({ action }, { callId: action });
      expect(result.isError, action).toBe(action === "draft" || action === "send");
    }
    expect(calls).toEqual(["list", "read"]);
  });
});

describe("设置 › 邮箱 over HTTP", () => {
  const ACCOUNT_FORM = { provider: "163", address: "me@163.com", password: "ABCD EFGH IJKL MNOP" };

  const allGood: MailTestResult = { ok: true, imap: { ok: true, error: null }, smtp: { ok: true, error: null } };
  function desktop(box: Box, verify = async (): Promise<MailTestResult> => allGood) {
    const connected: MailAccount[] = [];
    const mail = nodeMail(join(tmp, "offeru-mail.json"), (account) => { connected.push(account); return box; }, verify);
    return { app: createApp({ store, runtime: "node", storage: "sqlite", mail } satisfies AppDeps), connected };
  }

  async function call(app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown, actor?: string) {
    const response = await app.request(path, {
      method,
      headers: { "Content-Type": "application/json", ...(actor ? { "x-offeru-actor": encodeURIComponent(actor) } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  }

  const DPAPI_TEST_TIMEOUT = process.platform === "win32" ? 90_000 : 5_000;

  it("uses the core 90-day / 50-page defaults when the route does not pass limit", async () => {
    const box = fakeBox();
    const { app } = desktop(box);
    await call(app, "POST", "/api/mail/configure", ACCOUNT_FORM);
    const first = await call(app, "POST", "/api/agent/inbox/sync", {});
    expect(first.status).toBe(200);
    expect(box.lists[0]).toMatchObject({ sinceDays: 90, cursor: null, max: 50 });
    const second = await call(app, "POST", "/api/agent/inbox/sync", {});
    expect(second.status).toBe(200);
    // v2 uses the ascending afterUid catch-up cursor instead of the old desc cursor.
    expect(box.lists[1]).toMatchObject({ cursor: null, afterUid: "12", max: 50 });
  }, DPAPI_TEST_TIMEOUT);

  it("connect → read invites → draft → Agent send waits → user confirms → disconnect", async () => {
    const box = fakeBox();
    const { app, connected } = desktop(box);
    expect((await call(app, "GET", "/api/mail/status")).body).toMatchObject({ connected: false, account: null });

    const configured = await call(app, "POST", "/api/mail/configure", ACCOUNT_FORM);
    expect(configured.status).toBe(200);
    expect(configured.body.account).toEqual({ provider: "163", address: "me@163.com", imap: { host: "imap.163.com", port: 993, secure: true }, smtp: { host: "smtp.163.com", port: 465, secure: true } });
    expect(JSON.stringify(configured.body)).not.toContain("ABCD");
    // the 授权码 lives only in the 0600 file, spaces removed; on Windows it is DPAPI-encrypted (0 plaintext)
    const file = join(tmp, "offeru-mail.json");
    const rawFile = readFileSync(file, "utf8");
    const savedAccount = JSON.parse(rawFile) as Record<string, any>;
    if (process.platform === "win32") {
      expect(savedAccount.password).toBeUndefined();
      expect(savedAccount.password_enc).toEqual({
        scheme: "win-dpapi-v1",
        value: expect.stringMatching(/^[A-Za-z0-9+/=]+$/),
      });
      expect(rawFile).not.toContain("ABCD");
      expect(rawFile).not.toContain("LMNOP");
    } else {
      expect(savedAccount.password).toBe("ABCDEFGHIJKLMNOP");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    const listed = await call(app, "POST", "/api/tools/mail", { action: "list", query: "笔试" }, AGENT_ACTOR);
    expect(listed.body.messages.map((m: MailSummary) => m.id)).toEqual(["12"]);
    expect(connected[0]).toMatchObject({ address: "me@163.com", password: "ABCDEFGHIJKLMNOP" });

    const { record } = await job();
    const draft = await call(app, "POST", "/api/tools/mail", { action: "draft", job_id: record.id, to: "hr@democo.com", subject: "王小明-产品经理实习生", body: "您好" }, AGENT_ACTOR);
    expect(draft.status).toBe(200);
    const pending = await call(app, "POST", "/api/tools/mail", { action: "send", doc_id: draft.body.doc_id }, AGENT_ACTOR);
    expect(pending.body.status).toBe("needs_confirmation");
    expect(box.sent).toHaveLength(0);
    const sent = await call(app, "POST", "/api/tools/mail", { action: "send", doc_id: draft.body.doc_id });
    expect(sent.body).toMatchObject({ status: "sent", job_status: "applied" });
    expect(box.sent).toHaveLength(1);

    // nothing about the account reaches the database or the change log
    const dump = JSON.stringify(await store.changes(1000)) + JSON.stringify(await store.all("doc"));
    expect(dump).not.toContain("ABCDEFGHIJKLMNOP");

    const cleared = await call(app, "POST", "/api/mail/configure", { clear: true });
    expect(cleared.body).toMatchObject({ connected: false, account: null });
    expect((await call(app, "POST", "/api/tools/mail", { action: "list" })).status).toBe(501);
  }, DPAPI_TEST_TIMEOUT);

  it("a failed login is not saved and says which side failed", async () => {
    const { app } = desktop(fakeBox(), async () => ({ ok: false, imap: { ok: false, error: "IMAP 登录被拒：邮箱地址或授权码不对" }, smtp: { ok: true, error: null } }));
    const out = await call(app, "POST", "/api/mail/configure", ACCOUNT_FORM);
    expect(out).toMatchObject({ status: 400, body: { code: "invalid", detail: "IMAP 登录被拒：邮箱地址或授权码不对" } });
    expect((await call(app, "GET", "/api/mail/status")).body.connected).toBe(false);
    const tested = await call(app, "POST", "/api/mail/test", ACCOUNT_FORM);
    expect(tested.body).toMatchObject({ ok: false, imap: { ok: false }, smtp: { ok: true } });
  }, DPAPI_TEST_TIMEOUT);

  it("rewrites a draft through the model, vetoes invented metrics/JD claims, and answers 501 without a model", async () => {
    const box = fakeBox();
    const mail = nodeMail(join(tmp, "offeru-mail.json"), () => box);
    let reply = { subject: "更正式的主题", body: "您好，附上简历。" };
    const prompts: string[] = [];
    const llm = {
      provider: "fake",
      model: "fake-1",
      async chat(messages: Array<{ content: unknown }>) {
        prompts.push(String(messages.at(-1)?.content ?? ""));
        return JSON.stringify(reply);
      },
    } as unknown as LlmClient;
    const app = createApp({ store, runtime: "node", storage: "sqlite", mail, llm: () => llm } satisfies AppDeps);
    const doc = await callTool("save", { type: "doc", data: { kind: "email", title: "邮件", to: "hr@x.com", subject: "旧主题", body: "您好，附上简历。" } }, store) as { record: { id: number } };
    await callTool("save", { type: "memory", data: { kind: "experience", title: "电商运营实习", body: "负责 3 次大促复盘", confirmed: true } }, store);
    await callTool("save", { type: "memory", data: { kind: "experience", title: "未确认项目", body: "未确认内容", confirmed: false } }, store);
    const rewritten = await call(app, "POST", "/api/mail/rewrite", { doc_id: doc.record.id, subject: "旧主题", body: "您好，附上简历。", instruction: "突出匹配" });
    expect(rewritten).toMatchObject({ status: 200, body: reply });
    expect(prompts[0]).toContain("电商运营实习");
    expect(prompts[0]).not.toContain("未确认项目");

    const jobRecord = await job({ jd: "要求 3 年经验，负责 10 人团队" });
    const jobDoc = await callTool("save", { type: "doc", data: { kind: "email", job_id: jobRecord.record.id, to: "hr@x.com", subject: "旧", body: "您好" } }, store) as { record: { id: number } };
    reply = { subject: "x", body: "您好，我曾负责 10 人团队。" };
    const vetoedJd = await call(app, "POST", "/api/mail/rewrite", { doc_id: jobDoc.record.id, job_id: jobRecord.record.id, subject: "旧", body: "您好", instruction: "突出匹配" });
    expect(vetoedJd.status).toBe(400);
    expect(vetoedJd.body.detail).toContain("无档案出处");
    reply = { subject: "x", body: "我在实习中主导了 10 个项目。" };
    const vetoed = await call(app, "POST", "/api/mail/rewrite", { subject: "旧主题", body: "您好，附上简历。", instruction: "突出匹配" });
    expect(vetoed.status).toBe(400);
    expect(vetoed.body.detail).toContain("无档案出处");
    const noModel = createApp({ store, runtime: "node", storage: "sqlite", mail } satisfies AppDeps);
    expect((await call(noModel, "POST", "/api/mail/rewrite", { subject: "x", body: "y", instruction: "z" })).status).toBe(501);
  });

  it("the web runtime has no mailbox: routes answer 501 unsupported", async () => {
    const web = createApp({ store, runtime: "browser", storage: "indexeddb" });
    for (const [method, path] of [["GET", "/api/mail/status"], ["POST", "/api/mail/configure"], ["POST", "/api/mail/test"]] as const) {
      const out = await call(web, method, path, method === "POST" ? ACCOUNT_FORM : undefined);
      expect(out.status, path).toBe(501);
      expect(out.body.code).toBe("unsupported");
    }
    expect((await call(web, "POST", "/api/tools/mail", { action: "list" })).body.code).toBe("unsupported");
  });
});
