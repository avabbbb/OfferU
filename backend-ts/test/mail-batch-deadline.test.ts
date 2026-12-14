// 轨道 A 接 B 的接口（跟进 #249–#253）：一封邮件的写入是一个批次、收件箱撤销只撤一次、公司名用 companyKey；
// add_job / 插件存岗的截止与岗位原子写入；Agent 撤销一个批次时回执也是一个批次。
import { afterEach, describe, expect, it } from "vitest";
import { ingestJobEmails, saveRecord, undoChange, undoInboxItem, type ReasoningEngine } from "@offeru/core";
import { callTool } from "../src/tools";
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
const engine = (out: Record<string, unknown>): ReasoningEngine => ({
  origin: "builtin_llm", name: "fake", model: "fake",
  async complete() { return { text: JSON.stringify(out), executor: "fake", origin: "builtin_llm", model: "fake", tokens_used: 10, duration_ms: 1 }; },
}) as unknown as ReasoningEngine;
const INVITE = { id: "i1", from: "示例科技 招聘 <hr@demo-tech.com>", subject: "【示例科技】后端开发工程师 二面邀请", date: DATE,
  text: "您好，恭喜通过一面，诚邀您参加二面，时间 2026-12-12 14:00。", html: null, message_id: "<i1@x>" };

describe("one email = one batch", () => {
  it("every write of an applied email shares one mail batch; undoing any row rolls the email back, and the inbox undo still works", async () => {
    const s = await store();
    const known = (await saveRecord(s, { type: "job", data: { company: "示例科技", title: "后端开发工程师", status: "applied" } }, ctx)).record;
    const r = await ingestJobEmails(s, [INVITE], ctx, { useModel: false });
    expect(r.items[0]).toMatchObject({ job_id: known.id, needs_confirmation: false, after_status: "interview" });
    const rows = await Promise.all(r.items[0].change_ids.map((id) => s.getChange(id)));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(new Set(rows.map((row) => row?.op)).size).toBe(1);
    expect(rows[0]?.op).toMatch(/^mail:/);
    // 从「最近改动」撤其中一条（事项）= 整封邮件带来的改动一起撤。
    const undone = await undoChange(s, { change_id: Math.max(...r.items[0].change_ids) }, ctx);
    expect(undone.undone_ids.sort()).toEqual([...r.items[0].change_ids].sort());
    expect((await s.get("job", known.id))?.status).toBe("applied");
    expect(await s.all("event", known.id)).toHaveLength(0);

    const s2 = await store();
    const job2 = (await saveRecord(s2, { type: "job", data: { company: "示例科技", title: "后端开发工程师", status: "applied" } }, ctx)).record;
    const r2 = await ingestJobEmails(s2, [INVITE], ctx, { useModel: false });
    const out = await undoInboxItem(s2, r2.items[0].email_key!, ctx);
    expect(out.item.undone).toBe(true);
    expect((await s2.get("job", job2.id))?.status).toBe("applied");
    expect(await s2.all("event", job2.id)).toHaveLength(0);
  });

  it("matches a registered full company name to the job by companyKey (北京字节跳动科技有限公司 = 字节跳动)", async () => {
    const s = await store();
    const known = (await saveRecord(s, { type: "job", data: { company: "字节跳动", title: "后端开发工程师", status: "applied" } }, ctx)).record;
    const email = { ...INVITE, id: "b1", message_id: "<b1@x>", from: "北京字节跳动科技有限公司 <hr@bytedance.com>", subject: "北京字节跳动科技有限公司 后端开发工程师 二面邀请" };
    const r = await ingestJobEmails(s, [email], ctx, { engine: engine({
      intent: "interview_invite", company: "北京字节跳动科技有限公司", role_title: "后端开发工程师", confidence: 0.9,
      quote: "诚邀您参加二面，时间 2026-12-12 14:00", event_at: "2026-12-12T14:00:00+08:00",
    }) });
    expect(r.items[0]).toMatchObject({ job_id: known.id, needs_confirmation: false });
  });
});

describe("job + deadline written atomically", () => {
  it("add_job writes the job and its deadline event in one batch", async () => {
    const s = await store();
    const out = await callTool("add_job", { text: "字节跳动 · 产品实习生（AI方向）\n负责需求分析\n截止 2026.11.30" }, { store: s }, "OfferU Agent") as { record: { id: number }; change_ids: number[] };
    expect(out.change_ids).toHaveLength(2);
    const rows = await Promise.all(out.change_ids.map((id) => s.getChange(id)));
    expect(rows.map((row) => row?.type).sort()).toEqual(["event", "job"]);
    expect(rows[0]?.op).toBeTruthy();
    expect(rows[1]?.op).toBe(rows[0]?.op);
  });
});

describe("Agent undo of a batch leaves one receipt batch", () => {
  it("receipts cover every undone row, share one batch, and undoing a receipt restores the batch", async () => {
    const s = await store();
    const agent = { ...ctx, actor: "OfferU Agent", op: "tool:run1:call1" };
    const job = (await saveRecord(s, { type: "job", data: { company: "示例", title: "产品", status: "saved" } }, agent)).record;
    await saveRecord(s, { type: "event", data: { title: "截止", kind: "deadline", at: "2026-12-20", job_id: job.id } }, agent);
    const first = (await s.changes(10)).find((row) => row.type === "job")!;
    const undo = await callTool("undo", { change_id: first.id }, { store: s }, "OfferU Agent") as { change_id: number; undone_ids: number[] };
    expect(undo.undone_ids).toHaveLength(2);
    expect(await s.all("job")).toHaveLength(0);
    const receipts = (await s.changes(10)).filter((row) => row.summary.startsWith("撤销："));
    expect(receipts).toHaveLength(2);
    expect(new Set(receipts.map((row) => row.op)).size).toBe(1);
    expect(receipts.map((row) => row.id)).toContain(undo.change_id);
    await undoChange(s, { change_id: undo.change_id }, ctx);
    expect(await s.all("job")).toHaveLength(1);
    expect(await s.all("event")).toHaveLength(1);
  });
});
