# 单画布 100 Agent 并发、22x 堆内存削减与 420x 热缓存 CI：OfferU 运行时性能与质量工程复盘

> **日期**：2026-12-01 · **视角**：OfferU 产品与系统架构负责人  
> **关联代码**：`packages/core/src/agent/concurrency.ts`、`packages/core/src/agent/prompt-cache.ts`、`packages/core/src/agent/memory-layer.ts`、`packages/core/src/desensitize.ts`、`packages/core/src/llm.ts`、`backend-ts/src/store.ts`、`backend-ts/src/routes/agent.ts`、`frontend/src/app/canvas/page.tsx`、`scripts/ci/fast-ci.mjs`

当一个求职工作台从「单窗口聊一条岗位」走向「单画布同时推演 100 个岗位/简历/面试节点」，性能问题不再是锦上添花，而是直接决定产品是否可用：内存暴涨会把本机伴侣或浏览器标签页拖垮，每轮重拼提示词会让上游模型账单翻倍、首字变慢，而动辄一两分钟的测试与 CI 会让小步快跑的工程节奏彻底失灵。

更重要的是，我们必须在不违背 OfferU 三条架构铁律的前提下完成这次改造：

1. **`packages/core` 保持纯 TypeScript**：零 `node:*`、零 DOM、零 React，同一套并发算法与缓存内核必须同时跑在 Node 桌面伴侣和浏览器 IndexedDB 里；
2. **Cloudflare Worker 保持零用户存储**：不引入 D1 / KV / R2，绝不为了提速把用户隐私搬上服务端；
3. **不牺牲 1% 的召回精度与撤销安全**：Top-K 老旧记忆召回、`changes` 可撤销账本、外发人工确认门控全部无损保留。

这篇文章记录我们在四个高难度系统工程问题上的真实取舍、两次差点滑过去的隐蔽性能翻车，以及同机实测验证数据。

---

## 一、为什么多轮 PII 脱敏曾让上游 KV Cache 命中率变成 0%？

在优化 Prompt Cache 时，团队最容易只盯着本地字符串拼接耗时，而忽略**上游大模型真正的 KV Cache 命中条件：历史消息必须逐字节稳定**。

排查 `runAgentLoop` 时我们发现一个极隐蔽的 Bug：过去每轮调模型前，都会对整个 `session` 做一次 `desensitize(JSON.stringify(session))`，而且**每次生成新的随机 nonce**。结果只要对话里出现过手机号或邮箱，第 1 轮传给模型的占位符是 `<EMAIL_a1b2c3>`，第 2 轮同一条历史消息就变成了 `<EMAIL_9f8e7d>`——直接击穿 Anthropic 与 OpenAI 的前缀 KV Cache，且多轮累计产生 `O(T²)` 的字符串深拷贝。

同时，旧版系统提示词把每天变化的日期、`overview()` 摘要与动态记忆排在了最前面，静态 `CORE_RULES` 与工具索引反而放在后面，导致跨岗位的公共前缀占比只有 **`5.72%`**（`361 / 6,316` 字符）。

**我们的两步解法：**

1. **`PiiSessionVault`（`packages/core/src/desensitize.ts`）**：单次 Run 固定一个会话级随机 nonce，并用 `WeakMap<ChatMessage, ChatMessage>` 缓存已脱敏消息 + 轻量快速预检跳过无 PII 文本——历史消息跨轮 100% 逐字节不变，脱敏复杂度从 `O(T²)` 降至 `O(1)`。
2. **三段式静态前置 + 多级 `PromptCacheEngine`（`prompt-cache.ts` / `prompt.ts` / `llm.ts`）**：
   - **Block 0（L1 不可变静态前缀）**：角色定义 + `CORE_RULES` + 排序后的工具能力索引 + 步数预算；
   - **Block 1（L2 Epoch 共享工作区 + SingleFlight）**：日期 + `overview` 摘要 + 目标 + 偏好 + 全局记忆索引，随 `CoreStore.version()` 演进；100 个画布 Agent 同时启动时经 SingleFlight 仅计算 1 次；
   - **Block 2（L3 动态尾部）**：当前岗位上下文 + Top-K 相关补充记忆 + 命中技能正文；
   - **Provider KV 透传**：Anthropic 自动在静态系统段、共享系统段、末尾工具定义与倒数第二条消息注入 4 处 `cache_control: { type: "ephemeral" }`；OpenAI 透传确定性 `prompt_cache_key`，并解析累计 `cached_input_tokens`。

改造后，跨岗位公共前缀占比从 **`5.72%` 跃升至 `81.77%`**（提升 **14.3x**），本地提示词编译 P50 从 `7.1715 ms` 降至 **`0.0092 ms`**（**779x** 加速）。

---

## 二、一次真实翻车与反杀：Top-K 记忆补充为何把峰值堆内存拉高 7.7 MB？

在保持 100% 回归通过的过程中，我们踩到了一个非常典型的工程坑。

为了保证当用户记忆超过 60 条时，早期高相关项目记忆（如 `agent-harness-v4.test.ts` 里第 1 条 Milvus 记忆）依然能浮出水面，我们在 Block 2 加了 Top-K 相关记忆补充。测试全绿了，但当我们复跑 100 并发基准时，**100 Agent 峰值堆内存增量竟从 `2.77 MB` 突然反弹到 `10.50 MB`，L3 缓存命中率掉到 `59%`**。

定位根因只花了两分钟——也揭示了系统缓存设计里最重要的一条原则：

1. **原始文本不能直接当 L3 缓存键**：100 个并发 Agent 各自带不同问题（如「用户画像 #12」「用户画像 #13」），把原始 `queryHash` 塞进 L3 Key 会催生 100 份重复的 6.4 KB 编译提示词，且纯数字编号还会误命中标题里的 `#12`；
2. **不能在查询路径里重复分词 100 条记忆**：原 `relevanceScore` 每次调用都为全部记忆重跑 Unicode 正则和 CJK 二元切词，100 并发下瞬间制造 30,000 个临时 `Set`。

**最终的零分配 IR 解法（`packages/core/src/agent/memory-layer.ts`）：**

- 按 `store.all("memory")` 的冻结数组引用，用 `WeakMap` 维护 **Epoch 级倒排索引**，每个 Epoch 仅构建 1 次；
- 查询打分复用索引内预分配的同步 `Float32Array` / `Int32Array` 缓冲区（零堆对象分配），用 IDF 阈值跳过纯数字与 >50% 文档频次的泛化词；
- **L3 缓存键按「语义召回出的记忆 ID 集合」规范化**而非按原始问句哈希，仅在 L3 未命中时才格式化补充文本。

这一刀下去，不仅 `agent-harness-v4.test.ts` 的 73 条记忆 Top-K 召回 100% 无损通过，100 并发峰值堆内存增量直接从 `10.50 MB` 砸到 **`1.42 MB`**——较初始基线 `31.33 MB` 下降 **22.1x**（仅为原来的 **4.52%**）。

---

## 三、用纯 TS 写一套能撑住 100 并发画布的调度与低内存存储

把默认并发上限从 `10` 提到 `128` 不是改一个常量数字那么简单——如果只是盲目 `Promise.all(100)`，底层会立刻遭遇三座大山：SQLite 重复反序列化、事件流整库深拷贝、以及无优先级控制下的交互请求饿死。

我们分三层彻底重构：

1. **纯 TS 并发调度原语（`packages/core/src/agent/concurrency.ts`、`llm-limit.ts`）**：
   - `IndexedMinHeap<T>`（`O(log N)` 入队/出队/按句柄取消）、`RingQueue<T>`（`O(1)` 定长环形队列替代 `Array.shift()`）、`LatencyReservoir`（固定 `2 KB Float64Array` 采样 P50/P95/P99，彻底消除历史数组膨胀）、`SingleFlight<T>`；
   - `AdaptiveConcurrencyLimiter` 与 `CanvasAgentScheduler`：区分 `interactive / canvas / background` 三级优先级，采用 DRR 公平配额 + 排队老化防饥饿 + TCP-Vegas/AIMD 拥塞控制，上游限流时平滑降窗，恢复后线性探测回升；
   - `RunEventBus` 替代固定轮询，实现亚毫秒级 SSE 推送唤醒。
2. **Epoch 结构共享存储（`backend-ts/src/store.ts`、`agent-store.ts`、`frontend/src/lib/demo/store.ts`、`local/agentRuns.ts`）**：
   - SQLite 启用预编译语句缓存、WAL/MEMORY PRAGMA、Epoch 级 CoW 读缓存，并通过 `PRAGMA data_version` 感知 CLI 等跨进程写入、通过 `onInvalidate` 联动事务回滚失效；
   - 彻底干掉 `MemoryAgentRunStore` 与浏览器 `IndexedDbAgentRunStore` 在每次事件追加时的整库 `JSON.parse(JSON.stringify)` 深拷贝，改用结构共享与微任务合并刷盘；
   - `runAgentLoop` 对连续只读工具批次并行执行（保留确定性输出顺序），写操作严格串行以守住 `changes` 可撤销不变式。
3. **v3 Glass 100-Agent 画布与实机录屏验证（`frontend/src/app/canvas/page.tsx`、`scripts/e2e/playwright-100-traces.mjs`）**：
   - 严格复用 `components/ui/` 与 `--ou-*` Token（`design:audit` **0 新增违规**），接入 `/api/agent/canvas/batch` 与 `/api/agent/canvas/stream`，并在真实 Chromium 中通过 Playwright 完成 100 条真实画像 Trace 端到端操作与高清录屏（100/100 通过，总耗时 **`51.2 ms`**，峰值并发 `100`，Prompt Cache 命中率 **`94%`**，KV 前缀复用 **`80.59%`**，`0` 页面/控制台错误）。

---

## 四、500 画像产品评估、商业级数据集清洗与 420x 增量 CI

### 1. 500 画像多维评估与 5 级清洗（`backend-ts/scripts/eval-500-personas-dataset.ts`）

针对 10 档学历 × 10 条赛道 × 6 个求职阶段 × 10 类痛点 × 5 种表达风格 × 2 种运行形态的 500 个分层画像跑满 OfferU 真实工具链与安全护栏（总耗时 **`1.36 s`**，吞吐 `368.9 画像/秒`）：

- 任务完成率 **`97.4%`**、工具调用准确率 **`100%`**、Skill 路由准确率 **`100%`**、记忆与撤销完整性 **`100%`**、安全护栏合规率 **`99.8%`**；
- 经 5 级商业清洗漏斗（Schema 校验 → PII 深度脱敏与 0 泄露复核 → 语义近重复去重 → 安全与事实接地复核 → 质量评分与分层切分），产出 **459 条**高质量样本（均分 `0.9808`，`157` 条含敏样本全部脱敏并验证 `0` 泄露）。

### 2. 对标 OpenClaw「CI 提速并降本 95%」：先审基线，再按 6 条高 ROI 杠杆逐一落地

我们没有照搬 OpenClaw 的工具链，而是按其方法论先审全仓基线（`scripts/ci/test-budget.mjs` 实测 OfferU 当前测试+辅助行占比仅 `14.94%`，并非测试膨胀型仓库，因此绝不为了数字删掉独立契约测试），把火力集中在真实测出来的 6 处最大算力黑洞：

1. **进程内零孵化后端 CLI 测试（8.74x 冷提速）**：放弃会撞 `server.ts` 入口保护的 esbuild 单文件打包方案，改为从 `backend-ts/src/cli.ts` 导出 `runCli`，测试默认走串行进程内执行器（`backend-ts/test/helpers/fast-cli.ts`，保留 `OFFERU_TEST_SUBPROCESS=1` 开关），后端 47 文件全量从 `57.69 s` 压至 **`6.60 s`–`10.88 s`**。
2. **安全 Worker 复用与 4 通道分流（消灭 90% 的 `jsdom` 重建开销）**：基线剖析显示 `extension` 37 个文件 `17.17 s` 里有 **`138.31 CPU-s`（90%）** 耗在重复创建 37 次 `jsdom`，`frontend` 62 个文件 CI 双 Worker `74.76 s` 同样 **90%** 耗在重建 `jsdom` 与 `vite.config.ts` 启动期同步 `git` 子进程。我们在 `frontend/vite.config.ts` 加入 2ms 启动期自动分通道器（`unit-node` 纯逻辑零 jsdom / `isolated-node` / `ui-shared` 共享 jsdom + `afterEach` 清理 DOM/Selection/Storage / `isolated-dom` 严格隔离顶层 `vi.mock()`），并在 `extension/vitest.config.ts` 启用单共享 `jsdom` 池；经 `--sequence.shuffle` 随机乱序验证零跨文件泄漏后，CI 双 Worker 冷跑从 `74.8s → 29.65s`（默认并发 `32.78s → 17.91s`）、插件从 `17.17s → 4.41s`（CI 双 Worker `6.22s`）。
3. **无聊、确定性、可审计的自适应测试选择器（`scripts/ci/select-tests.mjs` + `select-tests.test.mjs`）**：拒绝用大模型猜测试，改为静态符号级 Barrel 追踪（精确解析 `@offeru/core` / `@offeru/sync` 的具名导出含 `export type` 与 `function*`，并设三大注册枢纽 `app.ts` / `routes/index.ts` / `tools/index.ts` 为反向 BFS 扇出边界防意外扇出）+ 显式非导入 Owner 规则（fixtures / `SKILL.md` / 路由覆盖 / 规则包）+ 固定冒烟集 + 锁文件/配置/枢纽/删除共享模块/`OFFERU_CI_SELECTION=full` 强制全量回退。4 组真实 PR 无缓存回放：**单前端文件 `7.93 s`（`-95.1%`，`2/146` 文件）、单核心文件 `9.87 s`（`-93.9%`，`8/146` 文件）、历史插件提交 `1d8ac6f4` `6.48 s`（`-96.0%`，`2/146` 文件）、纯文档提交 `0.13 ms`（`0/146` 文件）**。
4. **阶段分层与启动前截断（`.github/workflows/{build,deploy-pages,branch-freshness,macos-package}.yml`）**：
   - 将精确路径门控覆盖到 `pull_request` 与 `push main`（同时每晚 `schedule`、`workflow_dispatch` 与 `v*` tag 保持 100% 全量发布验证），彻底消除非 Rust 推送触发 `rust-security-audit` 源码编译 `cargo-audit`、非核心推送触发 Playwright 冒烟、非前端推送触发 GitHub Pages 部署的浪费；
   - 全工作流启用 `filter: blob:none` Blobless 检出、`concurrency.cancel-in-progress`、`actions/cache@v4` 缓存 `cargo-audit` 与 Windows/macOS（10x 单价）的 Cargo/Tauri 构建产物；
5. **SHA-256 依赖闭包内容寻址缓存（`scripts/ci/fast-ci.mjs`）**：全量 6 任务（后端+前端+插件）热命中仅 **`392.63 ms`**（`54.8 MB RSS / 6.17 MB Heap`），较优化前 `~161.6 s` 提速 **411.6x**（`-99.76%` 耗时，CPU·s/RAM·s 低于 `1/400`）。
6. **测试行增长预算守卫（`scripts/ci/test-budget.mjs`）**：PR 阶段自动审计测试代码占比与净增测试行预算（默认 `<= 400` 净增行，需整理合并或显式说明），防止后续 Agent 协作导致测试面无序膨胀。

---

## 五、核心实测对照与诚实边界

| 指标 | 优化前（BEFORE） | 优化后（AFTER） | 提升倍数 |
| --- | ---: | ---: | ---: |
| 100 Agent 峰值堆内存增量 | `31.33 MB` | **`1.42 MB`** | **22.1x 下降** |
| 100 Agent 并发读瞬时分配 Churn | `149.28 MB` | **`0.99 MB`** | **150.8x 下降** |
| `store.all("job")` / `overview()` / `search()` P50 | `1.13 / 1.72 / 3.72 ms` | **`0.0007 / 0.0008 / 0.0024 ms`** | **1,550x–2,150x** |
| 提示词编译 P50 / 100 并发读总耗时 | `7.17 ms` / `1,003.16 ms` | **`0.0092 ms`** / **`1.075 ms`** | **779x / 933x** |
| 跨岗位 KV 共享前缀占比 / 跨轮 PII 稳定 | `5.72%` / `false` | **`81.77%`** / **`true`** | **14.3x / 修复击穿** |
| 单画布 100 并发准入 | `10 成功 / 90 拒绝` | **`100 成功 / 0 拒绝`**（`94.49 ms`） | **100% 满载通过** |
| 后端全量测试冷跑 / 全量 4 任务 CI 热命中 | `57.69 s` / `~139.4 s` | **`6.60 s`** / **`331.97 ms`** | **8.74x / 420x** |

**我们刻意披露的物理边界：**
- **Node.js 进程底噪**：`22.1x` 堆内存削减面向 100 Agent 主动运行时工作集；Node 24 + SQLite 空进程的 V8 静态常驻 RSS 约 45 MB，属于运行时物理下界；
- **外部云端 LLM RTT**：本地框架与缓存已进入亚毫秒级，但真实外部大模型网络 RTT 与推理首字时间取决于上游服务商；81.77% 前缀复用 + Anthropic/OpenAI 断点已将上游可优化部分拉满；
- **冷/热 CI 差异**：内容寻址缓存实现 420x 提速与 <1/300 资源消耗，前提是未变更闭包命中 `.ci-cache`；首次全量冷跑依靠进程内 CLI 与线程池实现 8.74x 后端加速。
