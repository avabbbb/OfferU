# Current Project State

> Updated: 2026-12-02 · Scope: Live working state for Coding Agents starting a new session.

## Active Baseline `[VERIFIED]`

- **OfferU v4.5 Baseline** (`f15bcdea`):
  - Anti-entropy refactor (-5 circular dependency clusters, retired `@heroui/react`, deleted Python dead code), ReCAP compaction (`packages/core/src/agent/compaction.ts`), AG-UI/A2UI (`packages/core/src/agent/ag-ui.ts`), zero-dep `/mcp` (`backend-ts/src/mcpHttp.ts`), Cursor-style grounded resume diff (`packages/core/src/agent/resume-diff.ts`).
- **Dual-Brain Dreaming & Live BYOA Hardening `[VERIFIED]`**:
  - **Brain 1 (Developer Dreaming Harness V1)**: Git-native `memory/` (`MEMORY.md` <= 2K tok, `STATE.md` <= 1.5K tok, `LESSONS.md`, `topics/`, `journal/`, `proposals/`), portable `.agents/skills/dreaming/SKILL.md`, deterministic `scripts/dream/{dream,memory-check}.mjs`, 30-case A/B/C/D eval (`backend-ts/scripts/eval-dreaming.mjs`: Arm A 50.0% / 30,374 tok -> Arm D 96.7% / 5,429 boot tok (-82.1%) / 0% stale / 100% holdout / 7/7 safety+NOOP gates), and `backend-ts/test/dreaming-harness.test.ts`.
  - **Brain 2 (Local-First Product Dreaming)**: 0-Token local profile review (`packages/core/src/agent/product-dreaming.ts`, `/api/agent/profile/dream-{preview,apply}`, `frontend/src/components/profile/ProductDreamingCard.tsx`, `backend-ts/test/product-dreaming.test.ts` with byte-level Git `memory/` isolation assertion).
  - **4 Real Live Web BYOA Dogfood Fixes** (`backend-ts/test/dogfood-restraint-fixes.test.ts`, `docs/DOGFOOD.md`): bridge-aware connection notice (`AgentConnectionPanel.tsx`), 900-char sentence-boundary `trimMemoryBody` (`job-eval.ts`), expanded company-bound official domains (`official-sources.ts`), and single-clause `pickBestMemoryClause` (`resume-diff.ts`).
- **OfferU v4.6 Editorial Restraint & Progressive Disclosure `[VERIFIED]`**:
  - Launch-video Amazon-smile `OfferU` logo (`frontend/src/components/brand/OfferULogo.tsx`, `frontend/public/offeru-mark.svg`, `Sidebar.tsx`).
  - 2026 Warm Editorial Stationery palette (`frontend/src/styles/design-tokens.css`, `docs/design/visual-system.md`), unified neutral metadata pills (`Pill.tsx` `toneOf() -> "gray"`, `globals.css`), and Layer 0 -> 1 -> 2 disclosure across Today (`page.tsx`), Profile (`ProductDreamingCard.tsx`), Resume (`GroundedDiffStudio.tsx`), and Settings (`settings/page.tsx`).
  - Published Anthropic-grade blog (`docs/blog/2026-12-02-offeru-dual-brain-dreaming-and-v46-editorial-restraint.md`) + interactive HTML showcase (`docs/blog/2026-12-02-offeru-v46-editorial-restraint-dual-brain-showcase.html`).
- **OfferU v4.7 Warm Notebook Splash & Unified Loading States `[VERIFIED]`**:
  - Replaced legacy v3 Glass inline splash (`frontend/index.html`) with Option A warm 24px graph-grid paper (light + `prefers-color-scheme: dark`), butter-yellow masking tape, animated Naiwa, dead-centered `OfferU` golden smile draw animation, and `/offeru-mark.svg` favicon.
  - Unified `PageLoading`, `PageError` (retired `ou-glass-card`), and `PairPage` onto `.ou-sheet` + warm graph-grid tokens (`frontend/src/components/layout/PageState.tsx`, `frontend/src/vite/PairPage.tsx`).

## Open Real-World Gaps (Do Not Claim Verified) `[VERIFIED]`

- Live QQ / 163 / Gmail online IMAP/SMTP account verification (`NOT_VERIFIED`, see `docs/KNOWN_ISSUES.md`).
- Signed desktop installers & clean-machine auto-update testing (`PENDING`).
- Human recruiter blind review on P2 resume benchmark (`AWAITING_HUMAN_BLIND_REVIEW`).
- Pre-existing untracked local files (`backend/`, `docs/design/{agent-eval,jobs-table-research,tailor-impact-asks}.md`) belong to local dev environment — never stage blindly.

## Immediate Next Steps

1. Optional next phases: weekly CI `memory-check` schedule or cross-repo adoption of `.agents/skills/dreaming/SKILL.md` in Iris.
