# 从实测 Hark Pro 到本地微秒级热缓存与下一代 BYOA：我们如何把 Personal Agent 做到既冷静又快

> 2026-12-01 · OfferU Product & Engineering Notes  
> 本文复盘 OfferU V4.4 的三项核心工程与产品决策：**实机拆解 Hark Pro 后的架构取舍**、**靠真实 Profiling 揪出自家性能 Bug 并实现本地最高 10,214× 延迟压缩的 L1 热缓存与倒排索引**，以及**把 BYOA（Bring Your Own Agent）从冷启动命令行包装升级为一等 Career OS 协议**。

---

## 一、为什么我们没有对着截图猜 Hark，而是用实机跑了三组真实求职任务

研究竞品最容易犯的错，是只看官网宣传稿和静态截图，结果只学到一层毛玻璃皮毛。为了搞清楚 Hark Pro 的 Agent 到底为什么用起来「冷静、顺手、像真人助理」，我们在已登录态的 `app.hark.com/chat` 实机跑了三组带完整网络抓包与 DOM 状态观测的真实求职任务：

1. **实验 1（异步响应与状态展示）**：发送求职准备任务后，`POST /api/messages/send` 在 `402–1208ms` 内就返回了 `200 OK`（携带 `idempotencyKey` 与 `responseMessageId`）。界面上几乎瞬间先给一句轻快的确认话术，随后挂出一行极安静的 `工作中` 胶囊；后台 worker 跑完后再把多气泡卡片推送回来。
2. **实验 2（运行中插话纠偏）**：在第一个耗时任务发出 **4.4 秒后**，趁任务还在跑，输入框**没有被锁死**（`textareaDisabled: false`）。我们直接发了一句纠偏：「先只看字节和阿里两家，其他三家暂时不用」。Hark 没有弹冷冰冰的「当前忙碌，请稍后再试 / 409 Conflict」，而是无缝合并了纠偏指令，最终产出自动收敛为字节 + 阿里两家。
3. **实验 3（乱序交付与引用溯源）**：当后台任务在用户继续聊其他话题后才完成时，新气泡顶部带了一个清晰的弯曲引用箭头（`┌ 回复：……`），用户一眼就知道这条长卡片是在回答几分钟前的哪句话，不会和当前对话串台。

### 我们学什么，以及我们**刻意拒绝**了什么

站在产品负责人视角，实测比吹捧更有价值的地方在于——**亲眼看到了 Hark Pro 的真实短板**：

| 维度 | Hark Pro 实测表现 | OfferU V4.4 的决策 |
| --- | --- | --- |
| **运行中插话（Mid-Turn Steering）** | 输入框不锁死，4.4 秒内插话直接收敛产出 | **全量吸收并增强**：前端不锁死输入框，后端 `POST /api/agent/runtime/runs` 支持 `steer_if_busy: true` 与发送前预缓冲；**更进一步**，在 `runAgentLoop` 内部加入工具批间抢占（`hasPendingSteering`）——一旦用户在多工具批次中途插话，剩余未执行的工具直接短路跳过，实测 5 步批在第 1 步后纠偏节省 **78.7%** 时延并避免 **4/5** 浪费的工具调用 |
| **幂等与乱序引用溯源** | 客户端 `idempotencyKey` 防弱网重复提交；卡片顶部带弯曲引用箭头 | **全量吸收**：`AgentHost` 增设边界 LRU 幂等缓存（重复提交 0 LLM 调用直接复用结果）；`ConversationMessage` 持久化 `steered` 与 `reply_to_preview`，UI 渲染 `CornerDownRight` 弯曲引用头 |
| **默认安静的工作态（Calm Working Pill）** | 默认仅一行 `工作中`，不把 JSON / 工具调用链糊在用户脸上 | **吸收交互、拒绝黑盒**：`EmbeddedAgentStreamView` 默认折叠为冷静单行 `工作中 · …`（报错卡始终直显），但点击一次即可完整展开每一步中文动作、真实来源与一键撤销——**平静是默认态，可审计与可逆永远是底线** |
| **对话一键固定到首页** | 对话卡片可沉淀到首页长期关注 | **基于真实数据库超越**：Hark 没有结构化求职数据库，面板依赖用户手填漏斗数字；OfferU 在 `AgentOutputPanels` 提供一键「固定到首页数据面板」，直接生成绑定本地 `CoreStore` 实时数据的声明式 `dynamic_panel`，岗位进度一变首页自动刷新 |
| **黑盒执行与 20–90 秒云端往返** | 看不到到底查了哪些真实来源，无法撤销，每轮云端往返动辄数十秒 | **明确拒绝**：OfferU 坚守本地优先数据主权（IndexedDB / SQLite），所有写入带 `changes` 原子撤销，所有引用可追到 `#id` 事实账本 |

---

## 二、真实 Profiling 与独立自审救了我们两命：从「1.7× 假加速」到本地最高 10,214×

这一轮需求里包含一个极具挑战性的工程目标：把本地延迟、内存缓存与搜索速度推向 1,000× 量级。在动手前，我们先向用户立下了一条科学诚实边界（延续 V4.3 的原则）：

> **上游大模型网络 RTT 与 GPU Prefill 受物理定律约束**（这部分靠 V4.3 的 3 断点前缀 Prompt Cache 拿约 3×–10× TTFT 提速与最高 90% 输入 Token 成本节省）；**真正的 100×–数千倍压缩发生在本地数据读取、全库检索、上下文组装、Schema 序列化与百级 Agent 并发热路径上。**

但真正有意思的是我们**第一版实现跑完 Benchmark 时的翻车现场**。

第一版我们写好了纯 TS 的 `HotCachedCoreStore`（全量内存表 + 按 `id` / `job_id` 二级索引 + `Singleflight` 冷填充）和 `FastSearchIndex`（双字元倒排索引 + O(1) 查询 LRU），为了保证**本机守护进程与外置 CLI（`offeru tool`）同时读写同一个 SQLite 文件时绝不脏读**，我们在 `ensureFresh()` 里每次读取前都查一次 `PRAGMA data_version`。

然后我们跑了 500 条真实结构记录（200 岗位 + 200 记忆 + 50 事项 + 49 文档 + 1 档案，WAL 文件库）的基准测试，结果当头泼了一盆冷水：

- `get("job", id) × 500`：裸 SQLite `2.055ms`，L1 热缓存竟然要 **`1.201ms`**——只有可怜的 **1.7×**！
- `buildByoaContextPack` 稳态热读：`1.004ms`——远没有到微秒级！

### 根因定位：两处极其隐蔽的架构瓶颈

1. **我们用一次 SQLite C++ 调用（`PRAGMA data_version`，~2.2µs）替换了另一次 SQLite C++ 调用（`SELECT ... WHERE id = ?`，~4.1µs）！** 也就是说，500 次内存 `Map.get()` 其实跑了 500 次 SQLite C++ 同步查询。
2. **顺带揪出一个真正的跨进程脏读隐患**：`overview()`、`fastSearchRecords()`、`buildByoaContextPack()` 挂在 `epochCached(store, key, ...)` 之上。如果外置 CLI 进程修改了 `offeru.db`，但上层直接命中了 `epochCached`，它根本没机会触发 `HotCachedCoreStore.ensureFresh()`，就会返回旧的汇总视图！

### 最终修复：双层版本栅栏 + `epochCached` 统一同步钩子

我们没有为了跑分而放弃跨进程一致性，而是把「同进程多连接」和「跨 OS 进程」彻底拆解：

- **同进程多连接（0ms 滞后，5 纳秒，0 系统调用）**：在 `backend-ts/src/store.ts` 维护按归一化文件路径索引的进程内单调计数器 `PROCESS_DB_EPOCH`（引用计数并在 `close()` 时清理）。任何 `SqliteCoreStore` 实例提交写操作时 5ns 递增该计数，同进程内其他连接毫秒零延迟感知。
- **跨 OS 进程（≤5ms 新鲜度上界）**：外部 CLI 进程从启动到提交事务至少耗时 50–1,300ms，远大于 5ms。将 `PRAGMA data_version` 探测节流到最多每 **5ms** 一次，使得百级 Agent 突发并发和热循环期间达到 **0 SQLite 系统调用**，同时外部 CLI 子进程写完后的读取立即可见（已用真实独立子进程 CLI 写入单测实证）。
- **全派生缓存与云同步统一接入**：在 `server.ts` 与 `frontend/src/lib/local/backend.ts` 入口第一时间包装 `withHotCache(store)`，确保 S3/R2 云同步（`CompanionSync` / `BrowserSyncController`）、后台调度器与 HTTP 路由共享同一缓存纪元；并在 `epochCached()` 入口统一调用 `store.syncEpoch?.()`，同时把 `buildByoaContextPack` 与 `fastSearchRecords`（全量双字元无 1024 截断上限）全部纳入线性一致写纪元体系。

### 实测数据（500 条记录，WAL 文件 SQLite，同查询集无偏基准 `eval-v44-1000x-byoa.mjs`）

| 基准项 | 优化前 / 裸 SQLite | V4.4 L1 热缓存 / 倒排索引 | 实测加速比 |
| --- | --- | --- | --- |
| **BYOA 1-Shot Context Pack（500 记录 + 501 Vault 文件）** | `10.11 ms`（冷组装） | **`0.001 ms`**（1.0µs，Epoch 稳态） | **`10,214×`** |
| **全库检索 200 次同查询集热查（`searchRecords`）** | `214.08 ms`（线性 `JSON.stringify`） | **`0.326 ms`**（倒排 + O(1) 查询 LRU） | **`656.1×`** |
| **全库检索 200 次同查询集无缓存查询（0 LRU 命中）** | `212.09 ms`（线性 `JSON.stringify`） | **`9.30 ms`**（双字元倒排剪枝） | **`22.8×`** |
| **100 Agent 并发 `overview()` 扇入** | `48.39 ms` | **`0.077 ms`**（L1 + Singleflight + Epoch） | **`630.1×`** |
| **L1 全表读取 `all("job") × 200`** | `59.065 ms` | **`0.206 ms`**（99.51% L1 命中，仅占 257 KB 内存） | **`286.9×`** |
| **100 Agent × 33 工具 `slimSchema` 裁剪（预克隆后计时）** | `12.11 ms` | **`0.267 ms`**（WeakMap 零分配记忆化） | **`45.3×`** |
| **二级索引 `all("doc", jobId) × 500`** | `5.249 ms` | **`0.176 ms`** | **`29.8×`** |
| **Hark 运行中插话工具批抢占（5 步批第 1 步后插话）** | `226.79 ms`（5 步跑完） | **`48.36 ms`**（仅跑 1 步，短路 4 步） | **节省 `78.7%` 时延** |

整套缓存引擎位于纯 TypeScript 的 `packages/core/src/hot-store.ts`，**0 外部中间件（无 Redis/向量库）、0 `node:*` 依赖**，浏览器网页版（IndexedDB）与桌面伴侣（SQLite）开箱同享，并通过 `GET /api/agent/runtime/perf` 实时观测命中率、失效数与内存占用。

---

## 三、把 BYOA（Bring Your Own Agent）从「命令行壳子」重塑为 Career OS 协议

很多用户本机已经装了并登录了 Antigravity（`agy`）、Claude Code、Codex、Gemini CLI、OpenCode、Pi 或 Oh My Pi。此前 OfferU 虽然支持外部 Agent 通过 `offeru tool` 读写数据，但在真实使用中有四个明显摩擦：

1. **冷启动要串行来回 5–6 轮**：外部 Agent 刚接手一个任务，往往要先分别调 `overview`、`get profile`、`career_goal`、`list job`、`search`、`career_vault`，白白烧掉好几轮模型思考时间和进程冷启动开销。
2. **多工具调用只能一个个起子进程**：每次 `offeru tool` 都冷启一次 Node、开一次 SQLite。
3. **本机装了多个外部 Agent，但挂一个就全挂**：某个 CLI 配额耗尽或网络抖动时，必须用户手工切引擎。
4. **个人求职专长（Specialties）锁在 OfferU 内部**：用户在 OfferU 沉淀的「产品简历量化专长」「面试复盘模板」，切到外部 Claude Code / Codex 里时对方完全不知道。

### 为什么这么做：四件套零重复业务层

我们依然严守「**不建平行工作流、不破坏 5 类记录模型、不重造 MCP 服务器**」的架构红线，在 `packages/core/src/byoa.ts` 与伴侣适配器上只加了四件精准契约：

1. **1-Shot 接地气上下文包（`offeru context [--job <id>] [--query <text>]` / `GET /api/agent/byoa/context`）**：一条命令一次吐出版本化的 `offeru.byoa.context.v1`（概览 + 档案 + 活跃目标与待学任务 + Top-K 记忆索引与用户偏好 + 目标岗位完整调研/评估摘录 + 已启用 Specialties + 定时任务 + Career Vault 目录样本）。冷组装 `10.11ms`，热缓存 `1.0µs`。
2. **读并行 / 写串行单次批处理（`offeru batch '<json|@file|->'` / `POST /api/agent/byoa/batch`）**：共享同一个热缓存 Store 与进程上下文，连续只读工具通过 `Promise.all` 并行，写工具自动形成串行屏障，严格按输入顺序返回结果与独立错误码；HTTP 侧未显式传 `X-OfferU-Actor` 时强制默认 `AGENT_ACTOR`（严防外部 Agent 静默继承用户特权）。
3. **7 宿主自愈故障转移链（`NodeSuperAgentRuntime`）**：统一覆盖 `agy`、`claude`、`codex`、`gemini`、`opencode`、`omp`、`pi` 7 个本机无头 Super Agent，按健康计分板排序；任一宿主失败后自动进入 **30 秒熔断冷却（Circuit Breaker）**，毫秒级自动切往下一个健康已安装宿主；同时严守 Windows `.cmd/.bat` 零 `shell: true` 注入防护、4MB 输出上限、`EPIPE` 容错与隔离工作目录。
4. **Hark Specialties 双向同步（`POST /api/agent/byoa/sync-specialties` + 设置页 `ByoaSyncCard`）**：严格只允许用户已启用的 `active` 个人求职专长（严守 C2 激活门控），按标准 Agent Skill 格式经 `realpathSync` 校验与 `O_EXCL` 独占临时文件原子写入已连接外部 Agent 的 Skill 目录（`offeru-specialty-<slug>/SKILL.md`）；同时在 `offeru doctor --byoa` 输出完整环境体检。

---

## 四、结语：诚实的性能观与「少即是多」的边界

这一轮迭代给团队最深的一条教训，不是某个酷炫的数据结构，而是**「没有真实实机观测与 Profiling，架构直觉一半都是错的」**：

- 如果没在实机跑完 Hark Pro 的 3 个任务，我们可能只会做几张静态样式卡片，而错过「4.4 秒无锁插话」「工具批间抢占」「弯曲引用溯源」这些真正决定信任感与流畅度的交互原语。
- 如果没在 500 条 WAL 文件库上跑通真实 Benchmark，我们不会发现 `PRAGMA data_version` 把 500 次 L1 命中拖成 1.7×，也不会顺手补上 `epochCached` 的跨进程失效闭环。

目前全部 5 个 monorepo 子包（`packages/core`、`packages/sync`、`backend-ts`、`extension`、`frontend`）、`design:audit`（0 新增违规）、网页版纯浏览器包（0 Node 内置模块）与无状态 Cloudflare Worker 干跑均已 100% 绿灯；真实账号邮箱选择器、30 案完整跨模型与招聘官人工盲评仍按事实记录在 [KNOWN_ISSUES.md](../KNOWN_ISSUES.md) 中，绝不以实验室跑分冒充全量上线。
