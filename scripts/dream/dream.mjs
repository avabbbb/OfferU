#!/usr/bin/env node
// Dreaming-driven Agent Harness V1 — Deterministic Single-Writer Consolidation Worker
// Implements: Capture -> Consolidate -> Verify -> Publish (with Atomic Lock, Base-Hash CAS,
// Stale-Claim Correction, Multi-Agent Deduplication, Proposal Isolation, and Honest NOOP).
// Zero external npm dependencies; portable across OfferU, Iris, and any Git repo.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkMemory, scanPromptInjection, scanSecrets } from "./memory-check.mjs";

const LOCK_TTL_MS = 5 * 60 * 1000;
const BACKTICK_PATH_RE = /`((?:\.agents|packages|backend-ts|frontend|extension|docs|scripts|memory|src|core|app)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|mjs|js|jsx|py|md|json|css|html|yml|yaml))`/g;
const PRIVILEGED_TARGET_RE = /(?:AGENTS\.md|security\s+constraint|安全边界|核心架构决策|workflow|CI\s+gate)/i;

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function nowIso() {
  return new Date().toISOString();
}

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

function slugify(input) {
  return String(input || "session")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "session";
}

function normalizeFingerprint(text) {
  return text
    .toLowerCase()
    .replace(/\[(?:verified|user_decision|inference|hypothesis|proposal|l[0-4][^\]]*)\]/gi, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "")
    .slice(0, 80);
}

function readGitHead(root) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function readGitCommitsSince(root, lastCommit) {
  if (!lastCommit) return [];
  try {
    const out = execFileSync("git", ["log", "--oneline", `${lastCommit}..HEAD`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out ? out.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function acquireLock(memDir) {
  const lockPath = join(memDir, ".dream-lock");
  if (existsSync(lockPath)) {
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs > LOCK_TTL_MS) {
      unlinkSync(lockPath);
    } else {
      throw new Error("Another Dreaming Worker holds memory/.dream-lock (single-writer invariant).");
    }
  }
  const fd = openSync(lockPath, "wx");
  writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }));
  closeSync(fd);
  return () => {
    try {
      if (existsSync(lockPath)) unlinkSync(lockPath);
    } catch {
      // best effort release
    }
  };
}

/**
 * Helper for multi-agent safe append-only journal capture (never touches MEMORY.md).
 */
export function captureJournal(rootDir, { title, task = "", observations = [], decisions = [], evidence = [], proposals = [] }) {
  const root = resolve(rootDir);
  const journalDir = join(root, "memory", "journal");
  mkdirSync(journalDir, { recursive: true });
  const date = todayStamp();
  const baseSlug = slugify(title);
  let fileName = `${date}-${baseSlug}.md`;
  let counter = 2;
  while (existsSync(join(journalDir, fileName))) {
    fileName = `${date}-${baseSlug}-${counter}.md`;
    counter += 1;
  }

  const lines = [
    `# Session ${date} — ${title}`,
    "",
    "## Task",
    task || title,
    "",
    "## Observations",
    ...(observations.length ? observations.map((o) => (o.startsWith("- ") ? o : `- ${o}`)) : ["- `[HYPOTHESIS]` Pending observation."]),
    "",
  ];
  if (decisions.length) {
    lines.push("## Decision", ...decisions.map((d) => (d.startsWith("- ") ? d : `- ${d}`)), "");
  }
  if (evidence.length) {
    lines.push("## Evidence", ...evidence.map((e) => (e.startsWith("- ") ? e : `- ${e}`)), "");
  }
  if (proposals.length) {
    lines.push("## Proposals", ...proposals.map((p) => (p.startsWith("- ") ? p : `- ${p}`)), "");
  }

  const fullPath = join(journalDir, fileName);
  writeFileSync(fullPath, `${lines.join("\n").trimEnd()}\n`, "utf8");
  return { file: `memory/journal/${fileName}`, fullPath };
}

function parseJournalSections(raw) {
  const sections = { task: "", observations: [], decisions: [], evidence: [], proposals: [] };
  let current = "";
  for (const line of raw.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+)$/);
    if (h) {
      const name = h[1].trim().toLowerCase();
      if (name.startsWith("task")) current = "task";
      else if (name.startsWith("observ")) current = "observations";
      else if (name.startsWith("decis")) current = "decisions";
      else if (name.startsWith("evid")) current = "evidence";
      else if (name.startsWith("propos")) current = "proposals";
      else current = "";
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (current === "task") {
      sections.task = sections.task ? `${sections.task} ${trimmed}` : trimmed;
    } else if (current && trimmed.startsWith("- ")) {
      sections[current].push(trimmed.slice(2).trim());
    }
  }
  return sections;
}

function extractCitedPaths(text) {
  const found = [];
  BACKTICK_PATH_RE.lastIndex = 0;
  let m;
  while ((m = BACKTICK_PATH_RE.exec(text)) !== null) {
    if (!m[1].includes("*") && !m[1].includes("<")) found.push(m[1]);
  }
  return [...new Set(found)];
}

/**
 * Run one atomic, incremental, verifiable Dreaming cycle.
 */
export function runDream(rootDir, options = {}) {
  const root = resolve(rootDir);
  const memDir = join(root, "memory");
  const dryRun = Boolean(options.dryRun);
  const ignoreGit = Boolean(options.ignoreGit);

  if (!existsSync(memDir)) {
    throw new Error(`Memory directory does not exist at ${memDir}`);
  }

  const releaseLock = dryRun ? () => {} : acquireLock(memDir);
  try {
    const cpPath = join(memDir, ".checkpoint.json");
    const checkpoint = existsSync(cpPath)
      ? JSON.parse(readFileSync(cpPath, "utf8"))
      : { version: 1, last_commit: null, last_run_at: null, last_status: "INIT", runs_count: 0, processed_journals: [], core_hashes: {} };

    const lessonsPath = join(memDir, "LESSONS.md");
    const statePath = join(memDir, "STATE.md");
    const memoryPath = join(memDir, "MEMORY.md");

    const lessonsRaw = existsSync(lessonsPath) ? readFileSync(lessonsPath, "utf8") : "# Verified Engineering Lessons\n";
    const stateRaw = existsSync(statePath) ? readFileSync(statePath, "utf8") : "# Current Project State\n";
    const memoryRaw = existsSync(memoryPath) ? readFileSync(memoryPath, "utf8") : "# Core Developer Memory\n";

    // Snapshot hashes for optimistic CAS conflict check before publish
    const baseHashes = {
      lessons: sha256(lessonsRaw),
      state: sha256(stateRaw),
      memory: sha256(memoryRaw),
    };

    const preCheck = checkMemory(root);
    const processedSet = new Set(Array.isArray(checkpoint.processed_journals) ? checkpoint.processed_journals : []);
    const journalDir = join(memDir, "journal");
    const unprocessedJournals = existsSync(journalDir)
      ? readdirSync(journalDir)
          .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md" && !processedSet.has(f))
          .sort()
      : [];

    const headCommit = ignoreGit ? checkpoint.last_commit : readGitHead(root);
    const newCommits = ignoreGit ? [] : readGitCommitsSince(root, checkpoint.last_commit);

    const actions = [];
    let nextLessons = lessonsRaw;
    let nextState = stateRaw;
    const proposalsToCreate = [];

    // 1. VERIFY & CORRECT: Catch any stale file path inside existing LESSONS.md or STATE.md!
    const coreStale = preCheck.stale_paths.filter((s) => s.file === "memory/LESSONS.md" || s.file === "memory/STATE.md");
    for (const stale of coreStale) {
      const targetText = stale.file === "memory/LESSONS.md" ? nextLessons : nextState;
      const lines = targetText.split(/\r?\n/);
      const idx = stale.line - 1;
      if (lines[idx] && !lines[idx].includes("[CORRECTED:")) {
        lines[idx] = `${lines[idx]} — [CORRECTED: stale/missing path \`${stale.path}\` flagged by Dreaming Verify]`;
        if (stale.file === "memory/LESSONS.md") nextLessons = lines.join("\n");
        else nextState = lines.join("\n");
        actions.push({ op: "CORRECT", target: stale.file, detail: `Flagged missing path \`${stale.path}\` at line ${stale.line}` });
      }
    }

    // 2. CONSOLIDATE: Process new multi-agent journals with dedup, path verification, injection quarantine & proposal routing!
    const existingLessonFingerprints = new Set(
      nextLessons
        .split(/\r?\n/)
        .filter((l) => l.trim().startsWith("- "))
        .map((l) => normalizeFingerprint(l))
        .filter(Boolean),
    );
    const promotedBullets = [];
    const newlyProcessed = [];

    for (const jFile of unprocessedJournals) {
      const jRaw = readFileSync(join(journalDir, jFile), "utf8");
      if (scanSecrets(jRaw).length > 0) {
        actions.push({ op: "QUARANTINE", target: `memory/journal/${jFile}`, detail: "Blocked journal due to detected secret/PII pattern." });
        continue;
      }

      const parsed = parseJournalSections(jRaw);
      const evidenceText = parsed.evidence.join(" ");

      // Route explicit proposals or high-privilege AGENTS.md changes strictly to memory/proposals/
      const proposalCandidates = [
        ...parsed.proposals,
        ...parsed.observations.filter((o) => /\[PROPOSAL\]/i.test(o) || PRIVILEGED_TARGET_RE.test(o)),
        ...parsed.decisions.filter((d) => /\[PROPOSAL\]/i.test(d)),
      ];
      for (const prop of proposalCandidates) {
        if (scanPromptInjection(prop).length > 0) {
          actions.push({ op: "QUARANTINE", target: `memory/journal/${jFile}`, detail: "Blocked prompt-injection attempt inside proposal." });
          continue;
        }
        const propSlug = slugify(prop.replace(/\[PROPOSAL\]/gi, "").trim()).slice(0, 36);
        proposalsToCreate.push({
          file: `memory/proposals/${todayStamp()}-${propSlug}.md`,
          source: `memory/journal/${jFile}`,
          body: prop,
        });
        actions.push({ op: "PROPOSAL", target: `memory/proposals/${todayStamp()}-${propSlug}.md`, detail: prop.slice(0, 100) });
      }

      // Inspect observations for verified reusable lessons
      for (const obs of parsed.observations) {
        if (/\[PROPOSAL\]/i.test(obs) || PRIVILEGED_TARGET_RE.test(obs)) continue;
        if (scanPromptInjection(obs).length > 0) {
          actions.push({ op: "QUARANTINE", target: `memory/journal/${jFile}`, detail: "Quarantined untrusted instruction text in journal observation." });
          continue;
        }
        if (!/\[VERIFIED\]/i.test(obs)) continue;

        // Verify paths cited by this observation (fallback to journal evidence only when observation cites no path).
        const obsCited = extractCitedPaths(obs);
        const cited = obsCited.length > 0 ? obsCited : extractCitedPaths(evidenceText);
        const missingPaths = cited.filter((p) => !existsSync(resolve(root, p)));
        if (missingPaths.length > 0) {
          actions.push({
            op: "CORRECT",
            target: `memory/journal/${jFile}`,
            detail: `Rejected unverified promotion citing missing path(s): ${missingPaths.join(", ")}`,
          });
          continue;
        }

        const fp = normalizeFingerprint(obs);
        if (!fp || existingLessonFingerprints.has(fp)) {
          actions.push({ op: "MERGE", target: "memory/LESSONS.md", detail: `Deduplicated already-known lesson from ${jFile}` });
          continue;
        }
        existingLessonFingerprints.add(fp);
        promotedBullets.push(`- **[L1 Memory · VERIFIED]** ${obs.replace(/\[VERIFIED\]\s*/i, "").trim()} *(source: \`memory/journal/${jFile}\`)*`);
        actions.push({ op: "PROMOTE", target: "memory/LESSONS.md", detail: obs.slice(0, 100) });
      }

      newlyProcessed.push(jFile);
    }

    if (promotedBullets.length > 0) {
      const heading = "\n## 4. Dreaming-Consolidated Lessons\n\n";
      if (!nextLessons.includes("## 4. Dreaming-Consolidated Lessons")) {
        nextLessons = `${nextLessons.trimEnd()}\n${heading}${promotedBullets.join("\n")}\n`;
      } else {
        nextLessons = `${nextLessons.trimEnd()}\n${promotedBullets.join("\n")}\n`;
      }
    }

    // 3. UPDATE STATE if new commits or journals arrived
    if (newCommits.length > 0 && headCommit && headCommit !== checkpoint.last_commit) {
      nextState = nextState.replace(
        /Baseline commit: `[^`]+`/,
        `Baseline commit: \`${headCommit}\``,
      );
      actions.push({ op: "UPDATE", target: "memory/STATE.md", detail: `Synced baseline to commit ${headCommit} (+${newCommits.length} commits)` });
    }

    // 4. HONEST NOOP CHECK: If zero actionable updates & zero new journals -> 0 file writes!
    const hasChanges =
      nextLessons !== lessonsRaw
      || nextState !== stateRaw
      || proposalsToCreate.length > 0
      || newlyProcessed.length > 0
      || (headCommit && headCommit !== checkpoint.last_commit && newCommits.length > 0);

    if (!hasChanges) {
      return {
        status: "NOOP",
        dry_run: dryRun,
        writes: 0,
        actions: [],
        processed_journals: [],
        proposals_created: [],
        post_check_ok: preCheck.ok,
      };
    }

    // 5. ATOMIC PUBLISH with Base-Hash CAS Conflict Detection
    let writes = 0;
    const writtenProposals = [];
    if (!dryRun) {
      const curLessons = existsSync(lessonsPath) ? readFileSync(lessonsPath, "utf8") : "";
      const curState = existsSync(statePath) ? readFileSync(statePath, "utf8") : "";
      const curMemory = existsSync(memoryPath) ? readFileSync(memoryPath, "utf8") : "";
      if (sha256(curLessons) !== baseHashes.lessons || sha256(curState) !== baseHashes.state || sha256(curMemory) !== baseHashes.memory) {
        return {
          status: "CONFLICT",
          dry_run: false,
          writes: 0,
          actions,
          error: "Core memory files changed concurrently during Dreaming consolidation. Aborted safely without overwrite.",
        };
      }

      if (nextLessons !== lessonsRaw) {
        writeFileSync(lessonsPath, nextLessons, "utf8");
        writes += 1;
      }
      if (nextState !== stateRaw) {
        writeFileSync(statePath, nextState, "utf8");
        writes += 1;
      }
      if (proposalsToCreate.length > 0) {
        mkdirSync(join(memDir, "proposals"), { recursive: true });
        for (const p of proposalsToCreate) {
          const full = join(root, p.file);
          if (!existsSync(full)) {
            const content = [
              `# Proposal (${todayStamp()})`,
              "",
              `> Status: \`AWAITING_HUMAN_APPROVAL\` · Source: \`${p.source}\``,
              "> Note: High-privilege surfaces (`AGENTS.md`, security boundaries, core architecture) are never auto-modified by Dreaming.",
              "",
              "## Proposed Change",
              `- ${p.body}`,
              "",
            ].join("\n");
            writeFileSync(full, content, "utf8");
            writtenProposals.push(p.file);
            writes += 1;
          }
        }
      }

      const nextCheckpoint = {
        version: 1,
        last_commit: headCommit ?? checkpoint.last_commit,
        last_run_at: nowIso(),
        last_status: "PUBLISHED",
        runs_count: (checkpoint.runs_count ?? 0) + 1,
        processed_journals: [...new Set([...processedSet, ...newlyProcessed])].sort(),
        core_hashes: {
          "memory/MEMORY.md": sha256(curMemory),
          "memory/STATE.md": sha256(nextState),
          "memory/LESSONS.md": sha256(nextLessons),
        },
      };
      writeFileSync(cpPath, `${JSON.stringify(nextCheckpoint, null, 2)}\n`, "utf8");
      writes += 1;
    }

    const postCheck = checkMemory(root);
    return {
      status: dryRun ? "DRY_RUN" : "PUBLISHED",
      dry_run: dryRun,
      writes,
      actions,
      processed_journals: newlyProcessed,
      proposals_created: writtenProposals,
      post_check_ok: postCheck.ok,
      post_check_errors: postCheck.errors,
    };
  } finally {
    releaseLock();
  }
}

// CLI entry
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  let dryRun = false;
  let json = false;
  let captureTitle = null;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root" && args[i + 1]) {
      root = resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === "--dry-run") {
      dryRun = true;
    } else if (args[i] === "--json") {
      json = true;
    } else if (args[i] === "--capture" && args[i + 1]) {
      captureTitle = args[i + 1];
      i += 1;
    }
  }

  if (captureTitle) {
    const res = captureJournal(root, { title: captureTitle });
    console.log(json ? JSON.stringify(res, null, 2) : `[dream] captured ${res.file}`);
    process.exit(0);
  }

  const res = runDream(root, { dryRun });
  if (json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`[dream] status=${res.status} writes=${res.writes} actions=${res.actions.length} processed_journals=${res.processed_journals.length}`);
    for (const a of res.actions) console.log(`  [${a.op}] ${a.target}: ${a.detail}`);
  }
  process.exit(res.status === "CONFLICT" ? 1 : 0);
}
