import test from "node:test";
import assert from "node:assert/strict";
import { buildWorkspaceGraph, planTestSelection } from "./select-tests.mjs";

const graph = buildWorkspaceGraph();

test("narrow 1-file core change selects ONLY symbol-dependent tests + fixed smoke (>80% avoided)", () => {
  const plan = planTestSelection([{ status: "M", path: "packages/core/src/agent/schedules.ts" }], { graph });
  const be = plan.suites.backend;
  assert.equal(be.mode, "selected");
  const selectedPaths = be.files.map((f) => f.path);
  assert.ok(selectedPaths.includes("backend-ts/test/concurrency-and-cache.test.ts"), "must include schedule contract test");
  assert.ok(selectedPaths.includes("backend-ts/test/route-coverage.test.ts"), "must retain fixed smoke");
  assert.ok(be.reductionPct >= 80, `expected >=80% reduction, got ${be.reductionPct}% (${be.selectedCount}/${be.inventoryCount})`);
  assert.equal(plan.suites.extension.mode, "skip", "core TS change must not trigger unrelated extension tests");
});

test("narrow 1-file frontend helper change selects sibling + consumers only and skips backend/extension", () => {
  const plan = planTestSelection([{ status: "M", path: "frontend/src/lib/jobGantt.ts" }], { graph });
  assert.equal(plan.suites.backend.mode, "skip");
  assert.equal(plan.suites.extension.mode, "skip");
  const fe = plan.suites.frontend;
  assert.equal(fe.mode, "selected");
  assert.ok(fe.files.some((f) => f.path === "frontend/src/lib/jobGantt.test.ts"));
  assert.ok(fe.reductionPct >= 90, `expected >=90% reduction, got ${fe.reductionPct}%`);
});

test("narrow 1-file extension change selects affected extension tests only and skips backend/frontend", () => {
  const plan = planTestSelection([{ status: "M", path: "extension/src/lib/safe-error.ts" }], { graph });
  assert.equal(plan.suites.backend.mode, "skip");
  assert.equal(plan.suites.frontend.mode, "skip");
  const ext = plan.suites.extension;
  assert.equal(ext.mode, "selected");
  assert.ok(ext.files.some((f) => f.path === "extension/src/lib/safe-error.test.ts"));
  assert.ok(ext.reductionPct >= 75, `expected >=75% reduction, got ${ext.reductionPct}%`);
});

test("non-import fixture and SKILL.md edits select explicit owner tests (never silently skipped)", () => {
  const fixturePlan = planTestSelection([{ status: "M", path: "backend-ts/test/fixtures/resume.json" }], { graph });
  const bePaths = fixturePlan.suites.backend.files.map((f) => f.path);
  assert.ok(bePaths.includes("backend-ts/test/resume.contract.test.ts"));
  assert.ok(bePaths.includes("backend-ts/test/tools-parity.test.ts"));

  const docPlan = planTestSelection([{ status: "M", path: "backend-ts/skill/SKILL.md" }], { graph });
  assert.equal(docPlan.suites.backend.mode, "selected");
  assert.ok(docPlan.suites.backend.files.some((f) => f.path === "backend-ts/test/docs-consistency.test.ts"));
  assert.equal(docPlan.suites.frontend.mode, "skip");
  assert.equal(docPlan.suites.extension.mode, "skip");
});

test("config, lockfile, hub registry, deleted shared module, or OFFERU_CI_SELECTION=full safely falls back to full suite", () => {
  const lockPlan = planTestSelection([{ status: "M", path: "backend-ts/package-lock.json" }], { graph });
  assert.equal(lockPlan.suites.backend.mode, "full");
  assert.match(lockPlan.suites.backend.reason, /config-or-infra-changed/);

  const hubPlan = planTestSelection([{ status: "M", path: "backend-ts/src/app.ts" }], { graph });
  assert.equal(hubPlan.suites.backend.mode, "full");

  const deletedPlan = planTestSelection([{ status: "D", path: "packages/core/src/agent/concurrency.ts" }], { graph });
  assert.equal(deletedPlan.suites.backend.mode, "full");
  assert.match(deletedPlan.suites.backend.reason, /deleted-shared-fallback/);

  const forcedPlan = planTestSelection([{ status: "M", path: "frontend/src/lib/jobGantt.ts" }], { graph, forceFull: true });
  assert.equal(forcedPlan.suites.backend.mode, "full");
  assert.equal(forcedPlan.suites.frontend.mode, "full");
  assert.equal(forcedPlan.suites.extension.mode, "full");
});

test("docs-only blog post skips ALL 3 test suites cleanly (0 wasted runners)", () => {
  const plan = planTestSelection([{ status: "A", path: "docs/blog/2026-12-01-demo.md" }], { graph });
  assert.equal(plan.suites.backend.mode, "skip");
  assert.equal(plan.suites.frontend.mode, "skip");
  assert.equal(plan.suites.extension.mode, "skip");
});
