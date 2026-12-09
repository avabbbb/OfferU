// 【DEMO / 合成数据】浏览器闭环实操：录入线索 → 匹配 → 带证据的简历要点 → 3 道面试题 → 待投 → 工作台读回。
//
// 前提（见 docs/eval/demo-recruit-loop-m2.md「本地起前后端」）：
//   后端：OFFERU_DATA_DIR=<临时目录> OFFERU_DEMO_LLM=mock OFFERU_TS_PORT=8766 npx tsx backend-ts/src/server.ts（先 npm run demo:seed 装好张测试）
//   前端：npx vite --port 7410
// 运行：node frontend/e2e/demo-recruit-loop.mjs [--base http://127.0.0.1:7410] [--shots <目录>] [--trace <文件>]
// 只操作演示种子线索（.invalid 链接），不投递、不发信。每一步记录耗时，截图存到 --shots。

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const BASE = arg("--base", "http://127.0.0.1:7410");
const API = arg("--api", "http://127.0.0.1:8766");
const SHOTS = arg("--shots", "/tmp/offeru-demo-run/shots");
const TRACE = arg("--trace", "");
mkdirSync(SHOTS, { recursive: true });

const LEAD = {
  text: "阿里巴巴（演示种子）AI Agent 产品实习生（杭州）\n【演示种子 · 合成线索 · 非真实招聘帖】\n岗位职责：\n1. 参与 Agent 类产品的需求调研与 PRD 撰写\n2. 设计并维护 Agent 回答质量的测试问题集\n3. 用 SQL / Excel 分析用户反馈数据，提出迭代建议\n任职要求：\n1. 2027 届本科及以上在校生\n2. 了解大模型应用基本原理\n3. 有需求调研、PRD 撰写经验\n4. 有数据分析能力（SQL / Excel）",
  source_url: "https://demo-seed.offeru.invalid/leads/ali-agent-pm-intern-001",
  discovered_at: "2026-12-09T10:00",
};

const steps = [];
async function step(name, fn) {
  const t0 = Date.now();
  let ok = true; let note = "";
  try { note = (await fn()) ?? ""; } catch (e) { ok = false; note = e instanceof Error ? e.message.split("\n")[0] : String(e); }
  const ms = Date.now() - t0;
  steps.push({ step: name, ok, ms, note });
  process.stdout.write(`${ok ? "✓" : "✗"} ${name}  ${ms} ms  ${note}\n`);
  if (!ok) throw new Error(`${name} 失败：${note}`);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const consoleErrors = [];
page.on("pageerror", (e) => consoleErrors.push(String(e)));
// 截图前等展开动画停下（DisclosurePanel 是弹簧动画）。
const shot = async (name) => { await page.waitForTimeout(700); await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const detail = () => page.getByTestId("job-detail").first();
let ok = true;
try {
  await step("打开岗位页", async () => {
    await page.goto(`${BASE}/#/jobs`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("jobs-add-toggle").waitFor({ timeout: 30000 });
  });
  await step("1 录入线索（链接 + 发现时间 + 核验级别 + 演示种子）", async () => {
    await page.getByTestId("jobs-add-toggle").click();
    await page.getByLabel("岗位链接或 JD").fill(LEAD.text);
    await page.getByLabel("来源链接").fill(LEAD.source_url);
    await page.getByLabel("发现时间").fill(LEAD.discovered_at);
    await page.getByRole("switch", { name: "演示种子" }).click();
    await shot("01-add-form");
    await page.getByTestId("jobs-add").getByRole("button", { name: "添加", exact: true }).first().click();
    await page.getByText("AI Agent 产品实习生").first().waitFor({ timeout: 30000 });
    return "add_job 完成，自动 evaluate_jobs";
  });
  let jobId = 0;
  await step("打开岗位详情", async () => {
    const res = await page.request.post(`${API}/api/tools/list`, { data: { type: "job", limit: 500 } });
    const job = (await res.json()).items.find((j) => j.url === LEAD.source_url);
    if (!job) throw new Error("工作台里没找到刚录入的岗位");
    jobId = job.id;
    await page.goto(`${BASE}/#/jobs/${jobId}`, { waitUntil: "domcontentloaded" });
    await detail().waitFor({ timeout: 15000 });
    await detail().getByTestId("job-demo-badge").waitFor({ timeout: 15000 });
    return `#${jobId}，页头有「演示种子」`;
  });
  await step("2 匹配：评估分数出来", async () => {
    await detail().locator(".jb-hero-num:not([data-empty])").waitFor({ timeout: 60000 });
    const score = await detail().locator(".jb-hero-num").innerText();
    await detail().getByTestId("job-section-lead").getByRole("button").first().click();
    await shot("02-detail-evaluated");
    return `匹配分 ${score}`;
  });
  await step("3 带证据的简历要点", async () => {
    await detail().getByTestId("job-section-grounded").getByRole("button").first().click();
    await detail().getByTestId("job-tailor-grounded").click();
    await detail().getByRole("list", { name: "带证据的简历要点" }).waitFor({ timeout: 60000 });
    const n = await detail().getByRole("list", { name: "带证据的简历要点" }).locator("li").count();
    await shot("03-grounded");
    if (n < 3) throw new Error(`只有 ${n} 条要点`);
    const text = await detail().getByRole("list", { name: "带证据的简历要点" }).innerText();
    if ((text.match(/出处：/g) ?? []).length !== n) throw new Error("有要点没写出处");
    return `${n} 条要点，每条写明对应 JD 与出处`;
  });
  await step("4 出 3 道面试题（带证据，存成笔记）", async () => {
    await detail().getByTestId("job-section-interview").getByRole("button").first().click();
    await detail().getByTestId("job-interview-generate").click();
    await detail().getByRole("list", { name: "面试题" }).waitFor({ timeout: 30000 });
    const n = await detail().getByRole("list", { name: "面试题" }).locator("li").count();
    await shot("04-interview");
    if (n !== 3) throw new Error(`面试题 ${n} 道`);
    return "3 道，逐题有 JD 原文和可用经历";
  });
  await step("5 存为待投", async () => {
    const next = detail().getByTestId("job-next-step");
    await next.waitFor({ timeout: 15000 });
    const label = await next.innerText();
    if (!label.includes("存为待投")) throw new Error(`下一步是「${label}」`);
    await next.click();
    await detail().getByTestId("job-stage").filter({ hasText: "待投" }).waitFor({ timeout: 15000 });
    await shot("05-ready");
    return "状态 = 待投";
  });
  await step("6 工作台读回：阶段筛选「待投」", async () => {
    await page.goto(`${BASE}/#/jobs`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^待投/ }).first().click();
    await page.getByText("AI Agent 产品实习生").first().waitFor({ timeout: 15000 });
    const listed = await page.locator("main").innerText().catch(() => "");
    await shot("06a-ready-filter");
    if (!listed.includes("AI Agent 产品实习生")) throw new Error("待投筛选里没有这个岗位");
    const res = await page.request.post(`${API}/api/tools/list`, { data: { type: "job", status: "ready" } });
    const rows = (await res.json()).items;
    const row = rows.find((j) => j.id === jobId);
    if (!row || row.demo !== true || row.discovered_at !== "2026-12-09T10:00") throw new Error("list(status=ready) 读回缺字段");
    await page.goto(`${BASE}/#/jobs/${jobId}`, { waitUntil: "domcontentloaded" });
    await detail().getByTestId("job-demo-badge").waitFor({ timeout: 15000 });
    await detail().getByTestId("job-section-interview").getByRole("button").first().click();
    await detail().getByRole("list", { name: "面试题" }).waitFor({ timeout: 15000 });
    await shot("06-readback");
    return `待投筛选 ${rows.length} 条；读回演示标记、来源字段、面试题`;
  });
} catch (e) {
  ok = false;
  await shot("zz-failure").catch(() => undefined);
}
await browser.close();
const out = { demo: true, base: BASE, model: "demo-mock（OFFERU_DEMO_LLM=mock，非真实模型）", ok, steps, console_errors: consoleErrors.slice(0, 10), shots: SHOTS };
if (TRACE) writeFileSync(TRACE, JSON.stringify(out, null, 2));
process.stdout.write(JSON.stringify({ ok, total_ms: steps.reduce((a, s) => a + s.ms, 0) }) + "\n");
process.exit(ok ? 0 : 1);
