# OfferU 架构（TypeScript 后端）

> 2026-11 起，TypeScript 后端是主线：一套规则（`packages/core`），三种运行形态（浏览器页面内、Cloudflare Worker、桌面伴侣）。Python 后端已删除（最后一版 tag `python-backend-final`），每条旧路由的去向见 [route-coverage](./route-coverage.md)。产品需求见 [PRD](./PRD.md)，数据模型与工具语义见 [DESIGN](./DESIGN.md)。

## 1. 原则

- **用户数据只在用户手里**：网页版存在浏览器 IndexedDB，桌面版存在本机伴侣的 SQLite。服务器（Cloudflare Worker）不存任何用户数据：不用 D1 / KV / Durable Objects / R2。
- **core 管规则，adapter 管 IO**：校验、枚举、overview、撤销、简历渲染、Agent 循环都在 `packages/core`，纯 TypeScript，不 import React / DOM / `node:*`。存储、文件、网络、渲染器由各运行形态注入。
- **同一个 HTTP 形状**：`backend-ts/src/app.ts` 的 `createApp(deps)` 是唯一的 Hono 应用，路径和 JSON 形状沿用原 Python 后端，前端不用分支。
- **缺能力就 501**：某个运行形态没有的能力（本机文件、Playwright PDF、BOSS 登录、邮箱……）路由回 `501 {code: "unsupported"}`，不假装成功。
- **保持轻量底座（Less is More）**：保留现有 Pi-style Runtime、Agent Loop、Session Store、Tool Registry、Skill Loader、Compaction、Career Vault 与外部 CLI；**不造通用多 Agent 编排、分布式调度、独立 Skill Runtime 或未经 Eval 证伪的向量库**。UI、内置 Agent、CLI 与外部 Agent 统一复用 `packages/core` 中的 7 大求职复合工作流，不建平行实现。
- **同步是另一件事**：多设备同步用用户自带的 S3 / R2 存储桶，端到端加密、增量快照、按记录合并，引擎在 `packages/sync`，设计见 [sync.md](./sync.md)。

## 2. 代码在哪

```text
packages/core/            纯规则：types / operations（records + changes + 撤销）/ concurrency（RingDeque / LruCache / Singleflight / StoreEpochCache / AdaptivePriorityBulkhead）/ hot-store（L1 HotCachedCoreStore 内存表与二级索引 + 全量双字元倒排 FastSearchIndex）/ byoa（1-Shot Context Pack 与 Read-Parallel/Write-Serial Batch）/ tools（工具表与 WeakMap 记忆化 slimSchema）
                          llm（静态前置 + 3/4 断点 Prompt Cache、PiiSessionVault 跨轮稳定脱敏与 400 回退）/ llm-limit（AIMD 自适应并发隔离舱）/ llm-config / llm-presets / config（/api/config 规则）/ career-vault（Markdown Vault 轻量投影、Epoch 缓存与冲突回写）
                          research / resume / attachments / data / data-backups / agent（含目标、分层记忆与零分配倒排索引 Top-K 召回、混合上下文压缩与 ReCAP 可逆依赖图、三层 PromptCacheEngine、AG-UI/A2UI 流与 0-Token 极速初筛 `agent/ag-ui.ts`、Cursor 式原汤逐句红绿简历 Diff 与可点击出处 `agent/resume-diff.ts`、100-Agent 并发画布调度器 `agent/concurrency.ts`、只读并发写屏障、运行中插话抢占与幂等/引用溯源、动态面板 2.0、自然语言定时任务 `schedules`、混合主动推理、邮箱同步、Role Intelligence、面试自进化、Hark Specialties & GEPA RSI、以及 7 大求职复合工作流与 `career_vault` / `career_specialty` / `career_schedule`，和应用内定制技能 `agent/user-skills.ts` + `user_skills` 工具）/ agent-board
                          vault（records ⇄ Markdown 文件、YAML 子集、文件名规则、zip 读写；格式见 vault.md）
backend-ts/src/app.ts     createApp(deps)：自动包装 L1 `withHotCache(store)`、CORS、配对 token、/api/health、错误映射，挂 routes/
backend-ts/src/routes/    运行时无关的路由模块，每个领域一个文件（含 career-os.ts 的 BYOA / AG-UI / 0-Token 诊断 / 原汤红绿 Diff / 遥测 HUD 路由、agent.ts 的 `/api/agent/runtime/perf`、data.ts 等）；只解析参数、调 core、回 JSON
backend-ts/src/routes/companion/
                          只在 Node 伴侣上有的适配器和路由（磁盘文件、Playwright、poppler、BOSS CLI、Agent 看板与 Specialties 双向同步、配置文件、邮箱 IMAP/SMTP、7 宿主自愈故障转移 BYOA Super Agent 执行器、SQLite 后台任务账本与常驻调度器）
backend-ts/src/mcpHttp.ts 零依赖纯 TS 的 Streamable HTTP MCP（2025-03-26 JSON-RPC 2.0）处理器，挂载在 Node 伴侣 `/mcp`，直连 core 工具表与 `offeru://overview` 资源
backend-ts/src/server.ts  Node 伴侣入口（@hono/node-server，127.0.0.1:8767），组装 SQLite（预处理语句 + 每次读都探测 `PRAGMA data_version`（约 1.5µs）：同进程另一个连接或 `offeru tool` 等别的进程提交的写，下一次读之前就让上层缓存失效，没有时间窗口；`changes(record_id)`、`changes(actor, at)` 两个索引让新 id 与「今天邮箱写了几条」走索引，不再有进程内结果缓存）+ companion 适配器 + `/mcp`
backend-ts/src/cli.ts     offeru-ts CLI（doctor [--byoa] / context / batch / tool / recipe / sync status|now|configure|pair / data export|import / serve / start），外置 Agent 主入口
backend-ts/src/data-bundle.ts 「导出全部数据」装什么、怎么恢复（运行时无关：网页版、伴侣、CLI 共用）；密钥文件加密在 packages/sync/src/secrets-box.ts
backend-ts/src/data-folder.ts 数据文件夹和旁边 zip 的磁盘读写（CLI 和伴侣共用）
backend-ts/src/worker.ts  Cloudflare Worker 入口：静态资源 + 无状态模型转发，不碰数据
backend-ts/wrangler.toml  Worker 配置（assets 指向 frontend/dist）
frontend/src/lib/local/   网页版的页面内后端：把 backend-ts 的 createApp 跑在浏览器里（IndexedDB 适配器）
frontend/src/lib/demo/    展示站 demo 的 BrowserDemoStore（网页版复用它，库名不同）和 keyVault
```

## 3. 三种运行形态

```text
 网页版（local-web）                     Cloudflare Worker（免费额度）          桌面版 / 开发
 ┌───────────────────────────┐          ┌──────────────────────────┐         ┌──────────────────────────┐
 │ React 页面                 │ 静态资源  │ ASSETS → frontend/dist   │         │ Tauri / Vite 页面          │
 │  fetch('/api/…') ─┐        │◀─────────│ /api/health              │         │  fetch(127.0.0.1:8766/…)   │
 │  页面内 Hono app ◀┘        │          │ /api/* 其余 → 501         │         └────────────┬─────────────┘
 │  core + IndexedDB 适配器   │ 模型调用  │ POST /llm-proxy（只转发    │                      ▼
 │  直连模型 / 失败走转发 ────┼─────────▶│  白名单内的模型服务商）    │         Node 伴侣 backend-ts（桌面 8766）
 └───────────────────────────┘          └──────────────────────────┘
                                                                              core + SQLite + 本机能力
```

- **网页版**：`VITE_OFFERU_MODE=local-web` 构建（`npm run build:web`）。`main.tsx` 在渲染前调用 `installLocalBackend()`，把同源 `/api/*` 的 `fetch` 交给页面内的 `createApp`，适配器是 IndexedDB（记录、上传、附件、命名备份、Agent 运行、模型设置）。模型 Key 用浏览器不可导出的设备密钥 AES-GCM 加密后存 IndexedDB。
- **Worker**：只发静态文件和转发模型请求。`/llm-proxy` 同源才收，目标必须是 https 且在内置服务商白名单里（`LLM_PROXY_EXTRA_HOSTS` 可加自建网关，`LLM_PROXY=off` 关掉），只转发 Authorization / x-api-key 等少数头，不记录不落盘。页面先直连模型，某个服务商没有 CORS 时才改走转发。
- **桌面伴侣**：`backend-ts` 的 Node 入口，SQLite `records / changes` 表（沿用 Python 版的表结构，旧库直接可读），外加本机能力。桌面版（Tauri）带一个 Node 可执行文件和打包好的 `backend-ts/server.mjs`，在 8766 起伴侣；`offeru start`（lite 包）同理。Tauri 和普通 `npm run build` 不带页面内后端，照常连本机服务。

## 4. 能力矩阵

| 能力 | 网页版（页面内） | Worker | 桌面伴侣（Node） | 说明 |
| --- | --- | --- | --- | --- |
| 记录读写、撤销、搜索（`/api/tools/*`） | ✅ IndexedDB | ❌ 501 | ✅ SQLite | 工具表同一份（core） |
| 数据导出 / 导入（`/api/data/*`） | ✅ JSON + Markdown Vault | ❌ | ✅ JSON + Markdown Vault | 单一事实源；Markdown Vault 支持 `base_hash` 冲突检测与可撤销回写 |
| 命名备份 / 恢复 | ✅ IndexedDB | ❌ | ✅ `<data>/backups` | |
| 导出全部数据 / 从导出恢复（`/api/data/export-all*`、`/api/data/import-all*`） | ✅ 页面里打 zip 下载、上传 zip 恢复 | ❌ | ✅ 写到文件夹 + 旁边 zip、从文件夹恢复；`offeru data export` / `offeru data import` | 密钥只在设了导出口令时加密进 `.offeru/secrets.enc`。清单和格式见 [vault.md](./vault.md) |
| 模型设置（`/api/config`） | ✅ 加密存 IndexedDB | ❌ | ✅ `<data>/offeru-ts-config.json`（0600） | 一键导入未迁，501；不接系统钥匙串。从 Python 桌面版升级后模型列表会从 `<data>/config.json` 导入，但 Key 在系统钥匙串里读不到，需要重填 |
| 内置 Agent（运行、流式、恢复、批量并发调度） | ✅ 运行记录存 IndexedDB（结构共享 + 微任务合并刷盘；演示/网页版记录库里的记录与改动行冻结，就地改会直接报错；只有写工具在事务提交时写盘，写盘失败整笔回滚并报「没存上，可重试」） | ❌ | ✅ SQLite（Epoch CoW 缓存 + 每次读探测 `data_version`，跨连接/跨进程写入下一次读即可见） | 关页面会中断运行，重开后标记可恢复；批量调度通过 `/api/agent/canvas/*` 与 CLI `offeru batch` 支持最多 128 并发与 Prompt Cache 遥测（2026-12-04 起网页不再有 `#/canvas` 页面） |
| 模型调用 | 直连，失败走 `/llm-proxy` | 转发 | 直连 | 本地模型（localhost）始终直连 |
| 联网搜索（Bocha / Tavily / Serper / Exa / Brave） | ✅ 设置加密存 IndexedDB + 插件 5 域名白名单转发 | ❌ | ✅ 设置文件或环境变量（自动回退链） | Key 在「设置 › 账号与来源」配置；网页版配合插件零 CORS 障碍直连搜索服务商，不经 Worker |
| Career OS 主动工作流（`/api/agent/*`：0-Token 极速诊断与 AG-UI/A2UI 流、原汤逐句红绿简历 Diff、基础设施遥测 HUD、邮箱归档、Role Intelligence、面试自进化、动态面板 2.0 `reply/restore/layout`、GEPA Skill RSI） | ✅ 规则、0-Token 体验、BYOK 推理与插件网页邮箱/搜索均可用 | ❌ 501 | ✅ 规则 + BYOK 或继承本机外部 Super Agent（`agy` 等） | 伴侣侧另有 SQLite 后台任务账本与 L0–L3 常驻调度器（关闭页面仍可运行，电脑关机不常驻） |
| 抓网页 / 按链接存岗位 | ✅ 贴 JD 文本 + **插件「存为岗位」离线直达线上网页**（链接抓取受 CORS 限制） | ❌ | ✅ | 插件在无本地伴侣时自动将抓取的岗位推送到已打开的线上 OfferU 标签页写入 IndexedDB；Worker 仍不做通用代理 |
| 简历渲染 HTML、模板、校徽 | ✅ 校徽按需取静态文件 | 静态文件 | ✅ | |
| 简历 PDF / PNG | 浏览器打印 | ❌ | ✅ Playwright | |
| 上传文件、Agent 附件 | ✅ IndexedDB + 按需懒加载 **PDF.js**（Apache-2.0）+ 纯 TS `.docx` / `.pptx` 提取 | ❌ | ✅ 磁盘（poppler 缺失时自动回退 PDF.js + 纯 TS 提取） | 经真 Chrome 多栏/中文/长文简历对比评测引入懒加载 PDF.js（100% 完整度，0 初始包开销） |
| 本机文件工具（read_file / find_files） | 仅 `read_file` 可读已上传文件，任意磁盘路径与 `find_files` 回 501 | ❌ | ✅ | 网页版不越界读本机磁盘，只解已上传进 IndexedDB 的简历 |
| BOSS 扫码登录 | ❌ 501 | ❌ | ✅ 需本机自装 boss CLI | 安装包不再附带 boss 可执行文件 |
| Agent 看板（外置 Agent） | ❌ 501 | ❌ | ✅ | |
| 外置 Agent 接入（CLI `offeru tool` + Streamable HTTP `/mcp`） | ❌ | ❌ | ✅ | CLI 按需渐进披露仍是主入口；v4.5 桌面伴侣同步提供零依赖纯 TS Streamable HTTP MCP（`/mcp`，2025-03-26 JSON-RPC 2.0）供 Cursor / Claude Code 直连 |
| S3 / R2 加密同步（`/api/sync/*`） | ✅ 页面内引擎，设置存 IndexedDB；打开 / 切回页面时自动同步一次 | ❌ | ✅ `<data>/sync.json`（0600） | 网页版连外置 Agent 的唯一办法：Agent 在本机 `offeru sync configure` + `offeru sync pair` 发链接，用户在 `#/sync/pair` 输入口令。存储桶要允许网页版来源的 CORS。见 [sync.md](./sync.md) |
| 邮箱 IMAP / SMTP（`mail` 工具、`/api/mail/*`） | ❌ 501 | ❌ 501 | ✅ 授权码存 `<data>/offeru-mail.json`（0600） | 读收件箱、存草稿箱、发信；发信只由用户在界面点「确认发送」，Agent 调用只回 needs_confirmation。没连邮箱时邀约邮件照样贴给 Agent |
| 邮箱与后台自动化 via 浏览器插件（写信 + 读信 + 两阶段自动同步 + `chrome.alarms` 离线提醒） | ✅ 装了插件：Gmail / QQ / 163 网页 + 持久化任务账本与系统通知 | ❌ | — | 不用邮件 API / OAuth / 授权码：插件在用户已登录的邮箱网页里填草稿（发送由用户自己点）；支持稳定 `messageId` 去重与两阶段扫描（先零 Token 预筛跳过无关邮件，再仅对新求职邮件提取正文与链接），开启后台自动同步后按授权范围增量拉取、持久化队列（MV3 休眠/浏览器重启恢复）并推送成果通知；关掉 OfferU 标签页仍按时弹面试/笔试/截止提醒（彻底关闭浏览器时暂停，重开自动恢复）。选择器随邮箱改版可能失效，退回粘贴/复制。见 DESIGN §10.2 |

## 5. 加工具 / 加路由

1. **规则进 core**：在 `packages/core/src/<领域>/` 写纯函数或工具 handler，依赖（store、llm、fetch、files……）从参数注入。不 import `node:*`、DOM、React。
2. **工具**：在 core 的工具表（`tools/index.ts` 的 `ALL_TOOL_SPECS`）登记 schema；`/api/tools/:name`、CLI、内置 Agent 自动可用。
3. **路由**：`backend-ts/src/routes/<领域>.ts` 导出 `registerX(app)`，在 `routes/index.ts` 加一行。只解析输入、调 core、回 JSON；预期错误抛 `CoreError(message, code)`。依赖从 `c.get("deps")` 取，缺了就 501。
4. **只在本机能做的**：适配器和路由放 `routes/companion/`，在 `server.ts` 注入、在 `routes/companion/index.ts` 注册。Worker 和浏览器永远不 import 这里。
5. **新依赖**：给 `AppDeps` 加可选字段，并分别在 `server.ts`（Node）和 `frontend/src/lib/local/backend.ts`（浏览器）里接上或明确不接。
6. **契约用例**：每个工具 / 路由至少一条契约用例（`backend-ts/test/*.contract.test.ts`；`fixtures/` 里已有的期望由旧 Python 版生成，改行为时直接更新夹具），新行为至少一条走真实 HTTP（`app.request`）的测试。新增前端 `/api` 调用必须有 TS 路由，`test/route-coverage.test.ts` 会拦。
7. **浏览器包检查**：`npm run build:web` 末尾的 `scripts/check-browser-bundle.mjs` 会拦住进了浏览器包的 Node 内置模块。

### 5.1 工具错误与 CLI 输出

- CLI 失败时输出 `{"error", "code"}`，退出码非 0。常用 code：`not_found`、`invalid`、`not_configured`（501，缺密钥或缺模型配置，例如 web_search 没有 `BOCHA_API_KEY` / `TAVILY_API_KEY` / `SERPER_API_KEY`）、`upstream`（502，上游 429 / 5xx / 超时）。内置 Agent 侧 `upstream` 显示为 `upstream_unavailable`。
- 没配模型时，CLI 不报错退出，而是把任务交还给调用它的外置 Agent（handoff），由那个 Agent 用自己的模型完成。
- `add_job` 可带 `source_url`（只收 http/https），存进岗位的 `url`，不抓取、不触发联网搜索。
- 事项（event）可带 `url`（只收 http/https），用于笔试测评或面试链接。邀约邮件：桌面版连了邮箱时 Agent 用 `mail`（list / read）读，没连就由用户贴给 Agent；然后用 `search` + `save` 推进岗位状态并记事项。
- `mail` 是一个带 action 的工具：list / read 只读（只读沙箱放行），draft 写邮箱草稿箱和 email 文档，send 只有 actor=「你」（工作台的「确认发送」）才真发，其他调用者（内置 Agent、`offeru tool` 默认的 agent）拿到 `{status: "needs_confirmation"}`，什么都不发也不写。网页版和 Worker 回 `unsupported`，桌面版没连邮箱回 `not_configured`。

### 5.2 内置 Agent 的权限档位与确认卡

- 三档（`packages/core/src/agent/sandbox.ts`、`host.ts`）：`read_only` 只放行读类工具（写工具对模型隐藏，调用也回 `read_only`）；`edit` 写入直接生效可撤销，只有删除、覆盖主简历先弹确认卡（`approval.ts` 的 `classifyHighRisk` + `needsApproval`）；投递状态变更（含 rejected / closed）仍分类为 `job_status` 供预览与收件箱同步口径一致，但不弹卡（权限原则 2026-12-04）；`full` 只有删除仍弹卡（`needsApproval`），包括等卡时切到 `full` 后模型重新发起的同一删除。档位记在对话上（`permission_mode` 条目）。另外 Agent 本来就不能把状态往回改或改出 offer / rejected / closed（`operations.ts` 的 `statusMoveError`），这类调用即使在卡上批准也会被拒。
- 切档在当前 Run 里从下一次工具调用起生效：降级立刻拦写入，升级让后续调用按新档走（模型在下一轮收到一条「[权限变更]」说明，工具列表随之变化）；回答确认卡 / Ask、中断恢复都按对话当前档位续跑，并沿用原 Run 的 `model` / `llm_config_id` / `reasoning_effort` / `max_steps`（建 Run 时记在 `llm_runtime.run_options`，续跑时请求里显式给的值优先）。已在确认卡上等着的操作不会因切档自动执行，仍由用户在卡上决定；卡在 `read_only` 下被批准，写入回 `read_only` 不执行。
- 确认卡只挂起需要确认的调用和排在它后面的写入（保持写入顺序，确认后按原顺序执行）；同批里的只读调用照常执行，不进确认批次。占位结果写明哪些待确认、哪些已执行、哪些因顺序挂起。挂起后这一轮结束，模型在用户处理卡之后才继续。
- 只读模式照常匹配并注入 Skill，技能块注明当前只读，写入由 runtime 拦。

## 6. Python 后端（已删除）

`backend/`（FastAPI）和只给它用的 `agent-runtime/`（外置 Claude 执行器）已删除，最后一版在 tag `python-backend-final`。157 条旧路由中 135 条由 TS 提供，其余 22 条（`/api/research/*`、`/api/bridge/proposals/*`、`/api/agent/runtime/skill`）按决定不迁，见 [route-coverage](./route-coverage.md)。没迁的能力：系统钥匙串。邮箱 2026-11 以 `mail` 工具重做（桌面版，IMAP/SMTP + 授权码），不是 Python 版的自动同步。旧版重型 SDK/stdio MCP 已于 2026-11-24 退役；v4.5 在桌面伴侣以零外部依赖的纯 TS Streamable HTTP（`/mcp`）重新开放，与 CLI 共用同一份 core 工具表。
