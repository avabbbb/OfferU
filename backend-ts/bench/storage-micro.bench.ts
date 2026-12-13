// 微基准：本分支两处「换正确性」的固定开销。
//   1. 每次读都探测一次 PRAGMA data_version（替代 5ms 节流窗口）的单次成本
//   2. 读缓存装表时深冻结行对象的成本（3,000 条岗位一次装表）
// 用法：npx tsx bench/storage-micro.bench.ts [--out file.json]
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : "";

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  return { n: s.length, median: +q(0.5).toFixed(5), p95: +q(0.95).toFixed(5) };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

const dir = mkdtempSync(join(tmpdir(), "offeru-micro-"));
try {
  const db = new DatabaseSync(join(dir, "m.db"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x)");
  const probe = db.prepare("PRAGMA data_version");
  // 1. 每批 10,000 次探测，记录单次平均（微秒）
  const probeUs: number[] = [];
  for (let batch = 0; batch < 30; batch += 1) {
    const t0 = performance.now();
    for (let i = 0; i < 10_000; i += 1) probe.get();
    probeUs.push(((performance.now() - t0) / 10_000) * 1000);
  }
  db.close();

  // 2. 3,000 条岗位行（与 storage-integrity.bench 同形状）：JSON.parse 装表 vs 装表 + 深冻结
  const rowJson = JSON.stringify({ company: "示例科技", title: "合成岗位", status: "applied", jd: "合成 JD 文本。".repeat(20), tags: ["a", "b", "c"], mail_threads: ["x@y"] });
  const parseMs: number[] = [];
  const parseFreezeMs: number[] = [];
  for (let rep = 0; rep < 30; rep += 1) {
    let t0 = performance.now();
    const a = Array.from({ length: 3000 }, (_, i) => ({ ...JSON.parse(rowJson), id: i }));
    parseMs.push(performance.now() - t0);
    t0 = performance.now();
    const b = Array.from({ length: 3000 }, (_, i) => ({ ...JSON.parse(rowJson), id: i }));
    for (const row of b) deepFreeze(row);
    parseFreezeMs.push(performance.now() - t0);
    if (a.length !== b.length) throw new Error("unreachable");
  }
  const result = {
    node: process.version,
    data_version_probe_us: stats(probeUs),
    table_fill_3000_parse_ms: stats(parseMs),
    table_fill_3000_parse_freeze_ms: stats(parseFreezeMs),
  };
  const text = JSON.stringify(result, null, 1);
  if (out) writeFileSync(out, text);
  console.log(text);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
