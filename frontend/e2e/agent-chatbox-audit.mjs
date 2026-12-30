// 【DEMO / mock 模型】Agent 聊天框自查闭环（2026-12-18）：发消息 → 用量环 → 点用量环压缩 →
// Agent 自己调 compact_context → 输入法 Enter 不误发 → 刷新后打开历史对话用量环还在。
//
// 前提：`OFFERU_DEMO_DIR=/tmp/offeru-chatbox-demo bash scripts/demo/start.sh --reset`（临时目录 + 合成人设 + OFFERU_DEMO_LLM=mock）。
// 运行：node frontend/e2e/agent-chatbox-audit.mjs [--base http://127.0.0.1:7410] [--shots <目录>] [--tag after]
// 每一步失败也继续往下走（用来对比修复前后），最后打印每步结果并写 steps.json。不投递、不发信。

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const BASE = arg("--base", "http://127.0.0.1:7410");
const SHOTS = arg("--shots", "/tmp/offeru-chatbox-run/shots");
const TAG = arg("--tag", "run");
mkdirSync(SHOTS, { recursive: true });

const steps = [];
let shot = 0;
async function step(name, label, fn) {
  const t0 = Date.now();
  let ok = true; let note = "";
  try { note = (await fn()) ?? ""; } catch (e) { ok = false; note = e instanceof Error ? e.message.split("\n")[0] : String(e); }
  try { await snap(label); } catch { /* 页面已关 */ }
  steps.push({ step: name, ok, ms: Date.now() - t0, note });
  process.stdout.write(`${ok ? "✓" : "✗"} ${name}  ${Date.now() - t0} ms  ${note}\n`);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
const page = await context.newPage();
const consoleErrors = [];
page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 300)); });
const snap = async (label) => {
  shot += 1;
  const file = join(SHOTS, `${TAG}-${String(shot).padStart(2, "0")}-${label}.png`);
  await page.screenshot({ path: file });
  return file;
};
const composer = () => page.getByLabel("问 OfferU");
const ring = () => page.getByRole("button", { name: /上下文已用/ });

async function send(text, waitFor) {
  await composer().fill(text);
  await composer().press("Enter");
  if (waitFor) await page.getByText(waitFor).last().waitFor({ timeout: 8_000 });
}

await step("打开工作台和 Agent 栏", "empty", async () => {
  await page.goto(`${BASE}/#/jobs`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  const opener = page.getByRole("button", { name: "打开 OfferU 助手" });
  if (await opener.count()) await opener.first().click();
  await composer().waitFor({ timeout: 8_000 });
});

await step("发第一条消息，mock 模型回复", "first-reply", async () => {
  await send("你好", /演示 mock 模型|收到/);
  return (await page.locator(".agent-msg-assistant").last().innerText()).slice(0, 60);
});

await step("第一轮结束后用量环还在（新对话拿到 id 不清空）", "ring-after-first", async () => {
  await ring().waitFor({ timeout: 5_000 });
  return await ring().getAttribute("aria-label");
});

await step("再聊两轮（压缩需要超过两轮）", "three-turns", async () => {
  await send("第二个问题：帮我看看简历", /帮我看看简历/);
  await page.waitForTimeout(400);
  await send("第三个问题：今天做什么", /今天做什么」/);
  await page.waitForTimeout(400);
});

await step("点用量环 → 确认卡", "compact-confirm", async () => {
  await ring().click({ timeout: 5_000 });
  await page.getByRole("button", { name: "压缩上下文" }).waitFor({ timeout: 5_000 });
});

await step("点「压缩上下文」→ 提示下一次发送时压缩", "compact-queued", async () => {
  await page.getByRole("button", { name: "压缩上下文" }).click({ timeout: 5_000 });
  await page.getByTestId("agent-compact-notice").waitFor({ timeout: 5_000 });
  return await page.getByTestId("agent-compact-notice").innerText();
});

await step("下一轮：先执行用户要求的压缩（trigger=user），再回复", "after-user-compact", async () => {
  await send("第四个问题：继续", /继续」/);
  await page.waitForTimeout(500);
  const notice = page.getByTestId("agent-compact-notice");
  return (await notice.count()) ? await notice.innerText() : "（没有可压缩的内容：mock 回复都很短，压不动，trace 里仍记一条 compacted=false）";
});

await step("Agent 自己调 compact_context（用户说「压缩上下文」）", "agent-compact", async () => {
  await send("对话有点长，帮我压缩上下文", /已压缩上下文/);
  await page.waitForTimeout(500);
  return (await page.locator(".agent-msg-assistant").last().innerText()).slice(0, 80);
});

await step("输入法确认候选词的 Enter（keyCode 229）不发送", "ime-enter", async () => {
  await composer().fill("拼音组字中");
  const before = await page.locator(".agent-msg-user").count();
  await composer().evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, which: 229, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(800);
  const after = await page.locator(".agent-msg-user").count();
  const value = await composer().inputValue();
  await composer().fill("");
  if (after !== before || value !== "拼音组字中") throw new Error(`被发出去了：消息 ${before}→${after}，输入框「${value}」`);
  return "没发送，输入框内容还在";
});

await step("刷新后打开历史对话，用量环恢复", "history-reopened", async () => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  const opener = page.getByRole("button", { name: "打开 OfferU 助手" });
  if (await opener.count()) await opener.first().click();
  await composer().waitFor({ timeout: 8_000 });
  await page.getByTitle("历史对话").first().click();
  await page.locator(".agent-history-row").first().click();
  await page.waitForTimeout(1500);
  await ring().waitFor({ timeout: 5_000 });
  return await ring().getAttribute("aria-label");
});

writeFileSync(join(SHOTS, `${TAG}-steps.json`), JSON.stringify({ steps, consoleErrors: consoleErrors.slice(0, 20) }, null, 2));
await browser.close();
const failed = steps.filter((item) => !item.ok).length;
process.stdout.write(`\n${steps.length - failed}/${steps.length} 步通过；截图在 ${SHOTS}\n`);
