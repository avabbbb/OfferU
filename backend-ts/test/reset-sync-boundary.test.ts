// W4-2：全清 / 备份恢复之后，同步不能把「本地没有了」当成删除推到云端和其他设备；
// 全清后新记录的 id 不复用旧 id（旧对话 conv_job_<id> 不会挂到新岗位上）；sync-state.json 原子写、截断可恢复。
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBackup, freshLocalReset, restoreBackup, saveRecord } from "@offeru/core";
import { MemoryCoreStore, MemoryS3, MemoryStateStore, S3BlobStore, SyncEngine } from "@offeru/sync";
import { nodeBackupFiles } from "../src/routes/companion/backups";
import { SqliteCoreStore } from "../src/store";
import { CompanionSync } from "../src/sync";

const PASS = "a long sync passphrase";
const stores: SqliteCoreStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const bucket = (s3: MemoryS3) => ({ endpoint: "https://s3.mock.local", bucket: s3.bucket, region: "auto", accessKeyId: s3.accessKeyId, secretAccessKey: "the-secret-key", prefix: "offeru" });
let tick = Date.parse("2026-12-14T01:00:00Z");
const ctx = () => ({ actor: "你", now: new Date((tick += 1000)).toISOString(), today: "2026-12-14" });

/** A：SQLite + CompanionSync；B：内存库 + SyncEngine，共用一个桶。 */
async function devices() {
  const s3 = new MemoryS3();
  const dir = mkdtempSync(join(tmpdir(), "offeru-reset-sync-"));
  const store = new SqliteCoreStore(join(dir, "offeru.db"));
  stores.push(store);
  const sync = new CompanionSync(store, dir, { fetch: s3.fetch, kdfIterations: 1000 });
  await sync.configure({ ...bucket(s3), passphrase: PASS });
  const b = new MemoryCoreStore();
  const engine = new SyncEngine({ store: b, blobs: new S3BlobStore(bucket(s3), s3.fetch), state: new MemoryStateStore(), passphrase: PASS, kdfIterations: 1000 });
  const a = { dir, store, sync, files: nodeBackupFiles(join(dir, "offeru.db")) };
  const both = async () => { await a.sync.syncNow(); await engine.sync(); };
  return { a, b, both };
}
const job = (company: string) => ({ type: "job" as const, data: { company, title: "产品" } });
const jobs = async (store: { all: (type: "job") => Promise<Array<Record<string, unknown>>> }) => (await store.all("job")).map((row) => String(row.company)).sort();

describe("全清 / 恢复与同步的边界", () => {
  it("A 全清后再同步，不会把 3 条记录在云端和 B 上删掉；全清的返回如实", async () => {
    const { a, b, both } = await devices();
    for (const company of ["小米", "百度", "字节"]) await saveRecord(a.store, job(company), ctx());
    await both();
    expect(await jobs(b)).toEqual(["字节", "小米", "百度"].sort());
    const result = await freshLocalReset(a.store, a.files, ctx());
    expect(result).toMatchObject({ file_cleanup_complete: false, sync_baseline_reset: true });
    expect(await jobs(a.store)).toEqual([]);
    await both();
    // 旧代码：B 剩 0 条（A 把 3 条当成本地删除推了出去）。
    expect(await jobs(b)).toHaveLength(3);
  });
  it("全清后新建的记录不复用旧 id，也不会被当成旧记录的修改", async () => {
    const { a, b, both } = await devices();
    const first = (await saveRecord(a.store, job("小米"), ctx())).record;
    await saveRecord(a.store, { type: "memory", data: { kind: "skill", title: "会 SQL" } }, ctx());
    await both();
    await freshLocalReset(a.store, a.files, ctx());
    const fresh = (await saveRecord(a.store, job("美团"), ctx())).record;
    // 旧代码：fresh.id === 1，与旧 #1 相同；同步后美团覆盖了 B 上的小米（同一个 uid）。
    expect(fresh.id).toBeGreaterThan(2);
    expect(fresh.id).not.toBe(first.id);
    await both();
    expect(await jobs(b)).toEqual(["小米", "美团"].sort());
  });
  it("恢复旧备份后同步，备份之后新建的记录不会在其他设备上被删除", async () => {
    const { a, b, both } = await devices();
    await saveRecord(a.store, job("小米"), ctx());
    const backup = await createBackup(a.store, a.files, "user", ctx().now);
    await saveRecord(a.store, job("百度"), ctx());
    await both();
    expect(await jobs(b)).toHaveLength(2);
    await restoreBackup(a.store, a.files, backup.backup_id, ctx());
    await both();
    // 旧代码：B 上的「百度」被删除。
    expect(await jobs(b)).toEqual(["小米", "百度"].sort());
  });
  it("sync-state.json 截断后仍可同步（原子写、坏文件移走）；sync.json 损坏给出可读的配置错误", async () => {
    const { a } = await devices();
    await saveRecord(a.store, job("小米"), ctx());
    await a.sync.syncNow();
    writeFileSync(join(a.dir, "sync-state.json"), '{"v":1,"device":"abc","uids":{"1":');
    // 旧代码：SyntaxError，同步永久不可用。
    expect((await a.sync.status()).configured).toBe(true);
    expect((await a.sync.syncNow()).status.pending).toBe(0);
    expect(await jobs(a.store)).toEqual(["小米"]);
    expect(readdirSync(a.dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(a.dir).some((name) => name.startsWith("sync-state.json.corrupt-"))).toBe(true);
    writeFileSync(join(a.dir, "sync.json"), '{"bucket":');
    await expect(a.sync.status()).rejects.toMatchObject({ name: "SyncError", code: "config" });
    expect(existsSync(join(a.dir, "sync.json"))).toBe(true);
  });
});
