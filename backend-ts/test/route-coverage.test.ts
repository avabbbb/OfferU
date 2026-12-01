// Route coverage: every /api path the frontend and the browser extension call must be served
// by the TS app (same Hono app on the companion and inside the web page), except the paths
// listed in KNOWN_UNSERVED with the reason. A new frontend call without a TS route fails here.
// Matching asks Hono's router directly (no request is sent, so nothing runs).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { registerCompanionRoutes } from "../src/routes/companion";
import { SqliteCoreStore } from "../src/store";

const ROOT = resolve(__dirname, "../..");
const SOURCES = ["frontend/src", "extension/src", "extension/background.js"];
const SKIP = /(\.test\.|\.spec\.|api-types\.generated\.ts$|\/demo\/|\/showcase\/|node_modules)/;

/** Concrete stand-ins for template segments that are an enum, not an id. */
const EXPAND: Record<string, string[]> = {
  "/api/agent/runtime/career-tasks/1/1": ["/api/agent/runtime/career-tasks/1/cancel", "/api/agent/runtime/career-tasks/1/retry", "/api/agent/runtime/career-tasks/1/resume"],
  "/api/resume/1/1": ["/api/resume/1/pdf", "/api/resume/1/png"],
  "/api/tools/1": ["/api/tools/save"],
  "/api/agent/runtime/actions/1/1": ["/api/agent/runtime/actions/1/confirm", "/api/agent/runtime/actions/1/reject", "/api/agent/runtime/actions/1/undo"],
};

/**
 * Called by the frontend but not served by the TS backend, on purpose.
 * python_never: the Python backend never had it either (dead client code from older
 *   versions; the frontend cleanup task removes it, decision 5 of 2026-11-15).
 * research_dropped: Python /api/research/* (old djm.db services), not migrated by decision.
 */
const KNOWN_UNSERVED: Record<string, "python_never"> = {
  "/api/": "python_never", // apiAsset / local backend prefix checks, not a call
  "/api/profile/1_ts=1": "python_never", // extension: /api/profile/?_ts=…
  "/api/profile/smart-fill/cache/get": "python_never",
  "/api/profile/smart-fill/cache/set": "python_never",
  "/api/profile/smart-fill/catalog": "python_never",
  "/api/profile/smart-fill/field-map": "python_never",
  "/api/profile/smart-fill/map": "python_never",
  "/api/profile/smart-fill/module-count": "python_never",
  "/api/profile/smart-fill/option-match": "python_never",
  "/api/profile/smart-fill/ping": "python_never",
  "/api/profile/smart-fill/runs/log": "python_never",
  "/api/resume/": "python_never", // extension popup.ts + frontend/src/lib/tailor.ts prefix
  "/api/resume/1": "python_never", // extension popup.ts
  "/api/resume/1/export/image": "python_never", // extension popup.ts
  "/api/feedback": "python_never", // extension popup.ts
  "/api/extension/version": "python_never", // extension popup.ts
};

function files(path: string): string[] {
  const full = join(ROOT, path);
  let stat;
  try { stat = statSync(full); } catch { return []; }
  if (stat.isFile()) return [full];
  return readdirSync(full).flatMap((name) => files(join(path, name)));
}

/** Every /api/... literal (string or template; `${x}` → 1, query dropped) with where it appears. */
export function frontendCalls(): Map<string, Set<string>> {
  const calls = new Map<string, Set<string>>();
  for (const file of SOURCES.flatMap(files)) {
    const posix = file.replace(/\\/g, "/");
    if (!/\.(ts|tsx|js|mjs)$/.test(posix) || SKIP.test(posix)) continue;
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:["'`]|\})(\/api\/(?:[^"'`\s$?]|\$\{[^}]*\})*)/g)) {
      const path = match[1].replace(/\$\{[^}]*\}/g, "1");
      if (!calls.has(path)) calls.set(path, new Set());
      calls.get(path)!.add(relative(ROOT, file));
    }
  }
  return calls;
}

function served(app: ReturnType<typeof createApp>, path: string): boolean {
  return ["GET", "POST", "PUT", "PATCH", "DELETE"].some((method) => {
    const baseline = (app.router.match(method, "/api/__no_such_route__")[0] as unknown[]).length;
    return (app.router.match(method, path)[0] as unknown[]).length > baseline;
  });
}

describe("route coverage (frontend → TS backend)", () => {
  const store = new SqliteCoreStore(":memory:");
  const app = createApp({ store, runtime: "node", storage: "sqlite" });
  registerCompanionRoutes(app);
  const calls = frontendCalls();

  it("finds the frontend's calls", () => {
    expect(calls.size).toBeGreaterThan(80);
    expect(calls.has("/api/interviews/reviews")).toBe(true);
  });

  it("serves every called path except the known, documented ones", () => {
    const missing: string[] = [];
    for (const [path, where] of calls) {
      // "/api/files/" + name: a prefix concatenated at runtime.
      const variants = EXPAND[path] ?? (path.endsWith("/") && path !== "/api/" && !served(app, path) ? [`${path}1`] : [path]);
      if (variants.every((variant) => served(app, variant))) continue;
      if (path in KNOWN_UNSERVED) continue;
      missing.push(`${path}  (${[...where].join(", ")})`);
    }
    expect(missing).toEqual([]);
  });

  it("keeps KNOWN_UNSERVED honest: nothing listed is actually served", () => {
    const stale = Object.keys(KNOWN_UNSERVED).filter((path) => path !== "/api/" && served(app, path));
    expect(stale).toEqual([]);
  });

  it("ratchets KNOWN_UNSERVED: every listed entry is still referenced by live code", () => {
    const orphaned = Object.keys(KNOWN_UNSERVED).filter((path) => !calls.has(path));
    expect(orphaned).toEqual([]);
  });
});
