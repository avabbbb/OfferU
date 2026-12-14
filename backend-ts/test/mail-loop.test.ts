// 邮件专项 M-1～M-6：G4.md §4 的 ingest 层回归（规则路径与 fake-engine 路径）。每条在 4708750 上都是红的。
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyEmailDeterministically,
  ingestJobEmails,
  resolvePendingInboxItem,
  saveRecord,
  type MailClient,
  type ReasoningEngine,
} from "@offeru/core";
import { CompanionAutonomyScheduler } from "../src/routes/companion/scheduler";
import { SqliteCoreStore } from "../src/store";

const stores: SqliteCoreStore[] = [];
afterEach(() => { for (const s of stores) s.close(); stores.length = 0; });
const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };
const DATE = "Sat 2026-12-05 9:00 AM (UTC+08:00)";
const store = async () => {
  const s = new SqliteCoreStore(":memory:");
  stores.push(s);
  await saveRecord(s, { type: "profile", data: { timezone: "Asia/Shanghai" } }, ctx);
  return s;
};
const job = (s: SqliteCoreStore, company: string, title: string, status = "interview") =>
  saveRecord(s, { type: "job", data: { company, title, status } }, ctx).then((r) => r.record);
const engine = (text: string): ReasoningEngine => ({
  origin: "builtin_llm", name: "fake", model: "fake",
  async complete() { return { text, executor: "fake", origin: "builtin_llm", model: "fake", tokens_used: 10, duration_ms: 1 }; },
}) as unknown as ReasoningEngine;
const mail = (id: string, from: string, subject: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ id, from, subject, date: DATE, text, html: null, message_id: `<${id}@x>`, ...extra });

const OFFER = mail("c1", "示例游戏 招聘 <hr@demo-game.com>", "【示例游戏】游戏策划 录用通知",
  "恭喜您！我们决定录用您担任游戏策划。请于2026年12月15日前回复确认。\n入职前需完成背景调查，如未通过背调将不予录用。\n本通知为该岗位的全部录用条件说明。");
const QUOTED = "您好，恭喜通过一面，诚邀您参加二面，时间 2026-12-12 14:00。\n\n> 很遗憾，上次的时间段已约满，我们另行安排。\n> 谢谢";
const TECH = "示例科技 招聘 <hr@demo-tech.com>";

describe("M-1 / M-2 intent from the latest text, with positive evidence both ways", () => {
  it("T1 a conditional offer is an offer on both paths and waits as 将把…改为 offer", async () => {
    expect(classifyEmailDeterministically(OFFER, "2026")).toMatchObject({ intent: "offer", role_title: "游戏策划" });
    for (const options of [{ useModel: false }, { engine: engine(JSON.stringify({ intent: "rejection", company: "示例游戏", role_title: "游戏策划", confidence: 0.9, quote: "" })) }]) {
      const s = await store();
      const known = await job(s, "示例游戏", "游戏策划");
      const r = await ingestJobEmails(s, [OFFER], ctx, options);
      expect(r.items[0]).toMatchObject({ intent: "offer", needs_confirmation: true, proposed_status: "offer" });
      expect((await s.get("job", known.id))?.status).toBe("interview");
    }
  });

  it("T2 a quoted 「很遗憾」 does not override a new invite (text, HTML blockquote, broken-JSON fallback)", async () => {
    const html = "<p>您好，恭喜通过一面，诚邀您参加二面，时间 2026-12-12 14:00。</p><blockquote>很遗憾，上次的时间段已约满。</blockquote>";
    const cases = [
      { email: mail("q1", TECH, "Re: 【示例科技】后端开发工程师 二面邀请", QUOTED), options: { useModel: false } },
      { email: mail("q2", TECH, "Re: 【示例科技】后端开发工程师 二面邀请", "", { html }), options: { useModel: false } },
      { email: mail("q3", TECH, "Re: 【示例科技】后端开发工程师 二面邀请", QUOTED), options: { engine: engine("not json") } },
    ];
    for (const { email, options } of cases) {
      const s = await store();
      const backend = await job(s, "示例科技", "后端开发工程师", "applied");
      const r = await ingestJobEmails(s, [email], ctx, options);
      expect(r.items[0]).toMatchObject({ intent: "interview_invite", event_at: "2026-12-12T14:00", job_id: backend.id, after_status: "interview", decided_by: "rules" });
    }
  });

  it("T12 the rule path reads time and link from the .ics", async () => {
    const s = await store();
    await job(s, "示例科技", "后端开发工程师", "applied");
    const ics = "BEGIN:VCALENDAR\nMETHOD:REQUEST\nBEGIN:VEVENT\nSUMMARY:示例科技 一面\nDTSTART;TZID=Asia/Shanghai:20261209T100000\nURL:https://meeting.tencent.com/dm/abc\nEND:VEVENT\nEND:VCALENDAR";
    const r = await ingestJobEmails(s, [mail("ics", TECH, "【示例科技】后端开发工程师 面试邀请", "您好，诚邀您参加面试，详见日历邀请。", { calendar_ics: ics })], ctx, { useModel: false });
    expect(r.items[0]).toMatchObject({ event_at: "2026-12-09T10:00", event_url: "https://meeting.tencent.com/dm/abc" });
  });
});

describe("M-3 role from the subject structure; 科技 ≠ 网络", () => {
  it("T3 「【示例网络】数据分析师 笔试通知」 is 数据分析师, never 「在线」, and waits as a new job", async () => {
    const t1 = mail("t1", "示例网络 <hr@demo-net.com>", "【示例网络】数据分析师 笔试通知", "您好，诚邀您参加示例网络数据分析师岗位在线笔试，时间 2026-12-10 19:00。");
    expect(classifyEmailDeterministically(t1, "2026").role_title).toBe("数据分析师");
    const s = await store();
    const r = await ingestJobEmails(s, [t1], ctx, { useModel: false });
    expect(r.items[0]).toMatchObject({ role_title: "数据分析师", needs_confirmation: true, confirmation_kind: "new_job" });
    expect(await s.all("job")).toHaveLength(0);
    await expect(resolvePendingInboxItem(s, r.items[0]!.email_key!, { action: "create_job", company: "示例网络", role_title: "的全部" }, ctx)).rejects.toMatchObject({ code: "invalid" });
  });

  it("T4 / T5 two jobs at one company: the subject picks the backend job; 示例网络 is not 示例科技", async () => {
    const s = await store();
    const backend = await job(s, "示例科技", "后端开发工程师", "applied");
    await job(s, "示例科技", "前端开发工程师", "applied");
    const r = await ingestJobEmails(s, [
      mail("r1", TECH, "【示例科技】后端开发工程师 面试邀请", "您好，诚邀您参加一面，时间 2026-12-09 10:00。"),
      mail("n1", "示例网络 <hr@demo-net.com>", "【示例网络】数据分析师 笔试通知", "诚邀您参加在线笔试，时间 2026-12-10 19:00。"),
    ], ctx, { useModel: false });
    expect(r.items.find((i) => i.email_id === "r1")).toMatchObject({ job_id: backend.id, after_status: "interview", needs_confirmation: false });
    expect(r.items.find((i) => i.email_id === "n1")).toMatchObject({ confirmation_kind: "new_job", candidate_job_ids: [] });
  });
});

describe("M-5 time zones", () => {
  it("T10 bracketed offsets keep the time (rules and model)", async () => {
    const expected = "2026-12-09T10:00"; // profile timezone is Asia/Shanghai
    for (const [i, zone] of ["(UTC+8)", "北京时间(UTC+08:00)", "GMT+8"].entries()) {
      const s = await store();
      await job(s, "示例科技", "后端开发工程师", "applied");
      const text = `诚邀您参加一面，时间 2026-12-09 10:00 ${zone}。`;
      const model = engine(JSON.stringify({ intent: "interview_invite", company: "示例科技", role_title: "后端开发工程师", event_at: "2026-12-09T10:00", event_timezone: zone, confidence: 0.95, quote: "" }));
      const rules = await ingestJobEmails(s, [mail(`z${i}`, TECH, "【示例科技】后端开发工程师 面试邀请", text)], ctx, { useModel: false });
      const ai = await ingestJobEmails(s, [mail(`y${i}`, TECH, "【示例科技】后端开发工程师 面试确认", text)], ctx, { engine: model });
      expect([rules.items[0]?.event_at, ai.items[0]?.event_at]).toEqual([expected, expected]);
    }
  });

  it("T11 「3:00 PM CST」 in an English mail keeps the written time and waits instead of becoming UTC+8", async () => {
    const s = await store();
    await job(s, "Stripe", "SWE Intern", "applied");
    const r = await ingestJobEmails(s, [mail("cst", "Stripe Recruiting <recruiting@stripe.com>", "Interview Invitation - SWE Intern", "We invite you to a technical interview on Dec 9, 2026 at 3:00 PM CST.")], ctx, { useModel: false });
    expect(r.items[0]).toMatchObject({ needs_confirmation: true, event_at: "2026-12-09T15:00", event_timezone: "CST" });
    expect(await s.all("event")).toHaveLength(0);
  });
});

describe("M-6 honest metering", () => {
  it("T15 a broken model reply is decided by rules and reported as deterministic_fallback; a good one as ai_two_stage", async () => {
    const s = await store();
    await job(s, "示例科技", "后端开发工程师", "applied");
    const bad = await ingestJobEmails(s, [mail("b1", TECH, "【示例科技】后端开发工程师 面试邀请", "诚邀您参加一面，时间 2026-12-09 10:00。")], ctx, { engine: engine("not json") });
    expect(bad).toMatchObject({ triage_mode: "deterministic_fallback", items: [{ decided_by: "rules" }] });
    const good = await ingestJobEmails(s, [mail("g1", TECH, "【示例科技】后端开发工程师 二面邀请", "诚邀您参加二面，时间 2026-12-11 10:00。")], ctx, {
      engine: engine(JSON.stringify({ intent: "interview_invite", company: "示例科技", role_title: "后端开发工程师", event_at: "2026-12-11T10:00", confidence: 0.95, quote: "" })),
    });
    expect(good).toMatchObject({ triage_mode: "ai_two_stage", items: [{ decided_by: "model" }] });
  });

  it("T14 scheduler mail_scan reports the scan's real tokens", async () => {
    const s = await store();
    const summary = { id: "10", from: TECH, subject: "【示例科技】后端开发工程师 面试邀请", date: DATE, preview: "诚邀您参加一面", seen: false, message_id: "<10@x>", has_attachments: false, attachment_names: [] };
    const client = {
      address: "me@x.com",
      list: async () => ({ messages: [summary], cursor: "1:10", next_before_uid: null, next_after_uid: null, has_more: false }),
      read: async () => ({ ...summary, to: [], cc: [], text: "诚邀您参加一面，时间 2026-12-09 10:00。", html: null, attachments: [], in_reply_to: null, references: [], attachment_meta: [], calendar_ics: null }),
    } as unknown as MailClient;
    const scheduler = new CompanionAutonomyScheduler({ store: s, taskStore: {} as never, getPolicy: async () => ({}) as never, resolveEngine: () => null, mail: () => client });
    const out = await (scheduler as unknown as { executeTaskBody: (...a: unknown[]) => Promise<{ tokens_used: number }> })
      .executeTaskBody({ kind: "mail_scan", payload: {} }, engine("not json"), {}, { day: "2026-12-05", runs: 0, tokens: 0 }, ctx, false);
    expect(out.tokens_used).toBeGreaterThan(0);
  });
});
