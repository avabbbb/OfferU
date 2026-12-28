// PR #242 review regressions (S1–S10): each case failed on d931930 before the fix.
import { afterEach, describe, expect, it } from "vitest";
import {
  ingestJobEmails,
  mailConfirmationFromMessages,
  mailConfirmationsFromMessages,
  resolvePendingInboxItem,
  saveRecord,
  syncConnectedMailbox,
  undoInboxItem,
  type MailClient,
  type MailSummary,
} from "@offeru/core";
import { createApp, type AppDeps } from "../src/app";
import { SqliteCoreStore } from "../src/store";

const stores: SqliteCoreStore[] = [];
afterEach(() => { for (const s of stores) s.close(); stores.length = 0; });
const store = () => { const s = new SqliteCoreStore(":memory:"); stores.push(s); return s; };
const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };
const invite = (id: string, extra: Record<string, unknown> = {}) => ({
  id, from: "DemoCo <hr@democo.com>", subject: "面试通知：DemoCo-后端开发工程师",
  date: "Sat 2026-12-05 9:00 AM (UTC+08:00)", text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。", html: null,
  message_id: `<${id}@democo.com>`, ...extra,
});
/** Mail never creates a job on its own (W1-4): the user already tracks DemoCo · 后端开发工程师. */
const seedDemoCo = (s: SqliteCoreStore) => saveRecord(s, { type: "job", data: { company: "DemoCo", title: "后端开发工程师", status: "applied" } }, ctx);
/** A pending (no_match) interview invite: sender and subject name no company. */
const anonymousInvite = (id: string) => invite(id, { from: "noreply <noreply@mail.com>", subject: "面试邀请" });

async function stateOf(s: SqliteCoreStore) {
  const doc = (await s.all("doc")).find((d) => d.title === "__offeru_inbox_sync_state__");
  return (doc?.inbox_sync_state as any).accounts.mail;
}

function fakeMail(pages: Array<{ messages: MailSummary[]; cursor: string; next_before_uid?: string | null; next_after_uid?: string | null; has_more?: boolean }>) {
  const calls: Array<Record<string, unknown>> = [];
  const mail = {
    address: "me@x.com",
    async list(args: Record<string, unknown>) {
      calls.push(args);
      const page = pages[Math.min(calls.length - 1, pages.length - 1)];
      return { next_before_uid: null, next_after_uid: null, has_more: false, ...page };
    },
    async read(id: string) {
      const msg = pages.flatMap((p) => p.messages).find((m) => m.id === id)!;
      return { id, from: msg.from, to: [], cc: [], subject: msg.subject, date: msg.date, text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。", html: null, attachments: [], message_id: msg.message_id, in_reply_to: null, references: [], attachment_meta: [], calendar_ics: null };
    },
    async saveDraft() { throw new Error("x"); },
    async send() { throw new Error("x"); },
  } as unknown as MailClient;
  return { mail, calls };
}
const summary = (id: string, company = "DemoCo"): MailSummary => ({
  id, from: `${company} <hr@${company.toLowerCase()}.com>`, subject: `【${company}】后端开发工程师一面面试邀请`,
  date: "Sat 2026-12-05 9:00 AM (UTC+08:00)", preview: "诚邀您参加一面", seen: false,
  message_id: `<${id}@${company.toLowerCase()}>`, has_attachments: false, attachment_names: [],
});

describe("S1 concurrent syncs", () => {
  it("two concurrent ingests of the same Message-ID create one job", async () => {
    const s = store();
    await seedDemoCo(s);
    await Promise.all([ingestJobEmails(s, [invite("a1")], ctx), ingestJobEmails(s, [invite("a1")], ctx)]);
    expect(await s.all("job")).toHaveLength(1);
    expect(await s.all("event")).toHaveLength(1);
  });

  it("a Message-ID already on a job is not ingested again even after the ledger forgot it", async () => {
    const s = store();
    await seedDemoCo(s);
    await ingestJobEmails(s, [invite("a1")], ctx);
    const r = await ingestJobEmails(s, [invite("a1")], ctx, { reset: true });
    expect(r.deduplicated_count).toBe(1);
    expect(await s.all("job")).toHaveLength(1);
  });
});

describe("S2 company matching", () => {
  it("腾讯 does not attach to 腾讯音乐; containment asks the user", async () => {
    const s = store();
    const music = (await saveRecord(s, { type: "job", data: { company: "腾讯音乐", title: "后端开发工程师", status: "applied" } }, ctx)).record;
    const r = await ingestJobEmails(s, [invite("t1", { from: "腾讯 <hr@tencent.com>", subject: "【腾讯】后端开发工程师一面面试邀请" })], ctx);
    expect(r.items[0]?.job_id).not.toBe(music.id);
    expect(r.items[0]?.needs_confirmation).toBe(true);
    expect(r.items[0]?.candidate_job_ids).toEqual([music.id]);
    expect(await s.all("job")).toHaveLength(1);
  });

  it("legal suffixes still match exactly (腾讯科技有限公司 = 腾讯)", async () => {
    const s = store();
    const job = (await saveRecord(s, { type: "job", data: { company: "腾讯科技（深圳）有限公司", title: "后端开发工程师", status: "applied" } }, ctx)).record;
    const r = await ingestJobEmails(s, [invite("t2", { from: "腾讯 <hr@tencent.com>", subject: "【腾讯】后端开发工程师一面面试邀请" })], ctx);
    expect(r.items[0]?.job_id).toBe(job.id);
    expect(r.items[0]?.after_status).toBe("interview");
  });
});

describe("S3 mail dates compare as instants", () => {
  it("a later email in 'Mon …' format is not treated as historical after a 'Sat …' one", async () => {
    const s = store();
    await seedDemoCo(s);
    await ingestJobEmails(s, [invite("d1", { subject: "笔试通知：DemoCo-后端开发工程师", text: "诚邀您参加在线笔试，链接 https://exam.nowcoder.com/x", date: "Sat 2026-12-05 9:15 AM (UTC+08:00)" })], ctx);
    const r = await ingestJobEmails(s, [invite("d2", { date: "Mon 2026-12-07 9:15 AM (UTC+08:00)" })], ctx);
    expect(r.items[0]?.historical_guard).toBe(false);
    expect(r.items[0]?.after_status).toBe("interview");
    expect(r.items[0]?.event_id).not.toBeNull();
    const job = await s.get("job", r.items[0]!.job_id!);
    expect(job?.latest_mail_at).toBe("Mon 2026-12-07 9:15 AM (UTC+08:00)");
  });

  it("an older email is still historical and does not move latest_mail_at back", async () => {
    const s = store();
    await seedDemoCo(s);
    await ingestJobEmails(s, [invite("d3", { date: "Mon 2026-12-07 9:15 AM (UTC+08:00)" })], ctx);
    const r = await ingestJobEmails(s, [invite("d4", { subject: "笔试通知：DemoCo-后端开发工程师", text: "诚邀您参加在线笔试", date: "Sat 2026-12-05 9:15 AM (UTC+08:00)" })], ctx);
    expect(r.items[0]?.historical_guard).toBe(true);
    expect(r.items[0]?.after_status).toBe("interview");
    expect((await s.get("job", r.items[0]!.job_id!))?.latest_mail_at).toBe("Mon 2026-12-07 9:15 AM (UTC+08:00)");
  });

  it("an unparseable date skips the guard instead of freezing the job", async () => {
    const s = store();
    await seedDemoCo(s);
    await ingestJobEmails(s, [invite("d5", { subject: "笔试通知：DemoCo-后端开发工程师", text: "诚邀您参加在线笔试", date: "garbage" })], ctx);
    const r = await ingestJobEmails(s, [invite("d6", { date: "Mon 2026-12-07 9:15 AM (UTC+08:00)" })], ctx);
    expect(r.items[0]?.historical_guard).toBe(false);
  });
});

describe("S4 backfill:false", () => {
  it("a fresh account still reads the newest page and sets the head", async () => {
    const s = store();
    const { mail, calls } = fakeMail([{ messages: [summary("10")], cursor: "1:10", next_before_uid: "9", has_more: true }]);
    const r = await syncConnectedMailbox(s, mail, ctx, { backfill: false });
    expect(calls).toHaveLength(1);
    expect(r.progress?.head_uid).toBe(10);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]?.application_cycle).toBe("2026-H2");
    await syncConnectedMailbox(s, mail, ctx, { backfill: false });
    expect(calls[1]).toMatchObject({ afterUid: "10" });
  });

  it("re-reads the newest page after a UIDVALIDITY reset", async () => {
    const s = store();
    const first = fakeMail([{ messages: [summary("10")], cursor: "1:10" }]);
    await syncConnectedMailbox(s, first.mail, ctx, { backfill: false });
    const reset = fakeMail([
      { messages: [], cursor: "2:0" },
      { messages: [summary("3", "OtherCo")], cursor: "2:3" },
    ]);
    const r = await syncConnectedMailbox(s, reset.mail, ctx, { backfill: false });
    expect(reset.calls).toHaveLength(2);
    expect(reset.calls[1]).toMatchObject({ beforeUid: null });
    expect(r.progress?.head_uid).toBe(3);
  });
});

describe("S5 confirm is idempotent and forward-only", () => {
  it("confirming twice applies once and never demotes an offer", async () => {
    const s = store();
    const offerJob = (await saveRecord(s, { type: "job", data: { company: "DemoCo", title: "后端开发工程师", status: "offer" } }, ctx)).record;
    const r = await ingestJobEmails(s, [anonymousInvite("p1")], ctx);
    const key = r.items[0]!.email_key!;
    expect(r.items[0]?.needs_confirmation).toBe(true);
    const first = await resolvePendingInboxItem(s, key, { action: "attach_job", job_id: offerJob.id }, ctx);
    const again = await resolvePendingInboxItem(s, key, { action: "attach_job", job_id: offerJob.id }, ctx);
    expect(again.change_ids).toEqual(first.change_ids);
    expect((await s.all("event")).filter((e) => e.job_id === offerJob.id)).toHaveLength(1);
    expect((await s.get("job", offerJob.id))?.status).toBe("offer");
  });

  it("create_job twice creates one job; a different answer afterwards is a conflict", async () => {
    const s = store();
    const other = (await saveRecord(s, { type: "job", data: { company: "Else", title: "前端", status: "applied" } }, ctx)).record;
    const r = await ingestJobEmails(s, [anonymousInvite("p2")], ctx);
    const key = r.items[0]!.email_key!;
    const input = { action: "create_job" as const, company: "DemoCo", role_title: "后端开发工程师" };
    await resolvePendingInboxItem(s, key, input, ctx);
    await resolvePendingInboxItem(s, key, input, ctx);
    expect(await s.all("job")).toHaveLength(2);
    await expect(resolvePendingInboxItem(s, key, { action: "attach_job", job_id: other.id }, ctx)).rejects.toMatchObject({ code: "conflict" });
  });

  it("offer_after_rejection is the one confirmed override of a terminal status", async () => {
    const s = store();
    const job = (await saveRecord(s, { type: "job", data: { company: "DemoCo", title: "后端开发工程师", status: "rejected", latest_mail_at: "Sat 2026-12-01 9:00 AM (UTC+08:00)" } }, ctx)).record;
    const r = await ingestJobEmails(s, [invite("o1", { subject: "录用通知：DemoCo-后端开发工程师", text: "恭喜您通过终面，现发放录用通知。" })], ctx);
    expect(r.items[0]?.confirmation_kind).toBe("offer_after_rejection");
    await resolvePendingInboxItem(s, r.items[0]!.email_key!, { action: "attach_job", job_id: job.id }, ctx);
    expect((await s.get("job", job.id))?.status).toBe("offer");
  });

  it("route answers a conflicting second confirm with 409", async () => {
    const s = store();
    const mail = { status: async () => ({ connected: true, account: { address: "me@x.com" } }), client: () => null } as unknown as AppDeps["mail"];
    const app = createApp({ store: s, runtime: "node", storage: "sqlite", mail } satisfies AppDeps);
    const other = (await saveRecord(s, { type: "job", data: { company: "Else", title: "前端", status: "applied" } }, ctx)).record;
    const r = await ingestJobEmails(s, [anonymousInvite("p3")], ctx, { account: "me@x.com" });
    const post = (body: unknown) => app.request("/api/agent/inbox/confirm", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ email_key: r.items[0]!.email_key, action: "ignore" })).status).toBe(200);
    expect((await post({ email_key: r.items[0]!.email_key, action: "ignore" })).status).toBe(200);
    expect((await post({ email_key: r.items[0]!.email_key, action: "attach_job", job_id: other.id })).status).toBe(409);
  });
});

describe("S6 reschedule", () => {
  it("a reschedule with a new time and no existing event creates the event", async () => {
    const s = store();
    await saveRecord(s, { type: "job", data: { company: "DemoCo", title: "后端开发工程师", status: "applied" } }, ctx);
    const r = await ingestJobEmails(s, [invite("r1", { subject: "面试改期通知：DemoCo-后端开发工程师", text: "您的面试时间调整至 2026-12-10 15:00。" })], ctx);
    expect(r.items[0]?.intent).toBe("reschedule");
    expect(r.items[0]?.event_id).not.toBeNull();
    const event = await s.get("event", r.items[0]!.event_id!);
    expect(event?.at).toBe(r.items[0]?.event_at);
  });
});

describe("S7 mail confirmation cards", () => {
  const mk = (id: string, doc: number, status = "needs_confirmation") => ({ role: "tool", name: "mail", tool_call_id: id, content: JSON.stringify({ status, doc_id: doc, to: ["a@b"], subject: `s${doc}` }) });

  it("returns every gated send, keyed by tool_call_id, one card per draft", () => {
    const cards = mailConfirmationsFromMessages([mk("c1", 1), mk("c2", 2), mk("c3", 1), mk("c4", 3, "sent")] as never) as Array<Record<string, unknown>>;
    expect(cards.map((card) => [card.tool_call_id, card.doc_id])).toEqual([["c2", 2], ["c3", 1]]);
  });

  it("keeps the legacy single field as the latest card", () => {
    expect(mailConfirmationFromMessages([mk("c1", 1), mk("c2", 2)] as never)).toMatchObject({ doc_id: 2 });
  });
});

describe("S8 processed_keys ledger is bounded", () => {
  it("caps the ledger at 2000 entries", async () => {
    const s = store();
    const many = Array.from({ length: 2100 }, (_, i) => ({ id: `n${i}`, from: "shop <a@shop.com>", subject: `双十一限时折扣 ${i}`, date: "Sat 2026-12-05 9:00 AM (UTC+08:00)", text: "限时折扣", html: null, message_id: `<n${i}@shop>` }));
    await ingestJobEmails(s, many, ctx);
    expect(Object.keys((await stateOf(s)).processed_keys)).toHaveLength(2000);
  });

  it("drops entries older than 180 days but keeps pending ones and job dedupe", async () => {
    const s = store();
    const old = { ...ctx, now: "2026-01-01T12:00:00" };
    await seedDemoCo(s);
    await ingestJobEmails(s, [invite("k1"), anonymousInvite("k2"), { id: "k3", from: "shop <a@shop.com>", subject: "双十一限时折扣", date: "Thu 2026-01-01 9:00 AM (UTC+08:00)", text: "限时折扣", html: null, message_id: "<k3@shop>" }], old);
    await ingestJobEmails(s, [], ctx);
    const keys = Object.keys((await stateOf(s)).processed_keys);
    expect(keys).toEqual([expect.stringContaining("k2")]);
    const again = await ingestJobEmails(s, [invite("k1")], ctx);
    expect(again.deduplicated_count).toBe(1);
    expect(await s.all("job")).toHaveLength(1);
  });
});

describe("S9 undo is all-or-nothing", () => {
  it("a later manual edit blocks the whole undo up front; retry after fixing works", async () => {
    const s = store();
    await seedDemoCo(s);
    const r = await ingestJobEmails(s, [invite("u1")], ctx);
    const item = r.items[0]!;
    await saveRecord(s, { type: "job", id: item.job_id!, data: { notes: "我手动改了" } }, ctx);
    await expect(undoInboxItem(s, item.email_key!, ctx)).rejects.toMatchObject({ code: "conflict" });
    expect(await s.get("event", item.event_id!)).not.toBeNull();
    expect((await s.get("job", item.job_id!))?.status).toBe("interview");

    const manual = (await s.changes(1))[0];
    const { undoChange } = await import("@offeru/core");
    await undoChange(s, { change_id: manual.id }, ctx);
    await undoInboxItem(s, item.email_key!, ctx);
    expect((await s.get("job", item.job_id!))?.status).toBe("applied");
    expect(await s.all("event")).toHaveLength(0);
    const twice = await undoInboxItem(s, item.email_key!, ctx);
    expect(twice.item.undone).toBe(true);
  });

  it("skips changes that were already undone one by one", async () => {
    const s = store();
    await seedDemoCo(s);
    const r = await ingestJobEmails(s, [invite("u2")], ctx);
    const item = r.items[0]!;
    const { undoChange } = await import("@offeru/core");
    await undoChange(s, { change_id: Math.max(...item.change_ids) }, ctx);
    await undoInboxItem(s, item.email_key!, ctx);
    expect((await s.get("job", item.job_id!))?.status).toBe("applied");
    expect(await s.all("event")).toHaveLength(0);
  });
});

describe("S10 inbox feed", () => {
  it("does not offer 继续回填 before the first sync", async () => {
    const s = store();
    const mail = { status: async () => ({ connected: true, account: { address: "me@x.com" } }), client: () => null } as unknown as AppDeps["mail"];
    const app = createApp({ store: s, runtime: "node", storage: "sqlite", mail } satisfies AppDeps);
    const body = await (await app.request("/api/agent/inbox/feed")).json() as Record<string, unknown>;
    expect(body).toMatchObject({ connected: true, cursor: null, has_more: false });
  });
});

describe("S11 mixed-account extension sync & aggregated feed", () => {
  const accountsOf = async (s: SqliteCoreStore) => {
    const doc = (await s.all("doc")).find((d) => d.title === "__offeru_inbox_sync_state__");
    return ((doc?.inbox_sync_state as any)?.accounts ?? {}) as Record<string, any>;
  };
  const rawEmail = (id: string, account: string | undefined, extra: Record<string, unknown> = {}) => ({
    id,
    from: "DemoCo HR <hr@democo.example>",
    subject: "【DemoCo】后端开发工程师 一面面试邀请",
    date: "2026-12-05T09:15:00.000Z",
    text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。",
    message_id: `<${id}@democo.example>`,
    ...(account ? { account } : {}),
    ...extra,
  });

  it("groups a mixed-account batch, forwards obj.account / body.account and aggregates the feed without IMAP", async () => {
    const s = store();
    await seedDemoCo(s);
    const app = createApp({ store: s, runtime: "node", storage: "sqlite" } satisfies AppDeps);
    const post = (body: unknown) => app.request("/api/agent/inbox/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const res = await post({
      emails: [
        rawEmail("g1", "ext:gmail"),
        rawEmail("o1", "ext:outlook", {
          from: "NewCo HR <hr@newco.example>",
          subject: "投递成功",
          date: "2026-12-05T10:00:00.000Z",
          text: "感谢您投递 NewCo 产品经理岗位，我们已收到您的申请。",
        }),
      ],
    });
    expect(res.status).toBe(200);
    const merged = await res.json() as Record<string, any>;
    expect(merged.items).toHaveLength(2);
    expect(merged.updated_count).toBe(1);
    expect(merged.ambiguous_count).toBe(1);
    expect(merged.accounts).toEqual(expect.arrayContaining(["ext:gmail", "ext:outlook"]));
    expect(merged.accounts).toHaveLength(2);
    const accounts = await accountsOf(s);
    expect(accounts["ext:gmail"]?.recent_feed ?? []).toHaveLength(1);
    expect(accounts["ext:outlook"]?.recent_feed ?? []).toHaveLength(1);

    // body.account is the fallback when an individual email omits its own account.
    const single = await post({
      account: "ext:qq",
      emails: [rawEmail("q1", undefined, {
        from: "QQCo HR <hr@qq.example>",
        subject: "投递成功",
        text: "感谢您投递 QQCo 产品经理岗位，我们已收到您的申请。",
        message_id: "<q1@qq.example>",
      })],
    });
    expect(single.status).toBe(200);
    expect((await accountsOf(s))["ext:qq"]?.recent_feed ?? []).toHaveLength(1);

    const feed = await (await app.request("/api/agent/inbox/feed")).json() as Record<string, any>;
    expect(feed.connected).toBe(false);
    expect(feed.account).toBeNull();
    expect(feed.cursor).toBeNull();
    expect(feed.items.length).toBeGreaterThanOrEqual(3);
    expect(feed.pending_confirmations.length).toBeGreaterThanOrEqual(2);
    expect(feed.items.some((item: any) => item.subject === "投递成功")).toBe(true);
  });

  it("merges primary IMAP items with ext:* items while keeping the IMAP cursor on the primary account", async () => {
    const s = store();
    await seedDemoCo(s);
    await ingestJobEmails(s, [{
      id: "primary-http-1",
      from: "DemoCo HR <hr@democo.example>",
      subject: "【DemoCo】后端开发工程师 一面面试邀请",
      date: "2026-12-05T09:00:00.000Z",
      text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。",
      message_id: "<primary-http-1@democo.example>",
    }], ctx, { account: "me@qq.com", uidValidity: "88", headUid: 321, backfillDone: false });
    const mail = { status: async () => ({ connected: true, account: { address: "me@qq.com" } }), client: () => null } as unknown as AppDeps["mail"];
    const app = createApp({ store: s, runtime: "node", storage: "sqlite", mail } satisfies AppDeps);
    const res = await app.request("/api/agent/inbox/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        emails: [{
          id: "ext-http-1",
          from: "ExtCo HR <hr@extco.example>",
          subject: "投递成功",
          date: "2026-12-05T10:00:00.000Z",
          text: "感谢您投递 ExtCo 产品经理岗位，我们已收到您的申请。",
          message_id: "<ext-http-1@extco.example>",
          account: "ext:gmail",
        }],
      }),
    });
    expect(res.status).toBe(200);
    const feed = await (await app.request("/api/agent/inbox/feed")).json() as Record<string, any>;
    expect(feed.connected).toBe(true);
    expect(feed.account).toBe("me@qq.com");
    expect(feed.cursor).toBe("88:321");
    expect(feed.items.map((item: any) => item.subject)).toEqual(expect.arrayContaining([
      "【DemoCo】后端开发工程师 一面面试邀请",
      "投递成功",
    ]));
    expect(feed.pending_confirmations.some((item: any) => item.subject === "投递成功")).toBe(true);
  });
});
