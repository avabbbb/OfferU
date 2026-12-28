import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const EXT_ROOT = resolve(import.meta.dirname, "..");
const WXT_OUTPUT = join(EXT_ROOT, ".output", "chrome-mv3");
const STATIC_DIR = join(EXT_ROOT, "static");

const SYNC_TARGETS = [
  "manifest.json",
  "background.js",
  "popup.html",
  "content-scripts",
  "assets",
  "chunks",
  "offscreen",
];

const STATIC_SYNC_TARGETS = ["popup.css"];
const REQUIRED_OUTPUTS = ["manifest.json", "background.js", "popup.html", "content-scripts", "chunks"];

if (!existsSync(WXT_OUTPUT)) {
  console.error("[sync-root-build] WXT output not found:", WXT_OUTPUT);
  console.error("[sync-root-build] Run 'wxt build' first.");
  process.exit(1);
}

const missingRequiredOutputs = REQUIRED_OUTPUTS.filter(
  (target) => !existsSync(join(WXT_OUTPUT, target)),
);
if (missingRequiredOutputs.length > 0) {
  console.error(
    "[sync-root-build] Required WXT output is missing:",
    missingRequiredOutputs.join(", "),
  );
  console.error(
    "[sync-root-build] Refusing to leave a stale extension root. Fix the WXT build first.",
  );
  process.exit(1);
}

const popupContent = readFileSync(join(WXT_OUTPUT, "popup.html"), "utf8");
const backgroundContent = readFileSync(join(WXT_OUTPUT, "background.js"), "utf8");
const popupScriptSources = Array.from(
  popupContent.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi),
  (match) => match[1],
);
const popupRuntimeContent = popupScriptSources.reduce((content, source) => {
  const relativeSource = source.replace(/^\/+/, "");
  const scriptPath = resolve(WXT_OUTPUT, relativeSource);
  const outputRoot = `${resolve(WXT_OUTPUT)}${sep}`;
  if (!scriptPath.startsWith(outputRoot) || !existsSync(scriptPath)) {
    return content;
  }
  return `${content}\n${readFileSync(scriptPath, "utf8")}`;
}, popupContent);
const requiredPopupMarkers = [
  // Dynamic-port readiness marker (replaces the stale fixed "7410" marker):
  // the Write Target badge is rendered from the verified local server origin.
  "本机桌面版",
  "OfferU 网页服务未启动",
  "AbortController",
  "redirect",
  "download_url",
  "更新地址不安全",
  "https:",
];
const missingPopupMarkers = requiredPopupMarkers.filter((marker) => !popupRuntimeContent.includes(marker));
if (missingPopupMarkers.length > 0) {
  console.error(
    "[sync-root-build] Popup output is missing the dynamic-port write-target readiness guard:",
    missingPopupMarkers.join(", "),
  );
  console.error(
    "[sync-root-build] Refusing to sync a stale popup that could open an unreachable browser tab.",
  );
  process.exit(1);
}

const requiredBackgroundMarkers = [
  "127.0.0.1:8766",
  "api/profile?_ts=",
  "x-offeru-ingest-token",
  "OfferU",
  "redirect",
];
const missingBackgroundMarkers = requiredBackgroundMarkers.filter(
  (marker) => !backgroundContent.includes(marker),
);
if (missingBackgroundMarkers.length > 0) {
  console.error(
    "[sync-root-build] Background output is missing the fixed local backend guard:",
    missingBackgroundMarkers.join(", "),
  );
  console.error(
    "[sync-root-build] Refusing to sync a stale background that could target the wrong local service.",
  );
  process.exit(1);
}

for (const target of SYNC_TARGETS) {
  const src = join(WXT_OUTPUT, target);
  const dest = join(EXT_ROOT, target);

  if (!existsSync(src)) {
    console.warn("[sync-root-build] Skip missing:", target);
    continue;
  }

  rmSync(dest, { recursive: true, force: true });
  if (target === "popup.html") {
    const normalizedPopup = readFileSync(src, "utf8").replace(
      /(\b(?:src|href)=["'])\/(?=(?:chunks|assets)\/)/g,
      "$1",
    );
    writeFileSync(dest, normalizedPopup, "utf8");
  } else {
    cpSync(src, dest, { recursive: true, force: true });
  }
  console.log("[sync-root-build] Synced:", target);
}

for (const target of STATIC_SYNC_TARGETS) {
  const src = join(STATIC_DIR, target);
  const dest = join(EXT_ROOT, target);

  if (!existsSync(src)) {
    console.warn("[sync-root-build] Skip missing static:", target);
    continue;
  }

  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, { recursive: true, force: true });
  console.log("[sync-root-build] Synced static:", target);
}

const stalePatterns = ["dist"];
for (const pattern of stalePatterns) {
  const staleDir = join(EXT_ROOT, pattern);
  if (existsSync(staleDir)) {
    rmSync(staleDir, { recursive: true, force: true });
    console.log("[sync-root-build] Cleaned stale:", pattern);
  }
}

console.log("[sync-root-build] Done. Extension root is ready for browser loading.");
