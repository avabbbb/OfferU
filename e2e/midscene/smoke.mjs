// One-page Midscene smoke: real Chromium + real vision model against the
// running OfferU web app. The model goes through opencode-proxy.mjs.
import { chromium } from "playwright";
import { PlaywrightAgent } from "@midscene/web/playwright/agent";

const base = process.env.OFFERU_WEB_URL || "http://127.0.0.1:7410";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
try {
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(2500);
  const agent = new PlaywrightAgent(page);

  await agent.aiAction("点击左侧导航栏里的「岗位」菜单项");
  await page.waitForTimeout(1200);
  await agent.aiAssert("页面出现「岗位」标题，并显示岗位列表区域或空状态", "岗位页应可见");
  console.log("PASS: jobs page visible");

  await agent.aiAction("点击页面右上角的「添加岗位」按钮");
  await agent.aiAssert("页面出现了添加岗位的输入框或手动填/添加按钮", "添加岗位区域应出现");
  console.log("PASS: add-job panel opened");

  await page.screenshot({ path: "artifacts/midscene-jobs.png", fullPage: true });
  console.log("PASS: screenshot artifacts/midscene-jobs.png");
} finally {
  await browser.close();
}
