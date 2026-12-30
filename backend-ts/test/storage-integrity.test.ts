// 存储完整性反例（feat/storage-integrity）：每条先在旧代码上失败，再修。
// 只用合成数据与临时目录。
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ingestJobEmails, MAIL_ACTOR, saveRecord, undoChange, withHotCache, type CoreStore } from "@offeru/core";
import { createApp, type AppDeps } from "../src/app";
import { SqliteCoreStore } from "../src/store";

const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };
const opened: SqliteCoreStore[] = [];
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of opened.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const mem = () => { const s = new SqliteCoreStore(":memory:"); opened.push(s); return s; };

const anonymousInvite = (id: string) => ({
  id, from: "noreply <noreply@mail.com>", subject: "面试邀请",
  date: "Sat 2026-12-05 9:00 AM (UTC+08:00)", text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。", html: null,
  message_id: `<${id}@democo.com>`,
});
const SYNC_TITLE = "__offeru_inbox_sync_state__";
async function mailState(store: CoreStore) {
  const doc = (await store.all("doc")).find((d) => d.title === SYNC_TITLE);
  return (doc?.inbox_sync_state as any).accounts["me@x.com"] ?? Object.values((doc?.inbox_sync_state as any).accounts)[0];
}

describe("读到的记录是快照，不是缓存里的共享对象", () => {
  it("忽略一封待确认邮件：改动记录的 before 是忽略前的样子，撤销后邮件回到待确认", async () => {
    const raw = mem();
    const mail = { status: async () => ({ connected: true, account: { address: "me@x.com" } }), client: () => null } as unknown as AppDeps["mail"];
    const app = createApp({ store: raw, runtime: "node", storage: "sqlite", mail } satisfies AppDeps);
    const r = await ingestJobEmails(raw, [anonymousInvite("p1")], ctx, { account: "me@x.com" });
    const key = r.items[0]!.email_key!;
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    // 先读一次（Home / 待确认面板就是这样），让读缓存装上这份文档
    expect((await app.request("/api/tools/overview", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } })).status).toBe(200);
    expect((await post("/api/agent/inbox/confirm", { email_key: key, action: "ignore" })).status).toBe(200);

    const last = (await raw.changes(1))[0]!;
    const before = (last.before as any).inbox_sync_state.accounts["me@x.com"];
    // 忽略之前：这封邮件还在待确认，processed_keys 记的是 pending
    expect(before.processed_keys?.[key]?.disposition).toBe("pending");
    expect(before.pending_confirmations.find((p: any) => p.email_key === key)?.ignored).not.toBe(true);

    expect((await post("/api/tools/undo", { change_id: last.id })).status).toBe(200);
    const state = await mailState(raw);
    expect(state.processed_keys?.[key]?.disposition).toBe("pending");
    expect(state.pending_confirmations.find((p: any) => p.email_key === key)?.ignored).not.toBe(true);
  });

  it("事务回滚后，事务里对读到的记录做的改动不残留", async () => {
    const store = withHotCache(mem());
    const job = (await saveRecord(store, { type: "job", data: { company: "示例", title: "后端", tags: ["a"] } }, ctx)).record;
    await store.get("job", job.id); // 装缓存
    await expect(store.transaction(async () => {
      const read = await store.get("job", job.id);
      (read!.tags as string[]).push("脏数据");
      throw new Error("中途失败");
    })).rejects.toThrow("中途失败");
    expect((await store.get("job", job.id))!.tags).toEqual(["a"]);
  });
});

/** 同一个库文件、两个连接（模拟桌面伴侣 + `offeru tool` 两个进程）。用不同路径字符串打开，进程内的写计数不共享。 */
function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), "offeru-integrity-"));
  dirs.push(dir);
  const link = join(dir, "link");
  symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
  const a = new SqliteCoreStore(join(dir, "offeru.db"));
  const b = new SqliteCoreStore(join(link, "offeru.db"));
  opened.push(a, b);
  return { a, b };
}

describe("另一个进程刚写完（5ms 内）时，本进程的读写仍以数据库为准", () => {
  it("新建记录不撞上另一个进程刚用掉的 id", async () => {
    const { a, b } = twoConnections();
    await saveRecord(a, { type: "job", data: { company: "甲", title: "一" } }, ctx);
    let t = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => t);
    await a.version(); // A 刚做过一次探测
    await saveRecord(b, { type: "job", data: { company: "乙", title: "二" } }, ctx); // B（另一个进程）新建
    t += 1; // 1ms 后 A 也新建
    const created = await saveRecord(a, { type: "job", data: { company: "丙", title: "三" } }, ctx);
    expect(created.record.company).toBe("丙");
    expect((await a.all("job")).map((j) => j.company).sort()).toEqual(["丙", "乙", "甲"].sort());
  });

  it("今日邮箱改动数包含另一个进程刚写的那条", async () => {
    const { a, b } = twoConnections();
    let t = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => t);
    expect((await a.changeStats(MAIL_ACTOR, ctx.today)).count).toBe(0);
    await saveRecord(b, { type: "job", data: { company: "乙", title: "二" } }, { ...ctx, actor: MAIL_ACTOR });
    t += 1;
    expect((await a.changeStats(MAIL_ACTOR, ctx.today)).count).toBe(1);
  });

  it("读缓存不在另一个进程写完后继续给旧值", async () => {
    const { a, b } = twoConnections();
    const hot = withHotCache(a);
    const job = (await saveRecord(hot, { type: "job", data: { company: "甲", title: "一", status: "saved" } }, ctx)).record;
    let t = 3_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => t);
    expect((await hot.get("job", job.id))!.status).toBe("saved");
    await saveRecord(b, { type: "job", id: job.id, data: { status: "applied" } }, ctx);
    t += 1;
    expect((await hot.get("job", job.id))!.status).toBe("applied");
  });
});

describe("撤销仍可用（回归）", () => {
  it("undo 一条新建后记录消失", async () => {
    const store = withHotCache(mem());
    const saved = await saveRecord(store, { type: "job", data: { company: "甲", title: "一" } }, ctx);
    await undoChange(store, { change_id: saved.change_id }, ctx);
    expect(await store.get("job", saved.record.id)).toBeNull();
  });
});

describe("Agent 工具参数：拼错的筛选值要报错，不能静默返回 0 条", () => {
  const agentCtx = { actor: "Agent", now: "2026-12-05T12:00:00", today: "2026-12-05" };
  async function seeded() {
    const store = mem();
    const deps = { store, ctx: agentCtx };
    const { callCoreTool } = await import("@offeru/core");
    await callCoreTool("save", { type: "job", data: { company: "甲", title: "后端", status: "interview" } }, { store, ctx });
    await callCoreTool("save", { type: "event", data: { kind: "interview", title: "甲 一面" } }, deps);
    return { call: (tool: string, args: unknown) => callCoreTool(tool, args, deps) };
  }

  it("list 岗位状态拼错（interveiw）→ 报错并列出可选值", async () => {
    const { call } = await seeded();
    await expect(call("list", { type: "job", status: "interveiw" })).rejects.toThrow(/status 只能是/);
  });

  it("list 事项类型拼错（interveiw）→ 报错并列出可选值", async () => {
    const { call } = await seeded();
    await expect(call("list", { type: "event", kind: "interveiw" })).rejects.toThrow(/kind 只能是/);
  });

  it("正确的筛选值照常工作（回归）", async () => {
    const { call } = await seeded();
    expect(((await call("list", { type: "job", status: "interview" })) as { total: number }).total).toBe(1);
    expect(((await call("list", { type: "event", kind: "interview" })) as { total: number }).total).toBe(1);
    expect(((await call("list", { type: "job", status: "offer" })) as { total: number }).total).toBe(0);
  });
});
