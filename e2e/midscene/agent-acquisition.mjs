import { chromium } from "playwright";
import { PlaywrightAgent } from "@midscene/web/playwright/agent";

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const bodyText = () => page.locator("body").innerText();
try {
  await page.goto("http://127.0.0.1:7410/", { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(2500);
  const agent = new PlaywrightAgent(page);
  await agent.aiAction("点击左侧导航栏里的「对话」菜单项");
  await page.waitForTimeout(1200);
  await agent.aiAssert("页面出现了 Agent 对话输入框", "对话页应可见");

  const newChat = page.getByRole("button", { name: "新对话", exact: true });
  if (await newChat.isVisible().catch(() => false)) {
    await newChat.click();
    await page.waitForTimeout(800);
  }
  const input = page.locator('[aria-label="问 OfferU"]');
  await input.waitFor({ state: "visible", timeout: 30000 });
  await input.fill("帮我用实习僧找 3 条上海的 AI 产品经理实习岗位。先查可用来源，再发起采集。");
  await input.press("Enter");

  await page.waitForFunction(
    () => document.body.innerText.includes("提交确认") || document.body.innerText.includes("允许"),
    { timeout: 120000 },
  );
  await agent.aiAssert("页面出现了采集岗位的确认卡，包含来源实习僧和城市上海", "确认卡应可见");
  console.log("PASS: confirmation card visible");

  await page.locator('button[data-testid^="approval-allow-"]').first().evaluate((node) => node.click());
  await page.waitForTimeout(700);
  await page.locator("button").filter({ hasText: "提交确认" }).first().evaluate((node) => node.click());
  console.log("PASS: confirmation submitted");

  let completed = false;
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2500);
    const text = await bodyText();
    if ((text.includes("bgt_") && (text.includes("抓取") || text.includes("入库")))
      || (text.includes("采集完成") && (text.includes("新建") || text.includes("入库") || text.includes("抓取")))
      || text.includes("总抓取")
      || text.includes("后台采集失败")
      || text.includes("通知投递失败")
      || text.includes("没有找到匹配岗位")) {
      completed = true;
      break;
    }
  }
  const text = await bodyText();
  console.log("COMPLETION_TEXT");
  console.log(text.slice(Math.max(0, text.indexOf("帮我用实习僧")), text.length).slice(-5000));
  await agent.aiAssert("对话里出现了后台采集的终态结果或失败说明，而不是一直停在排队中", "后台结果应可见");
  console.log(completed ? "PASS: automatic completion message visible" : "WARN: no completion text within timeout");
  await page.screenshot({ path: "artifacts/agent-acquisition.png", fullPage: true });
} finally {
  await browser.close();
}
