# Verified Engineering Lessons (L1–L4)

> Distilled from real bugs, Playwright visual audits, and `docs/DOGFOOD.md`.
> Promotion Ladder: `L0 Observation (journal/)` -> `L1 Memory (here)` -> `L2 Knowledge (docs/)` -> `L3 Skill (.agents/skills/)` -> `L4 Invariant (automated test/CI)`.
> Rule: Never promote a single unverified hunch into a permanent rule; every entry must cite real code or test evidence.

## 1. Core & Agent Infra

- **[L4 Invariant · VERIFIED] Chinese Unspaced Clauses Require CJK 2-Gram Matching + Dedup**
  - *Failure*: Space/punctuation tokenization in `packages/core/src/agent/resume-diff.ts` failed on unspaced Chinese bullets, causing sibling bullets under one project to hit the same memory and emit duplicate rewrites.
  - *Fix*: Added 2-character CJK bigram sliding window + `4x` bullet-level weight + `usedMemoryIds`/`usedAfterTexts` dedup.
  - *Guard*: `backend-ts/test/ag-ui-recap.test.ts` asserts unique `after_text` and unique citations across hunks.

- **[L4 Invariant · VERIFIED] Isolate Parallel Vitest From Process-Wide Cache Singletons**
  - *Failure*: `ag-ui-recap.test.ts` flaked under parallel Vitest workers when sibling tests mutated singleton `globalPromptCache` metrics.
  - *Fix*: `buildInfraTelemetrySnapshot` (`packages/core/src/agent/ag-ui.ts`) applies an immutable-prefix floor guard when static prefix locking is active.

- **[L4 Invariant · VERIFIED] Pure-TS Browser & Worker Purity**
  - *Failure*: Any accidental `node:*` import in `packages/core` or non-companion `backend-ts/src/routes/` breaks `local-web` browser bundle or Cloudflare Worker.
  - *Fix*: Keep Node-only adapters (like `backend-ts/src/mcpHttp.ts` and `backend-ts/src/routes/companion/`) mounted strictly in `backend-ts/src/server.ts`.
  - *Guard*: `backend-ts/test/architecture-boundaries.test.ts` and `frontend/scripts/check-browser-bundle.mjs`.

- **[L4 Invariant · VERIFIED] Sub-Second Vault Conflict Detection Needs `base_hash`**
  - *Failure*: Second-resolution `nowIso()` missed concurrent Markdown Career Vault edits occurring within the same second (`docs/DOGFOOD.md`).
  - *Fix*: Deterministic `base_hash` fingerprint in YAML frontmatter checked on import (`packages/core/src/career-vault.ts`).

- **[L4 Invariant · VERIFIED] Fact Veto Must Use Strict Numeric Token Boundaries**
  - *Failure*: Naive substring matching let `"2025年"` mask a fabricated `"25%"` metric (`docs/eval/v3-goal-matrix.md`).
  - *Fix*: Strict numeric token boundary verification in `packages/core/src/agent/role-intelligence.ts` and `packages/core/src/resume/verify.ts`.

## 2. Frontend, Visual Systems & Playwright

- **[L4 Invariant · VERIFIED] Zero-Tolerance Token Gate (`design:audit`)**
  - *Failure*: Even a subtle `box-shadow` glow on `.ou-hud-dot` triggers `[arbitrary-shadow]`.
  - *Fix*: Use semantic `--ou-*` tokens from `frontend/src/styles/design-tokens.css` only; never weaken audit rules.

- **[L2 Knowledge · VERIFIED] Inspect Rendered Screenshots on Narrow Nested Panes**
  - *Failure*: Three-column `.ou-diff-intel-grid` passed Vitest/DOM checks yet clipped Chinese tape badges inside the ~480px center `.rz-doc` pane of `/resume`.
  - *Fix*: Replaced with a 3-tab segmented switcher (`.ou-diff-intel-tabs`) in `frontend/src/components/resume/GroundedDiffStudio.tsx`.

- **[L2 Knowledge · VERIFIED] Playwright GIF Framing & Local Test Ports**
  - *Failure*: Ephemeral port `6665` triggers Chromium `net::ERR_UNSAFE_PORT`; uncropped recording intros cause README GIF frame 0 to look identical across demos and bloat size >7 MB.
  - *Fix*: Pin safe explicit localhost test ports (`17416–17418`), trim setup intros (`ffmpeg -ss 2.5`), and use 2-pass `palettegen(max_colors=128) + diff_mode=rectangle` to stay under 4.5 MB.

- **[L1 Memory · VERIFIED] Never Call `session.end` on User's Live Firefox BiDi Profile**
  - *Failure*: Calling `session.end` killed the user's running Firefox browser (`docs/DOGFOOD.md`).
  - *Guard*: `scripts/dev/firefox-bidi.mjs` + `backend-ts/test/firefox-bidi.test.ts`.

## 3. Tooling, CLI & Governance

- **[L3 Skill · VERIFIED] Windows PowerShell JSON Quoting**
  - *Lesson*: `npm.cmd` strips inline JSON quotes on Windows PowerShell. Pass CLI tool payloads via `@args.json` or stdin `-` (`backend-ts/skill/SKILL.md`).

- **[L4 Invariant · VERIFIED] Docs Consistency Test Enforces `offeru <cmd>` & Relative Links**
  - *Lesson*: `backend-ts/test/docs-consistency.test.ts` checks every `offeru <word>` match in active docs against `backend-ts/src/cli.ts` AND verifies every relative Markdown link resolves on disk. Refer to Streamable HTTP endpoint as `/mcp`, never `offeru mcp`.
