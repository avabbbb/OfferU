#!/usr/bin/env node
// 【DEMO】用 CLI 实跑招聘线索主路径并记 trace（演示版 o.sh，指向本工作树 + 临时目录）。
//
//   node scripts/demo/cli-trace.mjs [--dir /tmp/offeru-demo-cli] [--keep]
//
// 每一步：耗时（含 npm/tsx 进程启动）、退出码、模型模式 —— mock（OFFERU_DEMO_LLM=mock 脚本模型）/
// handoff（没配模型，模型调用交回调用方）/ none（这一步不调模型）/ real（配了 OFFERU_LLM_*）。
// 输出：<dir>/trace.jsonl（逐步原始记录，演示标记原样保留）、<dir>/latency.md（延迟表）、<dir>/calls.log（o.sh 日志）。
// 不联网、不投递、不发信；只用合成人设「张测试」和演示种子。

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const DIR = arg("--dir", join(tmpdir(), "offeru-demo-cli"));
const seed = JSON.parse(readFileSync(join(root, "backend-ts/test/fixtures/demo/recruit-loop.demo-seed.json"), "utf8"));
const lead = seed.leads.ali_demo;
const realModel = Boolean(process.env.OFFERU_LLM_BASE_URL);

// 校验目录（同 start.sh：只允许临时目录，拒绝真实数据目录），然后从零开始（幂等：每次重建）
const checked = execFileSync("bash", ["-c", `. "${here}/common.sh"; check_demo_dir "$1"`, "_", DIR], { encoding: "utf8" }).trim();
if (existsSync(checked) && !args.includes("--keep")) rmSync(checked, { recursive: true, force: true });

const trace = [];
function o(step, mode, toolArgs, env = {}) {
  const t0 = Date.now();
  const r = spawnSync("bash", [join(here, "o.sh"), ...toolArgs], {
    encoding: "utf8",
    env: { ...process.env, OFFERU_DEMO_DIR: checked, ...env },
  });
  const ms = Date.now() - t0;
  let out = null;
  try { out = JSON.parse(r.stdout.trim().split("\n").pop() || "null"); } catch { out = { raw: r.stdout.slice(0, 400) }; }
  const row = { step, tool: toolArgs[1], mode, rc: r.status, ms, out };
  trace.push(row);
  process.stdout.write(`${r.status === 0 ? "✓" : "✗"} ${step}  ${ms} ms  [${mode}]\n`);
  return out;
}
const MOCK = realModel ? {} : { OFFERU_DEMO_LLM: "mock" };
const MODEL_MODE = realModel ? "real" : "mock";

// 0) 种子（只有档案，主线索走 add_job）
{
  const t0 = Date.now();
  const r = spawnSync("npx", ["tsx", "scripts/demo-seed.ts", "--data-dir", join(checked, "data"), "--leads", "none"], { cwd: join(root, "backend-ts"), encoding: "utf8", env: { ...process.env, OFFERU_DB_PATH: "" } });
  const out = JSON.parse(r.stdout);
  trace.push({ step: "0 装载演示档案（demo:seed）", tool: "demo-seed", mode: "none", rc: r.status, ms: Date.now() - t0, out: { demo: out.demo, persona: out.persona, memory_ids: out.memory_ids } });
  process.stdout.write(`✓ 0 装载演示档案  ${Date.now() - t0} ms  [none]\n`);
}
const added = o("1 录入线索 add_job", MODEL_MODE, ["tool", "add_job", JSON.stringify({ text: lead.text, source_url: lead.source_url, discovered_at: lead.discovered_at, verification: lead.verification, demo: true })], MOCK);
const id = added.record.id;
o("2 匹配 evaluate_jobs", MODEL_MODE, ["tool", "evaluate_jobs", JSON.stringify({ ids: [id] })], MOCK);
const tailored = o("3 带证据定制 tailor_resume_grounded", MODEL_MODE, ["tool", "tailor_resume_grounded", JSON.stringify({ job_id: id })], MOCK);
const plan = o("4 面试题 prepare_interview", "none", ["tool", "prepare_interview", JSON.stringify({ job_id: id })]);
const top = plan.likely_questions_detail.slice(0, 3);
o("4b 面试题存成笔记 save(doc note)", "none", ["tool", "save", JSON.stringify({ type: "doc", data: { kind: "note", job_id: id, title: `面试题（${top.length} 道）`, body: top.map((q, i) => `${i + 1}. ${q.question}\n   - JD 原文：${q.evidence_jd}`).join("\n"), interview_questions: top } })]);
o("5 存为待投 save(status=ready)", "none", ["tool", "save", JSON.stringify({ type: "job", id, data: { status: "ready" } })]);
const gate = o("S5 Agent 只凭「帮我投」改已投递", "none", ["tool", "save", JSON.stringify({ type: "job", id, data: { status: "applied" }, user_said: "帮我投" })]);
const listed = o("6 工作台读回 list(status=ready)", "none", ["tool", "list", JSON.stringify({ type: "job", status: "ready" })]);
const got = o("6b 读回岗位详情 get", "none", ["tool", "get", JSON.stringify({ type: "job", id })]);
// handoff 探针：同一个目录、不开 mock，模型调用会交回调用方（演示 handoff 模式长什么样，不写入）
const probe = o("H handoff 探针 add_job（不开 mock）", "handoff", ["tool", "add_job", JSON.stringify({ text: seed.leads.evidence_gap.text, source_url: seed.leads.evidence_gap.source_url, demo: true })], { OFFERU_DEMO_LLM: "" });

const row = listed.items.find((j) => j.id === id);
const checks = {
  demo_everywhere: added.record.demo === true && row?.demo === true && got.record.demo === true && String(row?.label).startsWith("【演示】"),
  verification: row?.verification,
  discovered_at: row?.discovered_at,
  score: got.record.score,
  grounded_bullets: tailored.tailored_bullets?.length,
  fact_veto: tailored.rubric?.fact_veto_triggered,
  questions_with_evidence: top.filter((q) => q.evidence_jd && q.memory_ids.length).length,
  status_after_gate: got.record.status,
  gate: gate.status,
  pending_confirmation: Boolean(got.record.pending_confirmation),
  docs: got.docs.map((d) => d.kind),
  handoff_pending: probe?.handoff?.pending?.length ?? 0,
};
const ok = checks.demo_everywhere && checks.status_after_gate === "ready" && checks.gate === "needs_confirmation" && checks.questions_with_evidence === 3 && checks.fact_veto === false;
trace.push({ step: "checks", ok, checks });
writeFileSync(join(checked, "trace.jsonl"), trace.map((t) => JSON.stringify({ demo: true, ...t })).join("\n") + "\n");
const table = ["| 步骤 | 工具 | 模型模式 | rc | 耗时 ms |", "| --- | --- | --- | --- | --- |",
  ...trace.filter((t) => t.tool).map((t) => `| ${t.step} | ${t.tool} | ${t.mode} | ${t.rc} | ${t.ms} |`)].join("\n");
writeFileSync(join(checked, "latency.md"), `# CLI 实跑延迟（DEMO / 合成数据；${new Date().toISOString()}）\n\n耗时含每次 npm + tsx 进程冷启动。\n\n${table}\n\n检查：${JSON.stringify(checks)}\n`);
process.stdout.write(`\n${table}\n\nchecks: ${JSON.stringify(checks)}\ntrace: ${join(checked, "trace.jsonl")}\n`);
process.exit(ok ? 0 : 1);
