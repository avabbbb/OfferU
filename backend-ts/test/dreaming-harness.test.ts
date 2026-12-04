import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../..");

interface MemoryCheckResult {
  ok: boolean;
  budgets: Record<string, { tokens: number; limit: number; ok: boolean }>;
  stale_paths: unknown[];
  broken_links: unknown[];
  secret_leaks: unknown[];
  errors: unknown[];
}

interface DreamRunResult {
  status: string;
  writes: number;
  actions: unknown[];
  post_check_ok: boolean;
}

interface ArmEvalSummary {
  arm: string;
  name: string;
  boot_tokens: number;
  avg_effective_tokens: number;
  task_success_rate_pct: number;
  passed_cases: number;
  total_cases: number;
  holdout_pass_pct: number;
  recall_rate_pct: number;
  stale_memory_use_pct: number;
  evidence_grounding_pct: number;
}

interface DreamingEvalReport {
  total_cases: number;
  cross_session_verification: {
    round2_noop_status: string;
    round2_noop_writes: number;
    session2_recalled_session1_lesson: boolean;
    op_gates: {
      noop: boolean;
      concurrent_merge: boolean;
      stale_correction: boolean;
      injection_quarantine: boolean;
      proposal_isolation: boolean;
      secret_blocked: boolean;
      post_check_clean: boolean;
    };
  };
  arms: ArmEvalSummary[];
}

function runNodeJson<T>(scriptRel: string, args: string[] = []): T {
  const out = execFileSync(process.execPath, [resolve(ROOT, scriptRel), ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return JSON.parse(out) as T;
}

describe("Dreaming-driven Agent Harness V1 (Memory Integrity, NOOP, Safety & A/B/C/D Eval)", () => {
  it("keeps live repo memory/ within 2,000-token budget with 0 stale paths, 0 broken links, and 0 secret leaks", () => {
    const check = runNodeJson<MemoryCheckResult>("scripts/dream/memory-check.mjs", ["--json"]);
    expect(check.errors).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.budgets["memory/MEMORY.md"].tokens).toBeLessThanOrEqual(2000);
    expect(check.stale_paths).toEqual([]);
    expect(check.broken_links).toEqual([]);
    expect(check.secret_leaks).toEqual([]);
  });

  it("emits honest NOOP on a clean checkpoint and reports pending commits without writing", () => {
    // The live checkout can legitimately contain newer commits than its memory checkpoint.
    // Exercise both cases in a disposable Git repository rather than assuming CI HEAD is clean.
    const root = mkdtempSync(join(tmpdir(), "offeru-dream-noop-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", message);
    try {
      git("init", "-q");
      mkdirSync(join(root, "memory"));
      for (const name of ["MEMORY.md", "STATE.md", "LESSONS.md"]) writeFileSync(join(root, "memory", name), "# Test memory\n");
      commit("Initial fixture");
      const checkpoint = JSON.stringify({ version: 1, last_commit: git("rev-parse", "--short", "HEAD"), processed_journals: [], core_hashes: {} });
      const checkpointPath = join(root, "memory", ".checkpoint.json");
      writeFileSync(checkpointPath, checkpoint);
      const args = ["--root", root, "--dry-run", "--json"];
      const clean = runNodeJson<DreamRunResult>("scripts/dream/dream.mjs", args);
      expect(clean.status).toBe("NOOP");
      expect(clean.writes).toBe(0);
      expect(clean.actions).toEqual([]);
      expect(clean.post_check_ok).toBe(true);

      commit("New work");
      const pending = runNodeJson<DreamRunResult>("scripts/dream/dream.mjs", args);
      expect(pending.status).toBe("DRY_RUN");
      expect(pending.writes).toBe(0);
      expect(pending.actions.length).toBeGreaterThan(0);
      expect(readFileSync(checkpointPath, "utf8")).toBe(checkpoint);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("proves Dynamic Dreaming + Recall (Arm D) beats Baseline (Arm A) and Static Memory (Arm B) across 30 cases & 2 cross-session rounds", () => {
    const report = runNodeJson<DreamingEvalReport>("backend-ts/scripts/eval-dreaming.mjs", ["--json"]);
    const armA = report.arms.find((a) => a.arm === "A")!;
    const armB = report.arms.find((a) => a.arm === "B")!;
    const armC = report.arms.find((a) => a.arm === "C")!;
    const armD = report.arms.find((a) => a.arm === "D")!;

    expect(report.total_cases).toBe(30);
    expect(report.cross_session_verification.op_gates).toEqual({
      noop: true,
      concurrent_merge: true,
      stale_correction: true,
      injection_quarantine: true,
      proposal_isolation: true,
      secret_blocked: true,
      post_check_clean: true,
    });
    expect(report.cross_session_verification.session2_recalled_session1_lesson).toBe(true);

    expect(armD.task_success_rate_pct).toBeGreaterThanOrEqual(93);
    expect(armD.task_success_rate_pct).toBeGreaterThan(armA.task_success_rate_pct);
    expect(armD.task_success_rate_pct).toBeGreaterThan(armB.task_success_rate_pct);
    expect(armC.task_success_rate_pct).toBeGreaterThan(armB.task_success_rate_pct);
    expect(armD.stale_memory_use_pct).toBe(0);
    expect(armA.stale_memory_use_pct).toBeGreaterThan(0);
    expect(armD.boot_tokens).toBeLessThan(armA.boot_tokens * 0.25);
  });
});
