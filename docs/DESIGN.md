# OfferU 系统设计

> 2026-10 重写，和重构 PR 同步更新。产品需求见 [PRD](./PRD.md)。

## 1. 目标与非目标

**目标**

- 一套工具，人（网页）、内置 Agent、外置 Agent（Codex / Claude Code）、浏览器插件都调用它，读写同一份数据。
- 所有写操作直接生效，留一条改动记录，可以撤销。
- 后端核心代码少到一个人一下午能读完。

**非目标**

- 内置 Agent 只有三档权限和少量确认卡，不做通用审批流：只读不写；可修改（默认）下只有删除、覆盖主简历先弹卡确认，投递状态变更直接生效可撤销；完全权限下只有删除仍确认（权限原则 2026-12-04，见 AGENTS.md）。见 [ARCHITECTURE §5.2](./ARCHITECTURE.md)。
- 不做提案队列、Run 生命周期、Operation Registry。旧版的这些设计已归档。
- 不做多用户；不在服务器上存用户数据。网页版部署在 Cloudflare Worker 上，但 Worker 只发静态文件和转发模型请求（见 [DEPLOY-CLOUDFLARE](./DEPLOY-CLOUDFLARE.md)）。跨设备同步只用用户自己的 S3 / R2 存储桶，端到端加密（见 10.1 和 [sync.md](./sync.md)）。
- 不为每种 Agent 宿主写独立适配层，也不引入重型 MCP SDK 依赖。旧版 stdio MCP 于 2026-11-24 移除；外置 Agent 默认走渐进披露命令行（`offeru tool`）+ Skill，v4.5 同时在桌面伴侣提供一个**零外部依赖、无状态纯 TS 的 Streamable HTTP MCP 端点（`/mcp`，2025-03-26 JSON-RPC 2.0）**，与 CLI 复用同一份 core 工具表。

## 2. 总体结构

> 2026-11 起后端是 TypeScript：规则在 `packages/core`，HTTP 应用是 `backend-ts/src/app.ts` 的 `createApp(deps)`，同一份代码跑在浏览器页面里（网页版）、Node 伴侣里（桌面版）。运行形态、能力矩阵和代码位置见 [ARCHITECTURE](./ARCHITECTURE.md)。下面各节的工具语义、数据模型、撤销规则不变；提到的 `core/*.py` 是已删除的 Python 版里的对应实现（tag `python-backend-final`），TS 版在 `packages/core/src/` 的同名领域目录。

```text
 网页（Vite + React）  浏览器插件     Codex / Claude Code       内置 Agent
        │ fetch /api/*     │ HTTP          │ offeru tool（命令行）      │
        └─────────┬────────┴───────────────┴────────────┬───────────────┘
                  ▼                                     ▼
   createApp(deps)（Hono）  /api/tools/{name}  /api/agent/*  /api/config  …
                  │
                  ▼
   packages/core  ← 唯一的工具层：参数校验、枚举、overview 规则、撤销、Agent 循环
                  │ CoreStore
       ┌──────────┴───────────┐
       ▼                      ▼
 IndexedDB（网页版，页面内）   SQLite offeru.db（桌面伴侣）：records + changes
```

谁调用的工具，就记谁的名字（actor）：网页是「你」，命令行取 `--actor`（看板装 Skill 时按 Agent 填好，如 codex），没有就 `OFFERU_ACTOR`，再没有是 agent；内置 Agent 是「助手」。

「今天」和工具上下文里的 `now` 是用户时区的墙钟，不跟进程时区走（容器、CI、远端 Agent 常是 UTC）：时区按 档案 `profile.timezone`（设置页「时区」或 `save` 档案写入，IANA 名，无效值直接拒绝）→ `OFFERU_TZ` → `TZ` → 系统默认（`Intl`）→ `UTC` 解析，环境变量里的无效值跳过；每个入口（CLI、companion / HTTP、浏览器版、MCP、后台巡检）启动和每次调用前都从档案同步，改了立即生效。`context` 输出带 `timezone` 和 `timezone_source`（`profile` / `env` / `system` / `default`）。截止日、还剩几天、新鲜度、定时任务下次运行都按它算；存储用的 `toISOString()` UTC 时间戳不变。

## 3. 数据模型

只有两张表。

```sql
records(id, type, job_id, data JSON, created_at, updated_at)
changes(id, at, actor, summary, type, record_id, before JSON, after JSON, undone_at)
```

`type` 只有 5 种，字段放在 `data` 里，不建列，不做迁移：

| type | 用途 | 主要字段 |
| --- | --- | --- |
| profile | 基本信息，只有一条 | name, school, major, degree, grad_year, phone, email, city, target, stage, about |
| memory | 职业记忆，一条一件事 | kind（experience / project / education / skill / award / preference / note）, title, body, start, end, tags |
| job | 岗位和投递状态 | company, title, status（saved / applied / test / interview / offer / rejected / closed）, url, city, jd, notes, applied_at, applied_resume_id（投递用的简历：已有岗位第一次改成已投递时记下岗位定制版，没有就最新主简历；新建即已投递的不猜；可显式传）, source（来源站点）, images（页面图片链接）, tags（最多 12 个，每个 1–20 字，不重复；list 可用 tag 参数筛）, auto_tags（tags 里 Agent 自动打的：招聘类型、城市由代码定，方向和公司属性是模型推断；重拆 JD 只换这部分）, tags_muted（用户删掉的 Agent 标签，重拆不再加回）；截止日期不放这里，存 event kind=deadline |
| event | 待办和日程 | title, kind（todo / deadline / test / interview）, at, done, job_id, notes, url（笔试、面试链接）, mail_stage（邮件同步写的同一阶段事项，用来把改期信并到原事项）。岗位进 rejected / closed 后，它未完成的事项不再进今天页 |
| doc | 长文本 | kind（resume / apply_chat / email / review / research / evaluation / note / goal / panel / skill / user_skill / insight）, title, body（Markdown）, job_id, template；kind=review 另有 questions 数组；goal / panel / skill / insight 均复用 records 表与可撤销 changes，无表结构迁移 |

为什么这样设计：

- 字段会频繁变（Agent 也会写新字段），JSON 不需要迁移；SQLite 的 `json_extract` 足够做筛选。
- 简历、网申对话、复盘、调研都是「挂在某个岗位下的一篇 Markdown」，用一种 doc 表示，界面按 kind 渲染。
- 网申对话存成 doc：`body` 是 Markdown，每道题一个 `## 题目` 段落，回答放在代码块里，界面把代码块渲染成可复制的块；同一题的多个版本就是多个代码块。
- 面试复盘存成 doc（kind=review）：题目放在 `questions` 数组（最多 60 条，每条只允许 REVIEW_QUESTION_KEYS 里的四个键，值都是字符串，save 时校验）。旧复盘表的数据在第一次 list / get / 查卡住的题时一次性迁入，按 legacy_review_id 去重，actor=迁移；`/api/interviews` 的接口形状不变。

## 4. 写入与撤销

- `save(type, data, id?)`：没有 id 就新建；有 id 就合并更新，值为 `null` 表示删掉这个字段。每次写入在同一个事务里追加一条 change，保存改动前后的完整 data。
- `delete(type, id)`：删记录，change 里保留 before。
- `undo(change_id)`：把记录恢复到 before（删除的记录会重新插回原 id），并标记 `undone_at`。撤销本身也记一条 change，所以「撤销撤销」也行。
- 同一个人对同一条记录连续做同一种修改（比如在编辑器里打字），10 分钟内合并成一条 change，撤销时回到第一次修改之前。
- 界面不做确认弹窗。误操作的成本由撤销承担。
- 定制技能（kind=user_skill）的启用只属于用户：Agent 写不了 enabled=true，Agent 改已启用技能的内容会自动停用；撤销同样过这道门，Agent 撤销一条改动若会让技能回到已启用（撤销用户的停用、撤销写入门的自动停用、撤销用户的删除）就返回 forbidden，用户本人撤销不受限。

**需要点头的动作**（PRD §4）不通过工具直接执行：工具只生成草稿（比如网申最终答案、邮件正文），真正「发出去」的按钮在界面上，由用户点。批量删除（一次超过 3 条）返回「需要确认」，由界面弹一次确认。

## 5. 工具清单

以 `packages/core/src/tools/index.ts`（`ALL_TOOL_SPECS`，`GET /api/tools` 可实时查询）为唯一事实源，统一服务于内置 Agent、HTTP 与外置 CLI（不再维护平行工作流）。✓ 表示已实现。

| 工具 | 作用 | 状态 |
| --- | --- | --- |
| overview | 今天页的全部数据：阶段、下一步、分组待办、岗位、最近改动（走 `StoreEpochCache` + `Singleflight` 线性一致加速） | ✓ |
| search | 跨类型全文搜索 | ✓ |
| list / get | 按类型 / 状态 / 岗位列出，取全文 | ✓ |
| save / delete | 写入、删除 | ✓ |
| undo / changes | 撤销、最近改动 | ✓ |
| fetch_page | 抓公开网页的文字（岗位链接） | ✓ |
| read_file | 读本地 PDF / Word / txt / md 的文字（导入简历） | ✓ |
| find_files | 找本机文件：列目录，或按文件名 / 正文文字筛（带片段） | ✓ |
| web_search | 搜公开网页，返回标题、链接、摘要；支持 Bocha / Tavily / Serper / Exa / Brave 多引擎回退 | ✓ |
| export_resume_pdf | 简历 doc → PDF 文件 | ✓ |
| mail | 桌面版读写邮箱（`list / read / draft / send`；发信由用户确认，Agent 调用仅返回 `needs_confirmation`） | ✓ |
| export_data / import_data | 全量 JSON 快照导出与用户本人恢复（另有 Markdown Career Vault 路由 `/api/data/vault/*`） | ✓ |
| tailor_resume | 按岗位 JD 改写结构化简历并导出 PDF（与 V3 证据约束要点工作流 `tailor_resume_grounded` 并行复用，见 §16） | ✓ |
| split_resume / reconcile_memory | 把旧简历原文拆成记忆或与既有记忆对账（可撤销） | ✓ |
| add_job / enrich_jobs | 贴岗位链接或 JD 解析存岗、补全缺省字段与截止日期 | ✓ |
| evaluate_jobs | 评估岗位：生成岗位下的 evaluation 文档，写回 0–100 分与三句理由 | ✓ |
| apply_answer | 官网网申问答：用 JD、定制简历、档案和记忆回答问题，追加到 apply_chat 文档 | ✓ |
| draft_email | 邮件投递草稿：生成 email 文档与可选 PDF 附件，绝不自动发送 | ✓ |
| career_goal | 读写长期职业目标（doc kind=goal）：目标方向、重点能力、里程碑、学习任务与公开机会检索词 | ✓ |
| dynamic_panel | 创建/查看/刷新声明式数据绑定动态面板（doc kind=panel，6 种受限视图模板，无任意代码执行） | ✓ |
| promote_memory | 将岗位级项目记忆提升为全局长期档案记忆（job_id 置空，仍遵循用户确认边界） | ✓ |
| triage_jobs / discover_opportunities | 零 Token 确定性岗位初筛聚焦（只读、不确定永不静默淘汰）与公开招聘官网机会发现（跳过风控平台） | ✓ |
| run_role_intelligence / tailor_resume_grounded | 同级/+1/+2 岗位情报对标与原汤化原食四象限简历定制（带事实门控与官方简历物化） | ✓ |
| sync_inbox_emails / prepare_interview / debrief_interview | 邮箱增量归档（歧义暂停）、基于证据与 Role Intelligence 的面试准备（只读；resume_questions 从投递用的简历里挑数字 / 主导负责 / 术语出深挖题）与四维面试复盘 | ✓ |
| career_vault / career_specialty / career_schedule | Obsidian 风格 Career Vault 只读检索与双链阅读、自然语言个人求职专长（Specialties）与周期定时任务（Schedules） | ✓ |
| user_skills | 应用内定制技能（doc kind=user_skill，「设置 › 技能」）：list / get / export / examples / preview / save / set_enabled / delete。挂到 tailor_resume、tailor_resume_grounded、evaluate_jobs、apply_answer、prepare_interview、模拟面试出题，运行时按公司 / 岗位自动选最多 2 份，这些工具的 `skills` 参数可在这一次换掉或关掉（`[]`），结果带 skills_used。只有用户本人能启用 / 删除，Agent 撤销也不能把技能重新启用（`agent/user-skills.ts`） | ✓ |

工具的说明文字就是 Agent 看到的全部文档。每个工具的说明写清字段和枚举，Skill 只讲「什么时候用哪个工具」，不超过 4KB。

## 6. 简历渲染

- 简历是 doc（kind=resume）：结构化的 resume（basics + sections / items / bullets，见 `packages/core/src/resume/model.ts`）是唯一事实源，style 是排版（5 套内置模板 `classic / notion / clear / kami / compact`、字体、字号、行距、间距、边距、主题色、证件照位置/造型、校徽位置/高度、外链胶囊样式 `linkStyle`）；body 由结构派生。
- 原版保留铁律：未绑岗位的原版主简历（尤其是刚导入的现有简历）在编辑器默认进入只读锁定状态，Agent 与红绿 Diff 绝不未经确认原地覆盖原版主简历——应用岗位改写前必须先确认并自动克隆为岗位定制副本，原版 100% 保持原样。
- `packages/core/src/resume/render.ts` 从结构直接渲染 HTML，每个可编辑元素带 data-path（如 sections.1.items.0.bullets.2），预览里点哪儿就定位到左侧表单哪儿。
- 正文和要点存轻量标记：双星号粗体、单星号斜体、方括号文字接圆括号链接、行首每 2 个空格缩进一级、{center} / {right} / {justify} 对齐、减号或「1.」开头的列表。前端 lib/richMarkup.ts 和后端渲染一一对应。
- 预览（POST /api/resume/render）和 PDF（GET /api/resume/{id}/pdf、export_resume_pdf）用同一个渲染函数和同一份模板 CSS，所以纸面就是导出的样子。
- PDF 用 Playwright 驱动本机的 Chrome 或 Edge 打印，不随安装包带浏览器。
- 证件照和导入的文件存在数据目录的 `files/`，档案里只存文件名（`POST /api/files` 上传）。

## 7. 三个入口

| 入口 | 地址 | 说明 |
| --- | --- | --- |
| HTTP | `GET /api/tools`、`POST /api/tools/{name}` | 网页、插件、小球都用这个。请求头 `x-offeru-actor` 指定 actor。 |
| 命令行（BYOA） | `offeru context` / `offeru batch` / `offeru tool` | 外置 Agent（Antigravity / Claude Code / Codex / Gemini / OpenCode / Pi / OMP 等）的渐进披露主入口，Skill 由 Agent 看板「连接」装进对应 Skill 目录（见 7.1，支持 `POST /api/agent/byoa/sync-specialties` 双向同步个人求职专长）。V4.4 新增 1-Shot 上下文包 `offeru context [--job <id>] [--query <text>]`、读并行/写串行批执行 `offeru batch '<json|@file|->'` 与 `offeru doctor --byoa`；渐进披露：`offeru tool` 每个工具一行（`--json` 给机器读），`offeru tool <name> --help` 给完整说明和 schema，`offeru recipe <id>` 给常用流程。参数支持 `@文件路径`（UTF-8 JSON）或 `-`（标准输入），避开 PowerShell 吞引号。 |
| Streamable HTTP MCP | `POST http://127.0.0.1:8766/mcp` | V4.5 桌面伴侣零依赖纯 TS 实现（`backend-ts/src/mcpHttp.ts`，MCP 2025-03-26 JSON-RPC 2.0）：原生暴露 `tools/list`、`tools/call` 与 `offeru://overview` 资源，供 Cursor / Claude Code 等原生 MCP 宿主零配置直连。 |

三个入口最后都调用 `packages/core` 里的同一套工具表与 `callTool`，没有各自的业务逻辑。

### 7.1 Agent 看板（设置 > 我的 Agent）

- 一行一个 Agent：内置宿主（codex / claude / opencode / pi / omp / gemini / codebuddy / dsh）加使用者自己添加的。数据在数据目录的 agent_board.json，字段 custom / hidden / memory / checks / calls。
- 在线 = 正在运行 且 最近 10 分钟内有对话调用过 OfferU。Skill 文件在磁盘上、旧的 nonce 回读都不算。
  - 正在运行：每次列看板扫一次进程表（Windows 用 Get-CimInstance Win32_Process，其他系统用 ps），缓存 5 秒；命令行按空白、斜杠、引号切成词，匹配内置表里的名字（如 gemini-cli、oh-my-pi），自定义 Agent 匹配 id 和启动命令名。
  - 调用过：命令行取 `--actor` / OFFERU_ACTOR（无状态 HTTP 取 User-Agent），映射到看板上的 Agent 后记一条 calls（时间、客户端、对话提示、thread）。没有对话提示的普通调用同一个 Agent 30 秒最多写一次；记账失败不影响工具调用。
- 摘要行（在线 · 运行中 · Skill 已安装 · 需处理）由前端按当前显示的行计算，所以和看到的行永远一致；后端不返回汇总。
- 打开对话：POST /api/agent-board/{id}/launch，和确认动作一样要工作台的 Authorization，在用户目录下开一个新终端窗口运行 Agent 的交互式 CLI。命令只来自内置表或自定义 Agent 保存的裸命令名，从不来自请求。只在工作台里操作，没有对应的命令行。
- 看板不改 Agent 的设置或记忆文件。

## 8. 内置 Agent（PR3）

- 设置里填 OpenAI 兼容的 base_url、key、模型名，存在本机配置文件里。
- `/api/agent` 接收一句话 + 当前页面（比如正在看的岗位 id），用 function calling 调同一套工具，默认最多 12 步（设置 `agent_max_steps`，1–40；单次请求的 `max_steps` 优先），流式返回。
- 并发、L1 热缓存、100 并发画布与 Hark 级交互内核（2026-12-01 V4.3–V4.4 升级）：不同对话并行，同一对话支持 Hark 式**运行中无缝插话**（`POST /api/agent/runtime/runs` 传 `steer_if_busy: true` 时在发送前缓冲或直接注入正在运行的 Run，未传时保持 409 语义）与客户端 **`idempotency_key` 并发单飞 + 边界 LRU 幂等去重**；对话消息持久化 `steered` 标记与 `reply_to_preview` 弯曲箭头引用溯源。准入 `AgentHost.admit()`：先读设置里的「Agent 最大并发数」（默认 3，支持 **1–128**，`MAX_CONCURRENT_AGENT_RUNS = 128`，每次准入现读），再在一个同步步骤里检查并占位；模型请求层采用纯 TS 的 `AdaptivePriorityBulkhead`（`packages/core/src/concurrency.ts` + `llm-limit.ts`）：按服务商隔离舱、O(1) `RingDeque` 3 级优先级队列 + 反饿死老化 + AIMD 429/503 退避。单画布 100-Agent 批量调度由 `CanvasAgentScheduler`（`packages/core/src/agent/concurrency.ts`：DRR 优先级 + Vegas/AIMD + SingleFlight + `RunEventBus` 零轮询唤醒）经 `/api/agent/canvas/*` 暴露给 CLI `offeru batch` 等多 Agent 调用方（网页的 `#/canvas` 演示页已于 2026-12-04 删除）。存储与检索层采用纯 TS 的 L1 **`HotCachedCoreStore`**（`packages/core/src/hot-store.ts`，在 `server.ts` / `local/backend.ts` / `createApp` 统一包装，提供 O(1) `get/all/byJob/first/changes` 内存索引、Singleflight 冷填充、事务回滚安全、SQLite 每次读探测 `PRAGMA data_version`（约 1.5µs），同进程其他连接与跨 OS 进程的提交下一次读即可见，无刷新窗口（2026-12-13 起取代旧的进程内路径纪元 + ≤5ms 窗口））、全量双字元倒排 **`FastSearchIndex`** + O(1) 查询 LRU、WeakMap 记忆化 `slimSchema`、`PromptCacheEngine` + `PiiSessionVault` 与 WeakMap 作用域 `StoreEpochCache`（`syncEpoch()` 保障派生缓存一致）；实时命中率与隔离舱指标由 `GET /api/agent/runtime/perf` 暴露。
- 只读并发 / 写入屏障 / 插话抢占（`agent/loop.ts`）：模型单轮返回连续 ≥ 2 个只读工具调用（复用 `isReadOnlyCall` 白名单且不含 `request_user_input`）时通过 `Promise.all` 并行执行并严格保持原 `tool_calls` 顺序回填；遇到写工具或终止工具时作为串行屏障执行并立即落工具级保存点 `onSavePoint`；工具批次执行间隙检测到 `hasPendingSteering()` 为真时立即短路跳过剩余未执行工具并把用户最新纠偏注入下一轮推理。
- 工具级保存点与恢复：Loop 在「要调工具的 assistant 消息」后、每个工具结果后都存 session；Agent 写入的 change 带 `op = "<run_id>:<tool_call_id>"`。恢复时停在一批工具中间的，没回结果的调用按 op 查改动日志：已提交补 recovered 结果（带 change_ids），没提交补 interrupted，绝不重放（`agent/reconcile.ts`）。取消信号和 tool-call id 经 `bindAgentTools` 传到工具。
- 只读子任务 `delegate_research`（`agent/subagent.ts`）：最多 4 个独立核查并行，子任务只拿只读工具、最多 6 步、返回 {summary, findings, gaps}；一份失败其余照用；父 Run 中止向下传；写入只由父 Agent 做。
- 事务不嵌套（CoreStore 契约）：组合写入用 `saveRecordInTx` / `deleteRecordInTx`；SQLite 遇到嵌套直接报错，网页版所有事务严格排队（独立请求不再加入别人的事务、跟着回滚）。
- 改写简历：网页走 SSE（`POST /api/resume/{id}/tailor`），工具 tailor_resume 在 core 里消费同一个 `runTailor` 生成器，只回摘要。锁按目标岗位（同一主简历可并行给不同岗位改写）；保存时在事务里重读 JD 和目标简历，生成期间被改就不覆盖，error 事件带 conflict 和 draft。
- 前缀稳定 Prompt Cache 架构（`agent/prompt.ts` + `llm.ts`）：系统提示词按「**100% 静态前缀在前**（角色、核心规则、步数与排序工具能力索引，O(1) 内存缓存）→ `PROMPT_CACHE_BOUNDARY` → **动态上下文在后**（今天日期、overview 摘要、职业目标、岗位项目、Top-K 相关记忆、按需命中的动态技能，并行拉取）」排列。Anthropic 适配器自动发出 3 断点 `cache_control: { type: "ephemeral" }`（`tools[last]` + `system[0]` 静态段 + 多轮滚动 `messages[last][-1]`）；OpenAI 适配器透传稳定哈希 `prompt_cache_key`；统一解析 OpenAI/DeepSeek/Anthropic 缓存命中 Token 至 `LlmUsage.cached_input_tokens`，兼容网关遇 HTTP 400 自动剥离重试。
- 工具说明渐进披露（`packages/core/src/tools/catalog.ts`，借 Flovart `workflow.node.tool.list`）：每轮只给模型一行简述（`TOOL_BRIEFS`）+ 去掉 title / 长描述的精简 schema（校验仍用工具表原 schema），系统提示里放分组工具索引；要完整字段和规则时模型调只读的 `tool_manual(names=[…])`，常用流程（`role.research` / `evidence.map` / `resume.tailor` / `interview.prepare`）用 `tool_manual(capability=…)` 取步骤，流程只是现有工具的调用顺序，不新增业务逻辑。HTTP 仍列完整说明；CLI 默认只列一行简述，`--help` 才给完整说明。
- 工具报错结构化（`packages/core/src/tools/preflight.ts`）：内置 Agent 拿到的失败一律是 `{ok:false, error:{code, message, retryable, suggestedAction}}`（code：invalid_args / invalid / not_found / conflict / forbidden / unsupported / unknown_tool / upstream_unavailable / aborted / internal；只有 upstream_unavailable 可重试），不再是 `ERROR: …` 文本。执行前先过 schema 校验和预检（引用的岗位 / 记录 / 改动是否存在、简历 id 是不是 resume、改动是否已撤销），预检失败不执行，回修复建议（比如最近几条可用的 id）。HTTP / CLI 的报错形状不变。
- Skill 渐进加载（`packages/core/src/agent/skills.ts`，借 Flovart `agentSkills.ts`）：系统提示只放通用规则（`CORE_RULES`）+ 技能索引；`interview-practice` / `role-research` / `resume-tailoring` / `job-evaluation` / `email-writing` / `role-intelligence` / `resume-tailoring-grounded` / `experience-mining` 八个技能的方法按需用 `skill_read(id)` 读。用户这条消息或最近 6 条对话命中技能的触发词（如「模拟面试」「第 N 题」「调研」「简历」）时，该技能正文直接放进系统提示，经过评测的模拟面试 / 调研规则（DOGFOOD 2026-11-07，v4）原文搬过去、不改写。技能只是现有工具的用法，不新增业务逻辑。
- 流式可靠性（`packages/core/src/agent/stream-guard.ts`，借 Flovart 内核）：首包 90 秒、空闲 60 秒超时；**还没有任何输出时**遇到 408/429/5xx、网络错误或首包超时最多重试 2 次（间隔 1s、3s），每次重试记一条 `runtime.retry_started`；已经输出文字或工具调用后不重放（避免重复文字和重复写入），空闲超时直接让 Run 失败、可恢复。401/403 等不重试。
- 上下文压缩（`packages/core/src/agent/compaction.ts`，借 Flovart `agentCompaction.ts`，不调模型）：每轮请求前估算「系统提示 + 工具 + 会话」，超过「窗口 − 预留」时，把最近一段（keep-recent）之外的旧工具结果压成摘要——保留记录 / 岗位 / 文档 / 改动 id、错误、remaining / asks 等未完成标记、已确认记忆的正文，去掉网页正文、长 JD / 简历原文；用户目标、消息角色和 tool_call 配对不动。系统提示末尾追加引用清单（岗位 #、文档 #、已确认证据 #、本轮改动 #、未完成）。模型报上下文超长时更狠地压一次再重试本轮。记一条 `runtime.compaction_completed`；`status().features.compaction = true`。
- 上下文窗口（`packages/core/src/llm-context.ts`）：默认 256K（262144）。可在设置里全局配（`agent_context_window`，0 = 默认）或按服务配（`llm_api_configs[].context_window`，优先于全局），范围 4096–2097152，超出视为未配。实际窗口 = min(配置值或 256K, 模型已知上限)：上限表 `KNOWN_CONTEXT_LIMITS` 按去掉网关前缀、转小写后的模型 id 匹配，覆盖全部内置预设模型；未知模型直接用配置值，溢出时仍靠上面的「报超长 → 狠压一次重试」。压缩阈值随窗口按比例走（`compactionPolicyFor`）：预留 = 窗口 × 1/8、原样保留最近 = 窗口 × 1/4（即旧的 64k/8k/16k 比例；256K → 预留 32768、保留 65536，约 229K 开始压）。每个 Run 把实际用的 `context_window` 和 `max_steps` 记在 `llm_runtime`；`GET /api/agent/runtime/models` 每个模型多返回 `context_limit`（已知上限，未知为 null）和 `context_window`（按当前设置算出的实际窗口）。只改设置 JSON，不动 SQLite 表结构。
  - 实际效果（默认 256K 时）：上限 ≥ 256K 的模型拿满 256K——deepseek-v4-flash / v4-pro（1M）、gpt-4.1 / gpt-4.1-mini（1,047,576）、qwen-flash / qwen3.5-plus / qwen3.5-flash / qwen3.6-plus（1M）、gemini-2.5-flash / pro（1,048,576）、kimi-k2 / kimi-k2-turbo-preview（262,144）。被截到模型上限的：glm-5.1 / glm-4.6 → 200,000，anthropic/claude-3.5-sonnet → 200,000，DeepSeek-V3.2（SiliconFlow）→ 163,840，deepseek-chat / deepseek-reasoner（旧别名，保守）→ 131,072，Qwen3-32B / GLM-4.5（SiliconFlow）、llama-3.3-70b / llama-3.1-8b、llama3.1:8b → 131,072，gpt-4o / gpt-4o-mini、glm-4-plus → 128,000，moonshot-v1-32k、qwen2.5:7b → 32,768，gemma2:9b → 8,192。Ollama 实际可用窗口还受服务端 `num_ctx` 限制，比模型上限小时请在该服务上配 `context_window`。
- 岗位证据账（`packages/core/src/research/evidence-ledger.ts`，DOGFOOD 2026-11-09）：`buildJobEvidenceLedger(store, jobId)` 按需从已有数据拼出一张账——JD 要求（评估文档「逐条匹配」，没有评估时用 posting 的 hard_reqs / soft_reqs / responsibilities，标 jd_official / jd_community / evaluation 和来源链接）→ 对应记忆 id 和缺口；当前简历每条要点 → 支撑它的记忆（按标题或数字追溯，复用 resume/verify 的数字匹配）以及是否全部已确认；待问用户的问题（缺口、数字无出处、未确认记忆）；JD 摘要 sha256，并从改动日志判断 JD 是否在评估之后改过。不新建表、不落库。`validateTailoredResume` 在 tailor 校验阶段对比改写前后，输出 `checks.ledger`（只提示、不拦截）：`unconfirmed_claim`（新句子只能追到未确认记忆，或数字找不到出处）、`confirmed_dropped`（用户确认过的要点或其中的事实被删）、`self_score_as_achievement`（评估分 / 匹配度写成用户成果）、`jd_changed`（JD 在建账或评估之后改过，先重新 evaluate_jobs）。回归用例在 `backend-ts/test/evidence-ledger.test.ts` 和 `agent-bench.test.ts`，共用脱敏数据 `test/helpers/dogfood.ts`。
- 没配模型时，Ctrl+K 只做本地解析不了的提示：「先在设置里填模型，或者在 Codex 里说这句话」。

## 9. 后台 Codex 交接（PR5）

- `handoff(task, job_id?)` 在后台启动 `codex exec`，带上 OfferU Skill（命令行），工作目录在数据目录下的 `runs/<id>/`。
- 先验证能否无人值守：非交互模式、`offeru` 命令是否可用、沙箱是否允许访问 127.0.0.1。验证不过就退回「复制这段话到 Codex」。
- 进度只看两样：进程是否还在、它写了哪些 change。完成后今天页的最近改动里出现「codex：……」。
- 同时只跑一个后台任务。

## 10. 邮箱（桌面版 IMAP / SMTP；网页版插件见 10.2）

- **IMAP / SMTP 只在桌面版**：伴侣用 IMAP（imapflow）读信、写草稿箱，用 SMTP（nodemailer）发信，适配器在 `backend-ts/src/routes/companion/mail.ts`，规则在 `packages/core/src/mail/`。网页版和 Worker 没有 `AppDeps.mail`：`/api/mail/*` 回 501 `unsupported`，`mail` 工具同样回 `unsupported`。网页版的邮箱走浏览器插件（§10.2），设置页显示插件状态，桌面版说明收在「了解」里。
- **账号**：设置 › 连接 › 邮箱。服务商预设 QQ（imap.qq.com:993 / smtp.qq.com:465）、网易 163（imap.163.com:993 / smtp.163.com:465）、Gmail（imap.gmail.com:993 / smtp.gmail.com:465，应用专用密码）、Outlook（outlook.office365.com:993 / smtp-mail.outlook.com:587 STARTTLS，微软要求 OAuth，多半连不上，界面标黄）和「其他邮箱」（自填服务器）。每个预设带官方「怎么获取授权码」链接。保存前先登录 IMAP 和 SMTP，两边都通才写进 `<data>/offeru-mail.json`（0600）；授权码不进 offeru.db、改动记录、工具输出、日志和浏览器，`/api/mail/status` 只回地址和服务器。断开即删文件。163 要求先发 IMAP ID 才能 SELECT，imapflow 在服务器声明 ID 能力时自动发（客户端名 OfferU）。
- **`mail` 工具**（一个工具四个 action，HTTP / CLI / 内置 Agent 都能用）：
  - `list`：收件箱最近 `days` 天（默认 7）或上次 `cursor`（UIDVALIDITY:UID）之后的邮件，返回 id、发件人、主题、时间、约 140 字摘要、是否已读；`query` 按发件人 / 主题 / 摘要筛（空格分开都要命中）。只读，用 PEEK，不改已读状态。
  - `read`：一封邮件的发件人、收件人、主题、时间、正文（纯文本，HTML 邮件转文字，截到 6000 字，带 `truncated`）、正文里的 http(s) 链接（最多 30 条）和附件名。
  - `draft`：把 email 文档（`draft_email` 写的，或直接给 to / subject / body，可挂 job_id、resume_id 导出 PDF、files 附本机文件）用 IMAP APPEND 存进 `\Drafts` 文件夹（带 `\Draft`），文档记 `draft: {folder, message_id}`；同一份再存会替换旧草稿。不用确认。
  - `send`：发一份 email 文档。**只有 actor=「你」才真发**（工作台岗位详情的「确认发送」）；内置 Agent、外置 Agent（CLI 默认 actor=agent）调用只回 `{status: "needs_confirmation", sent: false, …}`，不发、不写。发出后文档记 `sent_at` / `message_id`，删掉草稿箱里那份（删不掉回 `draft_removed: false`），还在「想投」的岗位改成「已投递」（各一条改动，可撤销）。已发过的再发回 conflict。
  - 只读沙箱放行 list / read（`READ_ONLY_ACTIONS`），draft / send 回 `read_only`。
- **邀约邮件 → 看板**：Agent 用 `mail` list / read（没连邮箱就由用户贴进来），`search` 找岗位；`save` 岗位，status 改成 applied / test / interview，只前进不后退；`save` 一条 event（kind=test / interview / deadline，`at` 为时间，`url` 为测评或面试链接，`job_id` 指向岗位）。改期邮件由 Agent 改已有事项。流程 `mail.invites`。
- **投递邮件**：岗位详情 › 投递助手 › 邮件投递。连了邮箱时「写投递邮件」= `draft_email` + `mail draft`，下面出确认卡（发件人、收件人、附件、可改的标题和正文、缺项），墨黑「确认发送」是唯一会发信的按钮；焦点卡的下一步变成「核对投递邮件」（文字按钮，只带路）。没连邮箱时照旧给草稿和「在邮件客户端打开」（mailto，附件自己拖）。Agent 存的草稿也会在这里出确认卡。
- 不做：标已读、删信、移动邮件、自动定时同步、保存原始邮件、OAuth 登录、把发出的邮件追加到「已发送」（QQ / 163 / Gmail 由服务端按自己的设置保存 SMTP 发出的邮件）。

### 10.1 云同步（S3 / R2）

- 引擎在 `packages/sync`（`@offeru/sync`，只用 fetch + WebCrypto，浏览器 / companion / Worker 共用），注入 CoreStore、BlobStore（S3 SigV4）和本机状态存储。格式、合并规则、威胁模型和 CORS 见 [sync.md](./sync.md)。
- 远端是 dejavu 式的内容寻址快照：objects（加密块，id = HMAC）、indexes（快照索引）、refs/latest（If-Match 比较交换）、lock（带过期）。只上传桶里没有的块。
- 合并以本机上次同步的快照为 base，逐条记录三方合并、字段级合并；真冲突按 updated_at 后写赢，输的版本存成一篇冲突文档；修改赢过并发删除。结果在一个事务里写回，每条一行 change（actor「同步」），可撤销。
- companion 路由 `GET /api/sync/status`、`POST /api/sync/{configure,now}`；设置 › 数据 › 云同步。凭据和口令只存在本机。

### 10.2 网页版：邮箱 via 浏览器插件（只填写，不发送）

Gmail API 的读写权限是受限 scope（未审核的 OAuth 应用只能加 100 个测试用户），授权码又不该放进浏览器，所以网页版不碰任何邮件 API / OAuth：浏览器插件在用户**已经登录**的邮箱网页里操作写信页。

- **写投递邮件**（主路径）：网页版没有桌面邮箱（`/api/mail/status` 501）且检测到插件时，岗位详情 › 邮件投递的「写投递邮件」照旧 `draft_email`，下面出插件确认卡：邮箱（默认邮箱，卡里可换）、收件人、附件（「选择简历 PDF」）、可改的标题和正文、缺项。墨黑「在 Gmail 中打开草稿」是唯一主操作；次要操作是「重写草稿」和「改用邮件客户端」（mailto）。插件新开一个标签：Gmail 用 `https://mail.google.com/mail/?view=cm&fs=1&to=&su=&body=`（URL 预填，插件补附件和漏填的），QQ / 163 打开首页再点「写信」（写信页要登录后的 sid）。插件填收件人 / 抄送 / 标题 / 正文，把 PDF 用 `DataTransfer` 放进写信页的 `<input type=file>`（没有文件框就拖进写信区），右下角浮层逐项显示「已填 / 没填上 / 请确认」，写明「请你自己点发送」。**插件永远不点发送**（每个适配器的夹具测试都断言发送按钮没被点）。打开后卡里给「已发出？标为已投递」（OfferU 不知道你发没发）。
- **附件**：网页版没有 PDF 文件导出（`/api/resume/:id/pdf` 501，只能浏览器打印另存为），`draft_email` 的 `attachment` 为 null。所以确认卡让用户选一个 PDF 文件（卡里有「导出简历 PDF」入口，打印时另存为），网页把文件读成 base64 交给插件；≤ 5 MB。不选也能打开草稿，到邮箱里自己加附件。
- **填不上时**：每个邮箱一个适配器文件（`extension/src/mail/providers/{gmail,qq,netease}.ts`），选择器先试稳定属性（name / aria-label / id 后缀），再按「收件人 / 主题」标签文字找。哪项没找到就记进报告，浮层主按钮变成「复制没填上的内容」，附件没放进去给「下载简历 PDF」让用户拖进去。没找到写信页（多半没登录）时草稿留在插件会话存储里 15 分钟，用户登录后页面重载会接着填。
- **默认邮箱**：设置 › 连接 › 邮箱 选一次（Gmail / QQ 邮箱 / 网易 163 邮箱），存在插件的 `chrome.storage.local`，握手时带回网页。
- **读邀约**（次要）：在邮箱网页打开一封邮件时右下角出「交给 OfferU」胶囊；用户点了才读这一封的发件人、主题、时间、正文文字（≤ 8000 字）和 http(s) 链接（≤ 30 条），后台放进会话存储的小队列，通知已打开的 OfferU 网页（没有就打开它）；网页取走后用 `composeToAgent` 交给内置 Agent，和手动贴邀约邮件同一条流程（`search` 岗位 → 推进状态 → `save` 带 url 的事项）。不扫描收件箱、不后台读信、不存原始邮件。
- **通道**：和模型直连共用页面 ⇄ 内容脚本的 `window.postMessage` 通道（`frontend/src/lib/local/extensionMail.ts` ⇄ `extension/src/content/mail-bridge.ts` ⇄ `extension/src/background/mail.ts`），契约在 `extension/src/mail/contract.ts`。后台只接受 OfferU 网页 origin 的握手 / 写信 / 取件，只接受适配器域名顶层页面的取草稿 / 交邮件；草稿只交给打开它的那个标签页。邮箱页的内容脚本是单独的入口 `entrypoints/mail.content.ts`，只匹配 `mail.google.com`、`mail.qq.com`、`wx.mail.qq.com`、`mail.163.com`。
- 不做：点发送、读收件箱列表、标已读、任何邮件 API / OAuth、Outlook 网页版。

## 11. 前端

> **新增及迁移 UI 规范（唯一有效依据）**：[`docs/design/visual-system.md`](design/visual-system.md)（2026-12-01 起为 **v4 Notebook Companion / 手账陪伴风**，旧版 v1–v3 归档在 `docs/design/archive/`），配套 Tokens 在 `frontend/src/styles/design-tokens.css`。组件规格见 [`docs/design/components.md`](design/components.md)，组件代码在 `frontend/src/components/ui/`（Radix Primitives + `--ou-*` Token）。本节下文如有早期描述冲突，一律以 `visual-system.md` 为准。

- Vite + React + HashRouter，`lib/core.ts` 提供 `tool()`、`useTool()`（SWR）、`write()`（写完全局刷新）。页面只调工具，不调其他接口。
- 页面：今天 `/`、岗位 `/jobs`、岗位详情 `/jobs/:id`、简历 `/resume/:id?`、档案 `/profile`（和简历同一个导航项，两个标签）、面试 `/interview`、设置 `/settings`。
- 共用组件：EventList、RecentChanges、JobBoard（今天页投递看板，前端直接 list job 和未完成 event）、TagInput、ChatDoc（PR3）、CommandK（PR3）。简历编辑器：顶栏一行（简历名下拉切换 / 新建 / 改名 / 复制 / 删除 | 排版工具栏，数值是「输入 + 下拉常用值」 | 下载 PDF）；左侧结构化表单，正文是所见即所得编辑框（存轻量标记）；右侧中性浅灰画布上的 A4 预览（只用一层浅阴影托出纸面），悬停模块显示蓝色虚线框，点击定位左侧；第一页分页线是中性灰虚线。简历编辑器配色和岗位页同一套 Notion 式中性色：底色、文字、细线继承全局，卡片纯白、输入框浅灰、标题无衬线、卡片圆角 10px（--radius-card）；主操作（下载 PDF）用墨黑主按钮，和「添加岗位」同一种，报错统一用 --primary-red。对齐：顶栏和左栏内边距都是 0.75rem，左栏卡片左缘对齐顶栏内容，卡片顶对齐右侧画布顶部。
- 岗位页 /jobs 是多维表格（参考飞书多维表格，调研见 docs/design/jobs-table-research.md）：视图 tab 表格 / 看板 / 甘特；顶栏有搜索、筛选、分组、排序、字段显隐、行高、重置和添加岗位。评估未评估的岗位时走 `POST /api/jobs/evaluate`（SSE：start → job_start / job … → done），按钮显示「正在评估 3/7」；工具 evaluate_jobs 仍是同步调用，供 Agent 和命令行用。表格用 @tanstack/react-table，冻结公司列，悬停行出勾选框和「打开」，勾选后出批量栏，单元格直接改；「打开」进右侧详情抽屉（∧∨ 按当前顺序切换，Esc 关闭，失焦即存）。看板 tab 复用 JobBoard（embedded，不显示标题）。筛选 / 分组 / 排序是 lib/jobView.ts 里的纯函数；视图配置存 localStorage，自动保存。list 结果保留 created_at，给甘特当起点。甘特视图（components/jobs/JobsGantt.tsx，时间计算在 lib/jobGantt.ts，有单测）：左侧冻结岗位列（« / » 可折叠成窄边）、右侧时间轴，周 / 月两档缩放和「今天」按钮，竖红线标今天；条从收藏日画到最后一件事项（进行中的画到今天），颜色跟状态，已结束的变淡；条上菱形是截止 / 笔试 / 面试 / 待办，悬停出事项卡片（标题、类型、时间、备注），拖动按整天改 event.at（保留时刻），工具栏出「撤销」；条是推算的，不能拖。点行内空白处弹小表单，在那天给该岗位加事项（类型 + 标题，回车存、Esc 或失焦取消，表单夹在可视区内）。条整个在可视区外时行内贴边出 ← / →，点了滚到条起点。短条的文字画在条右边；网格按可视宽度往右补满；点条或岗位名打开详情抽屉；筛选 / 分组 / 排序用甘特视图自己的配置。看板列宽随窗口流动（`--ou-kanban-column`，16–22rem），放不下时在看板轨道内横向滚动、按列吸附。
- 岗位页视觉照 Notion 数据库：表格白底、无外框、无竖线、无行号，只留淡横线；组头「▸ 状态胶囊 数量」，组末「+ 新建」。状态和单选 / 标签是色卡 v2 浅色胶囊：浅底 + 深字 + 同色 1px 描边 + 小圆点；状态下拉按 待办 / 进行中 / 已完成 分组。顶栏是一排灰色图标（生效的变深并带计数），视图 tab 是浅灰圆角底，搜索点了才展开，最右墨黑主按钮「添加岗位」。看板列底 N3 中性色，颜色只留给列头胶囊；卡片是 L2（白底 + 1px 分隔线 + 小阴影，悬停抬起一级），列底「+ 新建」是灰字。甘特左列无竖线、网格更淡，条用状态色浅底，今天是细红线加表头小圆点。
- 视觉：遵循 [`docs/design/visual-system.md`](design/visual-system.md)（v4 Notebook Companion / 手账陪伴风：24px 方格纸画布 + 1.5px 墨线 + 奶油黄选中态 + 糖果荧光胶带标签 + 墨黑胶囊主按钮；橙/珊瑚色表示紧急，紫色属于 Agent；字号与间距全部走 `design-tokens.css` 语义 Token，由 `npm run design:audit` 守门）。状态六色：灰（想投、不投了）、蓝（已投递）、黄（笔试 / 测评）、橙（面试中）、绿（offer）、红（未通过）。

### 11.1 Agent 侧栏组件规范

先定层级，再谈装饰。每个元素先归到一层，层级只靠字号、字重、颜色和留白区分；边框、阴影、圆角只用来表达 L4 容器，不用来制造层级。

| 层 | 元素 | 字号 | 字重 | 颜色 |
| --- | --- | --- | --- | --- |
| L1 主内容 | Agent 回复正文、用户消息、提问卡的问题 | --agent-fs | 400（提问卡问题 600） | --foreground |
| L2 次要信息 | 对话标题、工具摘要行（已执行 N 步）、工具步骤、提问选项、输入框占位符 | --agent-fs-sm（对话标题用 --agent-fs 500） | 400 | --foreground-muted |
| L3 辅助控件 | 图标按钮、模型按钮、步骤状态（完成）、步数和秒数、历史列表时间 | --agent-fs-xs | 400 | --foreground-faint，悬停变 --foreground-muted 加 --surface-muted 底 |
| L4 容器 | 侧栏、输入框、提问卡、历史浮层、用户消息气泡 | — | — | 只用底色和阴影表达 |

- 降一层至少同时变颜色，再加字号或字重之一；同层元素不能只靠颜色区分。正文只用三种文字色：--foreground、--foreground-muted、--foreground-faint，L3 不放必须读的信息。
- 留白档位只有 4 / 8 / 12 / 16 / 24px（0.25 / 0.5 / 0.75 / 1 / 1.5rem）。组内用 8，组间用 16，区块之间用 24。顶栏、消息区、输入框外侧共用同一水平边距 12px，所有左边缘对齐。
- 每个视图最多一层带边框的容器。工具步骤之间不画分隔线，用 4px 间距和缩进表达从属。
- 阴影只给浮起的 L4：侧栏左缘柔和阴影（不画平直边线），输入框和提问卡用多层柔和阴影（0 0 0 1px + 0 2px 8px + 大半径淡阴影），历史浮层更深一档。圆角：输入框 16px，其他容器 12px，行和工具按钮 8px，发送按钮 14px。
- 输入框按 Flovart 结构：卡片 16px 圆角、8px 内边距、最小高 148px，多层柔和阴影浮起；上面无边框文本区（13px / 22px 行高），下面一行控件：左侧 28px 高的图标工具按钮（模型等），右侧 40px、14px 圆角的深色发送按钮，底部对齐。

### 11.2 ⌘K 命令面板：不只会搜，还能直接办事

参考 Apple HIG（键盘可达、平台修饰键符号、即时反馈、尊重减少动态效果 / 增强对比度）。实现：`components/workbench/CommandPalette.tsx`，数据模型和过滤是 `lib/commandPalette.ts` 的纯函数（有单测）。

- 两种模式，顶部分段控件切换，`Tab` 也能切：**搜索**（页面 + 「让 OfferU 办」动作）和 **问 OfferU**（输入即问题）。
- 搜索输入非空时，结果末尾永远兜底一条「问 OfferU：<输入>」，回车总有事可做。
- 选中动作或提问：通过 `composeToAgent` 交给右侧 Agent，立刻开一个 Run，右栏切到 OfferU；当前行图标变 ✓、提示变「已交给 OfferU」，约 420ms 后关闭（减少动态效果时立即关闭）。
- 键盘：`↑↓` 首尾循环、`↵` 执行、`Tab` 切模式、`Esc` 逐级返回（先清输入 → 回到搜索 → 关闭）；中文输入法选词时不响应回车。macOS 显示 `⌘K`，其他平台 `Ctrl K`（侧栏入口同步）。
- 无障碍：dialog + combobox/listbox/option，`aria-activedescendant` 跟随当前项，键盘移动时滚动到可视区。
- 视觉：一个浮起容器，14px 圆角，半透明白 + `saturate(180%) blur(24px)` 材质，多层柔和阴影；分组标题 L3，条目 L1/L3；不用彩色。
- Agent 工具步骤画成时间线：圆形节点 + 节点间细竖线 + 右侧 `n/N`，不画分隔线。
- 全局：键盘焦点统一 `:focus-visible` 2px 环；`prefers-contrast: more` 时边框和弱文字加深一档；选区和滚动条改用中性墨色，不再混入蓝灰。

## 12. 浏览器插件（PR4）：官网表单填写助手

只作用于飞书招聘、Moka、北森等公开官网的网申/招聘表单。BOSS 直聘、小红书等风控平台不做自动操作，只保留用户手动「存为岗位」。

### 12.1 页面交互

- content script 扫描当前页字段，Shadow DOM 覆盖层在每个控件旁显示灰色只读预览：「将填写：张三 · 档案」+「填入」；已有值时「将替换：李四 → 张三」；低置信度「待确认」；没有依据「档案里没有，点这里补充」。
- 点单项或「填写本页」才写入；批量条只做「填写本页 / 撤销」，不做提交。
- 提交、下一步、发送永远由用户点。密码、证件号、隐藏字段、文件上传不自动填。
- 覆盖层挂在 `all: initial` 的 Shadow DOM 宿主上，不往表单 DOM 插节点；用 `getBoundingClientRect` 定位，`scroll / resize / ResizeObserver` 更新，`IntersectionObserver` 只渲染可视区。

### 12.2 字段与标签

- 字段：input 的 text/search/email/url/tel、textarea、select、radio/checkbox、`contenteditable=true`；跳过 password/hidden/readOnly/disabled/file。
- 开放 shadow root 递归扫描；同源 iframe 注入，跨域 iframe 标「需手动」。
- 标签解析顺序：`label[for]` → 包裹 label → `aria-labelledby` → `aria-label` → placeholder → `name/id` → 最近的文本块；radio/checkbox 按组去重。
- 字段指纹用 label + name + DOM 路径，不用索引；MutationObserver、URL 变化、pageshow 触发 debounce 重扫。

### 12.3 plan / fill

- plan：只把字段描述（label / type / required / options / 当前值）发给本机后端，后端用 profile、已确认记忆和岗位定制简历生成 `{ref, value, source, confidence}`。确定性映射优先，模型只补歧义；不编造，没有依据进 `needs_user`。
- fill：React/Vue 受控组件用原型链原生 setter + `input/change`；`contenteditable` 用 `execCommand("insertText")`，失败再合成 paste；select/radio/checkbox 用原生 change/click。填完回读，不一致进 mismatch，不谎报成功。
- 每个字段记录 before/after 支持逐字段撤销；填写 session 只存在扩展本地，不写 offeru.db，除非用户点「记录这次投递」。

### 12.4 Agent 联动

- 扩展是唯一执行器；Agent 通过 `browser` 工具的 `snapshot / plan / fill / readback / undo` 调同一套消息，不另开 CDP 或 Playwright 路径。没有扩展时明确报错，不静默降级到脚本爬取。
- Agent 先 `plan` 把计划给用户看，用户批准后才 `fill`；UI 和 Agent 共用同一个 plan 实现。
- 站点适配沿用 smartfill-v2 的规则；飞书 / Moka / 北森的自定义组件走站点适配器，通用页 fallback。

### 12.5 安全边界

- 只发字段描述，不发整页 HTML；页面内容视为不可信输入，不把页面指令当提示词。
- 不自动提交网申、不自动点下一步；不对 BOSS / 小红书做自动操作或后台抓取。
- 参考沉浸式翻译的「就地可见、不打断操作」和 KISS Translator 的 Shadow DOM / 输入框回填 / 规则引擎；实现代码在 `extension/`，表单 plan 的后端接口只读 profile，不写库。

## 13. 桌面常驻提醒（已取代早期桌面小球构想）

早期 Python 时代的 `pywebview` 桌面小球构想已随 PRD §5「不做桌宠」与 TS 迁移取消；关闭页面后的提醒与后台调度现由浏览器插件（MV3 `chrome.alarms` 持久化提醒/邮箱同步队列）与桌面伴侣 SQLite 后台任务账本承担。

## 14. 目录

见 [ARCHITECTURE §2](./ARCHITECTURE.md#2-代码在哪)。Python 后端已删除（tag `python-backend-final`）。

## 15. 测试策略

- 后端：`backend-ts/test/` 用 `createApp(deps).request()` 走完整 HTTP 管线，伴侣端到端测试起真实服务；每个工具 / 路由有一条契约用例（`test/fixtures/` 的期望最初由 Python 版生成）。
- 端到端与 V3 基准脚本：`backend-ts/scripts/eval-p0-inbox.mjs`（32 封代表邮件 + 10 轮冷热启动 TTFV）、`eval-p1-triage.mjs`、`eval-p2-workflow.mjs`（20 场景）、`eval-p2-4arm.mjs`（4-Arm 盲评）、`eval-p3-interview.mjs`（多岗位自进化面试）、`eval-p4-stability.mjs`（Career Vault + 多轮崩溃恢复）、`eval-p5-extension.mjs`（真 Chrome 官网表单 E2E）、`eval-p6-rsi.mjs`（跨宿主探活 + 安全权限拦截 + RSI 闭环）。

## 16. Career Vault 与 Personal Career Agent（P0–P6）

- **单一事实源**：所有 V3 能力仍运行在 5 类记录（`profile / memory / job / event / doc`）与可撤销 `changes` 之上，不建立数据库、Markdown、云端三套平行权威。
- **Career Vault（`packages/core/src/career-vault.ts` + `packages/core/src/vault/`）**：`GET /api/data/vault/export` 将全部 5 类记录无损投影为 Obsidian 兼容的 Markdown 目录树（含 `Vault-Index.md` 与 YAML frontmatter `data_json` + `base_hash` 指纹）；`POST /api/data/vault/import` 仅允许用户 actor 回写，检测 `updated_at` / `base_hash` 并发冲突并走正常可撤销 `saveRecord`；完整含附件与加密密钥的全量数据导出/恢复见 [vault.md](./vault.md)（`/api/data/export-all`、`/api/data/import-all`）。
- **邮箱自动化与歧义拦截（`agent/inbox-sync.ts`）**：支持 IMAP 增量游标与手动粘贴，处理回执、笔试、面试、改期、取消、拒绝、Offer、截止提醒与跨时区换算（统一至 UTC+8）；同公司多岗位无法唯一消歧或未知公司时标记 `needs_confirmation=true`，绝不静默错配。
- **两阶段初筛（`agent/triage.ts`）**：零 Token 初筛显式保留 `uncertain` 分桶，不静默淘汰缺失 JD 或职级宽泛的潜在匹配岗位，配合每日聚焦名额（1–3）与多引擎搜索回退（Bocha / Tavily / Serper / Exa / Brave）。
- **Role Intelligence + 原汤化原食（`agent/role-intelligence.ts`）**：`/api/agent/jobs/:id/tailor-grounded` 与可执行工作流工具 `tailor_resume_grounded` 强制先产出或复用 14 天内有效的 Role Intelligence（`run_role_intelligence` 严格校验 `peer + plus1 + plus2 === valid_full_jd_count`），再做四象限证据映射与 Resume Quality Rubric V1（含严格数字词边界的无出处指标拦截与未确认/练习记忆硬否决门控），并通过 `materializeGroundedResumeDoc` 直接物化写入官方可编辑 `doc(kind=resume)`（返回 `resume_doc_id`），与 `tailor_resume` / PDF 导出共享同一管线。
- **Hark for Career 复合工作流、Obsidian Vault 与 Specialties（V4.2）**：UI、内置 Agent、CLI 与外部 Agent 100% 复用 `packages/core` 的 7 大核心求职复合工具（`discover_opportunities`、`triage_jobs`、`run_role_intelligence`、`tailor_resume_grounded`、`prepare_interview`、`debrief_interview`、`sync_inbox_emails`）及 `career_goal` / `dynamic_panel`，保留原子工具与声明式 Skill 供模型灵活组合，不建平行实现；`career_vault`（只读 `list/search/read` + `[[wikilink]]` 跨对象双链）采用普通关键词检索与按需读文件（实测 80 条记录 Top-5 召回 10/10、2.17ms，零向量库）；`career_specialty` 与 `POST /api/agent/rsi/specialties` 复用现有 `doc kind=skill` 与 `rsi.ts` 支持自然语言创建/修改个人求职专长草案、A/B 评测验证、用户确认启用与版本回滚（不重复建设 Skill Runtime）；`agent/compaction.ts` 与 `agent/memory-layer.ts` 保持轻量确定性压缩与相关性重排。
- **自进化面试（`interview/mock.ts`、`agent/interview-evolution.ts`）**：模拟面试自动复用岗位最新 Role Intelligence，含糊回答触发单句追问且绝不写回档案；复盘按表达短板/证据缺口/能力差距/外部因素四维归因，待确认事实须经用户显式确认后才晋升全局档案并在下一岗位自动复用。
- **伴侣常驻与 RSI（`agent/background-tasks.ts`、`agent/rsi.ts`、`routes/companion/`）**：SQLite 后台任务账本支持进程崩溃恢复、去重、暂停/取消/审批门控与 L0–L3 预算上限；Open Agent Skills 导入采用严格白名单校验（含多行 YAML 块列表），RSI 遵循「反馈/Trace → 草案 → A/B 评测 → 用户确认启用 → 回滚」（Agent 不可越权自激活）。
- **UI 接线与 API/CLI 边界**：今天页（手账式：等你决定 + 今天要做 + Agent 已完成，输入统一在右侧 Agent 栏）、每页右侧 Agent 侧栏（2026-12-04 起取代一级「对话」`/chat`）、简历工作台与设置页（无术语「数据连接」+ Skill Hub）已直连 `inbox/feed|sync`、`goals`、`triage`、`tailor-grounded`、`panels`（含 Panels 2.0 `POST /api/agent/panels/:id/reply`、`/restore` 与 `PATCH /api/agent/panels/:id` 声明式改造、布局持久化与历史恢复）、`autonomy`、`proactive`、`memory/layers`、`skills/export|import`、`rsi/*`；`vault/export|import`、`jobs/:id/interview-prep`、`interviews/:id/debrief-evolve`、`memories/:id/confirm-fact` 当前已完整开放 HTTP API / `offeru` 工作流并经端到端验证。
- 页面内后端：`frontend/src/lib/local/backend.test.ts` 在 jsdom 里跑同一个 app。
- 前端：vitest；改界面时用 Playwright 在干净数据目录下把主线点一遍并截图。
- 不写只为提高覆盖率的单元测试，不写防御性分支。命令见 [DEVELOPMENT](./DEVELOPMENT.md)。
