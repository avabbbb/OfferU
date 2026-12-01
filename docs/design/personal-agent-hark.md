# OfferU Personal Agent 设计与验收清单（Hark+ Agent Experience）

> 2026-12-01 更新（V4.4 Hark Pro 全量架构吸收 + 微秒级 L1 热缓存 + 下一代 BYOA）。在严格遵守 OfferU 本地优先、五种记录模型（`profile / memory / job / event / doc`）、无服务端用户存储、保留 **v3 Glass** 视觉体系与专业编辑器密度的前提下，基于 Firefox BiDi 对已登录态 Hark Pro（`app.hark.com/chat`）的 3 组真实求职任务实测，完整吸收 Hark 的无锁运行中插话、工具批间抢占、幂等去重、弯曲箭头引用溯源、冷静单行工作态与对话一键固定到首页实时面板，同时明确拒绝 Hark 的黑盒不透明与无结构化数据库短板。

## 1. 对标映射（Hark Pro 10/10 齐平 + OfferU Career++ 超越）

| Hark 核心体验 | OfferU 落地模块 | 代码位置 |
| --- | --- | --- |
| **Calm 3-Zone Agent-First Home** | 首页收敛为三区：**Zone 1 自动化成果**（邮箱归档与一键撤销）→ **Zone 2 现在最值得做的事**（去重后最多 3 张行动卡，严格 1 个墨黑主 CTA）→ **Zone 3 长期关注的数据面板**；顶部提供个性化问候、目标胶囊与单行常驻 Personal Agent 输入框；低频工作区（投递看板 / 全部待办 / 目标与学习计划 / 最近改动）收进页脚渐进式披露抽屉；新用户空态自动把「建立第一份职业档案」提到最前 | [page.tsx](../../frontend/src/app/page.tsx)、[HomeActionDeck.tsx](../../frontend/src/components/workbench/HomeActionDeck.tsx)、[PerceptibleInboxCard.tsx](../../frontend/src/components/workbench/PerceptibleInboxCard.tsx) |
| **Action Buttons + 视觉 Handoff + 冷静工作态** | 点击行动按钮后就地切换为统一 `ActionHandoffCard`（`running / awaiting_approval / completed / error`），展示中文步骤时间线、耗时、结果依据与一键安全撤销；对话内流式步骤默认折叠为 Hark 式冷静单行 `工作中 · …`（报错卡常显），点一下即可展开完整可审计来源与撤销，兼得「默认平静」与「拒绝黑盒」 | [ActionHandoffCard.tsx](../../frontend/src/components/workbench/ActionHandoffCard.tsx)、[EmbeddedAgentStreamView.tsx](../../frontend/src/components/workbench/EmbeddedAgentStreamView.tsx)、[proactive.ts](../../packages/core/src/agent/proactive.ts) |
| **Mid-Turn Steering + 幂等 + 引用溯源** | **V4.4 新增**：实测复刻并增强 Hark 无锁运行中插话——`steer_if_busy: true` 与发送前预缓冲、`runAgentLoop` 工具批间抢占（提前短路剩余未执行工具，实测省 78.7% 时延）、客户端 `idempotency_key` 并发单飞 + 边界 LRU 去重，以及消息持久化的 `steered` 与 `reply_to_preview` 弯曲箭头（`CornerDownRight`）引用溯源 | [host.ts](../../packages/core/src/agent/host.ts)、[loop.ts](../../packages/core/src/agent/loop.ts)、[AgentPanel.tsx](../../frontend/src/components/workbench/AgentPanel.tsx) |
| **Generative Panels 2.0 + 对话一键固定** | 声明式数据面板（0 任意 JS 执行）支持内联追问改造、宽幅/紧凑切换、置顶/排序持久化与历史一键恢复；**V4.4 新增** `AgentOutputPanels` 对话产出卡一键「固定到首页数据面板」，直接绑定本地 `CoreStore` 实时数据 | [panels.ts](../../packages/core/src/agent/panels.ts)、[DynamicPanelsSection.tsx](../../frontend/src/components/workbench/DynamicPanelsSection.tsx)、[AgentOutputPanels.tsx](../../frontend/src/components/workbench/AgentOutputPanels.tsx) |
| **Top-Level Continuous Chat + Projects** | 将「对话」（`/chat`）升至一级导航（`今天 / 对话 / 岗位 / 简历 / 面试 / 设置`），提供全屏持续对话工作区；顶部单行岗位项目切换栏支持在「全局助手」与任意在跟岗位之间无缝切换（按 `conv_job_<id>_<hex>` 隔离并自动注入岗位上下文，零表迁移） | [chat/page.tsx](../../frontend/src/app/chat/page.tsx)、[navModel.ts](../../frontend/src/components/layout/navModel.ts)、[AgentPanel.tsx](../../frontend/src/components/workbench/AgentPanel.tsx) |
| **Human-Friendly Connections（无术语连接总览）** | 设置页首屏改为单列清晰列表式「数据连接」总览（邮箱 / 浏览器插件 / 简历与档案 / AI 模型服务 / 外部工具与同步），去除主视图中的 `Career OS / IMAP / IndexedDB / Token / web_search / EXE` 等开发者黑话；高级密钥配置默认折叠 | [ConnectionsOverview.tsx](../../frontend/src/components/settings/ConnectionsOverview.tsx)、[SearchSettingsCard.tsx](../../frontend/src/components/settings/SearchSettingsCard.tsx) |
| **Hark Specialties（个人求职专长）** | 复用 `doc kind=skill` 与 `rsi.ts`（不新建 Skill Runtime）：支持自然语言一句话创建/修改个人求职专长（设置页「我的求职专长」+ 内置 Agent `career_specialty` 工具），所有新版本落为草案并保留上一版本正文，经 A/B 评测与用户本人确认后生效，支持一键回滚与标准 `SKILL.md` 导出 | [rsi.ts](../../packages/core/src/agent/rsi.ts)、[SkillHubPanel.tsx](../../frontend/src/components/settings/SkillHubPanel.tsx)、`POST /api/agent/rsi/specialties` |
| **Hark Schedules（自然语言周期定时任务）** | **V4.3 新增**：复用 `doc(kind="note", schedule_spec)`（零表迁移、自带 `changes` 一键撤销）：支持一句话创建每日求职简报、工作日零 Token 岗位聚焦、笔面试倒计时或每周漏斗复盘；提供内置 Agent `career_schedule` 工具、5 条 `/api/agent/schedules*` 路由与设置页 `SchedulesPanel`（3 个快捷预设 + 开关/立即运行/删除）；严守永不自动外发邮件/网申底线 | [schedules.ts](../../packages/core/src/agent/schedules.ts)、[SchedulesPanel.tsx](../../frontend/src/components/settings/SchedulesPanel.tsx)、[career-os.ts](../../backend-ts/src/routes/career-os.ts) |
| **Obsidian-Style Career Vault** | 5 类记录单一事实源无损投影为 Obsidian Markdown 文件树；内置 Agent 通过只读 `career_vault(list/search/read)` 使用普通关键词搜索与按需读文件（含 `[[wikilink]]` 跨对象双链引用），零向量库，并经 `StoreEpochCache` 缓存加速 | [career-vault.ts](../../packages/core/src/career-vault.ts)、[tools/index.ts](../../packages/core/src/tools/index.ts) |
| **Memory Layer & Output Panels** | Agent 顶栏 `/memory` 记忆抽屉与结构化产出面板（岗位卡 / 日程卡 / 文档卡 / 确认条 / 一键撤销），实时中文步骤翻译 | [AgentMemoryDialog.tsx](../../frontend/src/components/workbench/AgentMemoryDialog.tsx)、[AgentOutputPanels.tsx](../../frontend/src/components/workbench/AgentOutputPanels.tsx) |
| **Career++ 超越引擎（L1 热缓存 + 100 并发 + BYOA）** | 静态前缀前置 + 3 断点 Anthropic `cache_control` + OpenAI `prompt_cache_key`；纯 TS 零依赖 L1 `HotCachedCoreStore` + `FastSearchIndex` + `RingDeque` / `Singleflight` / `StoreEpochCache` / `AdaptivePriorityBulkhead`（实测 BYOA Context Pack 稳态 `10,214×`、同查询集热检索 `656.1×`、百级 `overview` `630.1×`、同进程 0ms / 跨进程 ≤5ms 新鲜度、100 Agent 同时完成 `213.2ms`）；下一代 BYOA（`offeru context/batch`、7 宿主 30s 熔断自愈、`ByoaSyncCard` Specialties 双向同步） | [hot-store.ts](../../packages/core/src/hot-store.ts)、[byoa.ts](../../packages/core/src/byoa.ts)、[concurrency.ts](../../packages/core/src/concurrency.ts)、[ByoaSyncCard.tsx](../../frontend/src/components/workbench/ByoaSyncCard.tsx) |

## 2. 实机 Before-vs-After UX 评测与 Outer RSI 验收（2026-11-30）

基于全自动 5 档视口（`390 / 768 / 1024 / 1440 / 1920px`）+ T1–T5 端到端交互评测与独立只读上下文 `Independent Visual & UX Critic` 两轮逐图盲审：

| 维度 | BEFORE（`2f8d7a3c`） | AFTER R1（首轮） | AFTER R2（Outer RSI 修复后） |
| --- | --- | --- | --- |
| 首屏信息密度与主 CTA | 9 个堆叠块，首屏 0 个墨黑主按钮，需滚动找操作 | 收敛至 3 区，首屏 1 个墨黑主 CTA | **1.28 屏**（1151px @1440）、**严格 1 个墨黑主 CTA**、空态首反馈 **277ms** |
| 全 5 档响应式布局 | 390px 移动端错位 | 768px 3 列过挤、1024px 底栏折行 | **5/5 视口 0px 横向溢出**，768/1024px 自适应单列，1440/1920px 均衡三列 |
| Generative Panels 2.0 实测 | 仅静态预览，无追问/布局/回滚 | `limit: 3` 仅改文本未切片（P0 被拦） | 真实切片 **5 → 3 条**（按最大差距排序）+ 宽幅 + 紫色回复 + **一键恢复回 5 条** |
| 主视图零开发者术语 | 首页可见 `Career OS / Token / IMAP` | 设置与动作仍残留 `IndexedDB / web_search` | 首页与「数据连接」主视图 **0** 开发者黑话 |
| 独立视觉与 UX 评审总分 | **44 / 100** | **67 / 100**（`CONDITIONAL FAIL`，拦出 5 P0 + 5 P1） | **87 / 100（`PASS`，0 P0 阻塞，0 回归）** |

## 3. 验收清单

1. **首页冷静清晰**：1440px 首页三区结构完整，首屏唯一墨黑主按钮，新用户空态自动优先展示「建立第一份职业档案」，低频看板/待办/目标/改动折叠在页脚抽屉。
2. **行动优先与可逆 Handoff**：点击「全部确认」就地出现 `ActionHandoffCard`，展示执行步骤与耗时；点「撤销」回滚所有改动、步骤置灰划线并显示已撤销状态。
3. **动态面板 2.0 真实重绘与回滚**：在能力差距面板输入「只看前 3 项并加宽」，图表条数真实从 5 条减至 3 条且面板切为宽幅，点「历史」可一键恢复至 5 条紧凑版。
4. **一级 `/chat` 与岗位项目隔离**：从侧栏或移动端底栏进入「对话」，单行切换「全局助手」或具体岗位项目，会话上下文与历史自动按岗位隔离。
5. **跨形态与合规边界**：所有面板规则与路由位于 `packages/core` 与 `backend-ts/src/routes/career-os.ts`，无任意脚本执行，网页版（IndexedDB）与本机伴侣（SQLite）行为一致，Worker 保持严格无状态。
