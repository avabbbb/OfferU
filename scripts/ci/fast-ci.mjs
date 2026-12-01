#!/usr/bin/env node
// Content-Addressed Incremental CI & Deterministic Adaptive Test Orchestrator for OfferU.
//
// Combines three orthogonal layers of CI acceleration & compute savings:
//   1. Merkle SHA-256 dependency-closure content-addressed caching (`.ci-cache/`):
//      Verified passing closures short-circuit in ~50-350 ms (<70 MB RSS).
//   2. Deterministic, inspectable source-aware test selection (`--affected` via select-tests.mjs):
//      Runs ONLY symbol/import/owner/fixture-affected tests + fixed smoke (~90-98% fewer test files on narrow PRs),
//      automatically falling back to the full suite when configs/lockfiles/hubs/deleted modules change
//      or when OFFERU_CI_SELECTION=full is set.
//   3. Resource governance:
//      Caps Vitest worker threads (`VITEST_MAX_WORKERS=2`) and V8 heap budget (`--max-old-space-size=1024`).
//
// Usage:
//   node scripts/ci/fast-ci.mjs [--affected] [--base <ref>] [--files a.ts,b.ts] [--no-cache] [--json] [--tasks a,b]

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { planTestSelection } from "./select-tests.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CACHE_DIR = resolve(process.env.OFFERU_CI_CACHE_DIR || join(ROOT, ".ci-cache"));

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".ci-cache", "target", "artifacts", "__snapshots__", ".output", ".wxt"]);

function walkFiles(relRoot) {
  const abs = join(ROOT, relRoot);
  if (!existsSync(abs)) return [];
  const st = statSync(abs);
  if (st.isFile()) return [relRoot.replace(/\\/g, "/")];
  const out = [];
  const stack = [abs];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(relative(ROOT, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

/** Deterministic SHA-256 content hash over all inputs in a task's dependency closure. */
function computeClosureHash(inputs, commandSignature) {
  const files = [...new Set(inputs.flatMap(walkFiles))].sort();
  const hash = createHash("sha256");
  hash.update(`node:${process.version}\ncmd:${commandSignature}\n`);
  for (const rel of files) {
    const abs = join(ROOT, rel);
    const data = readFileSync(abs);
    hash.update(`F:${rel}:${data.length}\n`);
    hash.update(data);
    hash.update("\n");
  }
  return { hash: hash.digest("hex").slice(0, 24), fileCount: files.length };
}

function getGitChanges(baseRef) {
  try {
    let diff = "";
    try {
      diff = execFileSync("git", ["diff", "--name-status", `${baseRef}...HEAD`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      diff = execFileSync("git", ["diff", "--name-status", baseRef], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    }
    const changes = [];
    const seen = new Set();
    const push = (status, p) => {
      const n = p.trim().replace(/\\/g, "/");
      if (!n || seen.has(`${status}:${n}`)) return;
      seen.add(`${status}:${n}`);
      changes.push({ status, path: n });
    };
    for (const line of diff.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const st = parts[0][0];
      if (st === "R" || st === "C") {
        if (parts[1]) push("D", parts[1]);
        if (parts[2]) push("A", parts[2]);
      } else if (parts[1]) {
        push(st, parts[1]);
      }
    }
    if (baseRef === "HEAD") {
      const wt = execFileSync("git", ["diff", "--name-status"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      for (const line of wt.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        if (parts[1]) push(parts[0][0], parts[1]);
      }
      const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      for (const line of untracked.split(/\r?\n/)) {
        if (line.trim()) push("A", line);
      }
    }
    return changes;
  } catch {
    return null;
  }
}

const vitestCmd = () => (process.platform === "win32" ? "cmd" : "npx");
const vitestArgs = (files = []) => (
  process.platform === "win32"
    ? ["/c", "npx", "vitest", "run", ...files]
    : ["vitest", "run", ...files]
);
const npmCmd = () => (process.platform === "win32" ? "cmd" : "npm");
const npmArgs = (script) => (process.platform === "win32" ? ["/c", "npm", "run", script] : ["run", script]);

const TASKS = [
  {
    id: "backend-tests",
    suite: "backend",
    cwd: join(ROOT, "backend-ts"),
    inputs: ["packages/core/src", "packages/sync/src", "backend-ts/src", "backend-ts/test", "backend-ts/vitest.config.ts", "backend-ts/package-lock.json", "backend-ts/skill/SKILL.md"],
    matchChanged: (f) => f.startsWith("packages/") || f.startsWith("backend-ts/") || f.startsWith("docs/") || f === "AGENTS.md" || f === "README.md" || f === "README_ZH.md",
    cmd: vitestCmd(),
    args: vitestArgs(),
    selectedArgs: (relFiles) => vitestArgs(relFiles),
  },
  {
    id: "frontend-typecheck",
    cwd: join(ROOT, "frontend"),
    inputs: ["packages/core/src", "packages/sync/src", "backend-ts/src", "frontend/src", "frontend/tsconfig.json", "frontend/package-lock.json"],
    matchChanged: (f) => f.startsWith("packages/") || f.startsWith("backend-ts/src/") || f.startsWith("frontend/src/") || f === "frontend/tsconfig.json",
    cmd: npmCmd(),
    args: npmArgs("typecheck"),
  },
  {
    id: "frontend-tests",
    suite: "frontend",
    cwd: join(ROOT, "frontend"),
    inputs: ["packages/core/src", "packages/sync/src", "backend-ts/src", "frontend/src", "frontend/vite.config.ts", "frontend/package-lock.json"],
    matchChanged: (f) => f.startsWith("packages/") || f.startsWith("backend-ts/src/") || f.startsWith("frontend/src/") || f === "frontend/vite.config.ts",
    cmd: vitestCmd(),
    args: vitestArgs(),
    selectedArgs: (relFiles) => vitestArgs(relFiles),
  },
  {
    id: "frontend-design-audit",
    cwd: join(ROOT, "frontend"),
    inputs: ["frontend/src", "frontend/scripts/design-audit.mjs", "frontend/scripts/design-audit-rules.mjs"],
    matchChanged: (f) => f.startsWith("frontend/src/") || f.startsWith("frontend/scripts/design-audit"),
    cmd: npmCmd(),
    args: npmArgs("design:audit"),
  },
  {
    id: "extension-typecheck",
    cwd: join(ROOT, "extension"),
    inputs: ["extension/src", "extension/tsconfig.json", "extension/package-lock.json"],
    matchChanged: (f) => f.startsWith("extension/"),
    cmd: npmCmd(),
    args: npmArgs("typecheck"),
  },
  {
    id: "extension-tests",
    suite: "extension",
    cwd: join(ROOT, "extension"),
    inputs: ["extension/src", "extension/vitest.config.ts", "extension/package-lock.json", "extension/manifest.json"],
    matchChanged: (f) => f.startsWith("extension/"),
    cmd: vitestCmd(),
    args: vitestArgs(),
    selectedArgs: (relFiles) => vitestArgs(relFiles),
  },
];

const DEFAULT_TASK_IDS = new Set(["backend-tests", "frontend-typecheck", "frontend-tests", "frontend-design-audit"]);

function main() {
  const argv = process.argv.slice(2);
  const affectedOnly = argv.includes("--affected");
  const noCache = argv.includes("--no-cache");
  const jsonOut = argv.includes("--json");
  const baseIdx = argv.indexOf("--base");
  const baseRef = baseIdx >= 0 ? argv[baseIdx + 1] : "HEAD";
  const filesIdx = argv.indexOf("--files");
  const tasksIdx = argv.indexOf("--tasks");
  const allFlag = argv.includes("--all");
  const wantedIds = tasksIdx >= 0
    ? new Set(argv[tasksIdx + 1].split(",").filter(Boolean))
    : (allFlag ? null : DEFAULT_TASK_IDS);

  mkdirSync(CACHE_DIR, { recursive: true });

  let changes = null;
  if (filesIdx >= 0) {
    changes = argv[filesIdx + 1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item) => {
        if (item.includes(":")) {
          const [st, p] = item.split(":", 2);
          return { status: st.toUpperCase(), path: p.replace(/\\/g, "/") };
        }
        return { status: "M", path: item.replace(/\\/g, "/") };
      });
  } else if (affectedOnly) {
    changes = getGitChanges(baseRef);
  }

  const selectionPlan = affectedOnly
    ? planTestSelection(changes ?? [], {
      forceFull: changes === null || process.env.OFFERU_CI_SELECTION === "full",
    })
    : null;

  const totalT0 = performance.now();
  const results = [];
  let failed = false;

  for (const task of TASKS) {
    if (wantedIds && !wantedIds.has(task.id)) continue;
    const t0 = performance.now();

    let runArgs = task.args;
    let selectionMeta = null;

    if (affectedOnly && selectionPlan) {
      if (task.suite && task.selectedArgs) {
        const sPlan = selectionPlan.suites[task.suite];
        selectionMeta = {
          mode: sPlan.mode,
          reason: sPlan.reason,
          selectedCount: sPlan.selectedCount,
          inventoryCount: sPlan.inventoryCount,
          reductionPct: sPlan.reductionPct,
        };
        if (sPlan.mode === "skip") {
          results.push({
            id: task.id,
            status: "skipped_unaffected",
            durationMs: Number((performance.now() - t0).toFixed(2)),
            cacheHit: false,
            selection: selectionMeta,
          });
          continue;
        }
        if (sPlan.mode === "selected" && sPlan.files.length > 0) {
          runArgs = task.selectedArgs(sPlan.files.map((f) => f.relToSuite));
        }
      } else if (changes && changes.length > 0 && !changes.some((c) => task.matchChanged(c.path))) {
        results.push({
          id: task.id,
          status: "skipped_unaffected",
          durationMs: Number((performance.now() - t0).toFixed(2)),
          cacheHit: false,
        });
        continue;
      } else if (changes && changes.length === 0) {
        results.push({
          id: task.id,
          status: "skipped_unaffected",
          durationMs: Number((performance.now() - t0).toFixed(2)),
          cacheHit: false,
        });
        continue;
      }
    }

    const isNarrowed = runArgs !== task.args;
    const fullSig = `${task.id}:${task.args.join(" ")}`;
    const sig = `${task.id}:${runArgs.join(" ")}`;
    const { hash: fullHash, fileCount } = computeClosureHash(task.inputs, fullSig);
    const hash = isNarrowed ? computeClosureHash(task.inputs, sig).hash : fullHash;
    const fullStampPath = join(CACHE_DIR, `${task.id}-${fullHash}.json`);
    const stampPath = join(CACHE_DIR, `${task.id}-${hash}.json`);

    // A passing full-run stamp for the exact same dependency closure supersedes any narrowed selection.
    const hitPath = !noCache && existsSync(fullStampPath)
      ? fullStampPath
      : (!noCache && existsSync(stampPath) ? stampPath : null);
    if (hitPath) {
      const stamp = JSON.parse(readFileSync(hitPath, "utf8"));
      if (stamp.ok === true) {
        results.push({
          id: task.id,
          status: "cache_hit",
          hash: hitPath === fullStampPath ? fullHash : hash,
          fileCount,
          durationMs: Number((performance.now() - t0).toFixed(2)),
          savedMs: stamp.durationMs,
          cacheHit: true,
          ...(selectionMeta ? { selection: selectionMeta } : {}),
        });
        continue;
      }
    }

    const res = spawnSync(task.cmd, runArgs, {
      cwd: task.cwd,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1",
        VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS || "2",
        NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=1024",
      },
      stdio: jsonOut ? "pipe" : "inherit",
      encoding: "utf8",
    });

    const durationMs = Number((performance.now() - t0).toFixed(2));
    const ok = res.status === 0;
    if (ok) {
      writeFileSync(stampPath, JSON.stringify({ ok: true, id: task.id, hash, durationMs, at: new Date().toISOString() }), "utf8");
    } else {
      failed = true;
    }
    results.push({
      id: task.id,
      status: ok ? (isNarrowed ? "passed_selected" : "passed") : "failed",
      hash,
      fileCount,
      durationMs,
      cacheHit: false,
      exitCode: res.status ?? 1,
      ...(selectionMeta ? { selection: selectionMeta } : {}),
    });
    if (!ok) break;
  }

  const totalDurationMs = Number((performance.now() - totalT0).toFixed(2));
  const summary = {
    ok: !failed,
    mode: affectedOnly ? "affected" : "full",
    cacheEnabled: !noCache,
    totalDurationMs,
    rssBytes: process.memoryUsage().rss,
    heapUsedBytes: process.memoryUsage().heapUsed,
    tasks: results,
  };
  if (jsonOut) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`\n[fast-ci] ${summary.ok ? "PASS" : "FAIL"} in ${totalDurationMs} ms (RSS ${(summary.rssBytes / 1048576).toFixed(1)} MB)`);
    for (const r of results) {
      const sel = r.selection ? ` [${r.selection.mode} ${r.selection.selectedCount}/${r.selection.inventoryCount}]` : "";
      console.log(`  - ${r.id.padEnd(22)} ${r.status.padEnd(18)} ${String(r.durationMs).padStart(8)} ms${r.savedMs ? ` (saved ${r.savedMs} ms)` : ""}${sel}`);
    }
  }
  process.exitCode = failed ? 1 : 0;
}

main();
