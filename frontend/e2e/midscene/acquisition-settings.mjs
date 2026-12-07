// Optional visual smoke test for the multi-source acquisition settings UI.
// Skipped unless OFFERU_MIDSCENE_TEST=1. The model key is supplied through
// MIDSCENE_MODEL_* env vars (never committed), and the page through
// OFFERU_WEB_URL (default: the local workbench).

import { fileURLToPath } from "node:url";

import { chromium } from "playwright";
import { PlaywrightPageAgent } from "@midscene/web";

const screenshot = fileURLToPath(new URL("./acquisition-settings.png", import.meta.url));

const enabled = process.env.OFFERU_MIDSCENE_TEST === "1";
if (!enabled) {
  console.log("[midscene] skipped: set OFFERU_MIDSCENE_TEST=1 to run");
  process.exit(0);
}

const base = process.env.OFFERU_WEB_URL || "http://127.0.0.1:7410";
const apiBase = (process.env.OFFERU_API_URL || "http://127.0.0.1:8766").replace(/\/+$/, "");
const required = ["MIDSCENE_MODEL_API_KEY", "MIDSCENE_MODEL_NAME", "MIDSCENE_MODEL_BASE_URL"];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  console.warn(`[midscene] skipped: missing ${missing.join(", ")}`);
  process.exit(0);
}

async function modelReady() {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${process.env.MIDSCENE_MODEL_API_KEY}`,
  };
  try {
    const extra = JSON.parse(process.env.MIDSCENE_MODEL_INIT_CONFIG_JSON || "{}");
    Object.assign(headers, extra.defaultHeaders || {});
  } catch {
    // headers stay as they are
  }
  try {
    const res = await fetch(`${process.env.MIDSCENE_MODEL_BASE_URL.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: process.env.MIDSCENE_MODEL_NAME,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      console.warn(`[midscene] skipped: model unavailable (HTTP ${res.status})`);
      return false;
    }
    return true;
  } catch (cause) {
    console.warn(`[midscene] skipped: model unavailable (${cause instanceof Error ? cause.message : cause})`);
    return false;
  }
}

if (!(await modelReady())) process.exit(0);

let browser;
try {
  const health = await fetch(base, { signal: AbortSignal.timeout(5_000) });
  if (!health.ok) throw new Error(`HTTP ${health.status}`);
  const api = await fetch(`${apiBase}/api/health`, { signal: AbortSignal.timeout(5_000) });
  if (!api.ok) throw new Error(`API HTTP ${api.status}`);
} catch (cause) {
  console.warn(`[midscene] skipped: ${base} is not reachable (${cause instanceof Error ? cause.message : cause})`);
  process.exit(0);
}

// A deterministic job makes the source-label and also_seen_on checks independent of real data.
let seededId = null;
try {
  const saved = await fetch(`${apiBase}/api/tools/save`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "job",
      data: {
        company: "Midscene 冒烟",
        title: "来源标签检查",
        source: "ats_greenhouse",
        canonical_key: `midscene-${Date.now()}`,
        also_seen_on: [999999],
      },
    }),
  });
  const body = await saved.json();
  seededId = body.record?.id ?? null;
  if (!saved.ok || !seededId) throw new Error(`seed failed (HTTP ${saved.status})`);
} catch (cause) {
  console.error(`[midscene] failed to seed a job: ${cause instanceof Error ? cause.message : cause}`);
  process.exit(1);
}

try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  await page.goto(`${base.replace(/\/+$/, "")}/#/settings?section=accounts`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(2_000);
  const sources = page.locator('[data-testid="job-source-connections"]');
  await sources.getByText("岗位数据来源", { exact: true }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  const agent = new PlaywrightPageAgent(page);

  await agent.aiAssert("页面能看到「岗位数据来源」设置分组");

  await sources.getByText("BOSS 直聘").last().evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(500);
  await agent.aiAssert("页面能看到 BOSS 直聘、智联招聘、前程无忧 51job、猎聘 四个登录态来源");
  await agent.aiAssert("四个登录态来源都显示「需要授权」并带「去授权」按钮");

  if (seededId) {
    await page.goto(`${base.replace(/\/+$/, "")}/#/jobs/${seededId}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2_500);
    await agent.aiAssert("岗位详情显示来源标签 Greenhouse");
    await agent.aiAssert("岗位详情显示也出现在其他来源");
  }

  await page.goto(`${base.replace(/\/+$/, "")}/#/settings?section=collect`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(1_500);
  await agent.aiAssert("登录态平台采集的风险说明覆盖 BOSS 直聘、智联招聘、前程无忧 51job、猎聘");
  await page.screenshot({ path: screenshot, fullPage: true });
  console.log("[midscene] acquisition settings smoke passed");
} catch (cause) {
  console.error(`[midscene] failed: ${cause instanceof Error ? cause.stack || cause.message : cause}`);
  process.exitCode = 1;
} finally {
  if (seededId) {
    await fetch(`${apiBase}/api/tools/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "job", id: seededId }),
    }).catch(() => undefined);
  }
  await browser?.close().catch(() => undefined);
}
