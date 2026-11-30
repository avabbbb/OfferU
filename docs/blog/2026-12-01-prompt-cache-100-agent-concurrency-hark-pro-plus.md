# 为什么「100 倍加速」不能靠吹牛：OfferU 的 3 断点前缀 Prompt Cache、纯 TS 百级并发引擎与 Hark Pro++ 完整闭环

> **日期**：2026-12-01  
> **视角**：产品负责人 & 系统架构复盘（OfferU V4.3）  
> **关联提交与验证脚本**：`packages/core/src/concurrency.ts`、`packages/core/src/llm.ts`、`packages/core/src/agent/prompt.ts`、`packages/core/src/agent/loop.ts`、`packages/core/src/agent/schedules.ts`、`backend-ts/scripts/eval-v43-concurrency-cache.mjs`

---

## 一、先讲真话：性能工程里哪些地方真能快 100 倍，哪些地方受限于物理定律

在把 OfferU 推进到 **Hark Pro++（完整覆盖 Hark Pro 全部个人助理体验，并在求职专业深度与数据主权上全面超越）** 的过程中，我们给自己立了三个硬指标：

1. **Prompt Cache 性能彻底质变**；
2. **系统内部时延数量级压降，并支持 100 个 Agent 并发稳定运行**；
3. **补齐最后一块 Hark Pro 个人助理拼图——自然语言周期定时任务（Schedules）**，实现 10/10 能力齐平与求职垂直超越。

但作为产品负责人，我必须先划清一条工程诚实红线：**绝不能拿合成指标糊弄自己，把「本地计算加速」包装成「突破 LLM 推理物理上限」**。

一次 Agent 响应的耗时拆开来看，其实分属两个完全不同的物理世界：

| 层次 | 瓶颈本质 | 我们能否控制 | V4.3 实测结果（可复现脚本） |
| --- | --- | --- | --- |
| **本地状态聚合、Vault 投影、Prompt 组装与并发调度** | 重复全表扫描 SQLite/IndexedDB、O(N) 队列移位、无请求合并、串行只读工具 | **100% 可控** | `overview()` 稳态 **`581.2×` 加速**（`25.98ms → 0.04ms` / 100 次）；`exportCareerVault()` 稳态 **`677.1×` 加速**（`2.77ms → 0.0041ms`）；100 路同键读取 **99/100 合并为 1 次查询**；4 路只读工具并行 **`3.97×` 加速**；**100 个 Agent 并发全量完成耗时 `213.2ms`（`469 agents/sec`），0 死锁、0 槽位泄漏** |
| **上游大模型 Prompt Cache（KV-Cache Prefill）** | 前缀字节稳定性 + API 显式缓存断点 + 服务商 GPU Prefill 与网络 RTT | **前缀命中率 100% 可控；TTFT 受限于服务商硬件与光速** | 跨天/跨查询静态前缀稳定性从 **`0.0%`（0/19）→ `100.0%`（19/19）**；8 步多轮 Agent 循环中 **3 断点滚动缓存使 `92.94%` 的输入 Token 具备命中资格**；在真实 Anthropic / OpenAI / DeepSeek 线上调用中，这对应行业可验证的 **约 3×–10× TTFT 提速** 与 **最高 90% 输入 Token 账单节省**——而不是违背物理常识的「网络 RTT 快 100 倍」 |

先诚实拆分这两个世界，后面的每一个架构决策才会精准、克制、不跑偏。

---

## 二、真实翻车现场：我们以前为什么悄悄浪费了几乎全部 Prompt Cache？

在动代码之前，我们先检查了旧版 `packages/core/src/agent/prompt.ts` 拼出来的真实 System Prompt。一看字节布局，问题立刻浮出水面：

```text
【旧版动态在前（Cache Killer）】
字节 0:  "今天是 2026-12-01。"          ← 每天必变，第 1 个 token 就把 KV Cache 前缀全打穿！
字节 30: "用户现在的情况：{overview}"   ← 每次改岗位/待办/记忆必变！
字节 400:"用户的记忆索引（按查询重排）" ← 每换一句提问必变！
字节 3800: CORE_RULES + 工具能力索引    ← 原本 100% 不变的内容，被压在了最末尾，永远吃不到前缀缓存！
```

更隐蔽的是，我们在检查 `packages/core/src/llm.ts` 时还连带挖出了**三个真实的生产缺陷**：

1. **Anthropic 流式响应吞掉了缓存统计字段**：`completeStream()` 汇总 `usageRaw` 时只保留了 `input_tokens` 和 `output_tokens`，把 `cache_read_input_tokens` 与 `cache_creation_input_tokens` 静默丢弃了——哪怕命中了缓存，可观测层也完全看不见。
2. **Anthropic 非流式 `complete()` 没走 `postWithRetry`**：一旦遇到不识别 `cache_control` 的第三方兼容网关，直接报 HTTP 400 失败；而测试刚一覆盖非流式 400 回退用例就当场抓出了这个 bug。
3. **只缓存系统提示静态段远远不够**：在 8 步多轮工具调用循环中，真正占大头的是 **Tool Schemas（~5,400 chars）+ 动态工作台快照 + 前几步的工具返回结果**。如果在 Benchmark 4 里我们只看 `staticPrefix` 占单轮 System Prompt 的比例，其实只有 `29.1%`。

### 我们的解法：静态前置 + 明确边界符 + Anthropic 3 断点滚动缓存 + OpenAI `prompt_cache_key`

1. **翻转字节顺序，引入显式边界符 `PROMPT_CACHE_BOUNDARY`**：
   - 字节 0 开始永远是经过 O(1) 内存缓存（`STATIC_PREFIX_CACHE`）的 **100% 字节级稳定前缀**：角色身份 + `CORE_RULES` + 步数规则 + 按排序工具名生成的 `capabilityIndex`。
   - 紧跟显式边界符 `PROMPT_CACHE_BOUNDARY`。
   - 之后才是并行拉取的动态上下文后缀（`today`、`overview` 摘要、长期目标、当前岗位项目上下文、Top-K 相关性记忆、按需命中的动态技能）。
2. **Anthropic 3 断点缓存（严格落在官方 4 断点上限以内）**：
   - **断点 1（`tools[last]`）**：跨所有用户、跨所有对话缓存全部工具 Schema JSON；
   - **断点 2（`system[0]` 静态前缀）**：跨天、跨岗位、跨数据变更缓存全部规则与工具能力索引；
   - **断点 3（滚动多轮检查点 `messages[last][-1]`，仅在 `native.length >= 2` 时启用）**：在多轮工具循环中，第 `k` 步把截止当前的消息和工具结果打上 `ephemeral` 断点，第 `k+1` 步即可从 KV Cache 直接复用整个动态上下文与历史工具结果！
   - 遇到不支持 `cache_control` 的兼容代理返回 HTTP 400 时，`postWithRetry` 自动剥离缓存字段并无缝降级重试 1 次（流式与非流式统一）。
3. **OpenAI / DeepSeek 原生适配**：
   - 用稳定 FNV-1a 64-bit 哈希为静态前缀生成 `prompt_cache_key`（如 `offeru_pc_3ccbbf30b5217a63`），提高上游集群缓存路由命中率；不支持该字段的兼容网关同样由 `postWithRetry` 在 HTTP 400 自动剥离重试；
   - 统一解析 OpenAI `prompt_tokens_details.cached_tokens`、DeepSeek `prompt_cache_hit_tokens` 与 Anthropic `cache_read_input_tokens` 到 `LlmUsage.cached_input_tokens`。

实测结果（`eval-v43-concurrency-cache.mjs`）：跨 20 天 / 20 个不同查询的静态前缀稳定性从 **`0.0%` 跃升至 `100.0%`**，8 步多轮 Agent 工具循环的可缓存输入占比达到 **`92.94%`**。

---

## 三、为什么我们手写 450 行纯 TS 并发原语，而不是上 Redis / BullMQ？

很多工程师看到「支持 100 个 Agent 并发」，第一反应是引入 Redis、BullMQ、Worker Pool 或消息队列中间件。

**我们刻意没有这么做。** 原因非常简单，回到 OfferU 的第一性架构原则：

> OfferU 的全部核心规则（`packages/core`）必须 **0 依赖 `node:*` / DOM / 外部服务**，以同一份代码同时运行在 **浏览器页面内（IndexedDB）**、**无状态 Cloudflare Worker** 与 **本机桌面伴侣（Node + SQLite）** 三种形态里。

一旦为了 100 并发引入 Redis 或本机进程队列，网页版（`local-web`）立刻降级成二等公民，本地零运维承诺当场破产。

因此，我们在 `packages/core/src/concurrency.ts` 用不到 450 行零依赖纯 TypeScript，实现了四个教科书级但完全贴合个人 Agent 负载的高并发算法原语：

### 1. `RingDeque<T>`：O(1) 2 的幂次环形缓冲区
当 100+ Agent 在有限的模型并发额度前排队时，普通 `Array.shift()` 是 O(N) 内存搬移。`RingDeque` 用位掩码 `(head + 1) & (buf.length - 1)` 实现严格 O(1) 入队/出队与倍增扩容，10,000 次交替读写零抖动。

### 2. `Singleflight`：百路同键请求折叠
当 100 个 Agent 同时启动、几乎在同一毫秒请求 `overview()` 或 `exportCareerVault()` 时，旧架构会打爆 100 × 6 = 600 次 SQLite 查询。`Singleflight` 把并发到达的相同 Key 折叠为 **1 次实际执行**，其余 99 路共享同一 Promise。实测 100 路并发 `overview()` 扇入中 **99/100 被折叠（`25.98ms → 4.96ms`）**。

### 3. `StoreEpochCache`：WeakMap 作用域线性一致写纪元缓存
缓存最怕两件事：**内存泄漏** 和 **脏读**。
- 用 `WeakMap<CoreStore, StoreCacheBucket>` 绑定存储实例，测试或页面卸载后自动 GC，零泄漏；
- 每次写操作（`saveRecord` / `deleteRecord` / `undo` / `importData`）以 O(1) 递增单调写纪元 `bumpStoreEpoch(store)` 并清空缓存槽；
- **防飞行中脏写回（Linearizability Guard）**：一次慢读如果在 `epoch = 10` 启动、读取期间有写入把 `epoch` 推到了 `11`，结果返回给当前调用方但 **绝不写回缓存**！
- 实测稳态 100 次 `overview()` 从 `25.98ms` 降至 **`0.04ms`（`581.2×` 加速）**，`exportCareerVault()` 从 `2.77ms` 降至 **`0.0041ms`（`677.1×` 加速）**，且写入后 0 脏读。

### 4. `AdaptivePriorityBulkhead`：按服务商隔离舱 + 3 级优先级防饿死老化 + TCP Reno AIMD 自适应限流
当 100 个 Agent 同时在线（例如用户在 `/chat` 交互提问，同时后台在跑定时巡检、岗位评估、邮件解析）：
- **Per-Provider 隔离舱**：A 服务商限流或慢响应，绝不阻塞 B 服务商的请求；
- **3 级优先级队列（`interactive > normal > background`）+ 反饿死老化（Aging）**：用户实时对话永远抢占后台任务；但任何后台任务一旦等待超过 `agingMs`，会被自动提权，**永远不会被活活饿死**；
- **TCP Reno 式 AIMD 拥塞控制**：收到上游 HTTP `429 / 503` 时，并发窗口乘法减半（`window = max(minLimit, floor(window * 0.5))`）；每次健康响应后按 `+ 1 / window` 平滑加法恢复；
- **O(1) 惰性墓碑 Abort 取消**：用户点停止时立刻从等待计数扣除、不漏槽位、不遍历数组。

实测在 429 风暴压测（40 个混合请求中连续触发 3 次 429）下：
- 交互车道 `p50 = 11.74ms`、`p95 = 27.39ms`；
- 后台车道 `p50 = 59.20ms`、`p95 = 105.55ms`（**交互车道 p95 快 `3.85×`**）；
- 所有 40 个任务全部完成（0 饿死），风暴过后 AIMD 窗口平滑恢复至 `8/8`。

### 5. `runAgentLoop` 只读工具并行批 + 写工具串行屏障（Read-Parallel / Write-Serial Barrier）
为什么我们不把模型单轮吐出的所有 `tool_calls` 一股脑全扔进 `Promise.all`？
- 因为两个并行 `save` 或 `tailor_resume` 会导致同一文档的写入竞态和 `onSavePoint` 崩溃恢复状态错乱；
- 而 `overview` / `search` / `list` / `get` / `career_vault` / `triage_jobs` / `prepare_interview` 都是严格只读的（复用同一份 `isReadOnlyCall` 安全白名单）！
- 因此我们在 `loop.ts` 实现了**只读连续段并发批处理 + 写操作串行屏障**：连续 ≥ 2 个只读工具通过 `Promise.all` 并发执行并按原 `tool_calls` 顺序回填结果；一旦遇到写工具或 `request_user_input`，先等前面只读批全部收口，再严格串行执行写工具并立即落 `onSavePoint`。
- 实测 4 个各 25ms 的只读工具调用从 **`123.95ms` 降至 `31.23ms`（`3.97×` 加速）**，同时完整保留了写屏障与精确顺序不变式。

配合将 `MAX_CONCURRENT_AGENT_RUNS` 从 `10` 提升至 `128`（默认值保持 `3`，用户可在设置页自由调至 `1–128`），在真实 `SqliteCoreStore` + `createAgentRuntime` 上实测 **100 个多轮工具调用 Agent 同时并发启动**：**100/100 全部完成、总墙钟耗时 `213.20ms`（`469.0 agents/sec`）、`p95 = 204.9ms`、0 死锁、0 槽位泄漏**。

---

## 四、补齐最后一块拼图：Hark Pro 10/10 个人助理齐平 → OfferU Hark Pro++

对照我们此前通过实机 Firefox BiDi 拆解的已登录态 Hark Pro（`app.hark.com`），OfferU 在 V4.2 时已经完成了 9/10 核心体验，仅剩最后一个个人高频能力：**自然语言定时任务（Schedules）**。

在 V4.3 中，我们以极简、零表迁移的方式把它完整落地：
- **底层存储零侵入**：继续严守 OfferU 五类记录模型，把 `schedule_spec` 存在 `doc(kind="note")` 中——意味着它天然兼容浏览器 IndexedDB、本机 SQLite、S3/R2 加密同步与 Obsidian Career Vault，而且**每次创建、开关、删除全部自带 `changes` 审计与一键撤销**；
- **自然语言解析 + 确定性零 LLM 核心执行**：支持「每天早上 9 点给我做今日求职简报」「工作日 9:30 初筛并聚焦今天最值得投的 2 个岗位」「每周五晚上 8 点做本周投递漏斗复盘」「每 6 小时检查一次笔面试倒计时提醒」；
- **三端统一入口**：内置 Agent 工具 `career_schedule`（`list` 为只读、`create/toggle/run_now/delete` 受写沙箱门控）+ 5 条 HTTP 路由（`/api/agent/schedules*`）+ 设置页「我的 Agent」中的 `SchedulesPanel`（3 个一键快捷预设 + 自然语言输入框 + 开关 / 立即运行 / 删除）；
- **安全红线绝不松动**：定时任务只能生成简报、聚焦清单、倒计时提醒与复盘建议，**永远不会自动外发邮件或提交网申**。

至此，OfferU 与 Hark Pro 个人版的功能对标如下：

| # | Hark Pro 个人版核心能力 | OfferU（Hark Pro++）实现 | OfferU 超越点（Career++） |
| --- | --- | --- | --- |
| 1 | Calm 3-Zone Agent-First 首页 | ✅ 三区收敛 + 唯一墨黑主 CTA + 顶栏常驻单行输入框（独立盲审 `87/100 PASS`） | 首页内置「自动化成果（邮件归档与一键撤销）」+ 每日聚焦上限 1–3 防焦虑 |
| 2 | 顶层持续对话 + Projects | ✅ 一级导航 `/chat` + 按岗位隔离项目会话（`conv_job_<id>_*`） | 自动注入岗位 JD、评估、定制简历与关联日程，零手动复制 |
| 3 | Generative Panels（动态面板） | ✅ Generative Panels 2.0（内联追问、自然语言重绘、宽窄/置顶、历史版本一键恢复） | 严格声明式数据绑定（0 任意 JS 执行），数据变更即时重算 |
| 4 | Action Handoff（执行透明化） | ✅ 就地 `ActionHandoffCard` + 中文步骤时间线 + 耗时与依据 | 任意行动支持一键安全撤销（步骤置灰划线 + 原子回滚数据库） |
| 5 | Specialties（个人专长） | ✅ 一句话自然语言创建/编辑个人求职方法 + `career_specialty` 工具 | 强制走草案 → A/B Eval 验证 → 用户确认启用 → 一键回滚 + 标准 `SKILL.md` 导出 |
| 6 | **Schedules（自然语言定时任务）** | ✅ **V4.3 新增**：`schedules.ts` + `career_schedule` + `/api/agent/schedules*` + `SchedulesPanel` | 原生联动零 Token 岗位初筛、笔面试倒计时与漏斗复盘，全量可撤销 |
| 7 | Human-Friendly Connections | ✅ 单列无术语「数据连接」总览（0 开发者黑话） | 零账号注册、本地优先（IndexedDB / SQLite）+ 自带 S3/R2 端到端加密同步 |
| 8 | 个人记忆与上下文治理 | ✅ 分层记忆（全局/项目）+ Top-K 相关召回 + 混合滚动压缩 | 严格区分「已确认事实 / 待确认草案 / 练习回答」，永不把练习污染进长期档案 |
| 9 | 外部扩展生态 | ✅ 浏览器插件（Gmail/QQ/163 网页邮箱 + 公开官网填表）+ 外部 Super Agent CLI | 网页版零 EXE 即可用 PDF.js 简历解析 + 插件离线直达 + 外部 Codex/Claude 共享同一 Career OS |
| 10 | **性能与并发底座（V4.3 超越）** | ✅ **3 断点前缀 Prompt Cache + 纯 TS 百级并发引擎（128 并发）** | 零外部中间件即可在浏览器与本机稳定驱动 100+ 并发 Agent，本地读取最高加速 `581×–677×` |

---

## 五、我们刻意没有做什么（以及为什么）

1. **没有引入 Redis / BullMQ / 独立队列进程**：保持 `packages/core` 零依赖、跨浏览器/Worker/Node 三端同构比堆砌后端中间件值钱得多。
2. **没有对写工具做投机并发（Speculative Parallel Writes）**：求职数据的信任底线是「每一笔改动清晰可追溯、崩溃绝不重放、误操作随时可撤销」。只读并发 + 写入屏障是最优平衡点。
3. **没有宣称「LLM 推理快 100 倍」**：实事求是区分 **本地读取/聚合/缓存 `581×–677×` 加速** 与 **上游 KV-Cache `0%→100%` 前缀稳定 / `92.94%` 多轮可缓存占比（对应真实线上约 `3×–10×` TTFT 提速与最高 90% 成本下降）**。
4. **没有给 Schedules 开放自动发信或自动提交网申权限**：主动助理的价值在于替用户把 95% 的准备做到位，把最后 5% 对外不可逆动作的拍板权永远留给本人。

---

## 六、复现与验证命令

```bash
# 1. 运行 V4.3 并发原语、100 Agent 压测、3 断点 Prompt Cache 与 Schedules 契约测试
npm --prefix backend-ts test -- test/concurrency-and-cache.test.ts

# 2. 运行可复现性能基准（输出 JSON 指标报告）
npx --prefix backend-ts tsx scripts/eval-v43-concurrency-cache.mjs
```
