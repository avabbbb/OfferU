// Agent 工具回放基准：同一串 50 次工具调用（合法参数，含 list 的 status / kind 筛选）重放多轮，
// 对比参数校验前后的耗时。只用合成数据（内存库）。
// 用法：npx tsx bench/tool-replay.bench.ts [--reps 40] [--out file.json]
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { callCoreTool, withHotCache } from "@offeru/core";
import { SqliteCoreStore } from "../src/store";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const REPS = Number(arg("reps", "40"));
const OUT = arg("out", "");
const ctx = { actor: "Agent", now: "2026-12-13T10:00:00", today: "2026-12-13" };
const userCtx = { ...ctx, actor: "你" };
const statuses = ["saved", "applied", "test", "interview", "offer", "rejected"];
const kinds = ["todo", "deadline", "test", "interview"];

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  return { n: s.length, median: +q(0.5).toFixed(4), p95: +q(0.95).toFixed(4) };
}

const raw = new SqliteCoreStore(":memory:");
const store = withHotCache(raw);
for (let i = 0; i < 300; i += 1) {
  const job = await callCoreTool("save", { type: "job", data: { company: `合成公司${i}`, title: "合成岗位", status: statuses[i % statuses.length] } }, { store, ctx: userCtx }) as { record: { id: number } };
  await callCoreTool("save", { type: "event", data: { kind: kinds[i % kinds.length], title: `合成事项${i}`, job_id: job.record.id } }, { store, ctx: userCtx });
}
const calls: Array<[string, Record<string, unknown>]> = [];
for (let i = 0; i < 50; i += 1) {
  const pick = i % 5;
  if (pick === 0) calls.push(["list", { type: "job", status: statuses[i % statuses.length] }]);
  else if (pick === 1) calls.push(["list", { type: "event", kind: kinds[i % kinds.length] }]);
  else if (pick === 2) calls.push(["get", { type: "job", id: 1 + (i % 300) * 2 }]);
  else if (pick === 3) calls.push(["search", { query: `合成公司${i}` }]);
  else calls.push(["list", { type: "job" }]);
}
const deps = { store, ctx };
for (const [name, args] of calls) await callCoreTool(name, args, deps); // 预热
const perReplay: number[] = [];
for (let r = 0; r < REPS; r += 1) {
  const t0 = performance.now();
  for (const [name, args] of calls) await callCoreTool(name, args, deps);
  perReplay.push(performance.now() - t0);
}
const result = { calls: calls.length, reps: REPS, replay_ms: stats(perReplay) };
if (OUT) writeFileSync(OUT, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result));
raw.close();
