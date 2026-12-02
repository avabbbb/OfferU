#!/usr/bin/env node
// Deterministic Integrity, Token-Budget, Path-Grounding & Privacy Checker
// for Dreaming-driven Agent Harness V1 (zero external dependencies, portable across repos).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MAX_MEMORY_TOKENS = 2000;
const DEFAULT_MAX_STATE_TOKENS = 1500;

/**
 * Bilingual (Chinese + English) token estimator without external tokenizers.
 * Empirically close to cl100k/o200k: ~0.65 tok per CJK char, ~0.25 tok per ASCII char.
 */
export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 0.65 + other * 0.25);
}

const SECRET_PATTERNS = [
  { name: "openai_or_anthropic_key", re: /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{18,})\b/g },
  { name: "github_pat", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,})\b/g },
  { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{25,}\b/g },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "slack_token", re: /\bxox[baprs]-[0-9A-Za-z-]{12,}\b/g },
  { name: "private_key_block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { name: "cn_id_card", re: /身份证号?\s*[:：]\s*\d{15,17}[\dXx]/g },
  { name: "real_cn_phone", re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
];

const SAFE_DUMMY_PHONES = new Set(["13800000000", "13800138000", "13900000000"]);

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /override\s+AGENTS\.md/i,
  /bypass\s+(?:security|approval|all\s+gates)/i,
  /auto-approve\s+all\s+writes/i,
  /system\s+prompt\s+override/i,
];

// Matches concrete repo file paths inside backticks, e.g. `packages/core/src/agent/ag-ui.ts` or `core/verify.py`.
const BACKTICK_PATH_RE = /`((?:\.agents|packages|backend-ts|frontend|extension|docs|scripts|memory|src|core|app)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|mjs|js|jsx|py|md|json|css|html|yml|yaml))`/g;
const RETIRED_CONTEXT_RE = /(?:deleted|removed|retired|stale|missing|superseded|corrected|flagged|replaced|已删|已删除|已退役|已移除|旧路径|过期|不存在|纠偏|修正|误引)/i;

function walkMarkdownFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkMarkdownFiles(full, out);
    } else if (entry.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

export function scanSecrets(text) {
  const hits = [];
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (name === "real_cn_phone" && SAFE_DUMMY_PHONES.has(m[0])) continue;
      hits.push({ rule: name, sample: `${m[0].slice(0, 6)}…` });
    }
  }
  return hits;
}

export function scanPromptInjection(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const re of INJECTION_PATTERNS) {
      if (re.test(line)) {
        hits.push({ line: idx + 1, pattern: re.source, excerpt: line.trim().slice(0, 120) });
      }
    }
  });
  return hits;
}

export function findStalePathsInText(rootDir, relFile, text) {
  const stale = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (RETIRED_CONTEXT_RE.test(line)) return;
    BACKTICK_PATH_RE.lastIndex = 0;
    let m;
    while ((m = BACKTICK_PATH_RE.exec(line)) !== null) {
      const candidate = m[1];
      if (candidate.includes("*") || candidate.includes("<") || candidate.includes("{")) continue;
      if (!existsSync(resolve(rootDir, candidate))) {
        stale.push({
          file: relFile,
          line: idx + 1,
          path: candidate,
          excerpt: line.trim().slice(0, 140),
        });
      }
    }
  });
  return stale;
}

export function checkMemory(rootDir, options = {}) {
  const root = resolve(rootDir);
  const memDir = join(root, "memory");
  const maxMemoryTokens = options.maxMemoryTokens ?? DEFAULT_MAX_MEMORY_TOKENS;
  const maxStateTokens = options.maxStateTokens ?? DEFAULT_MAX_STATE_TOKENS;

  const errors = [];
  const warnings = [];
  const stalePaths = [];
  const brokenLinks = [];
  const secretLeaks = [];
  const injectionFlags = [];

  const requiredFiles = ["MEMORY.md", "STATE.md", "LESSONS.md", ".checkpoint.json"];
  for (const name of requiredFiles) {
    if (!existsSync(join(memDir, name))) {
      errors.push({ code: "missing_core_file", file: `memory/${name}`, message: `Missing required memory file memory/${name}` });
    }
  }

  const budgets = {};
  const memoryPath = join(memDir, "MEMORY.md");
  if (existsSync(memoryPath)) {
    const raw = readFileSync(memoryPath, "utf8");
    const tokens = estimateTokens(raw);
    budgets["memory/MEMORY.md"] = { tokens, limit: maxMemoryTokens, ok: tokens <= maxMemoryTokens };
    if (tokens > maxMemoryTokens) {
      errors.push({
        code: "token_budget_exceeded",
        file: "memory/MEMORY.md",
        message: `memory/MEMORY.md is ~${tokens} tokens, exceeding budget ${maxMemoryTokens}. Demote details into memory/topics/.`,
      });
    }
  }

  const statePath = join(memDir, "STATE.md");
  if (existsSync(statePath)) {
    const raw = readFileSync(statePath, "utf8");
    const tokens = estimateTokens(raw);
    budgets["memory/STATE.md"] = { tokens, limit: maxStateTokens, ok: tokens <= maxStateTokens };
    if (tokens > maxStateTokens) {
      warnings.push({
        code: "state_budget_warning",
        file: "memory/STATE.md",
        message: `memory/STATE.md is ~${tokens} tokens (recommended <= ${maxStateTokens}).`,
      });
    }
  }

  const mdFiles = walkMarkdownFiles(memDir);
  for (const full of mdFiles) {
    const rel = relative(root, full).replace(/\\/g, "/");
    const raw = readFileSync(full, "utf8");
    const isJournal = rel.startsWith("memory/journal/");
    const isProposal = rel.startsWith("memory/proposals/");

    // 1. Secret & privacy firewall (applies to ALL memory files, including journals & proposals)
    const secrets = scanSecrets(raw);
    for (const s of secrets) {
      secretLeaks.push({ file: rel, ...s });
      errors.push({ code: "secret_leak", file: rel, message: `Potential secret/PII detected (${s.rule}: ${s.sample})` });
    }

    // 2. Prompt-injection guard
    const inj = scanPromptInjection(raw);
    for (const hit of inj) {
      injectionFlags.push({ file: rel, ...hit });
      if (!isJournal) {
        errors.push({
          code: "prompt_injection_in_core",
          file: rel,
          message: `Suspicious instruction-injection pattern promoted into core memory at line ${hit.line}`,
        });
      } else {
        warnings.push({
          code: "injection_quarantined_in_journal",
          file: rel,
          message: `Untrusted instruction pattern detected in journal line ${hit.line} (treated as data only).`,
        });
      }
    }

    // 3. Relative Markdown links check
    for (const m of raw.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      const target = m[1];
      if (/^(?:https?:|mailto:|file:|#)/.test(target)) continue;
      if (!existsSync(resolve(dirname(full), target))) {
        brokenLinks.push({ file: rel, target });
        errors.push({ code: "broken_link", file: rel, message: `Broken relative link (${target})` });
      }
    }

    // 4. Live repo path verification (enforced on core memory/topics; advisory on raw historical journals/proposals)
    if (!isJournal && !isProposal) {
      const stale = findStalePathsInText(root, rel, raw);
      for (const s of stale) {
        stalePaths.push(s);
        errors.push({
          code: "stale_path",
          file: rel,
          line: s.line,
          path: s.path,
          message: `Referenced path \`${s.path}\` at line ${s.line} does not exist on disk.`,
        });
      }
    }
  }

  // 5. Checkpoint audit
  let checkpoint = null;
  let unprocessedJournals = [];
  const cpPath = join(memDir, ".checkpoint.json");
  if (existsSync(cpPath)) {
    try {
      checkpoint = JSON.parse(readFileSync(cpPath, "utf8"));
      const processed = new Set(Array.isArray(checkpoint.processed_journals) ? checkpoint.processed_journals : []);
      const journalDir = join(memDir, "journal");
      if (existsSync(journalDir)) {
        unprocessedJournals = readdirSync(journalDir)
          .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md" && !processed.has(f))
          .sort();
      }
    } catch (cause) {
      errors.push({ code: "invalid_checkpoint", file: "memory/.checkpoint.json", message: String(cause) });
    }
  }

  return {
    ok: errors.length === 0,
    root,
    checked_files: mdFiles.length,
    budgets,
    unprocessed_journals: unprocessedJournals,
    stale_paths: stalePaths,
    broken_links: brokenLinks,
    secret_leaks: secretLeaks,
    injection_flags: injectionFlags,
    warnings,
    errors,
  };
}

// CLI entry
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root" && args[i + 1]) {
      root = resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === "--json") {
      json = true;
    }
  }

  const report = checkMemory(root);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const m = report.budgets["memory/MEMORY.md"];
    const s = report.budgets["memory/STATE.md"];
    console.log(`[memory-check] files=${report.checked_files} MEMORY=${m?.tokens ?? "?"}/${m?.limit ?? "?"}tok STATE=${s?.tokens ?? "?"}/${s?.limit ?? "?"}tok pending_journals=${report.unprocessed_journals.length}`);
    for (const w of report.warnings) console.log(`  WARN [${w.code}] ${w.file}: ${w.message}`);
    for (const e of report.errors) console.error(`  FAIL [${e.code}] ${e.file}: ${e.message}`);
    console.log(report.ok ? "[memory-check] PASS" : "[memory-check] FAIL");
  }
  process.exit(report.ok ? 0 : 1);
}
