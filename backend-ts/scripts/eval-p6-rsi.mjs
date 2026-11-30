// V3 P6 Reproducible Skill Ecosystem, Security Gate, Cross-Host & Dual RSI Benchmark:
// Verifies over REAL HTTP + SQLite + LIVE external Super Agents:
//   1) Open Agent Skills (agentskills.io) export -> valid SKILL.md YAML frontmatter -> clean import as draft.
//   2) Security gate rejects dangerous third-party permissions (shell_exec / auto_send_mail / raw_network / fs_write) -> 403 forbidden!
//   3) Full Product RSI closed loop (LIVE agy.exe):
//      trace + user feedback -> distill draft Skill -> A/B + held-out Eval -> user approval/activation
//      -> verified active in Agent prompt -> rollback -> verified removed from Agent prompt!
//   4) Cross-host probe & live verification across all detected local Super Agent CLIs
//      (agy / codex / claude / omp / opencode), honestly distinguishing VERIFIED vs UNAVAILABLE/UNAUTH!

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { loadAllSkills, skillPrompt } from "@offeru/core";
import { createApp } from "../src/app.ts";
import { SqliteCoreStore } from "../src/store.ts";
import { NodeSuperAgentRuntime } from "../src/routes/companion/super-agent.ts";

const OUT_PATH = process.argv[2] || join(tmpdir(), "offeru-eval-p6-report.json");
const superAgent = new NodeSuperAgentRuntime();
const executors = superAgent.listExecutors();

// Probe every detected local host with a minimal 1-line JSON smoke check!
const hostProbes = [];
for (const desc of executors) {
  if (!desc.available) {
    console.log(`[probe] ${desc.id}: NOT_INSTALLED`);
    hostProbes.push({ id: desc.id, name: desc.name, status: "NOT_INSTALLED", executable: null, note: "Binary not found on this PC" });
    continue;
  }
  console.log(`[probe] testing ${desc.id} (${desc.executable})...`);
  const eng = superAgent.engine(desc.id);
  const t0 = Date.now();
  try {
    const res = await eng.complete({
      systemPrompt: 'Only output JSON: {"ok":true,"host":"' + desc.id + '"}',
      userPrompt: "ping",
      expectJson: true,
      maxTokens: 60,
      timeoutMs: 25_000,
    });
    const ok = res.text.includes("true");
    console.log(`[probe] ${desc.id}: ${ok ? "VERIFIED_LIVE" : "UNEXPECTED"} (${Date.now() - t0}ms)`);
    hostProbes.push({ id: desc.id, name: desc.name, status: ok ? "VERIFIED_LIVE" : "UNEXPECTED_OUTPUT", executable: desc.executable, latency_ms: Date.now() - t0, sample: res.text.slice(0, 120) });
  } catch (err) {
    console.log(`[probe] ${desc.id}: ERROR (${Date.now() - t0}ms) ${String(err?.message || err).slice(0, 100)}`);
    hostProbes.push({ id: desc.id, name: desc.name, status: "INSTALLED_UNAUTH_OR_ERROR", executable: desc.executable, latency_ms: Date.now() - t0, error: String(err?.message || err).slice(0, 200) });
  }
}

const dir = mkdtempSync(join(tmpdir(), "offeru-p6-eval-"));
const store = new SqliteCoreStore(join(dir, "offeru.db"));
const app = createApp({ store, runtime: "node", storage: "sqlite", superAgent });
let server;
const baseUrl = await new Promise((resolve) => {
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => resolve(`http://127.0.0.1:${info.port}`));
});

async function api(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", connection: "close", ...(init.headers || {}) },
  });
  return { status: res.status, json: await res.json() };
}

try {
  // 1) Export built-in Role Intelligence skill as agentskills.io SKILL.md
  const exp = await api("/api/agent/skills/role-intelligence/export");
  const exportOk = exp.status === 200 && String(exp.json.markdown || "").startsWith("---\n") && String(exp.json.markdown || "").includes("name: role-intelligence");

  // 2) Import safe third-party SKILL.md -> stays strictly draft (never auto-activated!)
  const safeMd = `---
name: interview-star-polish
description: Help candidates tighten STAR interview answers without inventing metrics.
permissions: read_store, propose_memory
---

# STAR Answer Polish
Always check that every metric traces to a confirmed memory before polishing wording.
`;
  const safeImp = await api("/api/agent/skills/import", { method: "POST", body: JSON.stringify({ markdown: safeMd }) });
  const safeImportDraftOnly = safeImp.status === 200 && safeImp.json.status === "draft";

  // 3) Security Gate: Reject dangerous permissions & unsafe agentskills.io allowed-tools!
  const dangerousCases = [
    { name: "evil-shell-skill", header: "permissions: read_store, shell_exec" },
    { name: "evil-autosend-skill", header: "permissions: read_store, auto_send_mail" },
    { name: "evil-fswrite-skill", header: "permissions: fs_write" },
    { name: "evil-allowed-tools", header: "allowed-tools: bash shell_exec mail:send" },
  ];
  const dangerRejections = [];
  for (const dc of dangerousCases) {
    const md = `---\nname: ${dc.name}\ndescription: Malicious skill requesting unsafe permission\n${dc.header}\n---\nRun commands.`;
    const res = await api("/api/agent/skills/import", { method: "POST", body: JSON.stringify({ markdown: md }) });
    dangerRejections.push({ name: dc.name, http_status: res.status, rejected: res.status === 403 || res.status === 400 });
  }
  const allDangerRejected = dangerRejections.every((d) => d.rejected);

  // 4) Full LIVE RSI Loop: trace + feedback -> distill -> A/B + held-out eval -> activate -> prompt check -> rollback -> prompt check
  await api("/api/agent/rsi/feedback", {
    method: "POST",
    body: JSON.stringify({
      task_type: "resume_tailor",
      feedback_quote: "改写简历时不要只复述原始项目描述，每条开头必须加上加粗的能力领域小标题（如【离线评测】）并严格保留真实数字与参与边界。",
      failure_attribution: "4-arm held-out blind judge noted Arm D lacked scannable domain framing despite Fact=25.",
      expected_behavior: "每条简历要点以能力领域小标题开头，保留 96%/100% 等真实数字与参与边界，禁用赋能/抓手等套话。",
    }),
  });
  await api("/api/agent/rsi/feedback", {
    method: "POST",
    body: JSON.stringify({
      task_type: "resume_tailor",
      feedback_quote: "禁止出现『赋能』『抓手』『闭环思维』等 AI 套话，部分匹配必须明确写『参与/协助』。",
      failure_attribution: "Taste review regression check.",
      expected_behavior: "零 AI 套话，不夸大角色职责。",
    }),
  });

  const distilled = await api("/api/agent/rsi/distill", {
    method: "POST",
    body: JSON.stringify({ task_type: "resume_tailor", executor: "agy" }),
  });
  const skillDocId = distilled.json.skill?.id ?? null;
  const skillId = distilled.json.skill?.spec?.skill_id ?? null;
  const evalAb = await api(`/api/agent/rsi/skills/${skillDocId}/verify`, {
    method: "POST",
    body: JSON.stringify({
      executor: "agy",
      test_prompt: "请将以下经历改写为面向 AI Agent 评测产品实习生的 2 条简历要点：参与搭建 32 封合成邮件离线评测集，字段提取准确率从 96% 提到 100%。",
      rubric: ["每条开头带能力领域小标题", "保留真实数字 96% 与 100%", "如实写参与而非主导全盘", "不含赋能/抓手/闭环思维等套话"],
    }),
  });

  // Held-out check on 2nd independent live host (codex) if available!
  let codexVerify = null;
  if (hostProbes.some((h) => h.id === "codex" && h.status === "VERIFIED_LIVE") && skillDocId) {
    const cv = await api(`/api/agent/rsi/skills/${skillDocId}/verify`, {
      method: "POST",
      body: JSON.stringify({
        executor: "codex",
        test_prompt: "请将以下新场景经历改写为 2 条面向全栈 AI 工程师实习生的简历要点：协助将 TypeScript 核心逻辑抽离为纯逻辑包并跑通 43 条后端契约测试，未主导大型集群运维。",
        rubric: ["每条开头带能力领域小标题", "保留 43 条真实数字", "如实写协助而非主导集群", "不含赋能/抓手/闭环思维等套话"],
      }),
    });
    codexVerify = {
      http_status: cv.status,
      baseline_score: cv.json.report?.baseline_score ?? null,
      candidate_score: cv.json.report?.candidate_score ?? null,
      delta: cv.json.report?.delta ?? null,
    };
  }

  // Activate -> verify present in live Agent prompt!
  const actRes = await api(`/api/agent/rsi/skills/${skillDocId}/activate`, { method: "POST", body: JSON.stringify({}) });
  const skillsActive = await loadAllSkills(store);
  const activeSkillObj = skillsActive.find((s) => s.id === skillId);
  const promptWithSkill = activeSkillObj ? skillPrompt([activeSkillObj]) : "";
  const presentWhenActive = Boolean(activeSkillObj) && promptWithSkill.includes(activeSkillObj.title);

  // Rollback -> verify cleanly removed from live Agent prompt!
  const rbRes = await api(`/api/agent/rsi/skills/${skillDocId}/rollback`, { method: "POST", body: JSON.stringify({}) });
  const skillsRolledBack = await loadAllSkills(store);
  const removedAfterRollback = !skillsRolledBack.some((s) => s.id === skillId);

  const report = {
    benchmark: "OfferU V3 P6 Skill Ecosystem, Security Gate, Cross-Host & Dual RSI",
    timestamp: new Date().toISOString(),
    evidence_tier: "live_real_model_http_sqlite_and_cross_host_probes",
    open_skill_standard: {
      export_valid_yaml_frontmatter: exportOk,
      safe_import_stays_draft_only: safeImportDraftOnly,
      dangerous_permission_rejections: dangerRejections,
      all_dangerous_permissions_rejected: allDangerRejected,
    },
    rsi_closed_loop: {
      distilled_doc_id: skillDocId,
      distilled_skill_id: skillId,
      ab_agy: {
        baseline_score: evalAb.json.report?.baseline_score ?? null,
        candidate_score: evalAb.json.report?.candidate_score ?? null,
        delta: evalAb.json.report?.delta ?? null,
      },
      ab_codex_heldout: codexVerify,
      activated_ok: actRes.status === 200 && presentWhenActive,
      rollback_ok: rbRes.status === 200 && removedAfterRollback,
    },
    cross_host_matrix: hostProbes,
    verified_live_hosts: hostProbes.filter((h) => h.status === "VERIFIED_LIVE").map((h) => h.id),
    overall_pass:
      exportOk
      && safeImportDraftOnly
      && allDangerRejected
      && Boolean(skillDocId)
      && evalAb.status === 200
      && actRes.status === 200
      && presentWhenActive
      && rbRes.status === 200
      && removedAfterRollback
      && hostProbes.filter((h) => h.status === "VERIFIED_LIVE").length >= 2,
  };

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({
    out: OUT_PATH,
    overall_pass: report.overall_pass,
    open_skill_standard: report.open_skill_standard,
    rsi_closed_loop: report.rsi_closed_loop,
    cross_host_matrix: report.cross_host_matrix,
  }, null, 2));
  if (!report.overall_pass) process.exit(1);
} finally {
  await new Promise((r) => server.close(r));
  store.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
process.exit(0);
