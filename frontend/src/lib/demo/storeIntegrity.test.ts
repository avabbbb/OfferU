// 浏览器存储完整性反例（feat/storage-integrity）：每条先在旧代码上失败，再修。
// IndexedDB 用内存假实现替代，并计数 setItem（= 写盘次数）；setItem 可被设成失败（配额满、隐私模式被拒）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ writes: 0, fail: false, items: new Map<string, string>() }));
vi.mock("localforage", () => {
  const instance = () => ({
    getItem: async (key: string) => (disk.items.has(key) ? JSON.parse(disk.items.get(key)!) : null),
    setItem: async (key: string, value: unknown) => {
      disk.writes += 1;
      if (disk.fail) throw new DOMException("模拟写盘失败", "QuotaExceededError");
      disk.items.set(key, JSON.stringify(value));
      return value;
    },
  });
  return { default: { createInstance: instance } };
});

import { ingestJobEmails, resolvePendingInboxItem, saveRecord, undoChange, withHotCache } from "@offeru/core";
import { BrowserDemoStore } from "./store";
import type { DemoState } from "./seed";

const empty = (): DemoState => ({ version: 1, records: [], changes: [], nextRecordId: 1, nextChangeId: 1 } as unknown as DemoState);
const ctx = { actor: "你", now: "2026-12-05T12:00:00", today: "2026-12-05" };

beforeEach(() => { disk.writes = 0; disk.fail = false; disk.items.clear(); });

describe("演示版 / 网页版：只读不写盘", () => {
  it("连续读 20 次不产生写盘", async () => {
    const { demoTool } = await import("./tools");
    await demoTool("overview"); // 第一次打开：空库写入种子数据（这一次写盘是应该的）
    disk.writes = 0;
    for (let i = 0; i < 20; i += 1) await demoTool(i % 2 ? "list" : "overview", i % 2 ? { type: "job" } : {});
    expect(disk.writes).toBe(0);
  });

  it("写入仍然落盘（回归）", async () => {
    const { demoTool } = await import("./tools");
    await demoTool("overview");
    disk.writes = 0;
    await demoTool("save", { type: "job", data: { company: "示例公司", title: "岗位" } });
    expect(disk.writes).toBeGreaterThanOrEqual(1);
  });
});

describe("写盘失败时不能报成功", () => {
  it("IndexedDB 写失败：保存报错，内存里也没有这条（不会刷新后才消失）", async () => {
    const raw = new BrowserDemoStore(empty, "fail-db");
    await raw.ready();
    const store = withHotCache(raw);
    disk.fail = true;
    await expect(saveRecord(store, { type: "job", data: { company: "示例公司", title: "岗位" } }, ctx)).rejects.toThrow();
    expect(await store.all("job")).toEqual([]);
    disk.fail = false;
    // 重试成功，并且真的落盘：模拟刷新（新实例从「磁盘」读）后还在
    await saveRecord(store, { type: "job", data: { company: "示例公司", title: "岗位" } }, ctx);
    const reloaded = new BrowserDemoStore(empty, "fail-db");
    await reloaded.ready();
    expect((await reloaded.all("job")).map((job) => job.company)).toEqual(["示例公司"]);
  });
});

describe("读到的记录是快照", () => {
  it("事务回滚后，事务里对读到的记录做的改动不残留", async () => {
    const store = new BrowserDemoStore(empty, "alias-db");
    await store.ready();
    const job = (await saveRecord(store, { type: "job", data: { company: "示例", title: "后端", tags: ["a"] } }, ctx)).record;
    await store.transaction(async () => {
      const read = await store.get("job", job.id);
      try { (read!.tags as string[]).push("脏数据"); } catch { /* 冻结的快照拒绝就地修改，同样算通过 */ }
      throw new Error("中途失败");
    }).catch(() => undefined);
    expect((await store.get("job", job.id))!.tags).toEqual(["a"]);
  });

  it("网页版忽略一封待确认邮件：改动记录的 before 是忽略前的样子，撤销后邮件回到待确认", async () => {
    const raw = new BrowserDemoStore(empty, "inbox-db");
    await raw.ready();
    const store = withHotCache(raw);
    const r = await ingestJobEmails(store, [{
      id: "p1", from: "noreply <noreply@mail.com>", subject: "面试邀请", date: "Sat 2026-12-05 9:00 AM (UTC+08:00)",
      text: "诚邀您于 2026-12-08 14:30 参加一面视频面试。", html: null, message_id: "<p1@democo.com>",
    } as never], ctx, { account: "me@x.com" });
    const key = r.items[0]!.email_key!;
    await resolvePendingInboxItem(store, key, { action: "ignore" }, ctx);
    const last = (await store.changes(1))[0]!;
    const before = (last.before as any).inbox_sync_state.accounts["me@x.com"];
    expect(before.processed_keys[key].disposition).toBe("pending");
    expect(before.pending_confirmations.find((p: any) => p.email_key === key)?.ignored).not.toBe(true);
    await undoChange(store, { change_id: last.id }, ctx);
    const doc = (await store.all("doc")).find((d) => d.title === "__offeru_inbox_sync_state__")!;
    const state = (doc.inbox_sync_state as any).accounts["me@x.com"];
    expect(state.processed_keys[key].disposition).toBe("pending");
    expect(state.pending_confirmations.find((p: any) => p.email_key === key)?.ignored).not.toBe(true);
  });
});
