// Baseline acceptance round 3 (2026-12-10): pasted-mail archiving must not add rows for a job
// it can match, must keep same-company roles apart, and must undo cleanly. Company names with a
// （…） suffix are part of every case because round 2 suspected them (they turned out fine).
import { afterEach, describe, expect, it } from "vitest";
import { ingestJobEmails, saveRecord, undoInboxItem } from "@offeru/core";
import { SqliteCoreStore } from "../src/store";

const stores: SqliteCoreStore[] = [];
afterEach(() => { for (const s of stores) s.close(); stores.length = 0; });
const store = () => { const s = new SqliteCoreStore(":memory:"); stores.push(s); return s; };
const ctx = { actor: "你", now: "2026-12-09T18:05:00", today: "2026-12-09" };

const mail = (id: string, role: string, when = "2026年12月16日 15:00") => ({
  id,
  from: "示例科技招聘 <hr@example.com>",
  subject: `【示例科技（虚构）】${role} 一面视频面试邀请`,
  date: "2026-12-09T18:05:00",
  text: `你好：\n应聘岗位：${role}\n感谢投递示例科技（虚构）。邀请你参加一面视频面试，时间：${when}，腾讯会议：https://meeting.tencent.com/dm/${id} 。`,
  html: null,
  message_id: `<${id}@example.com>`,
});
const job = async (s: SqliteCoreStore, title: string, company = "示例科技（虚构）") =>
  (await saveRecord(s, { type: "job", data: { company, title, status: "saved" } }, ctx)).record;

describe("accept r3: archive into existing jobs", () => {
  it("a company with a （…） suffix matches its job instead of creating a second one", async () => {
    const s = store();
    const j = await job(s, "Agent 策略运营（虚构）");
    const r = await ingestJobEmails(s, [mail("p1", "Agent 策略运营")], ctx, { useModel: false });
    expect(r.items[0]?.job_id).toBe(j.id);
    const jobs = await s.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("interview");
  });

  it("re-pasting the same mail, or a second mail for the same role, adds no rows", async () => {
    const s = store();
    await job(s, "Agent 策略运营（虚构）");
    await ingestJobEmails(s, [mail("p2", "Agent 策略运营")], ctx, { useModel: false });
    const again = await ingestJobEmails(s, [mail("p2", "Agent 策略运营")], ctx, { useModel: false });
    expect(again.deduplicated_count).toBe(1);
    await ingestJobEmails(s, [mail("p3", "Agent 策略运营", "2026年12月18日 10:00")], ctx, { useModel: false });
    expect(await s.all("job")).toHaveLength(1);
  });

  it("same company, different roles: each mail goes to its own job", async () => {
    const s = store();
    const ops = await job(s, "Agent 策略运营");
    const pm = await job(s, "AI 产品经理");
    const a = await ingestJobEmails(s, [mail("p4", "AI 产品经理")], ctx, { useModel: false });
    const b = await ingestJobEmails(s, [mail("p5", "Agent 策略运营")], ctx, { useModel: false });
    expect(a.items[0]?.job_id).toBe(pm.id);
    expect(b.items[0]?.job_id).toBe(ops.id);
    expect(await s.all("job")).toHaveLength(2);
  });

  it("same company, two jobs, mail names no role: asks instead of guessing", async () => {
    const s = store();
    await job(s, "Agent 策略运营");
    await job(s, "AI 产品经理");
    const r = await ingestJobEmails(s, [{ ...mail("p7", "x"), subject: "【示例科技（虚构）】一面视频面试邀请", text: "你好，邀请你参加一面视频面试，时间：2026年12月16日 15:00。" }], ctx, { useModel: false });
    expect(r.items[0]?.job_id ?? null).toBeNull();
    expect(r.items[0]?.needs_confirmation).toBe(true);
    expect(r.items[0]?.confirmation_kind).toBe("multi_job_ambiguous");
    expect(await s.all("job")).toHaveLength(2);
  });

  it("undo puts the matched job back and removes the interview event, without deleting the job", async () => {
    const s = store();
    const j = await job(s, "Agent 策略运营（虚构）");
    const r = await ingestJobEmails(s, [mail("p6", "Agent 策略运营")], ctx, { useModel: false });
    const item = r.items[0]!;
    expect(item.job_id).toBe(j.id);
    expect(await s.all("event")).toHaveLength(1);
    await undoInboxItem(s, item.email_key!, ctx);
    const jobs = await s.all("job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("saved");
    expect(await s.all("event")).toHaveLength(0);
  });
});
