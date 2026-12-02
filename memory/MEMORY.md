# OfferU Core Developer Memory

> **Role**: Curated cognitive map loaded at session start (hard budget: **<= 2,000 tokens**).
> **Not a copy of Docs**: Full specs stay in [docs/README.md](../docs/README.md).
> **Privacy Firewall**: Repository developer memory ONLY — never store end-user resumes, secrets, tokens, or private chats here (product user memory lives strictly in local SQLite / IndexedDB).
> **Epistemic Tags**: `[VERIFIED]` backed by code/tests · `[USER_DECISION]` explicit owner choice · `[INFERENCE]` synthesized pattern · `[HYPOTHESIS]` unverified candidate.

## 1. Navigation Map (Progressive Disclosure)

- **Current baseline & next steps**: [STATE.md](./STATE.md) (read at session start)
- **Verified engineering lessons & pitfalls**: [LESSONS.md](./LESSONS.md) (load when modifying core, frontend, extension, or CI)
- **On-demand deep topics** (never auto-injected): [topics/README.md](./topics/README.md)
- **Multi-agent append-only logs**: [journal/README.md](./journal/README.md)
- **High-privilege proposals awaiting human approval**: [proposals/README.md](./proposals/README.md)
- **Authoritative specs**: [AGENTS.md](../AGENTS.md) · [PRD](../docs/PRD.md) · [ARCHITECTURE](../docs/ARCHITECTURE.md) · [DESIGN](../docs/DESIGN.md) · [KNOWN_ISSUES](../docs/KNOWN_ISSUES.md)

## 2. Hard Architecture Invariants `[VERIFIED]`

- `[VERIFIED]` **One Pure-TS Core, Three Runtimes**: Domain rules live strictly in `packages/core/src/` (0 React, 0 DOM, 0 `node:*`). One Hono app (`backend-ts/src/app.ts`) serves browser `local-web` (IndexedDB), stateless Cloudflare Worker (`backend-ts/src/worker.ts`, 0 D1/KV/DO/R2), and Node desktop companion (`backend-ts/src/server.ts`, SQLite). Guarded by `backend-ts/test/architecture-boundaries.test.ts` and `frontend/scripts/check-browser-bundle.mjs`.
- `[VERIFIED]` **Companion-Only Boundary**: Local files, Playwright PDF, IMAP/SMTP, BOSS CLI, and zero-dep Streamable HTTP MCP (`backend-ts/src/mcpHttp.ts`, `/mcp`) mount only in `backend-ts/src/server.ts`; web/Worker return `501 unsupported`.
- `[VERIFIED]` **5 Canonical Record Types + Reversible Undo**: `profile / memory / job / event / doc` + `changes` table. Every mutation is undoable; external sends & form submits always require explicit human click.
- `[VERIFIED]` **Design System Guardrail**: Visual system is **v4 Notebook Companion** (`docs/design/visual-system.md`). UI changes must use `frontend/src/styles/design-tokens.css` semantic tokens & `frontend/src/components/ui/` Radix primitives (`npm run design:audit` must report `0 new violation(s)`).

## 3. Owner Decisions & Collaboration Preferences `[USER_DECISION]`

- `[USER_DECISION]` **Product Positioning**: **Hark for Career** — do NOT turn OfferU into a generic Coding Agent, multi-agent orchestrator, or premature vector database (Less is More).
- `[USER_DECISION]` **Accessibility**: Owner has physical difficulty operating browsers/PC; Coding Agents must execute all browser/Playwright/ffmpeg operations autonomously and only pause for login/2FA.
- `[USER_DECISION]` **Visual Acceptance & Blog Gate**: Every UI/architecture milestone delivers an interactive **miHoYo Cyber-Blueprint HTML** report (served on local HTTP + embedded preview screenshots + visual consequences for options) before committing/pushing. Write an Anthropic-level engineering blog (`docs/blog/`) only for major milestones with real trade-offs & verified benchmarks.
- `[USER_DECISION]` **Explanation Style**: Explain decisions warmly from 0-to-1 with concrete analogies and visual animations rather than terse jargon walls; owner decides commercialization pricing.

## 4. High-Leverage Verified Lessons (Top 5 Pointers) `[VERIFIED]`

1. `[VERIFIED]` **Chinese Unspaced Clauses Need CJK 2-Grams** (`packages/core/src/agent/resume-diff.ts`): Space/punctuation splitting fails on Chinese resume bullets; use 2-char CJK bigrams + `usedMemoryIds` dedup.
2. `[VERIFIED]` **Windows PowerShell CLI Quoting** (`docs/DOGFOOD.md`): Pass JSON tool args via `@args.json` or stdin `-` instead of inline quotes stripped by `npm.cmd`.
3. `[VERIFIED]` **Keep Single-Writer Memory Discipline** (`.agents/skills/dreaming/SKILL.md`): Parallel subagents append to `memory/journal/` only; consolidated via `node scripts/dream/dream.mjs` with `NOOP` idempotency.
4. `[VERIFIED]` **Visual Inspection Catches What DOM Tests Miss** (`LESSONS.md`): Narrow panes (480px `/resume` center column) clip 3-column badges even when Vitest/DOM passes — always inspect Playwright PNGs.
5. `[VERIFIED]` **Never Stage Local Untracked Legacy Folders**: Local `backend/` contains legacy `.venv`/`.db` scratch state; stage explicit file lists only.
