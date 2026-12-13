// 【合成数据】网页版（IndexedDB）写盘失败的真实浏览器复现：手动添加一个岗位时让 IndexedDB 写入失败，
// 看界面怎么说、刷新后数据还在不在；再恢复写盘重试。全程只用浏览器自己的临时 profile，不碰任何真实数据。
//
// 前提：frontend 先 `npm run build:web`，再把 dist 用任意静态服务器起在 --base（例：python3 -m http.server 7522 --directory dist）
// 运行：node e2e/write-failure-retry.mjs --base http://127.0.0.1:7522 --out <目录> [--label after]
// 产出：<目录>/<label>-01..04.png、<label>.webm（录屏）、<label>.json（每步观察）
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const BASE = arg("--base", "http://127.0.0.1:7522");
const OUT = arg("--out", "/tmp/offeru-write-failure");
const LABEL = arg("--label", "run");
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, recordVideo: { dir: OUT, size: { width: 1280, height: 860 } } });
// 只让 OfferU 记录库（IndexedDB offeru-local / records）的写入失败，模拟配额满或浏览器拒绝写盘；开关在 sessionStorage，刷新后仍由测试控制。
await context.addInitScript(() => {
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function patchedPut(...rest) {
    if (sessionStorage.getItem("offeru-test-fail-idb") === "1" && this.transaction.db.name === "offeru-local" && this.name === "records") {
      throw new DOMException("模拟：浏览器存储已满，写入被拒绝", "QuotaExceededError");
    }
    return put.apply(this, rest);
  };
});
const page = await context.newPage();
const notes = [];
const note = (step, data) => { notes.push({ step, ...data }); process.stdout.write(`${step}: ${JSON.stringify(data)}\n`); };
const shot = async (name) => { await page.waitForTimeout(600); await page.screenshot({ path: join(OUT, `${LABEL}-${name}.png`) }); };
const jobsOnBoard = async () => page.getByText("写盘失败测试公司").count();

try {
  await page.goto(`${BASE}/#/jobs`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("jobs-add-toggle").waitFor({ timeout: 30000 });
  await page.getByTestId("jobs-add-toggle").click();
  await page.getByText("手动填").click();
  await page.evaluate(() => sessionStorage.setItem("offeru-test-fail-idb", "1"));
  await page.getByLabel("公司", { exact: true }).fill("写盘失败测试公司");
  await page.getByLabel("岗位", { exact: true }).fill("后端开发实习生");
  await shot("01-filled");
  await page.locator("form.jb-add-manual").getByRole("button", { name: "添加" }).click();
  await page.waitForTimeout(1500);
  const alert = await page.getByRole("alert").allInnerTexts().catch(() => []);
  note("提交后（写盘失败中）", {
    alert,
    company_input: await page.getByLabel("公司", { exact: true }).inputValue(),
    title_input: await page.getByLabel("岗位", { exact: true }).inputValue(),
    visible_on_board: await jobsOnBoard(),
  });
  await shot("02-after-submit");

  // 刷新：写盘开关保持打开状态之外的真实行为——新页面从 IndexedDB 读
  await page.evaluate(() => sessionStorage.setItem("offeru-test-fail-idb", "0"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("jobs-add-toggle").waitFor({ timeout: 30000 });
  await page.waitForTimeout(1200);
  note("刷新后", { visible_on_board: await jobsOnBoard() });
  await shot("03-after-reload");

  // 写盘恢复后重试
  await page.getByTestId("jobs-add-toggle").click();
  await page.getByText("手动填").click();
  await page.getByLabel("公司", { exact: true }).fill("写盘失败测试公司");
  await page.getByLabel("岗位", { exact: true }).fill("后端开发实习生");
  await page.locator("form.jb-add-manual").getByRole("button", { name: "添加" }).click();
  await page.waitForTimeout(1500);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("jobs-add-toggle").waitFor({ timeout: 30000 });
  await page.waitForTimeout(1200);
  note("恢复写盘、重试并刷新后", { visible_on_board: await jobsOnBoard() });
  await shot("04-retry-after-reload");
} finally {
  const video = page.video();
  await context.close();
  await browser.close();
  if (video) renameSync(await video.path(), join(OUT, `${LABEL}.webm`));
  writeFileSync(join(OUT, `${LABEL}.json`), JSON.stringify({ base: BASE, label: LABEL, notes }, null, 1));
}
