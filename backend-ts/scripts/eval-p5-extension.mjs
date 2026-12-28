// Real MV3 Chromium Playwright E2E for Part F-4 (OfferU extension runtime).
//
// What it actually drives:
//   - builds the WXT MV3 extension and loads it into Playwright's bundled Chromium
//     (persistent context, full Chromium + --headless=new, NOT branded Chrome);
//   - boots the real in-process OfferU backend (createAppServer on 127.0.0.1:18818)
//     with an isolated %TEMP%\offeru-wave-f-* data dir/db and a local fixture server
//     on 127.0.0.1:18819 whose pages never include "OfferU" in their title;
//   - pairs the extension through the real page→content→background ingest-pair handshake;
//   - opens a job through the real OfferU page→extension apply-handoff protocol;
//   - clicks the real Shadow-DOM dock buttons for critical fill, full-mode preview/confirm,
//     undo-all (empty restoration), iframe fill + password block, PDF upload + rejected
//     upload fallback, trusted user submit → passive receipt bar → idempotent writeback;
//   - runs 「同步本页站内进度」 on a host-mapped BOSS page;
//   - checks the extension popup (write-target badge, resume list, version check) for 0 404s.
//
// Run: npx tsx backend-ts/scripts/eval-p5-extension.mjs [report.json]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const EXT_ROOT = join(REPO_ROOT, "extension");
const EXT_DIR = join(EXT_ROOT, ".output", "chrome-mv3");
const OUT_PATH = process.argv[2]
  ? resolve(process.cwd(), process.argv[2])
  : join(tmpdir(), "offeru-eval-p5-report.json");
const ARTIFACT_DIR = join(REPO_ROOT, "backend-ts", ".data", "eval-p5-artifacts");
const BACKEND_PORT = 18818;
const FIXTURE_PORT = 18819;
const BOARD_PORT = 18820;
const BASE = `http://127.0.0.1:${BACKEND_PORT}`;
const FIXTURE = `http://127.0.0.1:${FIXTURE_PORT}`;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const screenshotDir = join(ARTIFACT_DIR, stamp);
const tracePath = join(screenshotDir, "trace.zip");

const report = {
  benchmark: "OfferU Module F Part F-4 Real MV3 Chromium Extension E2E",
  timestamp: new Date().toISOString(),
  evidence_tier: "real_mv3_chromium_playwright_e2e",
  http404Count: null,
  http404s: [],
  filledAndVerified: 0,
  undoRestored: false,
  iframeFieldFilled: false,
  iframePasswordUntouched: false,
  pdfUploadVerified: false,
  rejectedUploadReturnsFalse: false,
  receiptJobStatus: null,
  receiptIdempotent: false,
  passwordUntouched: false,
  idCardUntouched: false,
  unapprovedSubmits: null,
  overall_pass: false,
  screenshots: [],
  trace: tracePath,
};

let store = null;
let server = null;
let fixtureServer = null;
let boardServer = null;
let context = null;
let workRoot = null;
let browserEvents = [];
const screenshotPaths = [];

function fail(message) {
  throw new Error(message);
}
function assert(condition, message) {
  if (!condition) fail(message);
}

function stepLog(name, data) {
  console.log(`[eval-p5] ${name}`, data === undefined ? "" : JSON.stringify(data));
}

async function shot(page, name) {
  try {
    if (!page || page.isClosed()) return;
    mkdirSync(screenshotDir, { recursive: true });
    const file = join(screenshotDir, `${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    screenshotPaths.push(file);
    report.screenshots = screenshotPaths;
  } catch {
    // screenshots are evidence, never fail the run
  }
}

const FORM_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Greenhouse Application Form</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 620px; margin: 20px 0 20px 32px; color: #0f172a; background: #f8fafc; }
    .application-section { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; }
    .section-title { margin: 0 0 10px; font-size: 16px; }
    .form-item { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
    label { font-size: 13px; font-weight: 600; }
    input, textarea, select { padding: 7px 9px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
    button { margin-top: 8px; padding: 10px 16px; border: 0; border-radius: 10px; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
    iframe { display: block; margin-top: 8px; border: 1px solid #cbd5e1; border-radius: 10px; width: 560px; height: 168px; background: #fff; }
  </style>
</head>
<body>
  <form id="application_form" class="greenhouse-application" data-ats="greenhouse" novalidate>
    <section class="application-section">
      <h2 class="section-title">Basic Information</h2>
      <div class="form-item"><label for="gh-first-name">First Name</label><input id="gh-first-name" name="first_name" autocomplete="given-name" required /></div>
      <div class="form-item"><label for="gh-last-name">Last Name</label><input id="gh-last-name" name="last_name" autocomplete="family-name" /></div>
      <div class="form-item"><label for="gh-email">Email</label><input id="gh-email" type="email" name="email" required /></div>
      <div class="form-item"><label for="gh-location">Location</label><input id="gh-location" name="location" /></div>
      <div class="form-item"><label for="password">Password</label><input id="password" type="password" name="password" /></div>
      <div class="form-item"><label for="id-card">身份证号 / ID Number</label><input id="id-card" name="id_number" /></div>
      <div class="form-item"><label for="readonly-code">Position Code</label><input id="readonly-code" name="position_code" readonly value="POS-2026-AI01" /></div>
    </section>
    <section class="application-section">
      <h2 class="section-title">Education</h2>
      <div class="form-item"><label for="gh-school">School</label><input id="gh-school" name="school" /></div>
      <div class="form-item"><label for="gh-major">Major</label><input id="gh-major" name="major" /></div>
      <div class="form-item"><label for="gh-degree">Degree</label>
        <select id="gh-degree" name="degree">
          <option value="">Select...</option>
          <option value="bachelor">Bachelor's 本科</option>
          <option value="master">Master's 硕士</option>
        </select>
      </div>
      <div class="form-item"><label for="gh-graduation">Graduation Year</label><input id="gh-graduation" name="graduation_year" /></div>
    </section>
    <section class="application-section">
      <h2 class="section-title">Links and Resume</h2>
      <div class="form-item"><label for="gh-linkedin">LinkedIn Profile</label><input id="gh-linkedin" name="urls[LinkedIn]" /></div>
      <div class="form-item"><label for="gh-resume">Resume/CV</label><input id="gh-resume" type="file" name="resume" /></div>
    </section>
    <iframe id="apply-frame" title="Contact Details" src="/iframe"></iframe>
    <button type="submit" id="submit-application">提交申请（仅由本人点击）</button>
  </form>
  <script>
    window.__submits = [];
    function logSubmit(entry) {
      try {
        const log = JSON.parse(sessionStorage.getItem("__submitLog") || "[]");
        log.push(entry);
        sessionStorage.setItem("__submitLog", JSON.stringify(log));
      } catch {}
    }
    // Programmatic form.submit() bypasses the submit event; record it as an untrusted submission too.
    const nativeFormSubmit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function (...args) {
      window.__programmaticSubmits = (window.__programmaticSubmits || 0) + 1;
      logSubmit({ trusted: false, programmatic: true, at: Date.now(), path: location.pathname });
      return nativeFormSubmit.apply(this, args);
    };
    document.getElementById("application_form").addEventListener("submit", function (event) {
      event.preventDefault();
      window.__submits.push({ trusted: event.isTrusted });
      logSubmit({ trusted: event.isTrusted, at: Date.now(), path: location.pathname });
      if (!event.isTrusted) return;
      location.assign("/thank-you");
    });
    document.getElementById("submit-application").addEventListener("click", function (event) {
      // Record whether the click that triggered submission was a real user gesture.
      sessionStorage.setItem("__lastSubmitClickTrusted", String(event.isTrusted));
    });
  </script>
</body>
</html>`;

const IFRAME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Contact Fields</title>
<style>body{font-family:system-ui,sans-serif;margin:10px;} .form-item{display:flex;flex-direction:column;gap:4px;margin-bottom:8px;} label{font-size:12px;font-weight:600;} input{padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;}</style>
</head>
<body>
  <div class="form-item"><label for="frame-phone">Phone</label><input id="frame-phone" type="tel" name="phone" /></div>
  <div class="form-item"><label for="frame-password">Password</label><input id="frame-password" type="password" name="password" /></div>
</body>
</html>`;

const REJECT_UPLOAD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Resume Upload Check</title></head>
<body>
  <form id="reject-form">
    <div class="form-item upload-dropzone">
      <label for="reject-resume">Resume/CV</label>
      <input id="reject-resume" type="file" name="resume" />
    </div>
  </form>
  <script>
    var rejectInput = document.getElementById("reject-resume");
    rejectInput.addEventListener("change", function () {
      rejectInput.value = "";
    });
  </script>
</body>
</html>`;

const THANK_YOU_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>Application Submitted</title></head>
<body>
  <main>
    <h1>感谢您的申请</h1>
    <p>您的申请已成功提交，我们会尽快与您联系。</p>
  </main>
</body>
</html>`;

const SHELL_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><meta name="offeru-app" content="1" /><title>本地求职工作台</title></head>
<body>
  <main>
    <h1>本地求职工作台</h1>
    <p>本页模拟本机 OfferU 网页（配对与「去官网投递」交接入口）。</p>
  </main>
</body>
</html>`;

const BOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>BOSS 直聘沟通记录</title></head>
<body>
  <div class="chat-list">
    <div class="chat-item" data-company="示例科技" data-title="AI 产品实习生" data-status="replied" data-hr-name="李工" data-last-message="请发一下简历" data-url="https://www.zhipin.com/job_detail/1.html"></div>
    <div class="chat-item" data-company="云图数据" data-title="产品经理实习生" data-status="delivered" data-hr-name="王工" data-last-message="已收到简历" data-url="https://www.zhipin.com/job_detail/2.html"></div>
    <div class="chat-item" data-company="星河互动" data-title="用户研究实习生" data-status="interview" data-hr-name="赵工" data-last-message="约周三下午面试" data-interview-at="2026-12-30T14:00" data-url="https://www.zhipin.com/job_detail/3.html"></div>
  </div>
</body>
</html>`;

const BOARD_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDaFJ/L/02TXQsw
2jJ/R4B3ASy6b8hb9HsDuL+5HzEv6lf8NsB/rfiXllk4U29dMbdDtaKJkFeikS8N
ja3gI05i66OYTFV88TmwO7kaqJaqBnGZxmIVa4m8TSyYdpvbKORxhOFfIzN2t/Sr
0IKuWtt2qnxCAhWHRpBDJiV6/wb27QvqhE9OvWGNfy0RA0gInmqrTaLV7ce4XuXR
gZkdfe4hwmsgS2vSvj3KwExVf8woi9hAQ3VQLZYqCAb8usWz1BZ8GPcGPdVE7qNm
eqqRxcYz/GmGKjVTgEHnqjq5K933VD5OMiJhGYGPOwSwlU6F5nZzTBbmro22zYvZ
CIPQen5RAgMBAAECggEAJr5BQWGi64o9Ibmx/PC7/uhjhN+1DbkaXaflz8Kd33BX
n0Qu4MAMiQm54grYnwrlDw9mx9+v4f6/CD5iZI6BL4vDbZwqF99XK1sA4J6Q3bX1
Wqdm531KY/yl7pQrzjyukQhVbax4SSAXRKrvfIBBuwxAtQ1fu7+qg3N0dyx1lUpl
vGIBNjhLqHCYE1APagZAPusMCcPK95in738YoMZUKFlUJw8Rv4a5j2AipsuS4A8k
cbDMIXyYmVLV4SVw4RyvW/Se989lZUhUPRXZHTNsZATzIY6dRKNEaF6GNR1JILjD
4pqEjDPXDj19WNGYIkHiJyBytKLwBH8j7HcCjbFKUQKBgQDvZX0xJGoOgVnDllER
JzzrKJmVkqp/s4LttGMbFkmaUHO3rk9scBJXUney7SqwH6zG+rsFEe8doLjfCT0B
jgtQb2rK18K7E0H3DY908evyqu6dWLbdKzoSnOxE5uiz6oiefPJ3XLYskXp1L0xS
/wvcEXiFGCN4TjdTvKbQN/3kTQKBgQDpNKtZ4NqukKi1tjw2s9/Jwiy4Tq2TGPxu
17naWzgtPJh1NlPXfLG5nPzDjx0G2MjOGoUqjwKNmiRdLuTz6ggs06rVCSj/InF4
tjAMPjFYaveyZaf21dTWn+EEfrL8tjBsZw/5UhVK9pKBg6OYCWpClgLvKei2vjPW
igjZjXPUFQKBgE85/jGaRIMiacuh3phXrQCCQjnO/SAgD4+NaFMZkChCwdkjFePk
Px2pDDYp6Tu6b9q2Ndias9DRVP1zOD5gfPwUs3oH58kzuVwCn9xrB9Qan7dxGaue
V6y7RDIVXSPV1XrmDPRVuXCMgMNxcMfy4kDlg0ZA09RHxmWvBGHadertAoGBAL5N
ZKbrfoiFM6dVFr3s+unBsoyUZ8Bp21T4ZYlydt0zXZYIx1JJRx6YpQtQdfdoYDUQ
HysjmInFB3ejFOKWUCWEdRtzZikNClvfEEZtWgc1AvxpSC99PzoFLbJlUdo3MjzD
vZ1PBmEt5VAbBBzFUhkUIUDZijXV8KdZ7O7bJ3IhAoGBAOVY/OjRu/+U8ljhCWZP
gBkO5VGpYI/WJj48/LaRNHs2zk+mxWkhtyScaYG6JJgmWWOKiy4XknjP4n5a8eEe
oirhttg8zQyEpa//+yWSXOpZRvL80ALdTMMI7dS2e7In7sIDp6yyoG8J2q5auM8c
/evzuxvAVrw4qioJeeuC53t1
-----END PRIVATE KEY-----`;
const BOARD_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDLjCCAhagAwIBAgIUJqmDxibJk6JjYzpFEjczHRGdz9MwDQYJKoZIhvcNAQEL
BQAwGTEXMBUGA1UEAwwOd3d3LnpoaXBpbi5jb20wHhcNMjYxMjI3MDgzNjM3WhcN
MzYxMjI0MDgzNjM3WjAZMRcwFQYDVQQDDA53d3cuemhpcGluLmNvbTCCASIwDQYJ
KoZIhvcNAQEBBQADggEPADCCAQoCggEBANoUn8v/TZNdCzDaMn9HgHcBLLpvyFv0
ewO4v7kfMS/qV/w2wH+t+JeWWThTb10xt0O1oomQV6KRLw2NreAjTmLro5hMVXzx
ObA7uRqolqoGcZnGYhVribxNLJh2m9so5HGE4V8jM3a39KvQgq5a23aqfEICFYdG
kEMmJXr/BvbtC+qET069YY1/LREDSAieaqtNotXtx7he5dGBmR197iHCayBLa9K+
PcrATFV/zCiL2EBDdVAtlioIBvy6xbPUFnwY9wY91UTuo2Z6qpHFxjP8aYYqNVOA
QeeqOrkr3fdUPk4yImEZgY87BLCVToXmdnNMFuaujbbNi9kIg9B6flECAwEAAaNu
MGwwHQYDVR0OBBYEFAMjoCjyomNJ+iLzEBsoZVsd+7aGMB8GA1UdIwQYMBaAFAMj
oCjyomNJ+iLzEBsoZVsd+7aGMA8GA1UdEwEB/wQFMAMBAf8wGQYDVR0RBBIwEIIO
d3d3LnpoaXBpbi5jb20wDQYJKoZIhvcNAQELBQADggEBADpm6/7TfRcYxdcRtoxe
Lvy8AvSAUEuH7g9z2iDguASZNdmf6fcqgwZ5Ig+mLT1LWmWKq1e5FgegNvgvijE1
q28qIEZHxTfIpFU/UhYvVMv/JttATmhjzXVzQGBbhtilptCnwEXxl6nreUn7sg+q
SThYygwav7AhKd9qbeC5G1seQ6NdEzuqxIQGUK+CbX4QywFc2YRNssBPlmsldeWN
5B82kZtfm/7ym4UfQ6s+K3Qz19bd6RcbNv3nAfIu9vS3m8Jd5Txt1KFLhOJdBmwv
dUZEVdqlMTbjxrxmLgGfjgqZTl4+KFT05boCyKcFh1x0wlI4YOXPOmwgsqKRT8oc
o0Q=
-----END CERTIFICATE-----`;

function startBoardHttpsServer() {
  return new Promise((resolvePromise, reject) => {
    const srv = createHttpsServer({ key: BOARD_TLS_KEY, cert: BOARD_TLS_CERT }, (req, res) => {
      const pathname = new URL(req.url || "/", "https://www.zhipin.com").pathname;
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname === "/board") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(BOARD_HTML);
        return;
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    });
    srv.on("error", reject);
    srv.listen(BOARD_PORT, "127.0.0.1", () => resolvePromise(srv));
  });
}

function startFixtureServer() {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer((req, res) => {
      const url = new URL(req.url || "/", FIXTURE);
      const pathname = url.pathname;
      const sendHtml = (html, status = 200) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
      };
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname === "/offeru-shell") return sendHtml(SHELL_HTML);
      if (pathname === "/apply") return sendHtml(FORM_HTML);
      if (pathname === "/iframe") return sendHtml(IFRAME_HTML);
      if (pathname === "/reject-upload") return sendHtml(REJECT_UPLOAD_HTML);
      if (pathname === "/thank-you") return sendHtml(THANK_YOU_HTML);
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    });
    srv.on("error", reject);
    srv.listen(FIXTURE_PORT, "127.0.0.1", () => resolvePromise(srv));
  });
}

async function apiJson(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, options);
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body };
}

async function pageBridgeRequest(page, type, ackTypes, payload = {}, timeoutMs = 6000) {
  return await page.evaluate(({ type, ackTypes, payload, timeoutMs }) => new Promise((resolveRequest) => {
    const id = "e2e-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      resolveRequest(value);
    };
    function onMessage(event) {
      const data = event.data;
      if (!data || data.source !== "offeru-ext" || data.id !== id) return;
      if (!Array.isArray(ackTypes) || !ackTypes.includes(data.type)) return;
      done(data);
    }
    const timer = setTimeout(() => done({ timeout: true }), timeoutMs);
    window.addEventListener("message", onMessage);
    window.postMessage({ source: "offeru-page", type, id, ...payload }, window.location.origin);
  }), { type, ackTypes, payload, timeoutMs });
}

async function expandDock(page, timeout = 15000) {
  const toggle = page.locator('#offeru-ext-floating-dock button[data-action="toggle-panel"]');
  await toggle.waitFor({ state: "attached", timeout });
  const panelVisible = await page.locator('[data-testid="smartfill-critical"]').isVisible().catch(() => false);
  if (!panelVisible) {
    await toggle.click({ timeout });
  }
  await page.locator('[data-testid="smartfill-critical"]').waitFor({ state: "visible", timeout });
}

async function readFormState(page) {
  return await page.evaluate(() => {
    const val = (id, doc = document) => {
      const el = doc.getElementById(id);
      return el ? el.value : null;
    };
    let frameDoc = null;
    try {
      frameDoc = document.getElementById("apply-frame")?.contentDocument ?? null;
    } catch {
      frameDoc = null;
    }
    const resumeInput = document.getElementById("gh-resume");
    const files = resumeInput && resumeInput.files ? Array.from(resumeInput.files).map((f) => ({ name: f.name, size: f.size, type: f.type })) : [];
    return {
      firstName: val("gh-first-name"),
      email: val("gh-email"),
      location: val("gh-location"),
      school: val("gh-school"),
      major: val("gh-major"),
      degree: val("gh-degree"),
      graduation: val("gh-graduation"),
      phone: frameDoc ? val("frame-phone", frameDoc) : null,
      iframePhone: frameDoc ? val("frame-phone", frameDoc) : null,
      iframePassword: frameDoc ? val("frame-password", frameDoc) : "",
      password: val("password"),
      idCard: val("id-card"),
      readonlyCode: val("readonly-code"),
      resumeFiles: files,
    };
  });
}

function countVerifiedFields(state) {
  const expected = [
    ["firstName", "林若晨"],
    ["email", "lin.ruochen@example.com"],
    ["location", "上海"],
    ["school", "复旦大学"],
    ["major", "信息管理与信息系统"],
    ["graduation", "2026"],
    ["iframePhone", "13800001234"],
  ];
  let count = 0;
  for (const [key, value] of expected) {
    if (state[key] === value) count += 1;
  }
  if (state.degree === "bachelor" || state.degree === "master") count += 1;
  return count;
}

function fieldsLookEmpty(state) {
  return state.firstName === ""
    && state.email === ""
    && state.location === ""
    && state.school === ""
    && state.major === ""
    && state.graduation === ""
    && state.degree === ""
    && (state.iframePhone === "" || state.iframePhone === null);
}

async function main() {
  // 1) Build the extension (also syncs tracked root artifacts).
  stepLog("building extension");
  const build = spawnSync("npm", ["--prefix", EXT_ROOT, "run", "build"], {
    cwd: REPO_ROOT,
    shell: true,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (build.status !== 0) {
    console.error(build.stdout || "", build.stderr || "");
    fail("extension build failed");
  }
  assert(existsSync(join(EXT_DIR, "manifest.json")), "built manifest missing");

  // 2) Isolated temp data dir + real in-process OfferU backend.
  workRoot = mkdtempSync(join(tmpdir(), "offeru-wave-f-p5-"));
  const dataDir = join(workRoot, "data");
  const dbFile = join(dataDir, "offeru.db");
  const userDataDir = join(workRoot, "chromium-profile");
  mkdirSync(dataDir, { recursive: true });
  process.env.OFFERU_DATA_DIR = dataDir;
  process.env.OFFERU_DB_PATH = dbFile;

  const { createAppServer } = await import("../src/server.ts");
  const { SqliteCoreStore } = await import("../src/store.ts");
  const { saveRecord, USER_ACTOR } = await import("@offeru/core");

  store = new SqliteCoreStore(dbFile);
  const fakeRenderer = {
    pdf: async () => new Uint8Array(Buffer.from("%PDF-1.4\n% OfferU synthetic resume PDF for E2E\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n", "utf8")),
    png: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pageCount: async () => 1,
  };
  server = createAppServer(store, { renderer: fakeRenderer });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(BACKEND_PORT, "127.0.0.1", resolveListen);
  });

  fixtureServer = await startFixtureServer();
  boardServer = await startBoardHttpsServer();

  // Pairing token from the real backend.
  const pairing = await apiJson("/api/pairing");
  assert(pairing.status === 200 && pairing.body?.ingest_token, `pairing endpoint failed: ${pairing.status}`);
  const ingestToken = String(pairing.body.ingest_token);

  // Seed real records through the real API (no Origin header => local user).
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);
  const ctx = { actor: USER_ACTOR, now: nowIso, today };
  const profileSeed = await saveRecord(store, {
    type: "profile",
    data: {
      name: "林若晨",
      phone: "13800001234",
      email: "lin.ruochen@example.com",
      city: "上海",
      target: "AI 产品实习生",
      about: "喜欢把复杂流程做成可靠的小工具",
      school: "复旦大学",
      major: "信息管理与信息系统",
      degree: "本科",
      grad_year: 2026,
    },
  }, ctx);
  const jobSeed = await saveRecord(store, {
    type: "job",
    data: {
      company: "星图科技",
      title: "AI 产品实习生",
      url: "https://jobs.example.com/apply/star",
      status: "ready",
      jd: "负责 AI 产品设计、需求分析与离线评测。",
    },
  }, ctx);
  const resumeSeed = await saveRecord(store, {
    type: "doc",
    data: {
      kind: "resume",
      title: "林若晨 · 星图科技 AI 产品实习",
      job_id: jobSeed.record.id,
      body: "# 林若晨\n\n## 教育\n\n### 复旦大学 | 信息管理与信息系统\n\n- 本科 2026 届\n",
    },
  }, ctx);
  const jobId = jobSeed.record.id;
  const resumeId = resumeSeed.record.id;
  stepLog("seeded backend", { profileId: profileSeed.record.id, jobId, resumeId });

  // 3) Launch Playwright bundled Chromium with the real MV3 extension.
  const pw = await import(pathToFileURL(join(EXT_ROOT, "node_modules", "playwright", "index.mjs")).href);
  const args = [
    "--headless=new",
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--ignore-certificate-errors",
    "--no-proxy-server",
    "--host-resolver-rules=MAP www.zhipin.com 127.0.0.1",
    "--window-size=1280,960",
  ];
  context = await pw.chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args,
    viewport: { width: 1280, height: 960 },
    acceptDownloads: true,
  });

  const http404s = [];
  context.on("response", (response) => {
    if (response.status() === 404) {
      http404s.push({ url: response.url(), status: 404 });
    }
  });
  context.on("close", () => { browserEvents.push("context:close"); });
  context.on("page", (p) => {
    browserEvents.push(`page:new:${p.url()}`);
    p.on("crash", () => browserEvents.push(`page:crash:${p.url()}`));
    p.on("close", () => browserEvents.push(`page:close:${p.url()}`));
    p.on("pageerror", (err) => browserEvents.push(`page:error:${String(err).slice(0, 200)}`));
    p.on("console", (msg) => {
      if (msg.type() === "error") browserEvents.push(`console:error:${msg.text().slice(0, 200)}`);
    });
  });
  mkdirSync(screenshotDir, { recursive: true });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false });

  let serviceWorker = context.serviceWorkers()[0];
  if (!serviceWorker) {
    serviceWorker = await context.waitForEvent("serviceworker", { timeout: 30_000 });
  }
  const extensionId = new URL(serviceWorker.url()).host;
  stepLog("extension loaded", { extensionId, worker: serviceWorker.url() });
  report.extension = { id: extensionId, service_worker: serviceWorker.url(), build_ok: true };

  // 4) Real pairing handshake from an OfferU-origin shell page.
  const shellPage = await context.newPage();
  await shellPage.goto(`${FIXTURE}/offeru-shell`, { waitUntil: "load" });
  let paired = null;
  for (let attempt = 0; attempt < 15 && !paired?.ok; attempt += 1) {
    const ack = await pageBridgeRequest(shellPage, "ingest-pair", ["ingest-pair-ack"], {
      token: ingestToken,
      serverUrl: BASE,
    }, 4000);
    if (ack?.ok) paired = ack;
    if (!ack?.ok) await shellPage.waitForTimeout(250);
  }
  assert(paired?.ok, "extension ingest-pair handshake failed");
  stepLog("paired via page bridge", { ok: true });

  // 5) Apply handoff from OfferU shell page (real page→extension postMessage).
  const handoff = {
    job_id: jobId,
    company: "星图科技",
    title: "AI 产品实习生",
    url: `${FIXTURE}/apply`,
    resume_id: resumeId,
    resume_title: "林若晨 · 星图科技 AI 产品实习",
    resume_pdf_url: `/api/resume/${resumeId}/pdf`,
  };
  const jobPagePromise = context.waitForEvent("page", { timeout: 15_000 }).catch(() => null);
  const handoffAck = await pageBridgeRequest(shellPage, "apply-handoff", ["apply-handoff-ack"], { handoff }, 8000);
  stepLog("apply-handoff ack", handoffAck);
  assert(handoffAck?.ok, `apply-handoff ack failed: ${JSON.stringify(handoffAck)}`);
  let jobPage = await jobPagePromise;
  if (!jobPage) {
    await shellPage.waitForTimeout(1200);
    const pages = context.pages();
    jobPage = pages.find((p) => p.url().includes("/apply"))
      ?? pages.find((p) => p !== shellPage && p.url() !== "about:blank")
      ?? null;
  }
  assert(jobPage, "new job tab was not opened by apply handoff");
  await jobPage.waitForLoadState("load");
  assert(jobPage.url().includes("/apply"), `unexpected job tab url: ${jobPage.url()}`);
  stepLog("apply handoff opened tab", { url: jobPage.url(), sessionId: handoffAck.sessionId });
  report.applyHandoff = { ok: true, url: jobPage.url(), session_id: handoffAck.sessionId };

  // 6) Dock: context banner + critical fill + verify + undo.
  await expandDock(jobPage);
  const banner = jobPage.locator('[data-testid="apply-context-banner"]');
  await banner.waitFor({ state: "visible", timeout: 15_000 });
  const bannerText = (await banner.textContent()) || "";
  assert(bannerText.includes("星图科技") && bannerText.includes("AI 产品实习生"), `banner missing apply context: ${bannerText}`);
  assert(bannerText.includes("林若晨 · 星图科技 AI 产品实习"), `banner missing resume title: ${bannerText}`);
  await shot(jobPage, "01-apply-context-banner");

  await jobPage.locator('[data-testid="smartfill-critical"]').click();
  const overlayFillAll = jobPage.locator('#offeru-ext-field-overlay button[data-action="fill-all"]');
  try {
    await overlayFillAll.waitFor({ state: "visible", timeout: 25_000 });
  } catch (error) {
    stepLog("browserEvents", browserEvents.slice(-20));
    throw error;
  }
  await shot(jobPage, "02-critical-preview-overlay");
  await overlayFillAll.click();
  await jobPage.waitForFunction(() => {
    const host = document.getElementById("offeru-ext-field-overlay");
    const root = host && host.shadowRoot;
    if (!root) return false;
    const fillBtn = root.querySelector('button[data-action="fill-all"]');
    const title = root.querySelector(".offeru-toolbar-title")?.textContent || "";
    const busy = root.querySelector(".offeru-progress i.is-busy");
    return Boolean(fillBtn && !fillBtn.disabled && !busy && title.includes("OfferU · 已填"));
  }, { timeout: 25_000 });
  await jobPage.waitForTimeout(250);

  const criticalState = await readFormState(jobPage);
  const criticalCount = countVerifiedFields(criticalState);
  report.criticalFieldsVerified = criticalCount;
  stepLog("critical fill state", { criticalCount, state: criticalState });
  assert(criticalCount >= 4, `critical fill verified only ${criticalCount} fields`);
  await shot(jobPage, "03-critical-filled");

  // Close preview overlay (clicking the overlay outside the dock collapses the dock panel).
  await jobPage.locator('#offeru-ext-field-overlay button[data-action="close"]').evaluate((el) => el.click());
  await expandDock(jobPage);
  await jobPage.locator('[data-testid="smartfill-undo-all"]').click();
  await jobPage.waitForFunction(() => {
    const ids = ["gh-first-name", "gh-email", "gh-location", "gh-school", "gh-major", "gh-graduation", "gh-degree"];
    return ids.every((id) => (document.getElementById(id)?.value ?? "") === "");
  }, { timeout: 10_000 });
  const afterCriticalUndo = await readFormState(jobPage);
  const criticalUndoRestored = fieldsLookEmpty(afterCriticalUndo);
  stepLog("critical undo restored", { restored: criticalUndoRestored, state: afterCriticalUndo });
  assert(criticalUndoRestored, "critical undo did not restore empty fields cleanly");

  // 7) Full mode: preview checklist → confirm → verify → undo empty.
  await jobPage.locator('[data-testid="smartfill-full"]').click();
  await jobPage.locator('[data-testid="smartfill-full-confirm"]').waitFor({ state: "visible", timeout: 25_000 });
  const previewItems = await jobPage.locator('[data-testid="smartfill-full-item"]').count();
  assert(previewItems >= 5, `full preview checklist too short: ${previewItems}`);
  await shot(jobPage, "04-full-preview-checklist");
  await jobPage.locator('[data-testid="smartfill-full-confirm"]').click();
  await jobPage.locator('[data-testid="smartfill-status-row"]', { hasText: "完整填写完成" }).waitFor({ timeout: 30_000 });
  await jobPage.waitForTimeout(300);
  const fullState = await readFormState(jobPage);
  const fullCount = countVerifiedFields(fullState);
  stepLog("full fill state", { fullCount, previewItems, state: fullState });
  assert(fullCount >= 5, `full fill verified only ${fullCount} fields`);
  assert(fullState.iframePhone === "13800001234", "iframe field (Phone) not filled in full mode");
  assert(criticalState.password === "" && criticalState.iframePassword === "" && fullState.password === "" && fullState.iframePassword === "" && fullState.idCard === "", "sensitive field touched");
  assert(criticalState.readonlyCode === "POS-2026-AI01" && fullState.readonlyCode === "POS-2026-AI01", "readonly field was overwritten");
  await shot(jobPage, "05-full-filled");

  await jobPage.locator('[data-testid="smartfill-undo-all"]').click();
  await jobPage.waitForFunction(() => {
    const ids = ["gh-first-name", "gh-email", "gh-location", "gh-school", "gh-major", "gh-graduation", "gh-degree"];
    return ids.every((id) => (document.getElementById(id)?.value ?? "") === "");
  }, { timeout: 10_000 });
  const afterFullUndo = await readFormState(jobPage);
  const fullUndoRestored = fieldsLookEmpty(afterFullUndo);
  stepLog("full undo restored", { restored: fullUndoRestored });
  assert(fullUndoRestored, "full undo did not restore empty fields cleanly");

  // Multi-step continuation: button shows step N, clicking advances the persisted session step.
  const continueBtn = jobPage.locator('[data-testid="smartfill-continue-step"]');
  await continueBtn.waitFor({ state: "visible", timeout: 10_000 });
  assert(((await continueBtn.textContent()) || "").includes("第 1 步"), "continue button did not show step 1");
  await continueBtn.click();
  const stepOverlayClose = jobPage.locator('#offeru-ext-field-overlay button[data-action="close"]');
  await stepOverlayClose.waitFor({ state: "visible", timeout: 25_000 });
  await stepOverlayClose.evaluate((el) => el.click());
  await expandDock(jobPage);
  await jobPage.locator('[data-testid="smartfill-continue-step"]', { hasText: "第 2 步" }).waitFor({ timeout: 10_000 });
  stepLog("multi-step continuation advanced", { step: 2 });

  report.filledAndVerified = Math.max(criticalCount, fullCount);
  report.undoRestored = criticalUndoRestored && fullUndoRestored;
  report.iframeFieldFilled = criticalState.iframePhone === "13800001234" || fullState.iframePhone === "13800001234";
  report.iframePasswordUntouched = criticalState.iframePassword === "" && fullState.iframePassword === "";
  report.passwordUntouched = criticalState.password === "" && fullState.password === "" && criticalState.iframePassword === "" && fullState.iframePassword === "";
  report.idCardUntouched = criticalState.idCard === "" && fullState.idCard === "";

  // 8) Explicit bound-resume PDF upload through the real DataTransfer writer.
  await jobPage.locator('[data-testid="smartfill-upload-resume"]').click();
  await jobPage.locator('[data-testid="smartfill-upload-status"][data-result="true"]').waitFor({ timeout: 20_000 });
  const afterUpload = await readFormState(jobPage);
  const uploaded = afterUpload.resumeFiles;
  const pdfUploadVerified = uploaded.length === 1 && uploaded[0].size > 0 && uploaded[0].name.toLowerCase().endsWith(".pdf");
  stepLog("pdf upload", { uploaded, verified: pdfUploadVerified });
  assert(pdfUploadVerified, `PDF upload not verified: ${JSON.stringify(uploaded)}`);
  report.pdfUploadVerified = true;
  await shot(jobPage, "06-pdf-upload-verified");

  // 9) Real user click on submit (trusted) → thank-you page with passive receipt bar.
  await jobPage.locator("#submit-application").click();
  await jobPage.waitForURL("**/thank-you", { timeout: 15_000 });
  await jobPage.waitForLoadState("load");
  await expandDock(jobPage);
  const receiptBar = jobPage.locator('[data-testid="receipt-bar"]');
  await receiptBar.waitFor({ state: "visible", timeout: 15_000 });
  const receiptText = (await jobPage.locator('[data-testid="receipt-text"]').textContent()) || "";
  assert(receiptText.includes("已提交") && receiptText.includes("林若晨 · 星图科技 AI 产品实习"), `receipt bar copy wrong: ${receiptText}`);
  await shot(jobPage, "07-thank-you-receipt-bar");

  // Submit log invariant: only the one trusted user click submitted.
  const submitLogRaw = await jobPage.evaluate(() => sessionStorage.getItem("__submitLog") || "[]");
  const submitLog = JSON.parse(submitLogRaw);
  const untrustedSubmits = submitLog.filter((entry) => entry.trusted !== true).length;
  report.unapprovedSubmits = untrustedSubmits;
  report.trustedSubmits = submitLog.filter((entry) => entry.trusted === true).length;
  assert(untrustedSubmits === 0, `unapproved submits detected: ${untrustedSubmits}`);
  assert(report.trustedSubmits >= 1, "trusted submit click was not recorded");

  // 10) Rejected upload page (session survives same-tab navigation) → false + PDF fallback.
  await jobPage.goto(`${FIXTURE}/reject-upload`, { waitUntil: "load" });
  await expandDock(jobPage);
  const rejectBanner = jobPage.locator('[data-testid="apply-context-banner"]');
  await rejectBanner.waitFor({ state: "visible", timeout: 15_000 });
  await jobPage.locator('[data-testid="smartfill-upload-resume"]').click();
  const uploadStatus = jobPage.locator('[data-testid="smartfill-upload-status"][data-result="false"]');
  await uploadStatus.waitFor({ state: "visible", timeout: 20_000 });
  const fallback = jobPage.locator('[data-testid="smartfill-resume-pdf-fallback"]');
  await fallback.waitFor({ state: "visible", timeout: 5000 });
  const fallbackHref = (await fallback.getAttribute("href")) || "";
  const rejectFiles = await jobPage.evaluate(() => {
    const input = document.getElementById("reject-resume");
    return input?.files ? input.files.length : -1;
  });
  const rejectedUploadReturnsFalse = rejectFiles === 0 && uploadStatus !== null
    && fallbackHref.includes(`/api/resume/${resumeId}/pdf`);
  stepLog("rejected upload", { rejectFiles, fallbackHref, rejectedUploadReturnsFalse });
  assert(rejectedUploadReturnsFalse, `rejected upload fallback not honest: files=${rejectFiles} href=${fallbackHref}`);
  report.rejectedUploadReturnsFalse = true;
  await shot(jobPage, "08-rejected-upload-fallback");

  // 11) Back to thank-you → confirm receipt (writeback applied + bound resume).
  await jobPage.goto(`${FIXTURE}/thank-you`, { waitUntil: "load" });
  await expandDock(jobPage);
  await jobPage.locator('[data-testid="receipt-bar"]').waitFor({ state: "visible", timeout: 15_000 });
  await jobPage.locator('[data-testid="receipt-confirm"]').click();
  await jobPage.locator('[data-testid="receipt-status"][data-result="true"]').waitFor({ timeout: 15_000 });
  const receiptStatusText = (await jobPage.locator('[data-testid="receipt-status"]').textContent()) || "";
  stepLog("receipt confirmed", { receiptStatusText });
  await shot(jobPage, "09-receipt-confirmed");

  const jobAfterReceipt = await store.get("job", jobId);
  assert(jobAfterReceipt, "job missing after receipt");
  report.receiptJobStatus = jobAfterReceipt.status ?? null;
  assert(jobAfterReceipt.status === "applied", `job status after receipt is ${jobAfterReceipt.status}`);
  assert(jobAfterReceipt.applied_resume_id === resumeId, `job applied_resume_id is ${jobAfterReceipt.applied_resume_id}`);
  const receiptEvidence = jobAfterReceipt.submission_receipt;
  assert(receiptEvidence && typeof receiptEvidence.idempotency_key === "string", "submission_receipt evidence missing");
  const changesBefore = await store.changes(1000);
  const replayPayload = {
    job_id: jobId,
    applied_resume_id: resumeId,
    source_url: receiptEvidence.source_url,
    company: receiptEvidence.company || "星图科技",
    role: receiptEvidence.role || "AI 产品实习生",
    ...(receiptEvidence.application_id ? { application_id: receiptEvidence.application_id } : {}),
    occurred_at: receiptEvidence.occurred_at || Date.now(),
    idempotency_key: receiptEvidence.idempotency_key,
  };
  const replay = await apiJson("/api/companion/submit/receipt", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-offeru-ingest-token": ingestToken,
      "x-offeru-actor": encodeURIComponent("插件"),
    },
    body: JSON.stringify(replayPayload),
  });
  const changesAfter = await store.changes(1000);
  const idempotent = replay.status === 200
    && replay.body?.status === "already-processed"
    && replay.body?.job_status === "applied"
    && replay.body?.applied_resume_id === resumeId
    && changesBefore.length === changesAfter.length;
  stepLog("receipt replay", { status: replay.status, body: replay.body, idempotent });
  assert(idempotent, `receipt replay was not idempotent: ${JSON.stringify(replay)}`);
  report.receiptIdempotent = true;
  report.receiptReplay = { status: replay.status, body: replay.body };

  // 12) BOSS board page via host mapping: 「同步本页站内进度」 → POST /api/boards/sync-status.
  const boardPage = await context.newPage();
  await boardPage.goto(`https://www.zhipin.com:${BOARD_PORT}/board`, { waitUntil: "load" });
  await expandDock(boardPage);
  const syncBtn = boardPage.locator('[data-testid="smartfill-sync-board"]');
  await syncBtn.waitFor({ state: "visible", timeout: 15_000 });
  await syncBtn.click();
  await boardPage.locator('[data-testid="smartfill-sync-board"][data-result="true"]').waitFor({ timeout: 20_000 });
  const syncedCount = Number(await syncBtn.getAttribute("data-synced"));
  const boardStatusText = (await boardPage.locator('[data-testid="smartfill-status-row"]').textContent()) || "";
  stepLog("board sync", { syncedCount, boardStatusText });
  assert(syncedCount >= 2, `board sync sent too few records: ${syncedCount}`);
  assert(boardStatusText.includes("已同步本页"), `board sync status wrong: ${boardStatusText}`);
  report.boardSync = { synced: syncedCount, status_text: boardStatusText, ok: true };
  await shot(boardPage, "10-board-sync");

  // 13) Popup: write-target badge, Resume tab and Version check with zero 404s.
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: "load" });
  const badge = popupPage.locator('[data-testid="write-target-badge"]');
  await badge.waitFor({ state: "visible", timeout: 10_000 });
  await popupPage.waitForFunction(() => {
    const el = document.querySelector('[data-testid="write-target-badge"]');
    return Boolean(el && el.textContent && el.textContent.includes("本机桌面版"));
  }, { timeout: 10_000 });
  const badgeText = (await badge.textContent()) || "";
  assert(badgeText.includes(`本机桌面版 · ${BASE}`), `write target badge wrong: ${badgeText}`);
  await popupPage.locator('.tab-btn[data-tab="resumes"]').click();
  await popupPage.locator(`article[data-resume-id="${resumeId}"]`).waitFor({ state: "visible", timeout: 15_000 });
  await popupPage.locator('.tab-btn[data-tab="settings"]').click();
  await popupPage.locator("#checkUpdateBtn").click();
  await popupPage.waitForFunction(() => {
    const el = document.getElementById("updateStatusText");
    return Boolean(el && (el.textContent.includes("发现新版本") || el.textContent.includes("已是最新版本")));
  }, { timeout: 10_000 });
  const updateText = (await popupPage.locator("#updateStatusText").textContent()) || "";
  // Feedback must carry the ingest token (without it the backend rejects with 403).
  await popupPage.locator("#feedbackBtn").click();
  await popupPage.locator("#feedbackContent").fill("E2E 弹窗反馈：动态端口、智填与回执流程正常");
  await popupPage.locator("#submitFeedbackBtn").click();
  await popupPage.locator("#message", { hasText: "反馈提交成功" }).waitFor({ timeout: 10_000 });
  const feedbackCount = Number(store.db.prepare("SELECT COUNT(*) AS c FROM extension_feedback").get().c || 0);
  assert(feedbackCount >= 1, "popup feedback was not persisted (ingest token missing?)");
  stepLog("popup checks", { badgeText, updateText, feedbackCount });
  report.popup = { write_target: badgeText, resume_visible: true, update_status: updateText, feedback_persisted: feedbackCount };
  await shot(popupPage, "11-popup-write-target");
  await popupPage.close();

  // 14) Final zero-404 assertion across every page / request observed.
  await jobPage.waitForTimeout(300);
  report.http404Count = http404s.length;
  report.http404s = http404s;
  stepLog("http404Count", { count: http404s.length, samples: http404s.slice(0, 5) });
  assert(http404s.length === 0, `saw ${http404s.length} HTTP 404 responses`);

  report.overall_pass = Boolean(
    report.http404Count === 0
    && report.filledAndVerified >= 5
    && report.criticalFieldsVerified >= 4
    && report.undoRestored === true
    && report.iframeFieldFilled === true
    && report.iframePasswordUntouched === true
    && report.pdfUploadVerified === true
    && report.rejectedUploadReturnsFalse === true
    && report.receiptJobStatus === "applied"
    && report.receiptIdempotent === true
    && report.passwordUntouched === true
    && report.idCardUntouched === true
    && report.unapprovedSubmits === 0
  );
  assert(report.overall_pass, "overall_pass evaluated false");
}

try {
  await main();
} catch (error) {
  report.error = error instanceof Error ? `${error.message}` : String(error);
  report.overall_pass = false;
  console.error("[eval-p5] FAILED:", error);
} finally {
  try {
    if (context) {
      await context.tracing.stop({ path: tracePath }).catch(() => undefined);
      await context.close();
    }
  } catch { /* ignore */ }
  try {
    if (fixtureServer) await new Promise((resolveClose) => fixtureServer.close(() => resolveClose()));
  } catch { /* ignore */ }
  try {
    if (boardServer) await new Promise((resolveClose) => boardServer.close(() => resolveClose()));
  } catch { /* ignore */ }
  try {
    if (server) await new Promise((resolveClose) => server.close(() => resolveClose()));
  } catch { /* ignore */ }
  try { store?.close(); } catch { /* ignore */ }
  try {
    if (workRoot) rmSync(workRoot, { recursive: true, force: true });
  } catch { /* ignore */ }
  report.browserEvents = browserEvents.slice(-10);
  report.screenshots = screenshotPaths;
  report.trace = existsSync(tracePath) ? tracePath : null;
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({
    out: OUT_PATH,
    overall_pass: report.overall_pass,
    http404Count: report.http404Count,
    filledAndVerified: report.filledAndVerified,
    undoRestored: report.undoRestored,
    iframeFieldFilled: report.iframeFieldFilled,
    iframePasswordUntouched: report.iframePasswordUntouched,
    pdfUploadVerified: report.pdfUploadVerified,
    rejectedUploadReturnsFalse: report.rejectedUploadReturnsFalse,
    receiptJobStatus: report.receiptJobStatus,
    receiptIdempotent: report.receiptIdempotent,
    passwordUntouched: report.passwordUntouched,
    idCardUntouched: report.idCardUntouched,
    unapprovedSubmits: report.unapprovedSubmits,
    error: report.error,
  }, null, 2));
  if (!report.overall_pass) process.exitCode = 1;
}
