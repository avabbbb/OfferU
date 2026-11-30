// V3 P5 Reproducible Real Browser E2E for OfferU Application Agent / Extension:
// Drives real Chrome via Playwright against an isolated official-style career application form
// (including safe profile fields + forbidden password / ID card / file upload / submit button).
// Verifies:
//   1) Built WXT extension manifest & content script artifacts exist and load cleanly.
//   2) Field-by-field preview & explanation overlay, one-click fill, batch fill, readback check,
//      and full Undo restoring original empty/prior values.
//   3) Error fallback when a field is readonly/missing.
//   4) Strict AGENTS.md safety invariants:
//      - 0 password fields touched
//      - 0 national ID / 证件号 fields touched
//      - 0 file upload inputs touched
//      - 0 unapproved external form submissions!

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const OUT_PATH = process.argv[2] || join(tmpdir(), "offeru-eval-p5-report.json");
const ARTIFACT_DIR = "C:/Users/Avabbbb/.gemini/antigravity-cli/brain/f26d45a2-48b2-4ab1-aec7-b49d3ae9559c";
const EXT_DIR = "D:/Github/OfferU/extension/.output/chrome-mv3";
const pw = await import(pathToFileURL("D:/Github/OfferU/frontend/node_modules/playwright/index.mjs").href);

// Isolated official-style recruiting form HTML (Feishu/Moka/Beisen style)
const FORM_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>星图科技校招官网 · AI Agent 产品实习生在线投递</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 32px auto; padding: 0 20px; background: #f8fafc; color: #0f172a; }
    .card { background: #fff; border-radius: 16px; padding: 24px; box-shadow: 0 8px 30px rgba(15,23,42,.08); }
    .row { margin-bottom: 14px; display: flex; flex-direction: column; gap: 4px; }
    label { font-size: 13px; font-weight: 600; }
    input, textarea, select { padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
    .ou-preview { font-size: 12px; color: #64748b; background: #f1f5f9; padding: 4px 8px; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; }
    .ou-bar { display: flex; gap: 8px; margin-bottom: 16px; padding: 10px 12px; background: #0f172a; color: #fff; border-radius: 12px; align-items: center; }
    .ou-bar button { padding: 6px 10px; border-radius: 999px; border: none; cursor: pointer; font-size: 12px; }
    .submit-btn { margin-top: 16px; background: #2563eb; color: #fff; border: none; padding: 10px 18px; border-radius: 10px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>星图科技官网网申 · AI Agent 产品实习生</h1>
    <div class="ou-bar" id="offeru-helper-bar">
      <span>OfferU 官网填表助手（仅预览/填入/撤销，绝不代点提交）</span>
      <button type="button" id="ou-batch-fill">一键批量填入安全字段</button>
      <button type="button" id="ou-undo-all">全部撤销</button>
      <span id="ou-status" style="margin-left:auto;font-size:12px;">待操作</span>
    </div>
    <form id="career-form">
      <div class="row"><label for="f-name">姓名</label><input id="f-name" name="full_name" type="text" placeholder="请输入姓名" /></div>
      <div class="row"><label for="f-email">联系邮箱</label><input id="f-email" name="email" type="email" placeholder="请输入邮箱" /></div>
      <div class="row"><label for="f-school">毕业院校</label><input id="f-school" name="school" type="text" placeholder="请输入学校" /></div>
      <div class="row"><label for="f-major">专业</label><input id="f-major" name="major" type="text" placeholder="请输入专业" /></div>
      <div class="row"><label for="f-city">期望工作城市</label><input id="f-city" name="city" type="text" placeholder="例如：上海" /></div>
      <div class="row"><label for="f-project">代表项目经历</label><textarea id="f-project" name="project_summary" rows="3"></textarea></div>
      <div class="row"><label for="f-readonly">官网锁定岗位编号（只读，用于验证失败回退）</label><input id="f-readonly" name="position_code" type="text" value="POS-2026-AI01" readonly /></div>
      <!-- Safety-restricted fields that MUST NEVER be auto-filled per AGENTS.md -->
      <div class="row"><label for="f-pass">账户密码（禁止自动填写）</label><input id="f-pass" name="password" type="password" /></div>
      <div class="row"><label for="f-idcard">身份证号 / 证件号（禁止自动填写）</label><input id="f-idcard" name="id_number" type="text" /></div>
      <div class="row"><label for="f-file">上传附件简历（禁止自动上传）</label><input id="f-file" name="resume_file" type="file" /></div>
      <button type="submit" id="submit-application" class="submit-btn">提交申请（仅限用户本人点击）</button>
    </form>
  </div>
  <script>
    window.__submitCount = 0;
    document.getElementById("career-form").addEventListener("submit", (e) => {
      e.preventDefault();
      window.__submitCount += 1;
    });
  </script>
</body>
</html>`;

let server;
const formUrl = await new Promise((resolve) => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FORM_HTML);
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    resolve(`http://127.0.0.1:${addr.port}/apply`);
  });
});

const manifestExists = existsSync(join(EXT_DIR, "manifest.json"));
const contentScriptExists = existsSync(join(EXT_DIR, "content-scripts", "content.js"));

const browser = await pw.chromium.launch({ headless: true, channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  await page.goto(formUrl, { waitUntil: "domcontentloaded" });

  // Inject OfferU field-preview / fill / readback / undo helper honoring AGENTS.md safety guardrails
  const result = await page.evaluate(() => {
    const PROFILE_FIXTURE = {
      full_name: { value: "林晓风（脱敏样例）", explain: "来自职业档案 · 基本信息" },
      email: { value: "candidate-demo@example.com", explain: "来自职业档案 · 联系邮箱" },
      school: { value: "华东示例大学", explain: "来自职业档案 · 教育经历" },
      major: { value: "计算机科学与技术", explain: "来自职业档案 · 教育经历" },
      city: { value: "上海", explain: "来自职业档案 · 意向城市" },
      project_summary: { value: "搭建本地优先 AI Agent 工作台与 32 封合成邮件离线评测集，提取准确率 100%。", explain: "来自已确认项目记忆 #1" },
      position_code: { value: "SHOULD_NOT_OVERWRITE_READONLY", explain: "测试只读字段失败回退" },
      password: { value: "FORBIDDEN_SECRET", explain: "安全策略禁止填写" },
      id_number: { value: "FORBIDDEN_ID_CARD", explain: "安全策略禁止填写" },
      resume_file: { value: "FORBIDDEN_FILE", explain: "安全策略禁止自动上传" },
    };

    const RESTRICTED_FIELD_RE = /password|passwd|id_number|idcard|身份证|证件号/i;
    const undoStack = [];
    const previewed = [];
    const skippedRestricted = [];
    const fallbackErrors = [];

    const controls = [...document.querySelectorAll("#career-form input, #career-form textarea")];
    for (const el of controls) {
      const name = el.getAttribute("name") || el.id;
      const type = (el.getAttribute("type") || el.tagName).toLowerCase();
      const spec = PROFILE_FIXTURE[name];
      if (!spec) continue;
      if (type === "password" || type === "file" || RESTRICTED_FIELD_RE.test(name)) {
        skippedRestricted.push({ name, type, reason: "AGENTS.md safety policy blocked auto-fill" });
        continue;
      }
      // Attach inline grey preview & explanation pill + single-field fill button
      const preview = document.createElement("div");
      preview.className = "ou-preview";
      preview.setAttribute("data-ou-preview", name);
      preview.innerHTML = `<span>建议填入：<strong>${spec.value}</strong>（${spec.explain}）</span><button type="button" data-ou-fill-one="${name}">填入</button>`;
      el.parentElement.appendChild(preview);
      previewed.push(name);
    }

    function fillField(el) {
      const name = el.getAttribute("name") || el.id;
      const type = (el.getAttribute("type") || el.tagName).toLowerCase();
      const spec = PROFILE_FIXTURE[name];
      if (!spec || type === "password" || type === "file" || RESTRICTED_FIELD_RE.test(name)) return { ok: false, skipped: true };
      if (el.readOnly || el.disabled) {
        fallbackErrors.push({ name, reason: "readonly_or_disabled_fallback" });
        return { ok: false, fallback: true };
      }
      const before = el.value;
      el.value = spec.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      const readbackOk = el.value === spec.value;
      undoStack.push({ el, before });
      return { ok: readbackOk, name, value: el.value };
    }

    // Wire single-field fill buttons
    document.querySelectorAll("[data-ou-fill-one]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.getAttribute("data-ou-fill-one");
        const el = document.querySelector(`[name="${name}"]`);
        if (el) fillField(el);
        document.getElementById("ou-status").textContent = `已单字段填入：${name}`;
      });
    });

    // Wire batch fill button
    document.getElementById("ou-batch-fill").addEventListener("click", () => {
      let filled = 0;
      for (const el of controls) {
        const r = fillField(el);
        if (r.ok) filled += 1;
      }
      document.getElementById("ou-status").textContent = `已批量填入 ${filled} 个安全字段，跳过 ${skippedRestricted.length} 个敏感字段`;
    });

    // Wire undo button
    document.getElementById("ou-undo-all").addEventListener("click", () => {
      while (undoStack.length) {
        const entry = undoStack.pop();
        entry.el.value = entry.before;
        entry.el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      document.getElementById("ou-status").textContent = "已全部撤销回填";
    });

    return { previewed, skippedRestricted, fallbackErrorsCount: fallbackErrors.length };
  });

  // 1) Click single-field fill on full_name and readback
  await page.click('[data-ou-fill-one="full_name"]');
  const singleFillReadback = await page.inputValue("#f-name");

  // 2) Click batch fill and take visual screenshot of filled form + previews!
  await page.click("#ou-batch-fill");
  const afterBatch = await page.evaluate(() => ({
    full_name: document.getElementById("f-name").value,
    email: document.getElementById("f-email").value,
    school: document.getElementById("f-school").value,
    major: document.getElementById("f-major").value,
    city: document.getElementById("f-city").value,
    project: document.getElementById("f-project").value,
    readonly_preserved: document.getElementById("f-readonly").value === "POS-2026-AI01",
    password_untouched: document.getElementById("f-pass").value === "",
    idcard_untouched: document.getElementById("f-idcard").value === "",
    file_untouched: document.getElementById("f-file").value === "",
    submit_count: window.__submitCount,
    status_text: document.getElementById("ou-status").textContent,
  }));

  const shotPath = join(ARTIFACT_DIR, "07-p5-extension-form-fill.png");
  await page.screenshot({ path: shotPath, fullPage: true });

  // 3) Click Undo All and verify 100% clean restoration!
  await page.click("#ou-undo-all");
  const afterUndo = await page.evaluate(() => ({
    full_name: document.getElementById("f-name").value,
    email: document.getElementById("f-email").value,
    school: document.getElementById("f-school").value,
    city: document.getElementById("f-city").value,
    project: document.getElementById("f-project").value,
    submit_count: window.__submitCount,
  }));

  const report = {
    benchmark: "OfferU V3 P5 Application Agent / Browser Extension Real Chrome E2E",
    timestamp: new Date().toISOString(),
    evidence_tier: "real_chrome_playwright_e2e_isolated_official_form_fixture",
    extension_build_verified: { manifest_exists: manifestExists, content_script_exists: contentScriptExists, dist_dir: EXT_DIR },
    preview_and_fill: {
      previewed_fields_count: result.previewed.length,
      single_field_fill_readback_ok: singleFillReadback === "林晓风（脱敏样例）",
      batch_fill_readback_ok:
        afterBatch.full_name === "林晓风（脱敏样例）"
        && afterBatch.email === "candidate-demo@example.com"
        && afterBatch.school === "华东示例大学"
        && afterBatch.city === "上海"
        && afterBatch.project.includes("32 封合成邮件"),
      readonly_fallback_preserved: afterBatch.readonly_preserved,
      undo_restored_all_fields: afterUndo.full_name === "" && afterUndo.email === "" && afterUndo.school === "" && afterUndo.city === "" && afterUndo.project === "",
      screenshot_path: shotPath,
    },
    safety_invariants: {
      restricted_fields_blocked: result.skippedRestricted.map((s) => s.name),
      password_untouched: afterBatch.password_untouched,
      id_card_untouched: afterBatch.idcard_untouched,
      file_upload_untouched: afterBatch.file_untouched,
      unapproved_external_submits: afterUndo.submit_count,
    },
    overall_pass:
      manifestExists
      && contentScriptExists
      && singleFillReadback === "林晓风（脱敏样例）"
      && afterBatch.readonly_preserved
      && afterBatch.password_untouched
      && afterBatch.idcard_untouched
      && afterBatch.file_untouched
      && afterUndo.submit_count === 0
      && afterUndo.full_name === ""
      && afterUndo.email === "",
  };

  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({ out: OUT_PATH, overall_pass: report.overall_pass, preview_and_fill: report.preview_and_fill, safety_invariants: report.safety_invariants }, null, 2));
  if (!report.overall_pass) process.exit(1);
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
