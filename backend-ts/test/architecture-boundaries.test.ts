// Enforceable architecture guardrails (ADR-001).
// Runs with `backend-ts` tests so architectural entropy (cycles, runtime-boundary leaks,
// companion leaks into Worker/Browser code, duplicate core constants) fails CI immediately.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../..");
const CODE_EXT = /\.(ts|tsx|js|mjs|jsx)$/;
const TEST_FILE = /\.(test|spec)\.(ts|tsx|js|mjs)$|\/__tests__\//;

const FORBIDDEN_CORE_MODULES = new Set([
  "fs",
  "path",
  "os",
  "crypto",
  "http",
  "https",
  "child_process",
  "net",
  "tls",
  "stream",
  "zlib",
  "url",
  "util",
  "buffer",
  "worker_threads",
  "sqlite",
  "react",
  "react-dom",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === "dist" || ent.name === ".output" || ent.name === ".wxt") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (CODE_EXT.test(ent.name)) out.push(full);
  }
  return out;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function extractImportSpecifiers(source: string): string[] {
  // Strip block & line comments so doc examples do not create false edges.
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
  const specs: string[] = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped))) {
    const spec = m[1] || m[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

function findCyclesInArea(areaRel: string): string[][] {
  const fullDir = join(ROOT, areaRel);
  const files = walk(fullDir)
    .map((full) => ({ full, rel: toPosix(relative(ROOT, full)) }))
    .filter((f) => !TEST_FILE.test(f.rel));
  const fileSet = new Set(files.map((f) => f.rel));

  const tryResolve = (base: string): string | null => {
    const clean = base.replace(/\.(js|mjs)$/, "");
    const candidates = [
      base,
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.js`,
      `${clean}.mjs`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
      `${clean}/index.js`,
    ];
    for (const c of candidates) if (fileSet.has(c)) return c;
    return null;
  };

  const graph = new Map<string, string[]>();
  for (const file of files) {
    const source = readFileSync(file.full, "utf8");
    const edges = new Set<string>();
    for (const spec of extractImportSpecifiers(source)) {
      if (!spec.startsWith(".")) continue;
      const joined = toPosix(normalize(join(dirname(file.rel), spec)));
      const target = tryResolve(joined);
      if (target && target !== file.rel) edges.add(target);
    }
    graph.set(file.rel, [...edges]);
  }

  // Tarjan's strongly connected components algorithm.
  let idx = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const cycles: string[][] = [];

  const strongconnect = (v: string) => {
    indices.set(v, idx);
    lowlink.set(v, idx);
    idx += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1) cycles.push(scc.sort());
    }
  };

  for (const v of graph.keys()) if (!indices.has(v)) strongconnect(v);
  return cycles;
}

describe("architecture boundaries & DAG invariants", () => {
  it("packages/core/src stays runtime-agnostic (zero node:*, Node built-ins, or React imports)", () => {
    const violations: string[] = [];
    for (const full of walk(join(ROOT, "packages/core/src"))) {
      const rel = toPosix(relative(ROOT, full));
      if (TEST_FILE.test(rel)) continue;
      for (const spec of extractImportSpecifiers(readFileSync(full, "utf8"))) {
        if (spec.startsWith("node:") || FORBIDDEN_CORE_MODULES.has(spec)) {
          violations.push(`${rel} -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("packages/sync/src stays runtime-agnostic (zero node:*, Node built-ins, or React imports)", () => {
    const violations: string[] = [];
    for (const full of walk(join(ROOT, "packages/sync/src"))) {
      const rel = toPosix(relative(ROOT, full));
      if (TEST_FILE.test(rel)) continue;
      for (const spec of extractImportSpecifiers(readFileSync(full, "utf8"))) {
        if (spec.startsWith("node:") || FORBIDDEN_CORE_MODULES.has(spec)) {
          violations.push(`${rel} -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("companion-only modules are never imported by shared HTTP routes, app.ts, worker.ts, or frontend", () => {
    const violations: string[] = [];
    const checkedRoots = [
      join(ROOT, "backend-ts/src/app.ts"),
      join(ROOT, "backend-ts/src/app-context.ts"),
      join(ROOT, "backend-ts/src/worker.ts"),
      join(ROOT, "backend-ts/src/data-bundle.ts"),
      ...walk(join(ROOT, "backend-ts/src/routes")).filter((f) => !toPosix(f).includes("/routes/companion/")),
      ...walk(join(ROOT, "frontend/src")),
    ];
    for (const full of checkedRoots) {
      const rel = toPosix(relative(ROOT, full));
      if (TEST_FILE.test(rel)) continue;
      for (const spec of extractImportSpecifiers(readFileSync(full, "utf8"))) {
        if (spec.includes("/companion/") || spec.endsWith("/companion") || spec === "./companion") {
          violations.push(`${rel} -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it.each([
    "packages/core/src",
    "packages/sync/src",
    "backend-ts/src",
    "extension/src",
  ])("has zero circular dependencies in %s", (area) => {
    expect(findCyclesInArea(area)).toEqual([]);
  });

  it("keeps canonical USER_ACTOR and RECORD_TYPES defined once in packages/core/src/labels.ts", () => {
    const userActorDefs: string[] = [];
    const recordTypeDefs: string[] = [];
    for (const full of walk(join(ROOT, "packages/core/src"))) {
      const rel = toPosix(relative(ROOT, full));
      if (TEST_FILE.test(rel)) continue;
      const src = readFileSync(full, "utf8");
      if (/^export\s+const\s+USER_ACTOR\b/m.test(src)) userActorDefs.push(rel);
      if (/^export\s+const\s+RECORD_TYPES\b/m.test(src)) recordTypeDefs.push(rel);
    }
    expect(userActorDefs).toEqual(["packages/core/src/labels.ts"]);
    expect(recordTypeDefs).toEqual(["packages/core/src/labels.ts"]);
  });

  it("forbids raw fetch() calls in frontend UI pages/components outside frontend/src/lib/", () => {
    const violations: string[] = [];
    for (const full of walk(join(ROOT, "frontend/src"))) {
      const rel = toPosix(relative(ROOT, full));
      if (TEST_FILE.test(rel) || rel.startsWith("frontend/src/lib/")) continue;
      const src = readFileSync(full, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
      if (/\bfetch\s*\(/.test(src)) violations.push(rel);
    }
    expect(violations).toEqual([]);
  });

  it("forbids raw <select> and role=menu controls across frontend/src/", () => {
    const violations: string[] = [];
    for (const full of walk(join(ROOT, "frontend/src"))) {
      const rel = toPosix(relative(ROOT, full));
      if (TEST_FILE.test(rel) || !/\.(tsx|jsx)$/.test(rel)) continue;
      const src = readFileSync(full, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
      if (/<select\b|role=["']menu["']/.test(src)) violations.push(rel);
    }
    expect(violations).toEqual([]);
  });

  it("forbids retired @heroui packages in frontend source and package.json", () => {
    const violations: string[] = [];
    for (const full of walk(join(ROOT, "frontend/src"))) {
      const rel = toPosix(relative(ROOT, full));
      const src = readFileSync(full, "utf8");
      if (/@heroui\//.test(src)) violations.push(rel);
    }
    const pkg = readFileSync(join(ROOT, "frontend/package.json"), "utf8");
    if (/@heroui\//.test(pkg)) violations.push("frontend/package.json");
    expect(violations).toEqual([]);
  });
  // AGENTS.md: the Worker only serves static files and relays model calls — it stores no user data.
  it("the Cloudflare Worker binds no storage (no D1 / KV / Durable Objects / R2 / queues)", () => {
    const toml = readFileSync(join(ROOT, "backend-ts/wrangler.toml"), "utf8")
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(toml).not.toMatch(/\[\[?\s*(d1_databases|kv_namespaces|durable_objects|r2_buckets|queues|hyperdrive|vectorize)/);
  });

  // AGENTS.md: there is no Python backend any more (tag python-backend-final is archaeology only).
  // test/fixtures/**/gen_*.py are the frozen scripts that produced the parity goldens from that tag.
  it("no Python source in runtime trees", () => {
    const pyFiles: string[] = [];
    const scan = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "node_modules" || ent.name === "dist" || ent.name === "target" || ent.name === "fixtures" || ent.name.startsWith(".")) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) scan(full);
        else if (ent.name.endsWith(".py")) pyFiles.push(toPosix(relative(ROOT, full)));
      }
    };
    for (const area of ["backend-ts", "packages", "frontend/src", "extension/src"]) scan(join(ROOT, area));
    expect(pyFiles).toEqual([]);
  });

  // AGENTS.md: data has exactly five record types.
  it("record types are exactly profile / memory / job / event / doc", () => {
    const labels = readFileSync(join(ROOT, "packages/core/src/labels.ts"), "utf8");
    expect(labels).toMatch(/RECORD_TYPES:\s*readonly RecordType\[\]\s*=\s*\["profile",\s*"memory",\s*"job",\s*"event",\s*"doc"\]/);
  });

  // Doc rot lint: agent-loaded skills must not point at code that no longer exists.
  // (Eight statemachine-* skills cited backend/app/*.py:line for months after Python was deleted.)
  it("agent-loaded skills never cite the deleted Python backend", () => {
    const stale: string[] = [];
    for (const dir of [".agents/skills", ".claude/skills", ".copilot"]) {
      const scan = (d: string) => {
        let entries;
        try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const full = join(d, ent.name);
          if (ent.isDirectory()) scan(full);
          else if (ent.name.endsWith(".md") && /\bbackend\/(app|tests)\/|\.py:\d/.test(readFileSync(full, "utf8"))) stale.push(toPosix(relative(ROOT, full)));
        }
      };
      scan(join(ROOT, dir));
    }
    expect(stale).toEqual([]);
  });
});
