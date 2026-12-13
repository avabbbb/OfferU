// 存储完整性基准：合成 5 万条改动历史，测「首次写入 / 邮箱统计 / 概览 / 库体积 / 旧库建索引」。
// 只用合成数据，只写临时目录。用法：
//   npx tsx bench/storage-integrity.bench.ts [--label base] [--reps 15] [--changes 50000] [--out file.json]
// 同一脚本跑在修改前 / 修改后的代码上，对比 JSON。
import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

import * as coreModule from "@offeru/core";
import { getRecord, listRecords, MAIL_ACTOR, overview, saveRecord, searchRecords, type CoreStore } from "@offeru/core";
import { SqliteCoreStore as DefaultStore } from "../src/store";

// 消融实验：BENCH_STORE / BENCH_HOT 指向另一份实现（每个变体一个独立文件路径，避免转译缓存串味）
const SqliteCoreStore: typeof DefaultStore = process.env.BENCH_STORE
  ? (await import(process.env.BENCH_STORE)).SqliteCoreStore
  : DefaultStore;
const core: Record<string, unknown> = process.env.BENCH_HOT ? { ...coreModule, ...(await import(process.env.BENCH_HOT)) } : coreModule;
/** 没有 withHotCache 就用原 store（即「无读缓存」）。 */
const withHotCache: (s: CoreStore) => CoreStore = (core.withHotCache as ((s: CoreStore) => CoreStore) | undefined) ?? ((s) => s);

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const LABEL = arg("label", "run");
const REPS = Number(arg("reps", "15"));
const CHANGES = Number(arg("changes", "50000"));
const OUT = arg("out", "");
/** 每条改动 before/after 的额外正文字节数（真实改动记的是整条记录快照，常有上千字的 JD）。 */
const PAYLOAD = Number(arg("payload", "0"));
const today = "2026-12-13";
const ctx = { actor: "你", now: "2026-12-13T10:00:00", today };

/** 确定性伪随机，保证每次合成同一份库。 */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const pad = (n: number) => String(n).padStart(2, "0");
function isoDaysAgo(days: number, sec: number): string {
  const d = new Date(Date.UTC(2026, 11, 13, 10, 0, 0) - days * 86_400_000 - sec * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** 用「修改前」的建表语句直接灌数据（不带本次新增的索引），模拟一个已经用了很久的旧库。 */
function synthesize(path: string, changes: number): { records: number; changes: number } {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE records (id INTEGER PRIMARY KEY, type TEXT NOT NULL, job_id INTEGER, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX records_type ON records(type, updated_at);
    CREATE INDEX records_job ON records(job_id);
    CREATE TABLE changes (id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL, type TEXT NOT NULL, record_id INTEGER NOT NULL, before TEXT, after TEXT, undone_at TEXT, op TEXT);`);
  const r = rng(42);
  const jobs = 3000;
  const events = 3000;
  const docs = 300;
  const memories = 200;
  const insRec = db.prepare("INSERT INTO records(id,type,job_id,data,created_at,updated_at) VALUES (?,?,?,?,?,?)");
  const insChg = db.prepare("INSERT INTO changes(at,actor,summary,type,record_id,before,after,undone_at,op) VALUES (?,?,?,?,?,?,?,?,?)");
  db.exec("BEGIN");
  let id = 0;
  const companies = ["示例科技", "星海互动", "云帆数据", "北辰智能", "南山游戏", "青石金融"];
  const statuses = ["saved", "applied", "test", "interview", "offer", "rejected"];
  const jobIds: number[] = [];
  insRec.run(++id, "profile", null, JSON.stringify({ name: "合成用户", school: "示例大学" }), isoDaysAgo(300, 0), isoDaysAgo(300, 0));
  for (let i = 0; i < jobs; i += 1) {
    const at = isoDaysAgo(Math.floor(r() * 300), i);
    insRec.run(++id, "job", null, JSON.stringify({ company: `${companies[i % companies.length]}${i}`, title: "合成岗位", status: statuses[i % statuses.length], jd: "合成 JD 文本。".repeat(20) }), at, at);
    jobIds.push(id);
  }
  for (let i = 0; i < events; i += 1) {
    const at = isoDaysAgo(Math.floor(r() * 300), i);
    insRec.run(++id, "event", jobIds[i % jobIds.length], JSON.stringify({ kind: "interview", title: `合成事项${i}`, at: isoDaysAgo(-Math.floor(r() * 30), 0), done: i % 3 === 0 }), at, at);
  }
  for (let i = 0; i < docs; i += 1) {
    const at = isoDaysAgo(Math.floor(r() * 300), i);
    insRec.run(++id, "doc", i % 2 ? jobIds[i] : null, JSON.stringify({ kind: "note", title: `合成笔记${i}`, body: "合成正文。".repeat(50) }), at, at);
  }
  for (let i = 0; i < memories; i += 1) {
    const at = isoDaysAgo(Math.floor(r() * 300), i);
    insRec.run(++id, "memory", null, JSON.stringify({ kind: "skill", text: `合成记忆${i}` }), at, at);
  }
  const actors = ["你", "你", "你", "你", "你", "你", "你", "Agent", "Agent", MAIL_ACTOR];
  // 改动历史按时间先后写入（id 越大越新），today 当天只有少量邮箱改动
  for (let i = 0; i < changes; i += 1) {
    const daysAgo = Math.floor(((changes - i) / changes) * 300);
    const at = isoDaysAgo(daysAgo, Math.floor(r() * 80_000) % 36_000);
    const actor = actors[Math.floor(r() * actors.length)];
    const recordId = 2 + Math.floor(r() * (id - 1));
    const payload = JSON.stringify({ title: "合成", status: statuses[i % statuses.length], ...(PAYLOAD ? { jd: "岗".repeat(Math.ceil(PAYLOAD / 3)) } : {}) });
    insChg.run(at, actor, "更新岗位「合成」", "job", recordId, payload, payload, null, null);
  }
  db.exec("COMMIT");
  db.close();
  return { records: id, changes };
}

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  return { n: s.length, median: +q(0.5).toFixed(4), p95: +q(0.95).toFixed(4), min: +s[0].toFixed(4), max: +s[s.length - 1].toFixed(4) };
}

function dbBytes(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const pages = Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count);
  const size = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").all() as Array<{ name: string }>).map((x) => x.name);
  db.close();
  return { pages, bytes: pages * size, file_bytes: statSync(path).size, indexes: idx };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "offeru-bench-"));
  try {
    const golden = join(dir, "golden.db");
    const shape = synthesize(golden, CHANGES);
    const legacy = dbBytes(golden);
    const fresh = (i: number) => {
      const p = join(dir, `rep-${i}.db`);
      copyFileSync(golden, p);
      return p;
    };

    // 0. 旧库第一次被新代码打开：建表 / 补索引的一次性耗时 + 打开后的页占用
    const openSamples: number[] = [];
    let migrated = legacy;
    for (let i = 0; i < Math.min(REPS, 7); i += 1) {
      const p = fresh(i);
      const t0 = performance.now();
      const s = new SqliteCoreStore(p);
      openSamples.push(performance.now() - t0);
      s.close();
      if (i === 0) migrated = dbBytes(p);
      rmSync(p, { force: true });
    }
    // 已建好索引后的再次打开
    const reopenSamples: number[] = [];
    {
      const p = fresh(99);
      new SqliteCoreStore(p).close();
      for (let i = 0; i < Math.min(REPS, 7); i += 1) {
        const t0 = performance.now();
        const s = new SqliteCoreStore(p);
        reopenSamples.push(performance.now() - t0);
        s.close();
      }
      rmSync(p, { force: true });
    }

    // 1. 打开后的第一次写入（saveRecord 新建一条岗位）与第二次写入；服务端同样包了 withHotCache
    const firstWrite: number[] = [];
    const secondWrite: number[] = [];
    const steadyWrite: number[] = [];
    // 2. 今日邮箱改动统计（overview 用的 changeStats），每次打开后第一次调用 + 写入后的再次调用
    const statsCold: number[] = [];
    const statsAfterWrite: number[] = [];
    // 3. overview：打开后第一次 / 第二次
    const overviewCold: number[] = [];
    const overviewWarm: number[] = [];
    let statsValue: unknown = null;
    for (let i = 0; i < REPS; i += 1) {
      const p = fresh(i);
      const raw = new SqliteCoreStore(p);
      const store = withHotCache(raw);
      let t0 = performance.now();
      const st = await raw.changeStats(MAIL_ACTOR, today);
      statsCold.push(performance.now() - t0);
      statsValue = st;
      t0 = performance.now();
      await saveRecord(store, { type: "job", data: { company: `基准公司${i}`, title: "基准岗位" } }, ctx);
      firstWrite.push(performance.now() - t0);
      t0 = performance.now();
      await saveRecord(store, { type: "job", data: { company: `基准公司${i}b`, title: "基准岗位" } }, ctx);
      secondWrite.push(performance.now() - t0);
      for (let k = 0; k < 5; k += 1) {
        t0 = performance.now();
        await saveRecord(store, { type: "event", data: { kind: "todo", title: `基准事项${k}` } }, ctx);
        steadyWrite.push(performance.now() - t0);
      }
      t0 = performance.now();
      await raw.changeStats(MAIL_ACTOR, today);
      statsAfterWrite.push(performance.now() - t0);
      t0 = performance.now();
      await overview(store, ctx);
      overviewCold.push(performance.now() - t0);
      t0 = performance.now();
      await overview(store, ctx);
      overviewWarm.push(performance.now() - t0);
      raw.close();
      rmSync(p, { force: true });
      rmSync(`${p}-wal`, { force: true });
      rmSync(`${p}-shm`, { force: true });
    }

    // 4. 读路径：同一份库，「有 L1 读缓存」与「直接读 SQLite」两种包法对比（每轮新开库）
    const readVariants: Record<string, Record<string, number[]>> = {};
    const hasHot = typeof core.withHotCache === "function";
    for (const variant of hasHot ? ["raw", "hot"] : ["raw"]) {
      const m: Record<string, number[]> = { get_job_x200: [], list_jobs: [], agent_get_job_with_events: [], overview_after_write: [], search_after_write: [] };
      for (let i = 0; i < Math.min(REPS, 7); i += 1) {
        const p = fresh(200 + i);
        const raw = new SqliteCoreStore(p);
        const store = variant === "hot" ? withHotCache(raw) : raw;
        const r = rng(7 + i);
        await listRecords(store, { type: "job" }); // 预热一次（两种包法都一样）
        let t0 = performance.now();
        for (let k = 0; k < 200; k += 1) await store.get("job", 2 + Math.floor(r() * 3000));
        m.get_job_x200.push(performance.now() - t0);
        for (let k = 0; k < 5; k += 1) {
          t0 = performance.now();
          await listRecords(store, { type: "job" });
          m.list_jobs.push(performance.now() - t0);
        }
        for (let k = 0; k < 20; k += 1) {
          t0 = performance.now();
          await getRecord(store, { type: "job", id: 2 + Math.floor(r() * 3000) });
          m.agent_get_job_with_events.push(performance.now() - t0);
        }
        for (let k = 0; k < 5; k += 1) {
          await saveRecord(store, { type: "job", data: { company: `读基准${k}`, title: "岗位" } }, ctx);
          t0 = performance.now();
          await overview(store, ctx);
          m.overview_after_write.push(performance.now() - t0);
          t0 = performance.now();
          await searchRecords(store, { query: "合成事项12" });
          m.search_after_write.push(performance.now() - t0);
        }
        raw.close();
        for (const suf of ["", "-wal", "-shm"]) rmSync(`${p}${suf}`, { force: true });
      }
      readVariants[variant] = m;
    }
    const reads = Object.fromEntries(Object.entries(readVariants).map(([v, m]) => [v, Object.fromEntries(Object.entries(m).map(([k, xs]) => [k, stats(xs)]))]));

    const result = {
      label: LABEL,
      store_impl: process.env.BENCH_STORE ?? "src/store.ts",
      hot_impl: process.env.BENCH_HOT ?? "@offeru/core",
      node: process.version,
      reps: REPS,
      payload_bytes: PAYLOAD,
      shape,
      legacy_db: legacy,
      after_open_db: migrated,
      page_delta_pct: +(((migrated.pages - legacy.pages) / legacy.pages) * 100).toFixed(2),
      open_legacy_ms: stats(openSamples),
      reopen_ms: stats(reopenSamples),
      first_write_ms: stats(firstWrite),
      second_write_ms: stats(secondWrite),
      steady_write_ms: stats(steadyWrite),
      mail_stats_first_ms: stats(statsCold),
      mail_stats_after_write_ms: stats(statsAfterWrite),
      mail_stats_value: statsValue,
      overview_first_ms: stats(overviewCold),
      overview_second_ms: stats(overviewWarm),
      reads,
    };
    const text = JSON.stringify(result, null, 1);
    if (OUT) writeFileSync(OUT, text);
    console.log(text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void main();
