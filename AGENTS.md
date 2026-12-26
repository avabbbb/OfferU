# AGENTS.md — SOD Development Principles

遵循 [SOUL.md](./SOUL.md) 中的人机协作原则。以下是 OfferU 开发过程中应遵循的标准流程。

优先复用现有工具、文档和仓库结构，不要为了执行流程而创建新的复杂系统。重要开发阶段执行完整闭环，小型修复可简化流程。

本文件只做导航和硬规则；细节放在下面的文档里，靠定期 Doc Gardening（见 §4）保持准确，而不是往这里继续加全局指令。

## 导航

| 要知道什么 | 读哪里 |
| --- | --- |
| 产品：给谁用、做什么不做什么 | [docs/PRD.md](./docs/PRD.md) |
| 代码在哪、三种运行形态、能力矩阵 | [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) |
| 数据模型、工具语义、撤销 | [docs/DESIGN.md](./docs/DESIGN.md) |
| 装依赖、命令、测试、提交与合并、报告与博客门槛 | [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md) |
| 新 UI 的视觉与交互 | [docs/design/visual-system.md](./docs/design/visual-system.md) · [components.md](./docs/design/components.md) · [references.md](./docs/design/references.md) |
| 项目认知入口（跨会话记忆，相当于 SOD 的 `docs/MEMORY.md`） | [memory/MEMORY.md](./memory/MEMORY.md) → [STATE.md](./memory/STATE.md) |
| 评测与证据 | [docs/eval/v3-goal-matrix.md](./docs/eval/v3-goal-matrix.md) |
| 精选报告与工程博客 | [docs/blog/README.md](./docs/blog/README.md) |
| 可复用素材索引 | [docs/assets/INDEX.md](./docs/assets/INDEX.md) |
| 真实使用卡点与用户偏好 | [docs/DOGFOOD.md](./docs/DOGFOOD.md) |
| 被替代的旧文档（只作考古，不覆盖现行文档） | [docs/archive/README.md](./docs/archive/README.md) |

## 1. 开发与讨论

开始重要任务前，理解当前项目状态、用户真实需求、已有代码、历史设计与评测结果（先读 `memory/MEMORY.md` 与 `memory/STATE.md`）。

对于影响产品体验或技术架构的重要问题，主动搜索最新的一手可信资料，比较成熟方案，说明为什么采用当前设计，以及为什么不采用其他设计。

重大方向与用户讨论后再执行，已授权的常规开发与测试自主推进。

**产品定位**：OfferU 是 **Hark for Career**（Hark 的自然主动体验 × Obsidian 式个人求职知识资产 × 专业求职方法论），用户是国内校招生和实习生。现有 Pi-style Runtime 只是轻量底座：**不做通用 Coding Agent，不重复建设通用 Agent Harness / 多 Agent 编排 / 向量数据库 / 分布式调度**。

**架构硬规则**（细节见 ARCHITECTURE §5）：

- 规则只在 `packages/core`；HTTP 只在 `backend-ts`，`src/app.ts` 的 `createApp(deps)` 是唯一 Hono 应用，路径和 JSON 形状保持稳定。依赖边界、无环、Worker 不绑存储、5 种 type、无 Python 由 `backend-ts/test/architecture-boundaries.test.ts` 执行，不用再背。
- 同一个 app 三种运行形态：网页版（IndexedDB）、Cloudflare Worker（只发静态文件和转发模型请求，不存用户数据）、桌面伴侣（Node + SQLite，唯一有本机能力的地方）。本机专属能力只放 `backend-ts/src/routes/companion/`，别处回 501，不假装成功。
- 加工具 / 路由：core 写规则 → 工具表登记 → 每个工具 / 路由一条契约用例 + 一条走 HTTP 的测试。前端只通过 `frontend/src/lib/core.ts` 调工具。
- **权限原则（单一策略真相表 `APPROVAL_POLICY_TABLE` 驱动 `approval.ts` / `prompt.ts` / 本段）**：写操作直接生效，记一条 change，可以撤销，不到处加确认卡。#238 的三档权限保留为可选的高级控制：`edit`（默认）下**删除记录、覆盖主简历**弹确认卡，**对外发送 / 提交网申**永远由用户本人确认；`full` 下覆盖主简历直接生效可撤销，只有**删除记录**仍弹确认卡；**投递状态**（含未通过 / 不投了）不弹确认卡：非终态向前直接生效，改成终态 `offer / rejected / closed` 只挂待确认项由用户点头，回退与终态解冻只有用户能做（`statusMoveError`）；**助手 `undo`** 直接执行并留可撤销回执，无需二次确认卡，但仍只能撤销自己的改动；`approval_mode: "ask"` 时任何非只读工具都要确认卡。不单独做批量删除工具：同一轮的多条 delete 已合并进一张确认卡。细节见 ARCHITECTURE §5.2。
  - **新个人事实先待确认**：Agent 从对话推断出的经历写成 `confirmed=false` 的候选记忆，不阻塞任务、集中给用户确认；未确认的不进简历、打招呼语、网申回答和面试回答的证据。用户确认过的不重复问。
  - **事实门控分三层**：代码只做确定性边界（`research/fact-guard.ts`：数字须同单位出现在证据里；主导 / 独立 / 精通等须在同一条、未被否定、讲同一件事的证据里出现），语义与项目归属交给模型，缺证据的新经历交给用户。不靠堆正则和关键词黑名单求绝对正确；新反例先写进 `backend-ts/test/fact-guard.test.ts` 再修。
- **修 bug 先写反例**：先把它写成 fast-check 属性或回归测试（不变式集中在 `backend-ts/test/invariants.property.test.ts`，Agent Run 在 `agent-run-model.test.ts`），再修。反复出现的失败模式写成测试或 lint，不往本文件和 Skill 里加散文规则。
- 测试环境，没有真实用户：旧代码和旧数据可以直接删，不写迁移和兼容层；不写防御性代码和只为覆盖率的测试。

**产品边界**：

- 邮箱发送与网申提交永远由用户点头，凭据留在本机。
- 公开版默认不启用登录态站点。本机个人版中的 BOSS 直聘、智联招聘、前程无忧 51job、猎聘默认关闭，需用户同意新版风险条款并按站开启：只读、按站限频、单账号串行、不自动打招呼/投递、不破验证/不绕反爬，遇验证即停；小红书仍只保留插件「存为岗位」手动兜底。
- 官网网申填写助手可以做（飞书招聘、Moka、北森等公开官网）：逐字段预览、填入、回读、撤销；提交按钮永远由用户点，不填密码 / 证件号 / 文件上传。
- 自动化测试只用公开的官方招聘页；测试和开发不要指向真实数据（伴侣用 `OFFERU_DATA_DIR` / `OFFERU_DB_PATH` 指到临时目录）。

**提交前必跑**（命令全集见 DEVELOPMENT）：后端 `cd backend-ts && npm test && npm run typecheck`；动到 `app.ts` / `routes/` / core 时再跑 `cd frontend && npm run build:web` 和 `cd backend-ts && npm run worker:dry-run`。

## 2. UI / UX 设计与验收

必须考虑弹性布局，适配产品实际支持的不同设备、屏幕尺寸、窗口大小、缩放比例以及不同长度的内容。

追求视觉对齐，而不是单纯的代码对齐。即使组件的宽高、边距和 CSS 数值一致，也不意味着视觉上真正对齐。需要考虑字体基线、图标视觉重心、留白、光学平衡、空间节奏和整体视觉层级。

实际启动产品，通过真实操作、截图和交互测试检查设计效果，不要仅凭阅读代码、构建成功或测试通过就认为 UI 已经完成。以最终渲染效果为验收标准。

参考 Apple Human Interface Guidelines：https://developer.apple.com/design/human-interface-guidelines/layout

OfferU 的具体约束：

- 视觉以 `docs/design/visual-system.md`（v4 Notebook Companion 手账陪伴风）为准；新 UI 只用 `frontend/src/styles/design-tokens.css` 的语义 Token，不自行写色值、字号、阴影、圆角或 z-index。
- 新 UI 只组合 `frontend/src/components/ui/`（基于 Radix）；缺组件先加进 `components/ui` 并写进 components.md。禁止裸 `<select>`、手写菜单 / 弹层 / 阴影。
- 做新界面前先读 `docs/design/DESIGN.md`，按 references.md 找 2–3 个参考写进 PR。对照 visual-system 检查窄窗口、中文长文本、侧栏、浮层、IME、键盘焦点与错误恢复。
- UI 提交前在 `frontend/` 跑 `npm run design:audit`、`npm run design:audit:test`、`npm run typecheck`、`npm test`、`npm run build`。`design:audit` 只拦新增违规，不要放宽规则来跳过问题。

## 3. 米哈游式阶段性改动报告

当完成重要功能、准备改变开发方向、结束重要开发阶段或需要用户验收时，输出一份可交互的 HTML 改动对比报告（不要用 `.md` 交付截图对比）。

主动联网阅读并参考以下米哈游报告的视觉语言、信息组织、叙事节奏和写作思路：https://mp.weixin.qq.com/s/fmDKTCJNHFEabMnNdlW8zA 。如果无法访问原文，应明确说明，不要假装已经阅读。OfferU 现有的版式样板是 `docs/blog/2026-12-01-notebook-companion-v4-showcase.html`（赛博蓝图长卷，细节见 DEVELOPMENT「阶段报告与工程博客」）。

报告应优先展示用户能够感知的实际变化，再逐步解释背后的实现原理，尽可能包含：

- 真实的 Before/After 截图。
- 完整的产品操作视频。
- 生动的交互动画与数据可视化。
- 本轮改动解决的问题。
- 实际测试结果、局限与未解决的问题。
- 下一步的可选方案及不同选择的后果。

纯后端或 Agent 架构优化，可以通过真实 Trace、Eval、架构图和数据动画展示，不强制制作没有意义的 UI 演示。小型修复不需要每次生成完整报告。

## 4. Dreaming：文档与素材整理

在完成重要开发阶段、准备结束会话或重大功能 Push 前，执行一次轻量 Dreaming。

基于当前代码、Git Diff、用户反馈和真实测试结果：

- 更新过时的 Agent、Design、Eval、Architecture 等文档。
- 合并重复内容，修正错误认知，归档被替代的设计（移到 `docs/archive/<年-月>/`，不删，在该目录 README 和 `docs/archive/README.md` 记一笔）。
- 保留重要决策、可复用经验与未解决的问题。
- 项目认知入口是 `memory/MEMORY.md`（≤ 2,000 Tokens，不新建 `docs/MEMORY.md`）。并行子 Agent 只往 `memory/journal/<YYYY-MM-DD>-<slug>.md` 追加；由单写者按 `.agents/skills/dreaming/SKILL.md` 运行 `node scripts/dream/dream.mjs` 合并，并用 `node scripts/dream/memory-check.mjs` 做路径验真、预算与防泄密检查。`memory/` 只存开发者工程记忆，不写用户简历、密钥、Token 或私人对话；Dreaming 想改 `AGENTS.md`、安全边界或核心架构时只写 `memory/proposals/` 等人批准。

同时整理本阶段生成的截图、视频、HTML 报告、测试结果等开发素材：

- 筛选具有长期价值的素材，保留能够展示产品核心能力、重要改动和用户体验的真实证据。
- 对重复截图、临时录屏、可重新生成且没有保留价值的产物进行适当清理、压缩或归档。多个报告应引用同一份素材，而不是重复复制。
- 重要原始视频、用户明确要求保留的素材以及仍被引用的测试证据不得擅自删除。高质量原始素材应保存在经过授权的持久存储中，以便未来制作宣传片时使用。
- 复用现有素材目录（`asset/`、`docs/blog/assets/`、`docs/design/assets/`），在 [docs/assets/INDEX.md](./docs/assets/INDEX.md) 记录素材对应的功能、版本、路径、用途和来源。
- 小型精选素材可以随代码提交。大型原始视频优先使用经过授权的 GitHub Release Assets 或其他持久存储，必要时使用 Git LFS。临时产物通过 .gitignore 排除。Git 中已提交的文件删除后仍在历史里，所以筛选要在 Push **之前**完成。
- `docs/` 默认被 `.gitignore` 忽略，新的现行文档要加进白名单。

Dreaming 不需要创建独立的后台服务、数据库、知识图谱或复杂调度系统。如果没有值得保留的新信息，就无需更新。

## 5. 重大功能 Push 与技术说明

每次用户要求将积累的重大功能 Push 到远程仓库时，应先完成真实验证与 Dreaming 整理。

复用本阶段生成的 HTML 报告、截图、视频、数据、测试结果和研究资料。参考前述米哈游报告的用户体验叙事，以及 Anthropic、OpenAI 官方技术博客的工程深度，撰写一份高质量的阶段性技术说明（`docs/blog/<YYYY-MM-DD>-<主题>.md`，在 `docs/blog/README.md` 与 `docs/README.md` 登记）。只有积累了扎实的取舍、踩坑与可复现数据的里程碑才写；常规提交只交 HTML 验收页。

解释为什么做这次改动、原来的问题、技术方案的取舍、实际实现、真实效果、评测数据和当前局限。尽可能使用真实产品视频、图片、交互动画和数据可视化，而不是堆砌抽象文字。

将最终技术说明、精选素材或其持久存储索引纳入本次交付，使后续 README、个人网站、技术博客和产品宣传片可以直接复用。

Push 前检查素材引用、敏感信息、测试结果、提交范围与仓库体积。不得将私人数据、访问凭证或未授权的企业内部资料发布到远程仓库。只 stage 明确的文件列表；本地未跟踪的实验目录（如 `internal/`、`backend/`）不要 `git add -f`。对外文案跑 `node scripts/release/audit_product_claims.mjs`。

PR 大小、风险分档、required checks 与谁来点头，见 DEVELOPMENT「提交与合并」。高风险改动（CI 工作流、打包与自动更新、凭据、脱敏、数据迁移、发布脚本）必须等 @avabbbb 点头。

商业化、市场定位和最终产品决策由用户负责。Agent 的职责是提供充分、可信、可验证且人类友好的上下文。

## 6. 最终原则

保证项目始终处于用户的掌控中。

让每一轮开发不仅交付代码，也留下可以理解的决策、可以验证的结果、可以复用的经验，以及能够展示产品价值的精选素材。

不要为了流程本身增加无谓的复杂度。

Less is More。
