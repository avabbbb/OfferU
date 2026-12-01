# OfferU Engineering Blog（产品与 Agent 工程笔记）

> 面向工程师、产品负责人与关注 Personal Agent 落地的读者。**宁缺毋滥**：只有积累到足以达到 Anthropic Engineering / OpenAI Engineering 水准的里程碑演进（含真实架构取舍、踩坑复盘与实测基准）时才新增一篇；日常 UI / 功能提交只需交付交互式 HTML 截图与 GIF / 视频，不强行凑博客。写作范式：**少谈宏大愿景，多讲具体取舍——为什么这么做、为什么刻意不那么做、哪里真翻过车，以及我们用什么证据验证了改进。**

| 日期 | 标题 | 核心议题 |
| --- | --- | --- |
| 2026-12-01 | [为什么我们放弃「全站磨砂玻璃」，把 OfferU 做成一本带奶蛙的求职手账（v4 Notebook Companion + 浏览器插件性能治理）](./2026-12-01-notebook-companion-v4-and-extension-perf.md) · [HTML 交互式可视化展示](./2026-12-01-notebook-companion-v4-showcase.html) | 从 v3 Glass 转向《我要做计划》× OfferU 奶蛙手账陪伴风（24px 方格纸 / 1.5px 墨线 / 奶油黄高光 / 活页环 / 7 天周历）、`design:audit` 零新增违规、修复插件误拒 TS 伴侣健康检查与全站 `MutationObserver` 风暴、以及 HTML 交互式录屏验收制度化 |
| 2026-12-01 | [从实测 Hark Pro 到本地微秒级热缓存与下一代 BYOA：我们如何把 Personal Agent 做到既冷静又快](./2026-12-01-hark-architecture-1000x-hot-cache-byoa.md) | 实机拆解 Hark Pro 3 组真实任务（无锁插话与工具批间抢占省 78.7% 时延、弯曲引用溯源、冷静单行工作态与可审计撤销、对话一键固定实时面板）；真实 Profiling 揪出 `PRAGMA data_version` 瓶颈并落地纯 TS L1 热缓存与倒排索引（Context Pack `10,214×`、热检索 `656.1×`、百级 `overview` `630.1×`、同进程 0ms / 跨进程 ≤5ms 一致性）；BYOA 协议升级（`offeru context/batch`、7 宿主 30s 熔断自愈、严格 `active` Specialties 双向同步） |
| 2026-12-01 | [单画布 100 Agent 并发、22x 堆内存削减与 420x 热缓存 CI：OfferU 运行时性能与质量工程复盘](./2026-12-01-high-concurrency-prompt-cache-fast-ci.md) | 100 并发画布 DRR+Vegas/AIMD 调度、三层 Prompt Cache 与零分配倒排记忆召回、PiiSessionVault 修复跨轮 KV 击穿、Playwright 100-Trace 实机录屏、500 画像商业清洗数据集与 SHA-256 增量 CI |
| 2026-12-01 | [为什么「100 倍加速」不能靠吹牛：OfferU 的 3 断点前缀 Prompt Cache、纯 TS 百级并发引擎与 Hark Pro++ 完整闭环](./2026-12-01-prompt-cache-100-agent-concurrency-hark-pro-plus.md) | 区分本地延迟与上游 KV-Cache 物理边界、静态前置 + 3 断点滚动 Prompt Cache（`0%→100%` 前缀稳定、`92.94%` 多轮可缓存）、纯 TS 百级并发引擎（`RingDeque`/`Singleflight`/`StoreEpochCache`/`AdaptivePriorityBulkhead`）、只读并发写屏障、Hark Pro++ 10/10 齐平与 `Schedules` |
| 2026-11-30 | [插件跟上网页版：为什么复制 Token 而不是共享 Token](./2026-11-30-extension-squarer-corners.md) | 插件弹窗 / 填表浮层 / 邮件浮层跟全站改方加深；Shadow DOM 里同名同值的局部 Token、按高度定形状的规则 |
| 2026-11-30 | [OfferU = Hark for Career：为什么我们喊停「再造 Agent Runtime」，用 Less is More 消融验证 7 大求职工作流、Specialties 与零向量库 Vault](./2026-11-30-hark-for-career-less-is-more.md) | Hark for Career 产品边界校准、7 大求职复合工具零平行复用、Hark Specialties 极简实现、80 条记忆与 Obsidian Vault 消融实证（为何拒绝提前上向量库） |
| 2026-11-30 | [为什么我们不再让 Agent 靠提示词碰运气：可执行工作流技能、混合上下文治理与 Hark+ 体验取舍](./2026-11-30-building-an-honest-career-agent.md) | 三层 Tool/Skill/Workflow 分层、本地优先 vs 云端常驻取舍、混合上下文压缩与 Top-K 记忆召回、跨模型与独立视觉 Outer RSI |
