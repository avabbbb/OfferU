import { afterEach, describe, expect, it } from "vitest";
import {
  classifyEmailDeterministically,
  getPerceptibleInboxFeed,
  ingestJobEmails,
  loadAggregatedInboxFeed,
  resolvePendingInboxItem,
  saveRecord,
  syncConnectedMailbox,
  undoInboxItem,
  type MailClient,
  type MailMessage,
  type MailSummary,
  type ReasoningEngine,
} from "@offeru/core";

import { SqliteCoreStore } from "../src/store";

const stores: SqliteCoreStore[] = [];
afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
});

function store() {
  const s = new SqliteCoreStore(":memory:");
  stores.push(s);
  return s;
}

const EMAIL = {
  id: "1234",
  from: "智联招聘 <service@zhaopin.example>",
  subject: "面试通知：DemoCo-产品运营实习生(远程实习）",
  date: "2026-10-19T08:00:00.000Z",
  text: [
    "同学你好：",
    "恭喜你进入 DemoCo 产品运营实习生（远程实习）的面试环节。",
    "面试时间：2026-10-20 21:00（北京时间）",
    "面试地点：腾讯会议，具体链接稍后由 HR 发送。",
    "请先添加 HR 企业微信：https://share.example.com/demo",
  ].join("\n"),
  html: null,
  links: [
    "https://jobs.example.com/intern/abc",
    "https://cdn.example.com/pixel.png",
    "https://tracker.example.com/t/123",
    "https://share.example.com/demo",
  ],
};

describe("inbox email parsing on real-world shapes", () => {
  it("takes the employer from the subject, cleans the role and never uses an image/tracking URL as the meeting link", () => {
    const parsed = classifyEmailDeterministically(EMAIL, "2026");
    expect(parsed.intent).toBe("interview_invite");
    expect(parsed.company).toBe("DemoCo");
    expect(parsed.role_title).toContain("产品运营实习生");
    expect(parsed.role_title).not.toContain("http");
    expect(parsed.event_at).toBe("2026-10-20T21:00");
    expect(parsed.event_url).toBeNull();
  });

  it("does not treat a polite '如时间冲突可改期' clause as a reschedule", () => {
    const parsed = classifyEmailDeterministically({
      id: "polite",
      from: "DemoCampus <campus@example.com>",
      subject: "【DemoCampus】后端开发实习生二面面试邀请",
      date: "2026-12-05T01:15:00.000Z",
      text: "诚邀您于 2026-12-08 14:30 参加二面视频面试。如时间冲突，请回复本邮件改期。",
      html: null,
    }, "2026");
    expect(parsed.intent).toBe("interview_invite");
    expect(parsed.event_at).toBe("2026-12-08T14:30");
  });

  it("keeps a real meeting link and drops image pixels", () => {
    const parsed = classifyEmailDeterministically({
      ...EMAIL,
      text: `${EMAIL.text}\n会议链接：https://meeting.tencent.com/dm/demo`,
      links: [...EMAIL.links, "https://meeting.tencent.com/dm/demo"],
    }, "2026");
    expect(parsed.event_url).toBe("https://meeting.tencent.com/dm/demo");
  });

  it("keeps the sender company for normal companies and does not take a role word as the company", () => {
    const parsed = classifyEmailDeterministically({
      id: "normal",
      from: "DemoCo <hr@example.com>",
      subject: "面试邀约",
      date: "2026-12-05T01:15:00.000Z",
      text: "感谢您投递后端开发实习生岗位，诚邀您参加面试。",
      html: null,
    }, "2026");
    expect(parsed.company).toBe("DemoCo");
    expect(parsed.company).not.toContain("实习生");
  });

  it("skips a job-board bracket and extracts the employer after it", () => {
    const parsed = classifyEmailDeterministically({
      id: "bracket",
      from: "智联招聘 <service@zhaopin.example>",
      subject: "【智联招聘】面试通知：DemoCo-后端开发实习生",
      date: "2026-12-05T01:15:00.000Z",
      text: "诚邀您参加 DemoCo 后端开发实习生面试。",
      html: null,
    }, "2026");
    expect(parsed.company).toBe("DemoCo");
  });

  it("treats an interview evaluation/feedback request as follow-up, not a new invite", () => {
    const parsed = classifyEmailDeterministically({
      id: "feedback",
      from: "DemoCo <hr@example.com>",
      subject: "面试评价邀请",
      date: "2026-12-05T01:15:00.000Z",
      text: "感谢您参加了我司 2026年11月3日 的面试，现邀请您对此次面试作出评价。",
      html: null,
    }, "2026");
    expect(parsed.intent).toBe("recruiter_followup");
  });

  it("still recognizes a completed reschedule even when the sentence starts with 若", () => {
    const parsed = classifyEmailDeterministically({
      id: "real-reschedule",
      from: "DemoCo <hr@example.com>",
      subject: "【DemoCo】面试时间调整",
      date: "2026-12-05T01:15:00.000Z",
      text: "若原面试时间冲突，已为您改期至 2026-12-08 14:30 进行二面。",
      html: null,
    }, "2026");
    expect(parsed.intent).toBe("reschedule");
    expect(parsed.event_at).toBe("2026-12-08T14:30");
  });
});

function summary(id: string, subject: string): MailSummary {
  return {
    id,
    from: "GitHub <notifications@github.com>",
    subject,
    date: "2026-12-05T08:00:00.000Z",
    preview: subject,
    seen: false,
    message_id: `<summary-${id}@test>`,
    has_attachments: false,
    attachment_names: [],
  };
}

function fakeMail(address: string, messages: MailSummary[], onList?: (query: { sinceDays: number; cursor: string | null; beforeUid?: string | null; afterUid?: string | null; max: number }) => void, cursorValue = "1615922596:2000"): MailClient {
  return {
    address,
    async list(query) {
      onList?.(query);
      const after = query.afterUid ? Number(query.afterUid) : null;
      const filtered = after !== null
        ? messages.filter((m) => Number(m.id) > after).sort((a, b) => Number(a.id) - Number(b.id))
        : messages.filter((m) => !query.beforeUid || Number(m.id) < Number(query.beforeUid)).sort((a, b) => Number(b.id) - Number(a.id));
      const page = filtered.slice(0, query.max);
      return {
        messages: page,
        cursor: cursorValue,
        next_before_uid: after === null && page.length ? page[page.length - 1].id : null,
        next_after_uid: after !== null && page.length ? page[page.length - 1].id : null,
        has_more: filtered.length > page.length,
      };
    },
    async read(id) {
      const found = messages.find((m) => m.id === id);
      return {
        id,
        from: found?.from ?? "",
        to: [address],
        cc: [],
        subject: found?.subject ?? "",
        date: found?.date ?? null,
        text: "面试时间：2026-10-20 21:00（北京时间）\n会议链接：https://meeting.tencent.com/dm/demo",
        html: null,
        attachments: [],
        message_id: `<summary-${id}@test>`,
        in_reply_to: null,
        references: [],
        attachment_meta: [],
        calendar_ics: null,
      } satisfies MailMessage;
    },
    async saveDraft() { return { folder: "Drafts", message_id: "<draft@test>" }; },
    async send() { return { message_id: "<sent@test>", accepted: [address], rejected: [], draft_removed: true }; },
  };
}

describe("AI classification", () => {
  it("rejects an invalid model intent and cleans a dirty company/role", async () => {
    const s = store();
    const engine: ReasoningEngine = {
      origin: "builtin_llm",
      name: "fake",
      model: "fake",
      async complete() {
        return {
          text: JSON.stringify({
            intent: "spam",
            company: "DemoCo_",
            role_title: "interview on 2026-10-26 18:00. We sincerely invite you",
            event_at: null,
            event_url: null,
            quote: "面试邀请",
          }),
          executor: "fake",
          origin: "builtin_llm",
          model: "fake",
          tokens_used: 10,
          duration_ms: 1,
        };
      },
    };
    const report = await ingestJobEmails(s, [{
      id: "ai-invalid",
      from: "DemoCo <hr@example.com>",
      subject: "面试邀请",
      date: "2026-12-05T01:15:00.000Z",
      text: "诚邀您参加面试。",
      html: null,
    }], { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" }, { engine });
    expect(report.items[0]?.intent).toBe("interview_invite");
    // Invalid AI intent falls back to deterministic extraction (from-name company).
    expect(report.items[0]?.company).toBe("DemoCo");
    expect(report.items[0]?.role_title).not.toContain("interview on");
  });

  it("does not create a job for a rejection when no existing job matches", async () => {
    const s = store();
    const report = await ingestJobEmails(s, [{
      id: "rej-no-job",
      from: "DemoCo <hr@example.com>",
      subject: "感谢投递",
      date: "2026-12-05T01:15:00.000Z",
      text: "很遗憾，您和该职位暂时不匹配，我们将不会继续推进。",
      html: null,
    }], { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" });
    expect(report.items[0]?.needs_confirmation).toBe(true);
    expect(report.items[0]?.job_id).toBeNull();
    expect(report.items[0]?.created_job).toBe(false);
    expect(await s.all("job")).toHaveLength(0);
  });

  it("lets the model name the real employer on a job-board email", async () => {
    const s = store();
    const engine: ReasoningEngine = {
      origin: "builtin_llm",
      name: "fake",
      model: "fake",
      async complete() {
        return {
          text: JSON.stringify({
            intent: "interview_invite",
            company: "DemoCo",
            role_title: "产品运营实习生",
            event_at: "2026-10-20T21:00",
            event_url: null,
            quote: "DemoCo 产品运营实习生面试",
          }),
          executor: "fake",
          origin: "builtin_llm",
          model: "fake",
          tokens_used: 10,
          duration_ms: 1,
        };
      },
    };
    const report = await ingestJobEmails(s, [{
      id: "ai-1",
      from: "智联招聘 <service@zhaopin.example>",
      subject: "面试通知",
      date: "2026-10-19T08:00:00.000Z",
      text: "DemoCo 产品运营实习生面试，时间 2026-10-20 21:00。",
      html: null,
    }], { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" }, { engine });
    expect(report.items[0]?.company).toBe("DemoCo");
    expect(report.items[0]?.role_title).toBe("产品运营实习生");
  });
});

describe("syncConnectedMailbox backfill & account isolation", () => {
  it("uses a large first batch so older job mail behind 20+ noise messages is not skipped", async () => {
    const s = store();
    const noise = Array.from({ length: 25 }, (_, i) => summary(String(2000 - i), `GitHub notification ${i}`));
    const job = { ...summary("1234", "面试通知：DemoCo-产品运营实习生(远程实习）"), from: "智联招聘 <service@zhaopin.example>" };
    const queries: Array<{ sinceDays: number; cursor: string | null; max: number }> = [];
    const mail = fakeMail("me@qq.com", [...noise, job], (query) => queries.push(query));
    const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };

    const report = await syncConnectedMailbox(s, mail, ctx, { days: 60 });
    expect(queries[0]).toMatchObject({ sinceDays: 60, cursor: null, max: 50 });
    expect(report.listed_count).toBe(26);
    expect(report.items.some((item) => item.company === "DemoCo")).toBe(true);
  });

  it("pages through more than one batch so a job email after the first 50 is still found", async () => {
    const s = store();
    const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };
    const rows = Array.from({ length: 120 }, (_, i) => summary(String(2000 - i), `GitHub notification ${i}`));
    rows[80] = { ...summary("1234", "面试通知：DemoCo-产品运营实习生(远程实习）"), from: "智联招聘 <service@zhaopin.example>" };
    const report = await syncConnectedMailbox(s, fakeMail("me@qq.com", rows), ctx, { days: 90 });
    expect(report.listed_count).toBe(120);
    expect(report.backfill_done).toBe(true);
    expect(report.items.some((item) => item.company === "DemoCo")).toBe(true);
  });

  it("resumes from the backfill cursor on the next call instead of restarting at the newest page", async () => {
    const s = store();
    const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };
    const rows = Array.from({ length: 260 }, (_, i) => summary(String(2000 - i), `GitHub notification ${i}`));
    rows[250] = { ...summary("1234", "面试通知：DemoCo-产品运营实习生(远程实习）"), from: "智联招聘 <service@zhaopin.example>" };
    const queries: Array<{ sinceDays: number; cursor: string | null; beforeUid?: string | null; afterUid?: string | null; max: number }> = [];
    const mail = fakeMail("me@qq.com", rows, (query) => queries.push(query));
    const first = await syncConnectedMailbox(s, mail, ctx, { days: 90 });
    expect(first.listed_count).toBe(200);
    expect(first.backfill_done).toBe(false);
    expect(first.has_more).toBe(true);
    expect(first.items.some((item) => item.company === "DemoCo")).toBe(false);
    queries.length = 0;
    const second = await syncConnectedMailbox(s, mail, ctx, { days: 90 });
    // Incremental catch-up is attempted first; when it has no new mail, backfill resumes.
    expect(queries[0]?.afterUid).toBe("2000");
    expect(queries.some((query) => Boolean(query.beforeUid))).toBe(true);
    expect(second.listed_count).toBe(60);
    expect(second.backfill_done).toBe(true);
    expect(second.items.some((item) => item.company === "DemoCo")).toBe(true);
  });

  it("resets cursor and processed ids when the mailbox account changes", async () => {
    const s = store();
    const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };
    const job = { ...summary("1234", "面试通知：DemoCo-产品运营实习生(远程实习）"), from: "智联招聘 <service@zhaopin.example>" };
    await syncConnectedMailbox(s, fakeMail("a@qq.com", [job]), ctx, { days: 60 });
    const secondQueries: Array<{ sinceDays: number; cursor: string | null; max: number }> = [];
    await syncConnectedMailbox(s, fakeMail("b@qq.com", [job], (query) => secondQueries.push(query)), ctx, { days: 60 });
    expect(secondQueries[0]).toMatchObject({ cursor: null, max: 50 });
  });
});

describe("v2 ownership, cycles and confirmation", () => {
  const ctx = { actor: "你", now: "2026-10-19T09:00:00", today: "2026-10-19" };
  const interview = (over: Record<string, unknown> = {}) => ({
    id: "m1",
    from: "DemoCo HR <hr@demo.example>",
    subject: "面试邀请",
    date: "2026-10-19T08:00:00.000Z",
    message_id: "<m1@demo.example>",
    text: "诚邀您参加 DemoCo 产品运营实习生面试。面试时间：2026-10-20 14:00。",
    ...over,
  });

  it("creates a new cycle job for a terminal job older than 60 days", async () => {
    const s = store();
    const old = await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "rejected",
      latest_mail_at: "2026-06-01T00:00:00.000Z",
    } }, ctx);
    const report = await ingestJobEmails(s, [interview()], ctx);
    // A new cycle is a new job: it waits for the user (W1-4), then links back on confirm.
    expect(report.items[0]).toMatchObject({ needs_confirmation: true, confirmation_kind: "new_job", proposed_status: "interview" });
    await resolvePendingInboxItem(s, report.items[0]!.email_key!, { action: "create_job", company: "DemoCo", role_title: "产品运营实习生" }, ctx);
    const jobs = await s.all("job");
    const fresh = jobs.find((job) => job.id !== old.record.id)!;
    expect(fresh.previous_job_id).toBe(old.record.id);
    expect(fresh.application_cycle).toBeTruthy();
    expect(fresh.series_key).toContain("democo");
  });

  it("asks for confirmation when a terminal job is younger than 60 days", async () => {
    const s = store();
    await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "rejected",
      latest_mail_at: "2026-10-10T00:00:00.000Z",
    } }, ctx);
    const report = await ingestJobEmails(s, [interview()], ctx);
    expect(report.items[0]?.needs_confirmation).toBe(true);
    expect(report.created_jobs_count).toBe(0);
    expect(await s.all("job")).toHaveLength(1);
    expect(report.items[0]?.job_id).toBeNull();
  });

  it("does not create a rejected job or receipt without a match", async () => {
    const s = store();
    const rejection = await ingestJobEmails(s, [interview({
      id: "r1", message_id: "<r1@demo.example>", subject: "感谢投递",
      from: "NoWhere HR <hr@nowhere.example>",
      text: "很遗憾，您未通过我司产品经理岗位的筛选。",
    })], ctx);
    expect(rejection.items[0]?.needs_confirmation).toBe(true);
    expect(await s.all("job")).toHaveLength(0);

    const receipt = await ingestJobEmails(s, [interview({
      id: "r2", message_id: "<r2@demo.example>", subject: "投递成功",
      from: "NoWhere HR <hr@nowhere.example>",
      text: "感谢您投递 NoWhere 产品经理岗位，我们已收到您的申请。",
    })], ctx);
    expect(receipt.items[0]?.needs_confirmation).toBe(true);
    expect(await s.all("job")).toHaveLength(0);
  });

  it("asks for confirmation when two active jobs at one company cannot be distinguished", async () => {
    const s = store();
    await saveRecord(s, { type: "job", data: { company: "DemoCo", title: "产品经理（AI）", status: "interview" } }, ctx);
    await saveRecord(s, { type: "job", data: { company: "DemoCo", title: "产品经理（数据）", status: "applied" } }, ctx);
    const report = await ingestJobEmails(s, [interview({
      id: "a1", message_id: "<a1@demo.example>", subject: "面试通知",
      text: "诚邀您参加面试，面试时间：2026-10-20 14:00。",
    })], ctx);
    expect(report.items[0]?.needs_confirmation).toBe(true);
    expect(report.items[0]?.confirmation_kind).toBe("multi_job_ambiguous");
  });

  it("marks a cancellation event done without rejecting the job", async () => {
    const s = store();
    const job = (await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "interview",
      latest_mail_at: "2026-10-19T08:00:00.000Z",
    } }, ctx)).record;
    await saveRecord(s, { type: "event", data: {
      kind: "interview", title: "DemoCo 面试", job_id: job.id, at: "2026-10-20T14:00",
    } }, ctx);
    const report = await ingestJobEmails(s, [interview({
      id: "c1", message_id: "<c1@demo.example>", subject: "面试取消",
      text: "很抱歉，DemoCo 产品运营实习生原定面试取消。",
    })], ctx);
    expect(report.items[0]?.intent).toBe("cancellation");
    if (report.items[0]?.needs_confirmation) {
      await resolvePendingInboxItem(s, report.items[0].email_key!, { action: "attach_job", job_id: job.id }, ctx);
    }
    expect((await s.all("job")).find((item) => item.id === job.id)?.status).not.toBe("rejected");
    expect((await s.all("event")).some((event) => event.done === true)).toBe(true);
  });

  it("deduplicates the same Message-ID across syncs", async () => {
    const s = store();
    const first = await ingestJobEmails(s, [interview()], ctx);
    expect(first.items).toHaveLength(1);
    const second = await ingestJobEmails(s, [interview()], ctx);
    expect(second.items).toHaveLength(0);
    expect(second.deduplicated_count).toBe(1);
  });

  it("resolves a pending item into a job and undoes it", async () => {
    const s = store();
    await ingestJobEmails(s, [interview({
      id: "p1", message_id: "<p1@demo.example>", subject: "感谢投递",
      from: "NewCo HR <hr@newco.example>",
      text: "很遗憾，您未通过我司产品经理岗位的筛选。",
    })], ctx);
    const feed = await getPerceptibleInboxFeed(s);
    const pending = feed.items.find((item) => item.needs_confirmation)!;
    expect(pending.email_key).toBeTruthy();
    const resolved = await resolvePendingInboxItem(s, pending.email_key!, {
      action: "create_job", company: "NewCo", role_title: "产品经理",
    }, ctx);
    expect(resolved.item.needs_confirmation).toBe(false);
    expect(await s.all("job")).toHaveLength(1);
    await undoInboxItem(s, pending.email_key!, ctx);
    expect(await s.all("job")).toHaveLength(0);
  });
});

describe("v2 cursor safety", () => {
  const ctx = { actor: "你", now: "2026-10-19T09:00:00", today: "2026-10-19" };
  const row = (id: string, subject: string) => summary(id, subject);

  it("does not inherit a previous account's head/ledger", async () => {
    const s = store();
    const a = fakeMail("a@qq.com", [row("2000", "面试通知：DemoCo-产品运营实习生")]);
    await syncConnectedMailbox(s, a, ctx, { days: 60 });
    const queries: Array<{ sinceDays: number; cursor: string | null; afterUid?: string | null; max: number }> = [];
    const b = fakeMail("b@qq.com", [row("100", "面试通知：NewCo-产品经理")], (query) => queries.push(query));
    const report = await syncConnectedMailbox(s, b, ctx, { days: 60 });
    expect(queries.some((query) => query.afterUid === "2000")).toBe(false);
    expect(report.listed_count).toBe(1);
    expect(report.items.length).toBeGreaterThan(0);
  });

  it("finds the first mail after an empty first sync", async () => {
    const s = store();
    await syncConnectedMailbox(s, fakeMail("me@qq.com", []), ctx, { days: 60 });
    const report = await syncConnectedMailbox(s, fakeMail("me@qq.com", [row("2001", "面试通知：DemoCo-产品运营实习生")]), ctx, { days: 60 });
    expect(report.listed_count).toBe(1);
    expect(report.items.length).toBeGreaterThan(0);
  });

  it("resets UID cursors when UIDVALIDITY changes but keeps Message-ID dedupe", async () => {
    const s = store();
    const first = fakeMail("me@qq.com", [row("2000", "面试通知：DemoCo-产品运营实习生")]);
    await syncConnectedMailbox(s, first, ctx, { days: 60 });
    const rebuilt = fakeMail("me@qq.com", [{ ...row("1", "感谢投递"), message_id: "<rebuilt@test>" }], undefined, "222:1");
    const report = await syncConnectedMailbox(s, rebuilt, ctx, { days: 60 });
    expect(report.listed_count).toBeGreaterThan(0);
    expect(report.items.length).toBeGreaterThan(0);
  });

  it("attaches a thread reply without a company to the original job", async () => {
    const s = store();
    const job = (await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "interview",
      mail_threads: ["original-1@demo.example"],
    } }, ctx)).record;
    const report = await ingestJobEmails(s, [{
      id: "t1", from: "hr@demo.example", subject: "Re: 面试", date: "2026-10-19T08:00:00.000Z",
      message_id: "<t1@demo.example>", in_reply_to: "<original-1@demo.example>",
      text: "好的，收到，届时见。",
    }], ctx);
    expect(report.items[0]?.needs_confirmation).toBe(false);
    expect(report.items[0]?.job_id).toBe(job.id);
  });

  it("keeps low-confidence AI output in confirmation instead of changing status", async () => {
    const s = store();
    const job = (await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "interview",
    } }, ctx)).record;
    const engine: ReasoningEngine = {
      origin: "builtin_llm", name: "fake", model: "fake",
      async complete() {
        return { text: JSON.stringify({
          intent: "rejection", company: "DemoCo", role_title: "产品运营实习生",
          confidence: 0.3, quote: "很遗憾，您未通过。", needs_more_context: false,
        }), executor: "fake", origin: "builtin_llm", model: "fake", tokens_used: 1, duration_ms: 1 };
      },
    };
    const report = await ingestJobEmails(s, [{
      id: "low", from: "DemoCo <hr@demo.example>", subject: "结果", date: "2026-10-19T08:00:00.000Z",
      message_id: "<low@demo.example>", text: "很遗憾，您未通过我司面试。",
    }], ctx, { engine });
    expect(report.items[0]?.needs_confirmation).toBe(true);
    expect((await s.all("job")).find((item) => item.id === job.id)?.status).toBe("interview");
  });
});

describe("v2 regression guards", () => {
  const ctx = { actor: "你", now: "2026-12-06T09:00:00", today: "2026-12-06" };

  it("reuses an active same-cycle job even when an old terminal job exists", async () => {
    const s = store();
    await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "rejected",
      application_cycle: "2026春招", latest_mail_at: "2026-06-01T00:00:00.000Z",
    } }, ctx);
    const active = await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "interview",
      application_cycle: "2026秋招", latest_mail_at: "2026-11-01T00:00:00.000Z",
    } }, ctx);
    const report = await ingestJobEmails(s, [{
      id: "follow-1", from: "DemoCo HR <hr@demo.example>", subject: "二面邀请",
      date: "2026-12-06T08:00:00.000Z", message_id: "<follow-1@demo.example>",
      text: "诚邀您参加 DemoCo 产品运营实习生二面。面试时间：2026-12-08 14:00。",
    }], ctx);
    expect(report.created_jobs_count).toBe(0);
    expect(report.items[0]?.job_id).toBe(active.record.id);
  });

  it("treats a regret-worded cancellation as cancellation rather than rejection", async () => {
    const s = store();
    const job = await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "interview",
      latest_mail_at: "2026-11-01T00:00:00.000Z",
    } }, ctx);
    await saveRecord(s, { type: "event", data: {
      kind: "interview", title: "DemoCo 面试", job_id: job.record.id, at: "2026-12-08T14:00",
    } }, ctx);
    const report = await ingestJobEmails(s, [{
      id: "cancel-1", from: "DemoCo HR <hr@demo.example>", subject: "面试通知",
      date: "2026-12-06T08:00:00.000Z", message_id: "<cancel-1@demo.example>",
      text: "很遗憾地通知您，DemoCo 产品运营实习生原定于 12 月 8 日的面试因故取消。",
    }], ctx);
    expect(report.items[0]?.intent).toBe("cancellation");
    if (report.items[0]?.needs_confirmation) {
      await resolvePendingInboxItem(s, report.items[0].email_key!, { action: "attach_job", job_id: job.record.id }, ctx);
    }
    expect((await s.all("job")).find((item) => item.id === job.record.id)?.status).not.toBe("rejected");
    expect((await s.all("event")).some((event) => event.done === true)).toBe(true);
  });
});

describe("v2 paste + IMAP identity", () => {
  it("deduplicates a pasted copy that carries the same Message-ID", async () => {
    const s = store();
    const ctx = { actor: "你", now: "2026-12-06T09:00:00", today: "2026-12-06" };
    const base = {
      from: "DemoCo HR <hr@demo.example>", subject: "面试邀请", date: "2026-12-06T08:00:00.000Z",
      message_id: "<same-mid@demo.example>", account: "me@qq.com",
      text: "诚邀您参加 DemoCo 产品运营实习生面试。面试时间：2026-12-08 14:00。",
    };
    const first = await ingestJobEmails(s, [{ ...base, id: "imap-1" }], ctx);
    expect(first.items).toHaveLength(1);
    const second = await ingestJobEmails(s, [{ ...base, id: "paste-1" }], ctx);
    expect(second.items).toHaveLength(0);
    expect(second.deduplicated_count).toBe(1);
  });
});


describe("v2 cross-account dedupe and aggregated feed", () => {
  const crossCtx = { actor: "你", now: "2026-12-06T09:00:00", today: "2026-12-06" };
  const seedJob = (s: SqliteCoreStore, extra: Record<string, unknown> = {}) =>
    saveRecord(s, { type: "job", data: { company: "DemoCo", title: "后端开发工程师", status: "applied", ...extra } }, crossCtx);

  it("dedupes the same mail across IMAP and extension accounts by normalized Message-ID", async () => {
    const s = store();
    await seedJob(s);
    const invite = {
      id: "imap-cross-1",
      from: "DemoCo HR <hr@democo.example>",
      subject: "【DemoCo】后端开发工程师 一面面试邀请",
      date: "2026-12-05T09:15:00.000Z",
      text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。",
      html: null,
      message_id: "<CROSS-MSG-1@DemoCo.example>",
      account: "me@qq.com",
    };
    const first = await ingestJobEmails(s, [invite], crossCtx);
    expect(first.items).toHaveLength(1);
    expect(first.updated_count).toBe(1);
    expect(await s.all("event")).toHaveLength(1);

    const second = await ingestJobEmails(s, [{
      ...invite,
      id: "ext-cross-1",
      account: "ext:qq",
      message_id: "cross-msg-1@democo.example",
    }], crossCtx);
    expect(second.items).toHaveLength(0);
    expect(second.updated_count).toBe(0);
    expect(second.deduplicated_count).toBeGreaterThanOrEqual(1);
    expect(await s.all("job")).toHaveLength(1);
    expect(await s.all("event")).toHaveLength(1);
  });

  it("dedupes the same mail across accounts by sender + subject + date minute when Message-ID is missing", async () => {
    const s = store();
    await seedJob(s);
    const base = {
      from: "DemoCo 招聘 <hr@democo.example>",
      subject: "【DemoCo】后端开发工程师 笔试通知",
      date: "2026-12-05T09:15:20.000Z",
      text: "诚邀您参加在线笔试，链接 https://exam.nowcoder.com/x",
      html: null,
    };
    const first = await ingestJobEmails(s, [{
      ...base,
      id: "fp-1",
      message_id: "<fp-1@democo.example>",
      account: "me@qq.com",
    }], crossCtx);
    expect(first.items).toHaveLength(1);
    expect(first.updated_count).toBe(1);
    expect(await s.all("event")).toHaveLength(1);

    const second = await ingestJobEmails(s, [{
      ...base,
      id: "fp-ext-1",
      date: "2026-12-05T09:15:50.000Z",
      message_id: null,
      account: "ext:163",
    }], crossCtx);
    expect(second.items).toHaveLength(0);
    expect(second.updated_count).toBe(0);
    expect(second.deduplicated_count).toBeGreaterThanOrEqual(1);
    expect(await s.all("job")).toHaveLength(1);
    expect(await s.all("event")).toHaveLength(1);
  });

  it("loadAggregatedInboxFeed merges primary + ext:* buckets and keeps the IMAP cursor on the primary account", async () => {
    const s = store();
    await seedJob(s);
    const primary = await ingestJobEmails(s, [{
      id: "primary-1",
      from: "DemoCo HR <hr@democo.example>",
      subject: "【DemoCo】后端开发工程师 一面面试邀请",
      date: "2026-12-05T09:00:00.000Z",
      text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。",
      html: null,
      message_id: "<primary-1@democo.example>",
    }], crossCtx, { account: "me@qq.com", uidValidity: "77", headUid: 2000, backfillDone: false });
    expect(primary.items).toHaveLength(1);

    const ext = await ingestJobEmails(s, [{
      id: "ext-1",
      from: "NewCo HR <hr@newco.example>",
      subject: "投递成功",
      date: "2026-12-05T10:00:00.000Z",
      text: "感谢您投递 NewCo 产品经理岗位，我们已收到您的申请。",
      html: null,
      message_id: "<ext-1@newco.example>",
    }], crossCtx, { account: "ext:gmail", uidValidity: "99", headUid: 5, backfillDone: true });
    expect(ext.items[0]?.needs_confirmation).toBe(true);

    const feed = await loadAggregatedInboxFeed(s, "me@qq.com");
    expect(feed.cursor).toBe("77:2000");
    expect(feed.backfill_done).toBe(false);
    expect(feed.has_more).toBe(true);
    expect(feed.accounts).toEqual(expect.arrayContaining(["me@qq.com", "ext:gmail"]));
    expect(feed.items.map((item) => item.subject)).toEqual(expect.arrayContaining([
      "【DemoCo】后端开发工程师 一面面试邀请",
      "投递成功",
    ]));
    expect(feed.items[0]?.subject).toBe("投递成功");
    expect(feed.pending_confirmations.some((item) => item.email_key === ext.items[0]!.email_key)).toBe(true);

    // A different primary account does not inherit the IMAP cursor, but still sees ext:* items.
    const other = await loadAggregatedInboxFeed(s, "other@qq.com");
    expect(other.cursor).toBeNull();
    expect(other.items.map((item) => item.subject)).toEqual(["投递成功"]);
    // Without any connected primary account the ext:* mail still surfaces.
    const noPrimary = await loadAggregatedInboxFeed(s, null);
    expect(noPrimary.items.map((item) => item.subject)).toEqual(["投递成功"]);
  });

  it("ignoring a terminal_status item clears job.pending_confirmation via a user write and undo restores it", async () => {
    const s = store();
    const job = (await seedJob(s, { status: "interview", latest_mail_at: "2026-12-01T00:00:00.000Z" })).record;
    // Mail gate refused the terminal move and attached pending_confirmation on the job instead.
    const gated = await saveRecord(s, { type: "job", id: job.id, data: { status: "rejected" } }, { ...crossCtx, actor: "邮箱" });
    expect(gated.needs_confirmation).toBe(true);
    expect((await s.get("job", job.id))?.pending_confirmation).toBeTruthy();

    const report = await ingestJobEmails(s, [{
      id: "rej-term-1",
      from: "DemoCo HR <hr@democo.example>",
      subject: "【DemoCo】后端开发工程师 面试结果",
      date: "2026-12-05T09:00:00.000Z",
      message_id: "<rej-term-1@democo.example>",
      text: "很遗憾，您未通过我司「后端开发工程师」岗位的面试筛选，本次暂不推进。",
      html: null,
    }], crossCtx);
    const item = report.items[0]!;
    expect(item).toMatchObject({ needs_confirmation: true, confirmation_kind: "terminal_status" });
    expect(item.candidate_job_ids).toEqual([job.id]);

    const ignored = await resolvePendingInboxItem(s, item.email_key!, { action: "ignore" }, crossCtx);
    expect(ignored.item.ignored).toBe(true);
    expect(ignored.change_ids.length).toBeGreaterThan(0);
    const afterIgnore = await s.get("job", job.id);
    expect(afterIgnore?.status).toBe("interview");
    expect(afterIgnore?.pending_confirmation ?? null).toBeNull();

    await undoInboxItem(s, item.email_key!, crossCtx);
    expect((await s.get("job", job.id))?.pending_confirmation).toBeTruthy();
  });

  it("confirming a terminal_status item advances the job and clears job.pending_confirmation", async () => {
    const s = store();
    const job = (await seedJob(s, { status: "interview", latest_mail_at: "2026-12-01T00:00:00.000Z" })).record;
    await saveRecord(s, { type: "job", id: job.id, data: { status: "rejected" } }, { ...crossCtx, actor: "邮箱" });
    expect((await s.get("job", job.id))?.pending_confirmation).toBeTruthy();

    const report = await ingestJobEmails(s, [{
      id: "rej-term-2",
      from: "DemoCo HR <hr@democo.example>",
      subject: "【DemoCo】后端开发工程师 面试结果",
      date: "2026-12-05T09:00:00.000Z",
      message_id: "<rej-term-2@democo.example>",
      text: "很遗憾，您未通过我司「后端开发工程师」岗位的面试筛选，本次暂不推进。",
      html: null,
    }], crossCtx);
    const item = report.items[0]!;
    expect(item).toMatchObject({ needs_confirmation: true, confirmation_kind: "terminal_status" });
    const resolved = await resolvePendingInboxItem(s, item.email_key!, { action: "attach_job", job_id: job.id }, crossCtx);
    expect(resolved.item.needs_confirmation).toBe(false);
    expect(resolved.item.after_status).toBe("rejected");
    const after = await s.get("job", job.id);
    expect(after?.status).toBe("rejected");
    expect(after?.pending_confirmation ?? null).toBeNull();
  });
});

describe("v2 confirmed attach override", () => {
  it("lets the user confirm an offer against a rejected job and records undoable changes", async () => {
    const s = store();
    const ctx = { actor: "你", now: "2026-12-06T09:00:00", today: "2026-12-06" };
    const job = await saveRecord(s, { type: "job", data: {
      company: "DemoCo", title: "产品运营实习生", status: "rejected",
      latest_mail_at: "2026-11-01T00:00:00.000Z",
    } }, ctx);
    const myCtx = { actor: "你", now: ctx.now, today: ctx.today };
    const report = await ingestJobEmails(s, [{
      id: "offer-1", from: "DemoCo HR <hr@demo.example>", subject: "录用通知",
      date: "2026-12-05T08:00:00.000Z", message_id: "<offer-1@demo.example>",
      text: "恭喜您获得 DemoCo 产品运营实习生 offer，请于 3 天内确认。",
    }], myCtx);
    const item = report.items[0]!;
    expect(item.confirmation_kind).toBe("offer_after_rejection");
    const resolved = await resolvePendingInboxItem(s, item.email_key!, { action: "attach_job", job_id: job.record.id }, myCtx);
    expect(resolved.item.after_status).toBe("offer");
    expect(resolved.change_ids.length).toBeGreaterThan(0);
    expect((await s.all("job")).find((entry) => entry.id === job.record.id)?.status).toBe("offer");
  });
});
