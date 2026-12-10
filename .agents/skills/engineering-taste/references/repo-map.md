# 仓库对照：OfferU / Iris

两个仓库都用 SOD 版 AGENTS.md（开发 → 验收 → Dreaming → 发布）。下表只列在哪里找，规则原文以各自 AGENTS.md 为准。

| 要找 | OfferU | Iris |
| --- | --- | --- |
| 硬规则入口 | `AGENTS.md`；提交与合并细则在 `docs/DEVELOPMENT.md`「提交与合并」 | `AGENTS.md`；细则在 `docs/dev/project-rules.md` |
| 跨会话记忆 | `memory/MEMORY.md` → `memory/STATE.md`；并行 Agent 只追加 `memory/journal/` | `docs/MEMORY.md` |
| 提交前验证 | `cd backend-ts && npm test && npm run typecheck`；动到 core / 路由再跑前端 `build:web` 和 `worker:dry-run` | `npx tsc --noEmit`、相关 vitest、`guard:*` 与 `docs:check` |
| 文档 / Skill 一致性 | `backend-ts/test/docs-consistency.test.ts`（Skill 副本一致、命令 / 工具名真实）、`architecture-boundaries.test.ts`（Skill 不引用已删代码） | `docs:check` |
| 写操作的确认机制 | 直接生效 + change 可撤销；删除记录、覆盖主简历、对外发送 / 提交网申要用户点头（确认卡；`mail(action=send)` 只返回 `needs_confirmation`）；`statusMoveError` 管状态回退 | `spend` / `delete` 硬闸，Agent 自填批准无效 |
| 内置 Agent 技能 | `packages/core/src/agent/skills.ts`（`AGENT_SKILLS`，清单被 `backend-ts/test/agent.test.ts` 钉住） | `agent/skill-registry.js` 与 `.agents/skills/` |
| 提交信息 | `类型(范围): 中文摘要`，`CHANGELOG.md`「未发布（main）」加一行 | Conventional Commits，`CHANGELOG.md` `Unreleased` 加一行，同提交更新 `docs/PROJECT.md` |

在新仓库里用本 Skill：复制整个 `engineering-taste/` 目录，只改这一页。
