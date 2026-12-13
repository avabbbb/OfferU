// 【DEMO / 合成数据】应用内定制技能（User Skills）浏览器闭环：设置 › 技能 添加示例和自建技能 →
// 岗位详情重新评估（评估结果标出用了哪份技能）→ 简历页按岗位改写时选择技能 → 结果标出技能和版本。
//
// 前提：先 `OFFERU_DEMO_DIR=/tmp/offeru-skills-demo bash scripts/demo/start.sh --reset`（临时目录 + 合成人设 + mock 模型）。
// 运行：node frontend/e2e/agent-skills-loop.mjs [--base http://127.0.0.1:7410] [--api http://127.0.0.1:8766] [--shots <目录>] [--video <目录>]
// 只用演示种子线索（.invalid 链接），不投递、不发信。

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const BASE = arg("--base", "http://127.0.0.1:7410");
const API = arg("--api", "http://127.0.0.1:8766");
const SHOTS = arg("--shots", "/tmp/offeru-skills-run/shots");
const VIDEO = arg("--video", "");
mkdirSync(SHOTS, { recursive: true });

const LEAD = {
  text: "阿里巴巴（演示种子）AI Agent 产品实习生（杭州）\n【演示种子 · 合成线索 · 非真实招聘帖】\n岗位职责：\n1. 参与 Agent 类产品的需求调研与 PRD 撰写\n2. 设计并维护 Agent 回答质量的测试问题集\n3. 用 SQL / Excel 分析用户反馈数据，提出迭代建议\n任职要求：\n1. 2027 届本科及以上在校生\n2. 了解大模型应用基本原理\n3. 有需求调研、PRD 撰写经验\n4. 有数据分析能力（SQL / Excel）",
  source_url: "https://demo-seed.offeru.invalid/leads/ali-agent-pm-intern-001",
  discovered_at: "2026-12-09T10:00",
};

const CUSTOM_SKILL = `---
name: 阿里系岗位评估
description: 评估阿里系岗位时的侧重点（演示用自建技能）
applies_to: [evaluate_jobs]
match:
  company: [阿里巴巴, 阿里, 淘天, 蚂蚁]
version: 1
---
- 先看 JD 里的业务场景和数据要求，再对照档案里的同类经历。
- 打招呼语只提档案里真实有的经历，不写数字以外的夸张形容。`;

const steps = [];
async function step(name, fn) {
  const t0 = Date.now();
  let ok = true; let note = "";
  try { note = (await fn()) ?? ""; } catch (e) { ok = false; note = e instanceof Error ? e.message.split("\n")[0] : String(e); }
  steps.push({ step: name, ok, ms: Date.now() - t0, note });
  process.stdout.write(`${ok ? "✓" : "✗"} ${name}  ${Date.now() - t0} ms  ${note}\n`);
  if (!ok) throw new Error(`${name} 失败：${note}`);
}

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 960 },
  ...(VIDEO ? { recordVideo: { dir: VIDEO, size: { width: 1440, height: 960 } } } : {}),
});
const page = await context.newPage();
const consoleErrors = [];
page.on("pageerror", (e) => consoleErrors.push(String(e)));
const shot = async (name, focus, block = "start") => {
  await page.waitForTimeout(700);
  if (focus) { await focus.evaluate((el, b) => el.scrollIntoView({ block: b }), block); await page.waitForTimeout(300); }
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const api = async (name, data) => {
  const res = await page.request.post(`${API}/api/tools/${name}`, { data });
  const body = await res.json();
  if (!res.ok()) throw new Error(`${name}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
};
const results = {};
let ok = true;
try {
  await step("1 设置 › 技能（空）", async () => {
    await page.goto(`${BASE}/#/settings?section=skills`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("user-skills-panel").waitFor({ timeout: 30000 });
    await page.getByTestId("user-skills-examples").waitFor({ timeout: 15000 });
    await shot("01-settings-skills-empty");
  });
  await step("2 添加示例「PM 简历撰写（示例）」", async () => {
    const example = page.getByTestId("user-skills-examples").locator("li", { hasText: "PM 简历撰写（示例）" });
    await example.getByRole("button", { name: "添加" }).click();
    await page.getByTestId("user-skill-item").filter({ hasText: "PM 简历撰写（示例）" }).waitFor({ timeout: 15000 });
    await shot("02-settings-skill-example-added");
    return "示例已添加并启用";
  });
  await step("3 新建一份自己的技能（挂到岗位评估，限定阿里系公司）", async () => {
    await page.getByTestId("user-skills-panel").getByRole("button", { name: "新建" }).click();
    const box = page.getByRole("dialog").getByLabel("技能 Markdown");
    await box.fill(CUSTOM_SKILL);
    await shot("03-settings-skill-new-dialog");
    await page.getByRole("dialog").getByRole("button", { name: "保存" }).click();
    await page.getByTestId("user-skill-item").filter({ hasText: "阿里系岗位评估" }).waitFor({ timeout: 15000 });
    await page.getByRole("dialog").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
    await shot("04-settings-skills-list");
    const listed = await api("user_skills", { action: "list" });
    results.skills = listed.skills.map((s) => ({ id: s.id, name: s.name, version: s.version, enabled: s.enabled, applies_to: s.applies_to }));
    return listed.skills.map((s) => `${s.name} v${s.version} ${s.enabled ? "启用" : "停用"}`).join("；");
  });
  let jobId = 0;
  await step("4 录入演示线索并在岗位详情评估：评估结果标出技能", async () => {
    const added = await api("add_job", { text: LEAD.text, source_url: LEAD.source_url, discovered_at: LEAD.discovered_at, verification: "unverified", demo: true });
    jobId = added.record.id;
    await page.goto(`${BASE}/#/jobs/${jobId}`, { waitUntil: "domcontentloaded" });
    const detail = page.getByTestId("job-detail").first();
    await detail.waitFor({ timeout: 20000 });
    const section = detail.getByTestId("job-section-evaluation");
    await section.waitFor({ timeout: 15000 });
    // add_job 录入后会自动评估；还没评估时再点「评估这个岗位」
    const evalBtn = detail.getByRole("button", { name: "评估这个岗位" });
    if (await evalBtn.first().isVisible().catch(() => false)) await evalBtn.first().click();
    // 评估完分数出来后，展开「匹配评估」一节，技能标注在评估报告下面
    await section.getByText(/\d+ 分/).waitFor({ timeout: 60000 });
    const toggle = section.locator(".jb-section-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    const label = detail.getByTestId("evaluation-skills-used");
    await label.waitFor({ timeout: 60000 });
    await shot("05-job-detail-evaluation-skill", label, "center");
    const evalDoc = (await api("list", { type: "doc", job_id: jobId, full: true })).items.find((d) => d.kind === "evaluation");
    results.evaluation_skills_used = evalDoc?.skills_used ?? null;
    return await label.innerText();
  });
  let resumeId = 0;
  await step("5 简历页：从档案生成主简历", async () => {
    await page.goto(`${BASE}/#/resume`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "从档案生成" }).click();
    // 全文定制收在「按岗位全文定制」折叠里，展开后才有 TailorBar
    const fold = page.getByRole("button", { name: /按岗位全文定制/ }).first();
    await fold.waitFor({ timeout: 30000 });
    if ((await fold.getAttribute("aria-expanded")) !== "true") await fold.click();
    await page.getByRole("button", { name: /按岗位改写/ }).waitFor({ timeout: 30000 });
    resumeId = Number(/resume\/(\d+)/.exec(page.url())?.[1] ?? 0);
    return `主简历 #${resumeId}`;
  });
  await step("6 定制简历：选择这次用哪些技能", async () => {
    const select = page.getByLabel("这次用哪些技能");
    await select.waitFor({ timeout: 20000 });
    await select.click();
    await page.getByRole("option", { name: /技能：这次不用/ }).waitFor({ timeout: 10000 });
    await shot("06-tailor-skill-select-open");
    await page.getByRole("option", { name: /技能：自动/ }).click();
    return await select.innerText();
  });
  await step("7 按岗位改写（mock 起草 + 审稿）：结果标出技能和版本", async () => {
    await page.getByRole("button", { name: /按岗位改写/ }).click();
    await page.locator(".tb-progress").first().waitFor({ timeout: 10000 }).then(() => page.screenshot({ path: join(SHOTS, "06b-tailor-running.png") })).catch(() => {});
    const used = page.getByTestId("tailor-skills-used");
    await used.waitFor({ timeout: 90000 });
    await shot("07-tailor-result-skill-used", used, "center");
    return await used.innerText();
  });
  await step("8 同一 API 直接调 tailor_resume（skills: []）：这次不用技能", async () => {
    const out = await api("tailor_resume", { id: resumeId, job_id: jobId, skills: [] });
    results.tailor_without_skills = { skills_used: out.skills_used };
    const auto = await api("tailor_resume", { id: resumeId, job_id: jobId });
    results.tailor_auto = { skills_used: auto.skills_used, doc_id: auto.doc_id ?? auto.id };
    return `skills:[] → ${JSON.stringify(out.skills_used)}；自动 → ${auto.skills_used.map((s) => `${s.name} v${s.version}`).join("、")}`;
  });
} catch (e) {
  ok = false;
  await page.screenshot({ path: join(SHOTS, "zz-failure.png") }).catch(() => {});
  console.error(String(e));
} finally {
  await context.close();
  await browser.close();
}
writeFileSync(join(SHOTS, "run.json"), JSON.stringify({ ok, steps, results, consoleErrors }, null, 1));
console.log(JSON.stringify({ ok, consoleErrors: consoleErrors.length }, null, 0));
process.exit(ok ? 0 : 1);
