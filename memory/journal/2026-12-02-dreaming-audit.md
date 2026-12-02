# Session 2026-12-02 — Dreaming-driven Agent Harness V1 Pre-Implementation Audit

## Task
Audit OfferU repository against OpenAI (*Dreaming*, *Harness Engineering*, *Building Reliable Agents with Memory and Compaction*) and Anthropic (*The Components of Agent Memory*, *Effective Context Engineering*) before introducing Dreaming V1.

## Observations
- `[VERIFIED]` Cold-start doc footprint without a memory layer is ~29,400 tokens across `docs/DESIGN.md` (~13.7k), `docs/eval/v3-goal-matrix.md` (~10.8k), and `docs/DOGFOOD.md` (~4.9k).
- `[VERIFIED]` Audit caught 4 real stale doc drifts: `docs/DESIGN.md` still cited deleted Python `core/resume_model.py` / `core/resume.py` and `v2 (Minimal)` palette; `docs/eval/v3-goal-matrix.md` still stated `v3 Glass`; `docs/DOGFOOD.md` cited deleted `core/verify.py` and had conflicting push-blog rules on lines 56 vs 59. All 4 fixed in Dreaming V1 Step 1.
- `[VERIFIED]` Product Dreaming already exists privately inside OfferU (`packages/core/src/agent/rsi.ts`, `compaction.ts`, local SQLite/IndexedDB) and must remain strictly isolated from Developer Dreaming (`memory/` in Git).

## Decision
- `[USER_DECISION]` Approved Option A: full Dreaming Harness V1 (`memory/`, cross-project portable `.agents/skills/dreaming/SKILL.md`, deterministic `scripts/dream/{dream,memory-check}.mjs`, 30-case A/B/C/D Eval, and 2 cross-session verification rounds).

## Evidence
- Audit Blueprint: `docs/blog/2026-12-02-dreaming-harness-v1-audit-blueprint.html`
- Fixed Docs: `docs/DESIGN.md`, `docs/DOGFOOD.md`, `docs/eval/v3-goal-matrix.md`, `AGENTS.md`
