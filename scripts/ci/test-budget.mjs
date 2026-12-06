#!/usr/bin/env node
// OfferU Test Surface Inventory & Net Test-Line Budget Guard.
// Inspired by OpenClaw's CI cost-reduction ratchet:
//   - Measures non-blank, non-comment implementation vs test/helper LOC across all packages.
//   - Guards against unbounded agent-generated test bloat (default: 400 net new test lines per PR
//     without consolidation or explicit justification via OFFERU_TEST_BUDGET_ALLOWANCE).
//   - Never encourages deleting the sole regression test for an independent contract.
//
// Usage:
//   node scripts/ci/test-budget.mjs [--json] [--check-diff] [--base <ref>] [--budget 400]

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SKIP_DIRS = new Set([
  "node_modules", "dist", ".git", ".ci-cache", "target", "artifacts",
  "coverage", ".output", ".wxt", ".next", "build",
]);
const CODE_RE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const HELPER_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures|helpers)\//;

function countEffectiveLines(absPath) {
  let count = 0;
  let inBlockComment = false;
  for (const raw of readFileSync(absPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false;
      continue;
    }
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlockComment = true;
      continue;
    }
    if (line.startsWith("//") || line.startsWith("*")) continue;
    count += 1;
  }
  return count;
}

function scanArea(relRoot) {
  const absRoot = join(ROOT, relRoot);
  const stats = { implFiles: 0, implLines: 0, testFiles: 0, testLines: 0, helperFiles: 0, helperLines: 0 };
  if (!existsSync(absRoot)) return stats;
  const stack = [absRoot];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && CODE_RE.test(entry.name)) {
        const rel = relative(ROOT, full).replace(/\\/g, "/");
        const lines = countEffectiveLines(full);
        if (TEST_FILE_RE.test(entry.name)) {
          stats.testFiles += 1;
          stats.testLines += lines;
        } else if (HELPER_PATH_RE.test(rel)) {
          stats.helperFiles += 1;
          stats.helperLines += lines;
        } else {
          stats.implFiles += 1;
          stats.implLines += lines;
        }
      }
    }
  }
  return stats;
}

/**
 * Push builds check out a single commit (fetch-depth 1), so HEAD~1 does not exist and the
 * budget used to crash instead of checking. Deepen just enough history to see the base.
 */
function ensureBaseAvailable(baseRef) {
  const has = () => {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], { cwd: ROOT, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  if (has()) return;
  try {
    execFileSync("git", ["fetch", "--no-tags", "--quiet", "--deepen=1", "origin"], { cwd: ROOT, stdio: "ignore" });
  } catch {
    // fall through: the diff below reports the real error
  }
}

function diffTestBudget(baseRef, budget) {
  ensureBaseAvailable(baseRef);
  let out = "";
  try {
    out = execFileSync("git", ["diff", "--numstat", `${baseRef}...HEAD`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    out = execFileSync("git", ["diff", "--numstat", baseRef], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  let added = 0;
  let deleted = 0;
  const files = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [aRaw, dRaw, filePath] = line.split("\t");
    if (!filePath || !TEST_FILE_RE.test(filePath)) continue;
    const a = Number(aRaw) || 0;
    const d = Number(dRaw) || 0;
    added += a;
    deleted += d;
    files.push({ file: filePath, added: a, deleted: d, net: a - d });
  }
  const net = added - deleted;
  const allowance = Number(process.env.OFFERU_TEST_BUDGET_ALLOWANCE || 0) || 0;
  const effectiveBudget = budget + Math.max(0, allowance);
  return {
    baseRef,
    budget,
    allowance,
    effectiveBudget,
    added,
    deleted,
    net,
    withinBudget: net <= effectiveBudget,
    files: files.sort((x, y) => y.net - x.net),
  };
}

function main() {
  const argv = process.argv.slice(2);
  const jsonOut = argv.includes("--json");
  const checkDiff = argv.includes("--check-diff");
  const strict = argv.includes("--strict");
  const baseIdx = argv.indexOf("--base");
  const baseRef = baseIdx >= 0 ? argv[baseIdx + 1] : "HEAD~1";
  const budgetIdx = argv.indexOf("--budget");
  const budget = budgetIdx >= 0 ? Number(argv[budgetIdx + 1]) || 400 : 400;

  const areas = [
    "packages/core/src",
    "packages/sync/src",
    "backend-ts/src",
    "backend-ts/test",
    "frontend/src",
    "extension/src",
  ];
  const byArea = {};
  let implFiles = 0;
  let implLines = 0;
  let testFiles = 0;
  let testLines = 0;
  let helperFiles = 0;
  let helperLines = 0;

  for (const area of areas) {
    const s = scanArea(area);
    byArea[area] = s;
    implFiles += s.implFiles;
    implLines += s.implLines;
    testFiles += s.testFiles;
    testLines += s.testLines;
    helperFiles += s.helperFiles;
    helperLines += s.helperLines;
  }

  const totalLines = implLines + testLines + helperLines;
  const report = {
    totals: {
      implFiles,
      implLines,
      testFiles,
      testLines,
      helperFiles,
      helperLines,
      totalLines,
      testPlusHelperSharePct: Number((((testLines + helperLines) / Math.max(1, totalLines)) * 100).toFixed(2)),
    },
    byArea,
    ...(checkDiff ? { diff: diffTestBudget(baseRef, budget) } : {}),
  };

  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const t = report.totals;
    console.log(`[test-budget] Impl: ${t.implLines} lines (${t.implFiles} files) | Tests: ${t.testLines} lines (${t.testFiles} files) | Helpers: ${t.helperLines} lines (${t.helperFiles} files) | Test+Helper Share: ${t.testPlusHelperSharePct}%`);
    if (report.diff) {
      const d = report.diff;
      console.log(`[test-budget] Diff vs ${d.baseRef}: +${d.added} / -${d.deleted} (net ${d.net >= 0 ? "+" : ""}${d.net}, budget <= ${d.effectiveBudget}) -> ${d.withinBudget ? "OK" : "OVER_BUDGET"}`);
    }
  }

  if (strict && report.diff && !report.diff.withinBudget) {
    process.exitCode = 1;
  }
}

main();
