# 文档归档

> 2026-10-23：旧的 docs/01–09、docs/product、docs/evidence 和旧 AGENTS.md 移到了 [pre-2026-11/](./pre-2026-11/)。当前文档只有 [PRD](../PRD.md)、[DESIGN](../DESIGN.md)。

> 状态：**归档索引**。这里的内容只用于考古，不覆盖 `docs/` 下的当前文档。当前入口：[docs/README.md](../README.md)。演进脉络见 [发展历史](./development-history.md)。

## 2026-12-06 第八次归档（文本消融第一刀）

- `.agents/skills/statemachine-*`（8 份，约 27 KB）移到 [2026-12/statemachine-skills/](./2026-12/statemachine-skills/)。它们逐行引用已删除的 Python 后端（`backend/app/*.py:行号`），Agent 每次开机都会看到却只能拿到错误坐标。仍成立的不变式改成了可执行测试：`backend-ts/test/invariants.property.test.ts`（撤销模型、岗位状态、岗位 URL 去重、重复存岗合并、用户时区「今天」）与 `architecture-boundaries.test.ts` 新增的「Skill 不得引用已删除的 Python 后端」门禁。Agent Run 的生命周期早已由 `agent-run-model.test.ts` 覆盖。

## 2026-11-30 第七次归档

- `docs/perf/tailor-latency.md`（Python 后端时期 `app/core/tailor.py` 耗时定位记录，已随 Python 后端过期）移到 [2026-11/tailor-latency-2026-11-05.md](./2026-11/tailor-latency-2026-11-05.md)；同轮同步清理 `docs/DESIGN.md` 过时的 `pywebview` 桌面小球章节以及 `PRD.md` / `DESIGN.md` 中已完成的简历合一“待演进”旧表述。

## 2026-11-15 第六次归档

TS 后端成为主线（网页版跑在浏览器 + Cloudflare Worker，桌面版用伴侣），Python 时期的开发指南、发布清单、已知问题和一份迭代报告移到 [2026-11/](./2026-11/README.md)，`DESIGN.md` 改写前的全文也存了一份。

## 2026-11-02 第五次归档

- `docs/plans/resume-editor-refactor.md`（简历编辑器重构计划，已随 PR #178 落地）移到 [2026-11/resume-editor-refactor.md](./2026-11/resume-editor-refactor.md)。

## 2026-10-30 第四次归档

- 删除 `docs/PLAN.md`：项目计划已停用，历史在 git 里。重构前的代码在 tag `pre-refactor`。
- `docs/AGENT-ITERATIONS.md`（2026-10-26 后停更）移到 [2026-10/AGENT-ITERATIONS.md](./2026-10/AGENT-ITERATIONS.md)。

## 2026-10-21 第三次归档

蒸馏后的完整演进见 [发展历史](./development-history.md)（含 2026-10-21 写下的 Skill-first Career OS 与招聘官网投递助手方向，状态为 PROPOSAL）。

本轮把仍散落在 `docs/` 下的过时施工契约与评审移入 [2026-10/](./2026-10/)，每篇顶部注明「已归档（2026-10-21）」：

| 原路径 | 归档位置 |
| --- | --- |
| `docs/review/apple-bar/**` | [2026-10/review/apple-bar/](./2026-10/review/apple-bar/00-SYNTHESIS.md) |
| `docs/plans/jobsource-contract-v1.md` | [2026-10/plans/](./2026-10/plans/jobsource-contract-v1.md) |
| `docs/internal/proactive-contract.md` | [2026-10/internal/](./2026-10/internal/proactive-contract.md) |
| `docs/implementation/migration-roadmap.md` | [2026-10/implementation/](./2026-10/implementation/migration-roadmap.md) |

`docs/product/owner-career-journey.md` 与 `docs/product/video-parity-audit.md` 于 2026-10-23 随其余 `docs/product/` 一起移到 [pre-2026-11/product/](./pre-2026-11/product/)。

## 2026-10 文档重构

2026-10 起，`docs/` 收敛为 10 篇设计文档（README + 01–09）。此前所有设计、架构、ADR、Eval 说明和报告都原样移入 `pre-2026-10/`（保留 git 历史），并在每篇文件顶部注明取代它的新文档。机器读取的 schema 移到 `docs/evidence/`。

仍保留在仓库根目录、未归档：`README*`、`QUICKSTART.md`、`DEVELOPMENT.md`、`AGENTS.md`、`SECURITY.md`、`RELEASE_CHECKLIST.md`、`KNOWN_ISSUES.md`、`RELEASE_NOTES.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md`。

### 主要映射

| 原路径 | 归档位置 | 当前文档 |
| --- | --- | --- |
| `docs/README.md` | `pre-2026-10/README-docs-index.md` | README.md |
| `docs/adr/README.md` | `pre-2026-10/adr/README.md` | 01-overall-design.md、08-module-agent-runtime.md（决策已并入） |
| `docs/agents/branch-and-test-baseline.md` | `pre-2026-10/agents/branch-and-test-baseline.md` | AGENTS.md |
| `docs/agents/branch-consolidation-20261005.md` | `pre-2026-10/agents/branch-consolidation-20261005.md` | AGENTS.md |
| `docs/agents/domain.md` | `pre-2026-10/agents/domain.md` | AGENTS.md |
| `docs/agents/issue-tracker.md` | `pre-2026-10/agents/issue-tracker.md` | AGENTS.md |
| `docs/agents/triage-labels.md` | `pre-2026-10/agents/triage-labels.md` | AGENTS.md |
| `docs/architecture/2026-09-14-operation-inventory.json` | `pre-2026-10/architecture/2026-09-14-operation-inventory.json` | 08-module-agent-runtime.md |
| `docs/architecture/2026-09-14-operation-inventory.md` | `pre-2026-10/architecture/2026-09-14-operation-inventory.md` | 08-module-agent-runtime.md |
| `docs/architecture/2026-09-14-simplification-execution.md` | `pre-2026-10/architecture/2026-09-14-simplification-execution.md` | 08-module-agent-runtime.md |
| `docs/architecture/2026-09-22-tool-surface-v2.md` | `pre-2026-10/architecture/2026-09-22-tool-surface-v2.md` | 08-module-agent-runtime.md |
| `docs/architecture/agent-bridge-protocol.md` | `pre-2026-10/architecture/agent-bridge-protocol.md` | 08-module-agent-runtime.md |
| `docs/architecture/agent-control-plane.md` | `pre-2026-10/architecture/agent-control-plane.md` | 08-module-agent-runtime.md |
| `docs/architecture/agent-system.md` | `pre-2026-10/architecture/agent-system.md` | 08-module-agent-runtime.md |
| `docs/architecture/agent-tool-contract.md` | `pre-2026-10/architecture/agent-tool-contract.md` | 08-module-agent-runtime.md |
| `docs/architecture/browser-extension.md` | `pre-2026-10/architecture/browser-extension.md` | 04-module-job-workspace.md |
| `docs/architecture/embedded-agent-proposal-integration-draft.md` | `pre-2026-10/architecture/embedded-agent-proposal-integration-draft.md` | 08-module-agent-runtime.md |
| `docs/architecture/harness-integrations.md` | `pre-2026-10/architecture/harness-integrations.md` | 08-module-agent-runtime.md |
| `docs/architecture/operation-security.md` | `pre-2026-10/architecture/operation-security.md` | 08-module-agent-runtime.md |
| `docs/architecture/proposal-v2-implementation-contract.md` | `pre-2026-10/architecture/proposal-v2-implementation-contract.md` | 08-module-agent-runtime.md |
| `docs/architecture/proposal-v2-migration-handoff.md` | `pre-2026-10/architecture/proposal-v2-migration-handoff.md` | 08-module-agent-runtime.md |
| `docs/architecture/resume-design.md` | `pre-2026-10/architecture/resume-design.md` | 05-module-resume.md |
| `docs/architecture/run-lifecycle.md` | `pre-2026-10/architecture/run-lifecycle.md` | 08-module-agent-runtime.md |
| `docs/architecture/site-rule-pack-v1.md` | `pre-2026-10/architecture/site-rule-pack-v1.md` | 04-module-job-workspace.md |
| `docs/architecture/workbench-interaction.md` | `pre-2026-10/architecture/workbench-interaction.md` | 02-interaction-design.md |
| `docs/design/2026-09-22-guided-career-coach-skill-ecosystem.md` | `pre-2026-10/design/2026-09-22-guided-career-coach-skill-ecosystem.md` | 02-interaction-design.md、08-module-agent-runtime.md |
| `docs/design/adaptive-ui/CURRENT_LAYOUT_DEBT.md` | `pre-2026-10/design/adaptive-ui/CURRENT_LAYOUT_DEBT.md` | 02-interaction-design.md（§9） |
| `docs/design/adaptive-ui/RESPONSIVE_MATRIX.md` | `pre-2026-10/design/adaptive-ui/RESPONSIVE_MATRIX.md` | 02-interaction-design.md（§9） |
| `docs/design/adaptive-ui/SCROLL_OWNERSHIP.md` | `pre-2026-10/design/adaptive-ui/SCROLL_OWNERSHIP.md` | 02-interaction-design.md（§9） |
| `docs/design/adaptive-ui/SURFACE_INVENTORY.md` | `pre-2026-10/design/adaptive-ui/SURFACE_INVENTORY.md` | 02-interaction-design.md（§9） |
| `docs/design/adaptive-ui/TARGET_LAYOUT_SYSTEM.md` | `pre-2026-10/design/adaptive-ui/TARGET_LAYOUT_SYSTEM.md` | 02-interaction-design.md（§9） |
| `docs/evals/BASELINE.md` | `pre-2026-10/evals/BASELINE.md` | 09-quality-and-release.md |
| `docs/evals/CASE_AUTHORING.md` | `pre-2026-10/evals/CASE_AUTHORING.md` | 09-quality-and-release.md |
| `docs/evals/E2E-EVAL-REPORT.md` | `pre-2026-10/evals/E2E-EVAL-REPORT.md` | 09-quality-and-release.md |
| `docs/evals/EVAL_ARCHITECTURE_AUDIT.md` | `pre-2026-10/evals/EVAL_ARCHITECTURE_AUDIT.md` | 09-quality-and-release.md |
| `docs/evals/FINDINGS.md` | `pre-2026-10/evals/FINDINGS.md` | 09-quality-and-release.md |
| `docs/evals/GRADING.md` | `pre-2026-10/evals/GRADING.md` | 09-quality-and-release.md |
| `docs/evals/LIVE_EVAL.md` | `pre-2026-10/evals/LIVE_EVAL.md` | 09-quality-and-release.md |
| `docs/evals/OWNER_DOGFOOD_GOALS.md` | `pre-2026-10/evals/OWNER_DOGFOOD_GOALS.md` | 09-quality-and-release.md |
| `docs/evals/PRIVATE_REAL_USER_EVAL.md` | `pre-2026-10/evals/PRIVATE_REAL_USER_EVAL.md` | 09-quality-and-release.md |
| `docs/evals/README.md` | `pre-2026-10/evals/README.md` | 09-quality-and-release.md |
| `docs/evals/REAL-AGENT-E2E.md` | `pre-2026-10/evals/REAL-AGENT-E2E.md` | 09-quality-and-release.md |
| `docs/evals/RUNTIME_COMPARISON.md` | `pre-2026-10/evals/RUNTIME_COMPARISON.md` | 09-quality-and-release.md |
| `docs/evals/offeru-core-v1.md` | `pre-2026-10/evals/offeru-core-v1.md` | 09-quality-and-release.md |
| `docs/evals/offeru-evolve-bench-v1.md` | `pre-2026-10/evals/offeru-evolve-bench-v1.md` | 09-quality-and-release.md |
| `docs/history/development-history.md` | `pre-2026-10/history/development-history.md` | README.md |
| `docs/product/agentic-interaction-policy.md` | `pre-2026-10/product/agentic-interaction-policy.md` | 02-interaction-design.md |
| `docs/product/career-memory-contract.md` | `pre-2026-10/product/career-memory-contract.md` | 03-module-profile.md |
| `docs/product/career-operations-loop.md` | `pre-2026-10/product/career-operations-loop.md` | 04、06、07 |
| `docs/product/current-product.md` | `pre-2026-10/product/current-product.md` | 01-overall-design.md |
| `docs/product/entry-onboarding-and-dogfood.md` | `pre-2026-10/product/entry-onboarding-and-dogfood.md` | 01-overall-design.md、08-module-agent-runtime.md、09-quality-and-release.md |
| `docs/product/offeru-career-os-blueprint.html` | `pre-2026-10/product/offeru-career-os-blueprint.html` | 01-overall-design.md |
| `docs/product/owner-career-journey.md` | `pre-2026-10/product/owner-career-journey.md` | 01–07 各模块 |
| `docs/product/proactive-career-director.md` | `pre-2026-10/product/proactive-career-director.md` | 08-module-agent-runtime.md（§8）、03、07 |
| `docs/product/resume-canvas-design.md` | `pre-2026-10/product/resume-canvas-design.md` | 05-module-resume.md |
| `docs/product/skill-first-job-workspace-story.md` | `pre-2026-10/product/skill-first-job-workspace-story.md` | 01-overall-design.md |
| `ARCHITECTURE.md` | `pre-2026-10/root/ARCHITECTURE.md` | 01-overall-design.md、08-module-agent-runtime.md |
| `CONTEXT.md` | `pre-2026-10/root/CONTEXT.md` | 01-overall-design.md（§10 术语） |
| `GOAL.md` | `pre-2026-10/root/GOAL.md` | 01-overall-design.md、09-quality-and-release.md |
| `HANDOFF.md` | `pre-2026-10/root/HANDOFF.md` | RELEASE_CHECKLIST.md、KNOWN_ISSUES.md（实时状态） |
| `INTERNAL_BETA.md` | `pre-2026-10/root/INTERNAL_BETA.md` | 09-quality-and-release.md |
| `QUALITY_SCORE.md` | `pre-2026-10/root/QUALITY_SCORE.md` | 09-quality-and-release.md |
| `RELIABILITY.md` | `pre-2026-10/root/RELIABILITY.md` | 09-quality-and-release.md |
| `STATUS.md` | `pre-2026-10/root/STATUS.md` | RELEASE_CHECKLIST.md、KNOWN_ISSUES.md（实时状态） |

另有 112 个 Eval 报告及附件，原路径 `docs/evals/reports/**`，归档到 `pre-2026-10/evals/reports/**`，作为对应 commit 当时的历史证据。

`docs/evals/report-schema.json` → `docs/evidence/report-schema.json`；`docs/evals/evolve-bench-schema.json` → `docs/evidence/evolve-bench-schema.json`。

## 更早的归档（2026-09 及以前）

### Historical Archives / 历史归档

Status: **HISTORICAL MATERIAL — NOT CURRENT AUTHORITY**

Read [发展历史](./development-history.md) for the distilled timeline. Current instructions start at [the documentation index](../README.md).

归档保留决策来由和当时的结果。旧文档内部的 “current”“PASS”“active branch”、端口、宿主优先级和临时施工指令都只属于其原始时间；不得覆盖当前事实源。

| Material | Scope |
| --- | --- |
| [August goal](./offeru-autonomous-2026-08/GOAL.md) and [status](./offeru-autonomous-2026-08/STATUS.md) | Runtime/plugin-era goal and dated evidence |
| [ADR ledger](./architecture/adr-history-pre-2026-09-23.md) and [old context](./architecture/context-pre-2026-09-23.md) | Terminology and decisions before the September reset |
| [Harness-era Agent](./architecture/agent-system-harness-era-2026-09.md) and [DSH integrations](./architecture/harness-integrations-dsh-era-2026-09.md) | Superseded product-shell strategies |
| [September release history](./STATUS-history-2026-09.md) and [pre-reset status](./STATUS-2026-09-23-pre-doc-reset.md) | Dated release evidence; not current test or capability totals |
| [Simplification plan](./architecture/2026-09-14-simplification-execution.md) and [operation inventory](./architecture/2026-09-14-operation-inventory.md) | Historical implementation directions and measurements |
| [September 27 status](./checkpoints/2026-09-27-STATUS.md) and [handoff](./checkpoints/2026-09-27-HANDOFF.md) | Proactive Career Director branch checkpoint |

On 2026-10-05 the latter four source documents were preserved, their relative Markdown links rebased and trailing whitespace normalized. Compatibility pointers remain at the two old architecture paths. Root STATUS/HANDOFF now describe the reviewed checkout and outstanding evidence instead of repeating the September branch snapshot. Original contents remain recoverable from Git; no dated result was rewritten to make it current.

2026-10-05 对四份过时检查点保留正文、修正相对链接并规范行尾空白；旧架构路径保留短入口。原始测试数字仍属于原日期，未据此提升当前发布状态。

2026-11-13：设计规范 v2 Minimal 被 v3 Glass（参考 Inspora · Bleep App）取代，原文归档在 [docs/design/archive/visual-system-v2.md](../design/archive/visual-system-v2.md)（与 v1 同目录）。

2026-12-01：设计规范 v3 Glass 被 **v4 Notebook Companion（手账陪伴风，参考《我要做计划》× OfferU 奶蛙）** 取代，原文归档在 [docs/design/archive/visual-system-v3.md](../design/archive/visual-system-v3.md)。
