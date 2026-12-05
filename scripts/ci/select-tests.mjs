#!/usr/bin/env node
// Deterministic, inspectable Adaptive Test Selector for OfferU.
// Modeled on OpenClaw's source-aware CI test planner:
//   - Zero LLM/AI guesswork: same revision + diff + rules always yields the exact same plan.
//   - Symbol-aware barrel tracing across @offeru/core and @offeru/sync so editing one leaf
//     core module does not fan out to every unrelated test importing from the barrel.
//   - Explicit non-import owners (fixtures, SKILL.md, docs, API route coverage, rule-packs).
//   - Fixed smoke checks retained whenever a suite executes.
//   - Safe widening fallback: config/lockfile/workflow/setup/deleted-barrel/unknown diffs
//     or OFFERU_CI_SELECTION=full always fall back to the full suite (never silently skip).
//
// Usage:
//   node scripts/ci/select-tests.mjs [--base <ref>] [--files a.ts,b.ts] [--suite all|backend|frontend|extension] [--json] [--explain]

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const SKIP_DIRS = new Set([
  "node_modules", "dist", ".git", ".ci-cache", "target", "artifacts",
  "coverage", ".output", ".wxt", ".next", "build",
]);
const CODE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

function norm(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function walkCodeFiles(relRoot) {
  const absRoot = join(ROOT, relRoot);
  if (!existsSync(absRoot)) return [];
  const out = [];
  const stack = [absRoot];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && CODE_FILE_RE.test(entry.name)) {
        out.push(norm(relative(ROOT, full)));
      }
    }
  }
  return out.sort();
}

function resolveImportPath(fromRel, spec) {
  let candidateBase = null;
  if (spec.startsWith(".")) {
    candidateBase = norm(join(dirname(fromRel), spec));
  } else if (spec.startsWith("@/") && fromRel.startsWith("frontend/")) {
    candidateBase = norm(join("frontend/src", spec.slice(2)));
  } else if (spec.startsWith("@offeru/backend/")) {
    candidateBase = norm(join("backend-ts/src", spec.slice("@offeru/backend/".length)));
  } else if (spec === "@offeru/backend") {
    candidateBase = "backend-ts/src/index";
  } else {
    return null;
  }

  // Strip .js/.mjs extension when TS imports use ESM .js suffix pointing to .ts source.
  const stripped = candidateBase.replace(/\.(?:[cm]?js)$/, "");
  const bases = stripped !== candidateBase ? [candidateBase, stripped] : [candidateBase];
  for (const base of bases) {
    const abs = join(ROOT, base);
    if (existsSync(abs) && statSync(abs).isFile()) return norm(base);
    for (const ext of CODE_EXTS) {
      if (existsSync(abs + ext)) return norm(base + ext);
    }
    for (const ext of CODE_EXTS) {
      const idx = join(abs, `index${ext}`);
      if (existsSync(idx)) return norm(join(base, `index${ext}`));
    }
  }
  return null;
}

/** Extract top-level exported symbol names and `export * from` re-exports from a TS/JS module. */
function parseExports(source) {
  const names = new Set();
  const starFrom = [];
  const namedFrom = [];

  for (const m of source.matchAll(/export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1]);
  }
  for (const m of source.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}\s*(?:from\s*["']([^"']+)["'])?/g)) {
    const fromSpec = m[2] || null;
    const items = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    for (const item of items) {
      const cleaned = item.replace(/^type\s+/, "");
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      const local = asMatch ? asMatch[1] : cleaned;
      const exported = asMatch ? asMatch[2] : cleaned;
      if (!exported) continue;
      if (fromSpec) namedFrom.push({ spec: fromSpec, local, exported });
      else names.add(exported);
    }
  }
  for (const m of source.matchAll(/export\s+(?:type\s+)?\*\s*from\s*["']([^"']+)["']/g)) {
    starFrom.push(m[1]);
  }
  return { names, starFrom, namedFrom };
}

/** Parse static imports & dynamic imports from a TS/JS file. */
function parseImports(source) {
  const imports = [];
  // Strip single-line comments to avoid false positives in prose.
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const importRe = /(?:import|export)\s+(?:type\s+)?(?:(\*\s+as\s+[A-Za-z_$][\w$]*)|(\{[^}]*\})|([A-Za-z_$][\w$]*(?:\s*,\s*\{[^}]*\})?))?\s*(?:from\s*)?["']([^"']+)["']/g;
  for (const m of cleaned.matchAll(importRe)) {
    const spec = m[4];
    if (!spec) continue;
    let namespace = Boolean(m[1]);
    const named = [];
    const bracePart = m[2] || (m[3]?.includes("{") ? m[3].slice(m[3].indexOf("{")) : "");
    if (bracePart) {
      for (const raw of bracePart.slice(1, -1).split(",")) {
        const part = raw.trim().replace(/^type\s+/, "");
        if (!part) continue;
        const orig = part.split(/\s+as\s+/)[0].trim();
        if (orig) named.push(orig);
      }
    }
    if (!namespace && !bracePart && m[3]) {
      // default import
      named.push("default");
    }
    imports.push({ spec, named, namespace });
  }
  // Dynamic import("...") and vi.mock("...")
  for (const m of cleaned.matchAll(/(?:import|vi\.mock|require)\s*\(\s*["']([^"']+)["']/g)) {
    imports.push({ spec: m[1], named: [], namespace: true });
  }
  return imports;
}

/** Build a symbol -> defining files map for a workspace package barrel (e.g. packages/core/src/index.ts). */
function buildBarrelSymbolMap(entryRel, fileSources) {
  const symbolToModules = new Map(); // symbol -> Set<relPath>
  const allModules = new Set();
  const visited = new Set();

  function visit(rel) {
    if (visited.has(rel)) return;
    visited.add(rel);
    allModules.add(rel);
    const src = fileSources.get(rel);
    if (!src) return;
    const { names, starFrom, namedFrom } = parseExports(src);
    for (const sym of names) {
      let set = symbolToModules.get(sym);
      if (!set) symbolToModules.set(sym, (set = new Set()));
      set.add(rel);
    }
    for (const item of namedFrom) {
      const target = resolveImportPath(rel, item.spec);
      if (target) {
        allModules.add(target);
        let set = symbolToModules.get(item.exported);
        if (!set) symbolToModules.set(item.exported, (set = new Set()));
        set.add(target);
        // Also follow transitive barrel re-exports if target itself re-exports.
        visit(target);
        const transitive = symbolToModules.get(item.local);
        if (transitive) {
          for (const mod of transitive) set.add(mod);
        }
      }
    }
    for (const spec of starFrom) {
      const target = resolveImportPath(rel, spec);
      if (target) visit(target);
    }
  }

  if (fileSources.has(entryRel)) visit(entryRel);
  return { entryRel, symbolToModules, allModules };
}

/** Build the workspace import graph (reverse edges: module -> Set<importers>). */
export function buildWorkspaceGraph() {
  const roots = [
    "packages/core/src",
    "packages/sync/src",
    "backend-ts/src",
    "backend-ts/test",
    "frontend/src",
    "extension/src",
  ];
  const allFiles = roots.flatMap(walkCodeFiles);
  const fileSources = new Map();
  for (const rel of allFiles) {
    fileSources.set(rel, readFileSync(join(ROOT, rel), "utf8"));
  }

  const coreBarrel = buildBarrelSymbolMap("packages/core/src/index.ts", fileSources);
  const syncBarrel = buildBarrelSymbolMap("packages/sync/src/index.ts", fileSources);
  const localBarrelCache = new Map();
  const getLocalBarrel = (target) => {
    let b = localBarrelCache.get(target);
    if (!b) {
      b = buildBarrelSymbolMap(target, fileSources);
      localBarrelCache.set(target, b);
    }
    return b;
  };
  const reverseDeps = new Map(); // depRel -> Set<consumerRel>
  const addEdge = (dep, consumer) => {
    if (!dep || dep === consumer) return;
    let set = reverseDeps.get(dep);
    if (!set) reverseDeps.set(dep, (set = new Set()));
    set.add(consumer);
  };

  for (const [rel, src] of fileSources) {
    const imps = parseImports(src);
    for (const imp of imps) {
      if (imp.spec === "@offeru/core" || imp.spec === "@offeru/sync") {
        const barrel = imp.spec === "@offeru/core" ? coreBarrel : syncBarrel;
        if (imp.namespace || imp.named.length === 0) {
          addEdge(barrel.entryRel, rel);
          for (const mod of barrel.allModules) addEdge(mod, rel);
        } else {
          let resolvedAny = false;
          for (const sym of imp.named) {
            const providers = barrel.symbolToModules.get(sym);
            if (providers && providers.size > 0) {
              resolvedAny = true;
              for (const mod of providers) addEdge(mod, rel);
            } else {
              // Unknown symbol on barrel -> widen safely to entire barrel.
              resolvedAny = false;
              break;
            }
          }
          if (!resolvedAny) {
            addEdge(barrel.entryRel, rel);
            for (const mod of barrel.allModules) addEdge(mod, rel);
          }
        }
        continue;
      }
      const target = resolveImportPath(rel, imp.spec);
      if (target) {
        // When importing named symbols from an index barrel (e.g. ./agent/index.ts), attach symbol-level edges
        // instead of whole-barrel edges to avoid accidental fanout across unrelated sibling modules.
        if (target.endsWith("/index.ts") && imp.named.length > 0 && !imp.namespace) {
          const localBarrel = getLocalBarrel(target);
          let resolvedAny = false;
          for (const sym of imp.named) {
            const providers = localBarrel.symbolToModules.get(sym);
            if (providers && providers.size > 0) {
              resolvedAny = true;
              for (const mod of providers) addEdge(mod, rel);
            }
          }
          if (!resolvedAny) addEdge(target, rel);
        } else {
          addEdge(target, rel);
        }
      }
    }
  }

  const inventory = {
    backend: allFiles.filter((f) => f.startsWith("backend-ts/test/") && TEST_FILE_RE.test(f)),
    frontend: allFiles.filter((f) => f.startsWith("frontend/src/") && TEST_FILE_RE.test(f)),
    extension: allFiles.filter((f) => f.startsWith("extension/src/") && TEST_FILE_RE.test(f)),
  };

  return { allFiles, fileSources, reverseDeps, inventory, coreBarrel, syncBarrel };
}

// Hub registries wire every domain route / tool into createApp():
// Directly editing a hub itself widens to the full suite, whereas BFS from a single leaf domain module
// stops at these hubs so editing one subsystem does not accidentally fan out to every unrelated test.
const FANOUT_HUBS = new Set([
  "backend-ts/src/app.ts",
  "backend-ts/src/routes/index.ts",
  "packages/core/src/tools/index.ts",
  "packages/core/src/index.ts",
  "packages/core/src/agent/index.ts",
  "frontend/src/lib/local/backend.ts",
]);

const SUITE_CONFIG = {
  backend: {
    dir: "backend-ts",
    fullTriggers: [
      /^backend-ts\/(?:package\.json|package-lock\.json|tsconfig\.json|vitest\.config\.ts)$/,
      /^packages\/(?:core|sync)\/(?:package\.json|tsconfig\.json|src\/index\.ts)$/,
      /^backend-ts\/src\/(?:app\.ts|routes\/index\.ts|store\.ts)$/,
      /^packages\/core\/src\/(?:tools\/index\.ts|operations\.ts)$/,
      /^backend-ts\/test\/helpers\//,
      /^scripts\/ci\/(?:select-tests|fast-ci)\.mjs$/,
      /^\.github\/workflows\/build\.yml$/,
    ],
    relevantChange: (f) =>
      f.startsWith("backend-ts/")
      || f.startsWith("packages/core/")
      || f.startsWith("packages/sync/")
      || f.startsWith("docs/")
      || f === "README.md"
      || f === "README_ZH.md"
      || f === "AGENTS.md"
      || f.startsWith(".agents/")
      || f.startsWith(".claude/")
      || f.startsWith(".copilot/")
      || f === "frontend/src/lib/api.ts"
      || f === "frontend/src/lib/apiBase.ts",
    fixedSmoke: [
      "backend-ts/test/route-coverage.test.ts",
      "backend-ts/test/docs-consistency.test.ts",
    ],
    explicitOwners: [
      {
        match: (f) =>
          f === "backend-ts/src/app.ts"
          || f === "backend-ts/src/app-context.ts"
          || f === "backend-ts/src/worker.ts"
          || f.startsWith("backend-ts/src/routes/")
          || f.startsWith("packages/sync/src/")
          || /^packages\/core\/src\/(?:index|types|labels|data|operations|hot-store|llm|llm-reasoning|llm-presets|llm-config)\.ts$/.test(f)
          || /^packages\/core\/src\/(?:mail|tools\/deps|agent\/(?:loop|sandbox|tools))/.test(f),
        tests: ["backend-ts/test/architecture-boundaries.test.ts"],
        reason: "explicit-owner",
      },
      {
        // Agent-loaded skills (doc-rot lint) and the Worker's bindings (stores no user data).
        match: (f) => f.startsWith(".agents/") || f.startsWith(".claude/") || f.startsWith(".copilot/") || f === "backend-ts/wrangler.toml",
        tests: ["backend-ts/test/architecture-boundaries.test.ts"],
        reason: "explicit-owner",
      },
      {
        // Invariants turned into properties: job URL key, status moves, duplicate-save merge, zoned today, change/undo.
        match: (f) => /^packages\/core\/src\/(?:operations|labels)\.ts$/.test(f) || f === "backend-ts/src/store.ts",
        tests: ["backend-ts/test/invariants.property.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f.startsWith("backend-ts/test/fixtures/"),
        tests: [
          "backend-ts/test/core-parity.test.ts",
          "backend-ts/test/tools-parity.test.ts",
          "backend-ts/test/resume.contract.test.ts",
          "backend-ts/test/mail.contract.test.ts",
        ],
        reason: "fixture-owner",
      },
      {
        match: (f) =>
          f === "backend-ts/skill/SKILL.md"
          || f === ".agents/skills/offeru/SKILL.md"
          || f === ".claude/skills/offeru/SKILL.md"
          || f === ".copilot/SKILL.md"
          || f === "README.md"
          || f === "README_ZH.md"
          || f === "AGENTS.md"
          || f === "backend-ts/README.md"
          || /^docs\/(?:DEVELOPMENT|ARCHITECTURE|DESIGN|DEPLOY-CLOUDFLARE)\.md$/.test(f),
        tests: ["backend-ts/test/docs-consistency.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) =>
          f === "frontend/src/lib/api.ts"
          || f === "frontend/src/lib/apiBase.ts"
          || f.startsWith("backend-ts/src/routes/")
          || f === "backend-ts/src/app.ts",
        tests: ["backend-ts/test/route-coverage.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f === "packages/core/src/agent/schedules.ts" || f === "backend-ts/src/routes/career-os.ts",
        tests: ["backend-ts/test/concurrency-and-cache.test.ts", "backend-ts/test/career-os.test.ts", "backend-ts/test/agent-harness-v4.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f === "backend-ts/src/routes/agent.ts" || f === "backend-ts/src/routes/agent-canvas.ts" || f === "packages/core/src/agent/concurrency.ts" || f === "packages/core/src/agent/prompt-cache.ts",
        tests: ["backend-ts/test/agent.test.ts", "backend-ts/test/agent-canvas-perf.test.ts", "backend-ts/test/agent-concurrency.test.ts", "backend-ts/test/concurrency-and-cache.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f === "backend-ts/src/routes/mail.ts" || f.startsWith("packages/core/src/mail"),
        tests: ["backend-ts/test/mail.contract.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f === "backend-ts/src/routes/resume.ts" || f.startsWith("packages/core/src/resume/"),
        tests: ["backend-ts/test/resume.contract.test.ts", "backend-ts/test/resume.browser.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f === "backend-ts/src/routes/sync.ts" || f.startsWith("packages/sync/"),
        tests: ["backend-ts/test/sync.test.ts", "backend-ts/test/cli.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f === "backend-ts/src/routes/data.ts" || f === "backend-ts/src/data-bundle.ts" || f === "backend-ts/src/data-folder.ts",
        tests: ["backend-ts/test/data.test.ts", "backend-ts/test/data-export.test.ts", "backend-ts/test/vault.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f === "backend-ts/src/worker.ts",
        tests: ["backend-ts/test/worker.test.ts"],
        reason: "explicit-owner",
      },
    ],
  },
  frontend: {
    dir: "frontend",
    fullTriggers: [
      /^frontend\/(?:package\.json|package-lock\.json|tsconfig\.json|vite\.config\.ts|src\/test\/setup\.ts)$/,
      /^packages\/(?:core|sync)\/(?:package\.json|src\/index\.ts)$/,
      /^backend-ts\/(?:package-lock\.json|src\/app\.ts)$/,
      /^scripts\/ci\/(?:select-tests|fast-ci)\.mjs$/,
      /^\.github\/workflows\/build\.yml$/,
    ],
    relevantChange: (f) =>
      f.startsWith("frontend/")
      || f.startsWith("packages/core/")
      || f.startsWith("packages/sync/")
      || f.startsWith("backend-ts/src/"),
    fixedSmoke: ["frontend/src/lib/core-domain.test.ts"],
    explicitOwners: [
      {
        match: (f) => f === "frontend/src/styles/design-tokens.css",
        tests: ["frontend/src/components/ui/ui.test.ts"],
        reason: "explicit-owner",
      },
      {
        match: (f) => f.startsWith("backend-ts/src/routes/"),
        tests: ["frontend/src/lib/local/backend.test.ts"],
        reason: "explicit-owner",
      },
    ],
  },
  extension: {
    dir: "extension",
    fullTriggers: [
      /^extension\/(?:package\.json|package-lock\.json|tsconfig\.json|vitest\.config\.ts|wxt\.config\.ts|src\/test\/setup\.ts)$/,
      /^scripts\/ci\/(?:select-tests|fast-ci)\.mjs$/,
      /^\.github\/workflows\/build\.yml$/,
    ],
    relevantChange: (f) => f.startsWith("extension/"),
    fixedSmoke: ["extension/src/lib/safe-error.test.ts"],
    explicitOwners: [
      {
        match: (f) =>
          f.startsWith("extension/dist-rule-packs/")
          || f.startsWith("extension/public/")
          || f === "extension/manifest.json",
        tests: [
          "extension/src/rule-packs/validator.test.ts",
          "extension/src/rule-packs/registry.test.ts",
        ],
        reason: "fixture-owner",
      },
    ],
  },
};

function readGitChanges(baseRef) {
  const changes = [];
  const seen = new Set();
  const push = (status, filePath) => {
    const p = norm(filePath.trim());
    if (!p || seen.has(`${status}:${p}`)) return;
    seen.add(`${status}:${p}`);
    changes.push({ status, path: p });
  };

  let diffOut = "";
  try {
    diffOut = execFileSync("git", ["diff", "--name-status", `${baseRef}...HEAD`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    diffOut = execFileSync("git", ["diff", "--name-status", baseRef], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  for (const line of diffOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0][0];
    if (status === "R" || status === "C") {
      if (parts[1]) push("D", parts[1]);
      if (parts[2]) push("A", parts[2]);
    } else if (parts[1]) {
      push(status, parts[1]);
    }
  }

  // Also include working-tree uncommitted changes when running locally against HEAD.
  if (baseRef === "HEAD") {
    try {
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
    } catch {
      // ignore if outside working tree
    }
  }
  return changes;
}

/**
 * Compute deterministic, inspectable test selection plan for requested suites.
 * Exported for unit tests and backtest replay verification.
 */
export function planTestSelection(changes, options = {}) {
  const suites = options.suites ?? ["backend", "frontend", "extension"];
  const forceFull = options.forceFull ?? process.env.OFFERU_CI_SELECTION === "full";
  const maxChangedBeforeFull = options.maxChangedBeforeFull ?? 25;
  const graph = options.graph ?? buildWorkspaceGraph();

  const plan = {
    forceFull,
    changedCount: changes.length,
    suites: {},
  };

  for (const suiteName of suites) {
    const cfg = SUITE_CONFIG[suiteName];
    const inv = graph.inventory[suiteName] ?? [];
    const invSet = new Set(inv);

    if (forceFull) {
      plan.suites[suiteName] = {
        mode: "full",
        reason: "policy-force-full",
        inventoryCount: inv.length,
        selectedCount: inv.length,
        reductionPct: 0,
        files: inv.map((p) => ({ path: p, relToSuite: norm(relative(cfg.dir, p)), reasons: ["policy-force-full"] })),
      };
      continue;
    }

    const triggerHit = changes.find((c) => cfg.fullTriggers.some((re) => re.test(c.path)));
    if (triggerHit) {
      plan.suites[suiteName] = {
        mode: "full",
        reason: `config-or-infra-changed:${triggerHit.path}`,
        inventoryCount: inv.length,
        selectedCount: inv.length,
        reductionPct: 0,
        files: inv.map((p) => ({ path: p, relToSuite: norm(relative(cfg.dir, p)), reasons: ["config-or-infra-changed"] })),
      };
      continue;
    }

    const relevant = changes.filter((c) => cfg.relevantChange(c.path));
    if (relevant.length === 0) {
      plan.suites[suiteName] = {
        mode: "skip",
        reason: "no-relevant-changes",
        inventoryCount: inv.length,
        selectedCount: 0,
        reductionPct: 100,
        files: [],
      };
      continue;
    }

    // Deleted shared source module (not a test file) widens safely to full suite if it lived in packages/ or src/.
    const deletedShared = relevant.find(
      (c) => c.status === "D" && CODE_FILE_RE.test(c.path) && !TEST_FILE_RE.test(c.path)
        && (c.path.startsWith("packages/") || c.path.endsWith("/index.ts") || c.path.includes("/lib/")),
    );
    if (deletedShared) {
      plan.suites[suiteName] = {
        mode: "full",
        reason: `deleted-shared-fallback:${deletedShared.path}`,
        inventoryCount: inv.length,
        selectedCount: inv.length,
        reductionPct: 0,
        files: inv.map((p) => ({ path: p, relToSuite: norm(relative(cfg.dir, p)), reasons: ["deleted-shared-fallback"] })),
      };
      continue;
    }

    const codeRelevant = relevant.filter((c) => CODE_FILE_RE.test(c.path));
    if (codeRelevant.length > maxChangedBeforeFull) {
      plan.suites[suiteName] = {
        mode: "full",
        reason: `wide-diff-fallback:${codeRelevant.length}_files`,
        inventoryCount: inv.length,
        selectedCount: inv.length,
        reductionPct: 0,
        files: inv.map((p) => ({ path: p, relToSuite: norm(relative(cfg.dir, p)), reasons: ["wide-diff-fallback"] })),
      };
      continue;
    }

    const selected = new Map(); // testRel -> Set<reason>
    const addTest = (testRel, reason) => {
      if (!invSet.has(testRel)) return;
      let set = selected.get(testRel);
      if (!set) selected.set(testRel, (set = new Set()));
      set.add(reason);
    };

    let unmappedCodeChange = null;
    for (const change of relevant) {
      const p = change.path;
      let matchedAny = false;

      // 1. Changed test file itself
      if (invSet.has(p)) {
        addTest(p, "changed-test");
        matchedAny = true;
      }

      // 2. Explicit owner & fixture rules
      for (const rule of cfg.explicitOwners) {
        if (rule.match(p)) {
          for (const t of rule.tests) {
            if (invSet.has(t)) {
              addTest(t, `${rule.reason}:${p}`);
              matchedAny = true;
            }
          }
        }
      }

      // 3. Same-stem sibling test (foo.ts -> foo.test.ts / foo.test.tsx)
      if (CODE_FILE_RE.test(p) && !TEST_FILE_RE.test(p)) {
        const stem = p.slice(0, p.length - extname(p).length);
        for (const candidate of [`${stem}.test.ts`, `${stem}.test.tsx`, `${stem}.spec.ts`]) {
          if (invSet.has(candidate)) {
            addTest(candidate, `sibling-owner:${p}`);
            matchedAny = true;
          }
        }
      }

      // 4. Reverse-import BFS traversal through workspace dependency graph (bounded at hub registries)
      if (CODE_FILE_RE.test(p)) {
        const visited = new Set([p]);
        const queue = [p];
        let head = 0;
        while (head < queue.length) {
          const cur = queue[head++];
          const consumers = graph.reverseDeps.get(cur);
          if (!consumers) continue;
          for (const consumer of consumers) {
            if (visited.has(consumer)) continue;
            visited.add(consumer);
            if (invSet.has(consumer)) {
              addTest(consumer, `import-consumer:${p}`);
              matchedAny = true;
            } else if (!FANOUT_HUBS.has(consumer)) {
              queue.push(consumer);
            }
          }
        }
      }

      // If a production code file inside this suite's own src/ has ZERO owning tests discovered,
      // check whether it's an entry/runtime file that should safely fall back rather than silently skip.
      const ownSrcPrefix = suiteName === "backend" ? "backend-ts/src/" : `${cfg.dir}/src/`;
      if (!matchedAny && CODE_FILE_RE.test(p) && !TEST_FILE_RE.test(p) && p.startsWith(ownSrcPrefix)) {
        // Non-imported UI page / standalone script without unit test still runs fixedSmoke;
        // shared infrastructure files without discovered consumers trigger safe fallback.
        if (p.includes("/src/app.ts") || p.includes("/src/server.ts") || p.includes("/src/store.ts") || p.includes("/src/worker.ts")) {
          unmappedCodeChange = p;
        }
      }
    }

    if (unmappedCodeChange) {
      plan.suites[suiteName] = {
        mode: "full",
        reason: `uncertain-owner-fallback:${unmappedCodeChange}`,
        inventoryCount: inv.length,
        selectedCount: inv.length,
        reductionPct: 0,
        files: inv.map((p) => ({ path: p, relToSuite: norm(relative(cfg.dir, p)), reasons: ["uncertain-owner-fallback"] })),
      };
      continue;
    }

    // If only non-test docs/assets outside explicit owners changed, skip cleanly.
    if (selected.size === 0 && codeRelevant.length === 0) {
      plan.suites[suiteName] = {
        mode: "skip",
        reason: "non-code-no-owner-match",
        inventoryCount: inv.length,
        selectedCount: 0,
        reductionPct: 100,
        files: [],
      };
      continue;
    }

    // Retain fixed smoke tests whenever this suite runs in selected mode.
    for (const smoke of cfg.fixedSmoke) addTest(smoke, "fixed-smoke");

    const files = [...selected.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, reasons]) => ({
        path: p,
        relToSuite: norm(relative(cfg.dir, p)),
        reasons: [...reasons].sort(),
      }));

    const reductionPct = inv.length > 0
      ? Number((((inv.length - files.length) / inv.length) * 100).toFixed(2))
      : 0;

    plan.suites[suiteName] = {
      mode: files.length >= inv.length ? "full" : "selected",
      reason: files.length >= inv.length ? "all-tests-affected" : "adaptive-selection",
      inventoryCount: inv.length,
      selectedCount: files.length,
      reductionPct,
      files,
    };
  }

  return plan;
}

function runCli() {
  const argv = process.argv.slice(2);
  const jsonOut = argv.includes("--json");
  const explain = argv.includes("--explain");
  const baseIdx = argv.indexOf("--base");
  const baseRef = baseIdx >= 0 ? argv[baseIdx + 1] : "HEAD";
  const filesIdx = argv.indexOf("--files");
  const suiteIdx = argv.indexOf("--suite");
  const suiteArg = suiteIdx >= 0 ? argv[suiteIdx + 1] : "all";
  const suites = suiteArg === "all" ? ["backend", "frontend", "extension"] : suiteArg.split(",").filter((s) => s in SUITE_CONFIG);

  let changes = [];
  if (filesIdx >= 0) {
    changes = argv[filesIdx + 1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item) => {
        if (item.includes(":")) {
          const [st, p] = item.split(":", 2);
          return { status: st.toUpperCase(), path: norm(p) };
        }
        return { status: "M", path: norm(item) };
      });
  } else {
    try {
      changes = readGitChanges(baseRef);
    } catch {
      // Missing base ref / broken git state -> force safe full fallback!
      const plan = planTestSelection([], { suites, forceFull: true });
      if (jsonOut) console.log(JSON.stringify(plan, null, 2));
      else console.log("[select-tests] git diff unavailable -> fallback to full suite");
      return;
    }
  }

  const plan = planTestSelection(changes, { suites });
  if (jsonOut) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(`[select-tests] Changed inputs: ${plan.changedCount} | Force full: ${plan.forceFull}`);
    for (const [name, s] of Object.entries(plan.suites)) {
      console.log(`  - ${name.padEnd(10)} mode=${s.mode.padEnd(8)} ${s.selectedCount}/${s.inventoryCount} tests (${s.reductionPct}% avoided) [${s.reason}]`);
      if (explain) {
        for (const f of s.files) console.log(`      * ${f.relToSuite} <- ${f.reasons.join(", ")}`);
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
