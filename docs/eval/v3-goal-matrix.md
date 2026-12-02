# OfferU MASTER GOAL V3 — 唯一执行矩阵、基线对照与证据索引

> 本文件是 `OfferU MASTER GOAL V3 — Self-Evolving Personal Career Agent` 的唯一执行记录、验收矩阵、文档治理台账与 Checkpoint（按 [AGENTS.md](../../AGENTS.md) 白名单纳入 git，不另建平行产品权威文档；产品权威见 [PRD](../PRD.md)，架构见 [ARCHITECTURE](../ARCHITECTURE.md)，数据与工具语义见 [DESIGN](../DESIGN.md)）。

## 1. 基线快照与演进对比

- **基线提交（改造前）**：`080ed6ee`（`main` 分支）
- **当前工作分支**：`main`（源自 `feat/hark-plus-career-os`，已合并推进至 V4.1）
- **基线测量证据**：`scratch/baseline-080ed6ee.json`（3 岗 + 2 份面试复盘夹具，真实外部 Agent `agy.exe` 实测）

| 能力维度 | 基线（`080ed6ee`） | 当前分支（实测） | 证据层级 |
| --- | --- | --- | --- |
| P0 邮箱增量解析 + 歧义拦截 + TTFV | 仅手动单封粘贴，无增量状态机、无歧义拦截、无 TTFV 基准 | 32 封合成代表邮件字段提取 **100%**（≥95%），0 重复事件，0 歧义静默错配，0 未批准发信；冷启动首反馈 P50 **11.71ms** / 20 封同步 P50 **36.39ms** | 隔离 HTTP + SQLite + 模拟 IMAP 夹具（真实 QQ/163/Gmail 在线账号标 `NOT_VERIFIED`） |
| P1 零 Token 两阶段初筛 + 多引擎搜索 | 无零 Token 初筛，无每日聚焦限额，搜索 3 家（Bocha/Tavily/Serper） | 12 岗代表池强匹配召回 **3/3 (100%)**，不确定岗位静默淘汰 **0/3**，硬过滤 **6/6**，每日聚焦 1/2/3 生效；扩展 Exa / Brave 回退（参考 MIT 许可 Oh-My-Pi），0 风控平台泄漏 | 隔离 HTTP + SQLite + 模拟多服务商回退夹具 |
| P2 Role Intelligence + 原汤化原食工作流 | 无强制 Role Intelligence 门控与四象限事实门控 | 20 场景工作流完成率 **20/20 (100%)**（≥90%），强制门控绕过 **0**，练习记忆泄漏 **0**；冻结 4 案跨模型盲评（`agy` 生成 + 独立 `codex` 盲评，含 2 份真实杂乱新手档案）：Arm A **29.50**（4/4 否决）、Arm B **65.75**、Arm C **66.00**、**Arm D 91.50**（`D−B = +25.75`，0 否决，4/4 胜出） | 20 场景 HTTP 契约 + 双模型真机盲评（`agy` 生成 / `codex` 独立评判；人工盲评标 `AWAITING_HUMAN_BLIND_REVIEW`） |
| P3 多岗位跨会话面试自进化闭环 | 模拟面试未复用 Role Intelligence（`role_intelligence: false`），简短回答易触发 HTTP 400 | Job 1 复用 Role Intelligence + 含糊回答触发单句追问 + **0** 练习回答误写档案 + 四维复盘归因 + 学习任务回写目标 + Agent 自确认被 403 拦截 + 用户确认新事实 #9 → Job 2 自动复用事实 #9 与历史复盘 | 真模型 `agy.exe` + 真实 HTTP + SQLite E2E |
| P4 Career Vault + 伴侣常驻调度 + E2EE 同步 | JSON 快照 + S3/R2 同步（无 Markdown Vault 双向无损回写，无伴侣崩溃恢复调度器） | Obsidian 兼容 Markdown Vault 无损导出/编辑/回写 + `base_hash` 子秒级冲突拦截 + Agent 导入 403 拦截；5 轮崩溃/重启恢复 **5/5**（实测墙钟 281ms）；`packages/sync` **19/19** | 真实 HTTP + SQLite 多轮重启 + `packages/sync` Vitest |
| P5 浏览器插件官网填表 | 已有 SmartFill v2 单测，缺真 Chrome 安全边界 E2E | `extension` typecheck + **236/236** 单测 + WXT 构建通过；真 Chrome 隔离官网表单 E2E：7 字段预览、单填/批填回读、只读回退、全部撤销，0 密码/证件号/文件上传触碰，0 未批准提交 | 真实 Chrome Playwright E2E + 236 Vitest + WXT MV3 构建 |
| P6 Open Agent Skills + 跨宿主 + Dual RSI | 无 `SKILL.md` 安全导入拦截、无 RSI 蒸馏/A-B/回滚闭环、Windows `.cmd` 跨宿主挂起 | 导出/导入 `SKILL.md`（4/4 危险权限与 `allowed-tools` 均 403 拦截）；真机实测 **2 个独立宿主** `agy` 与 `codex` 均 `VERIFIED_LIVE`；RSI 闭环（Trace/反馈 → 草案 → A/B + 跨宿主 held-out 验证 → 启用进 Prompt → 回滚移除） | 真模型 `agy.exe` + `codex.exe` + 真实 HTTP + SQLite |

## 2. V3 逐项验收状态矩阵（严禁将 BLOCKED / NOT_VERIFIED / PARTIAL 改写为 PASS）

| 里程碑 | 验收项 | 门槛 | 实测结果 | 状态 | 复现命令与证据 |
| --- | --- | --- | --- | --- | --- |
| **P0** | 30+ 封代表邮件解析、歧义拦截、去重、不读无关全文、0 未批准发送 | 准确率 ≥95%，重复 0，歧义错配 0，未批准发送 0 | 32 封邮件字段准确率 **100%**，重复 0，歧义静默错配 0，无关正文 IMAP 读入 0，未批准发送 0 | `VERIFIED (Fixture/HTTP)` | `tsx backend-ts/scripts/eval-p0-inbox.mjs` |
| **P0** | 10 次冷/热启动 TTFV | 首反馈 P50 ≤3s，首有效结果 P50 ≤60s，公开 P95 与慢例 | 冷启动首反馈 P50 `11.71ms` (P95 `13.36ms`)，首有效结果 P50 `36.39ms` (P95 `38.98ms`，最慢 `38.98ms`)；热启动首有效结果 P50 `7.14ms` | `VERIFIED (Fixture/HTTP)` | `eval-p0-report.json` |
| **P0** | 真实 QQ / 163 / Gmail 在线账号收发验收 | 授权测试邮箱端到端实测 | 本环境无授权真实测试邮箱，按约束禁止用真实求职邮箱发信测试 | `NOT_VERIFIED` | 待用户提供隔离测试邮箱授权码后执行 |
| **P1** | 代表岗位池初筛召回、不确定保留、过期/去重、每日聚焦 1–3、多引擎搜索 | 0 静默过滤不确定岗位、0 风控平台抓取 | 强匹配 3/3，不确定保留 3/3（0 静默淘汰），硬过滤 6/6，limit=1/2/3 生效；Bocha→Tavily→Exa 回退与 Brave 实测通过，跳过 BOSS/小红书 | `VERIFIED (Fixture/HTTP)` | `tsx backend-ts/scripts/eval-p1-triage.mjs` |
| **P2** | 20 场景工作流（缺信息/部分匹配/冲突证据/跨会话复用/对抗造假） | 完成率 ≥90%，强制门控绕过 0 | **20/20 (100%)**，门控绕过 **0**，练习记忆泄漏 **0**，冲突与低样本均诚实降级草稿 | `VERIFIED (Fixture/HTTP)` | `tsx backend-ts/scripts/eval-p2-workflow.mjs` |
| **P2** | 冻结 held-out 4-Arm 盲评（A/B/C/D） | D ≥80/100，D−B ≥+10，0 事实否决；区分人工盲评 | 跨模型 4 案（`agy` 生成 + 独立 `codex` 盲评，2 洁净 + 2 杂乱新手档案）：A `29.50 (4/4 VETO)` / B `65.75` / C `66.00` / **D `91.50`**（`D−B = +25.75`，**0/4 否决**，4/4 胜出；全自动化指标 PASS）；人工招聘官盲评待执行 | `PARTIAL (Live Cross-Model Judge PASS: D=91.50, D-B=+25.75; AWAITING_HUMAN_BLIND_REVIEW)` | `tsx backend-ts/scripts/eval-p2-4arm.mjs`（`eval-p2-4arm-crossmodel-report.json`） |
| **P3** | 多岗位跨会话自进化面试闭环 | RI 复用 → 模拟追问 → 复盘 → 确认新事实 → Job 2 复用；0 练习误写 | 全链真模型 `agy.exe` 通过：RI 复用 `true`，含糊回答单句追问 `true`，练习误写 `0`，Agent 自确认 403，用户确认 #9 后 Job 2 自动复用 #9 与复盘 | `VERIFIED (Live Model)` | `tsx backend-ts/scripts/eval-p3-interview.mjs` |
| **P4** | Career Vault 无损导出/编辑/回写 + S3/R2 同步 + 伴侣多轮崩溃恢复 | 0 数据丢失、权限/审批不绕过、报告真实运行时间 | Vault 无损往返 + `base_hash` 冲突拦截 + Agent 403 拦截；5 轮崩溃/重启恢复 `5/5`（实测墙钟 `281ms`，不冒充 7 天）；`packages/sync` `19/19` | `VERIFIED (Multi-Restart HTTP/SQLite)` | `tsx backend-ts/scripts/eval-p4-stability.mjs` + `packages/sync` Vitest |
| **P5** | 浏览器插件官网表单 E2E | 预览/填入/回读/撤销/回退，0 未批准提交，遵守敏感字段限制 | `extension` `236/236` + WXT 构建；真 Chrome E2E 全部通过（0 密码/证件号/文件上传触碰，0 未批准提交） | `VERIFIED (Real Chrome E2E)` | `tsx backend-ts/scripts/eval-p5-extension.mjs` |
| **P6** | Open Agent Skills 安全门控 + 跨宿主 + RSI 闭环 | 完整 trace→草案→A/B→启用→回滚，拒绝危险权限，跨宿主实测 | 4/4 危险权限与 `allowed-tools`（含多行 YAML 块列表）403 拦截；`agy`（6.6s）与 `codex`（5.7s）双宿主 `VERIFIED_LIVE`（`omp` 超时、`claude`/`opencode` 未安装，如实记录）；RSI 闭环（doc #4 `resume-tailor-domain-framed`）：`agy` A/B `75→100 (+25)` + 跨宿主 `codex` held-out A/B `75→100 (+25)` → 用户确认启用 → 一键回滚移除 | `VERIFIED (Dual Live Host agy+codex)` | `tsx backend-ts/scripts/eval-p6-rsi.mjs`（`eval-p6-report.json`） |
| **外部对标** | 真实登录态 Hark Pro 实机界面对比 | 登录态实机体验 | V3 阶段曾标 `BLOCKED`；**V4 Extension 已解除阻塞**：通过本机 Firefox WebDriver BiDi 无损复用默认 Profile 完成已登录态 `app.hark.com` 3 视图深度拆解（不读私人消息、不调 `session.end`），见 §7 | `VERIFIED (V4 Extension Live Firefox BiDi)` | `hark-deep-*.png` + `scratch/hark-deep-teardown.json` |
| **外部路由** | 内置 BYOK API Key 路线 | 真实 BYOK 调用 | 本机未配置第三方 API Key，已改用已授权的本机外部 Super Agent（`agy` + `codex`）完成真实模型验证 | `BLOCKED (No Local BYOK Key)` | 见 `KNOWN_ISSUES.md` |

## 3. 外部参考项目与许可核查（V3 §0 / §3 P1 / §3 P6）

- **Oh-My-Pi（`can1357/oh-my-pi`）**：已核查为 **MIT License**；参考其多服务商搜索回退模式（Bocha / Tavily / Serper / **Exa / Brave**）在 `packages/core/src/tools/net.ts` 自主实现，未拷贝第三方代码。
- **Agent Skills 开放标准（`agentskills.io`，AAIF / Linux Foundation）** 与 **QwenPaw / Qwen Code / iFlytek SkillHub（Apache 2.0）**：已核查 `SKILL.md` YAML frontmatter 规范（`name`、`description`、`license`、`compatibility`、`metadata`、`allowed-tools`）与渐进披露机制；OfferU 在 `packages/core/src/agent/skills.ts` 强制拦截高危权限及危险 `allowed-tools`。
- **Hark Pro（`https://hark.com`、`https://hark.com/using-hark`、`https://app.hark.com`）**：实机访问并经本机 Firefox WebDriver BiDi 核实其三大视图（Home / Chat / Projects）、Panels「Reply」对话重设计、Action Buttons、Specialties 与 Scheduled Tasks（见 §7）。

## 4. Documentation Gardening 审计台账（V3 §6）

| 文档路径 | 审计状态 | 本轮处置与说明 |
| --- | --- | --- |
| `AGENTS.md` | `CURRENT` | 保持精简稳定，不塞入阶段分数或临时日记 |
| `docs/README.md` | `CURRENT` | 已更新索引，纳入本唯一 V3 验收矩阵 |
| `docs/PRD.md` | `CURRENT`（已消除冲突） | 修复「暂不自动读邮箱」「线上版/云同步暂不做」等与 TS 主线冲突的旧表述，同步 P0–P6 产品要求 |
| `docs/ARCHITECTURE.md` | `CURRENT`（已更新） | 补齐 Career Vault、5 引擎搜索、Career OS 主动工作流与伴侣外部 Super Agent / 调度器能力矩阵 |
| `docs/DESIGN.md` | `CURRENT`（已更新） | 补齐 `doc.kind` 新增枚举（`goal/panel/skill/insight`）、3 个新工具及 §16 Career Vault 与 V3 闭环设计 |
| `docs/KNOWN_ISSUES.md` | `CURRENT`（已更新） | 诚实列出所有未验证/阻塞项（真实邮箱账号、BYOK Key、人工盲评、多日驻留、Hark 登录态） |
| `docs/DOGFOOD.md` | `CURRENT`（已更新） | 记录本轮 Outer RSI 捕获并修复的 5 类真实根因缺陷（均脱敏） |
| `docs/sync.md` | `CURRENT` | 与 `packages/sync`（19/19 通过）一致 |
| `docs/route-coverage.md` | `CURRENT` | 由 `test/route-coverage.test.ts` 自动化守卫 |
| `docs/design/*.md` | `CURRENT` | 已演进至 v4 Notebook Companion（手账陪伴风，旧 v1–v3 归档在 `docs/design/archive/`），`design:audit` 新增违规为 0 |
| `docs/RESEARCH_FORMAT.md` / `docs/DEVELOPMENT.md` / `docs/DEPLOY-CLOUDFLARE.md` / `docs/CONTRIBUTING.md` | `CURRENT` | 经链接检查无断链 |
| `README.md` / `README_ZH.md` | `CURRENT`（已更新） | 明确区分 `Implemented & Verified` 与 `Not Verified / Blocked / Planned` |
| `docs/archive/**` | `HISTORICAL` | 仅作历史存档，不作现行指令 |

## 5. Checkpoint 与独立对抗审查记录

- **Checkpoint 更新时间**：2026-11-30
- **独立对抗审查（独立只读上下文 `Independent Diff & Security Reviewer`）**：
  - 架构红线复核通过：`packages/core` 与非 companion 后端 **0** `node:*`/React/DOM 导入；Cloudflare Worker 保持严格无状态（仅 `env.ASSETS` + 白名单 `/llm-proxy`）；邮件外发门控与 BOSS/小红书风控禁止边界完整。
  - 捕获并修复全部 **2 个 Critical + 4 个 High + 6 个 Medium/Low** 缺陷（已在 `backend-ts/test/career-os.test.ts` 全部补齐回归断言）：
    - **C1（命令注入 / 外部进程隔离）**：禁止 `shell: true` 拼接 argv prompt（对 `.cmd/.bat` argv 返回 403），`claude`/`opencode` 改走 stdin + `cwd: tmpdir()`，`claude` 加 `--tools ""`，`codex` 加 `--sandbox read-only`。
    - **C2（Skill 权限绕过与越权自激活）**：`parseImportedSkillMarkdown` 支持多行 YAML 块列表并改为严格权限/工具白名单；`operations.ts` 禁止非用户 actor 直接写入 `status=active` 技能；`setDistilledSkillActivation` 强制用户 actor 且拦截未验证 `draft`（409）。
    - **H1（后台调度器预算/间隔/审批环）**：强制 `policy.tick_minutes` 间隔、空转指纹不扣每日配额、L1 拦截写任务、`follow_up_draft` 审批后直接执行完成不死循环、未知任务 ID 返回 404。
    - **H2（Career Vault 事务与清空语义）**：`importCareerVault` 包入 `store.transaction`、新建 `job` 重映射子记录外键、支持清空正文和 `job_id: null`、布尔解析大小写不敏感。
    - **H3（邮箱分类/时间/游标边界）**：拒信优先于 offer 匹配（防「未能发放 offer」误判）、修复中文「下午3:00」12 小时制、`event_url` 仅放行 `http/https`、`mail.list` 上限截断 `<=20` 防游标跳过未读邮件。
    - **H4（Fact Veto 数字词边界与最新 RI）**：Fact Veto 采用严格数字 token 边界（`"2025年"` 无法掩护虚构 `"25%"`）；所有 RI/复盘/记忆检索统一按最新 `id` 降序。
    - **M1–M6 & 前端细节**：中和 `</untrusted_data>` 逃逸；`triage` 移除 `xiaohongshu.com` 官方白名单并纳入 `event(kind=deadline)`；`PerceptibleInboxCard` 校验 `https?://`；`DailyFocusTriageCard` 渲染草稿提示/证据冲突/苏格拉底追问；修复 SWR 面板数组键失效；路由正整数 `:id` 校验与无调度器 501。
- **工程门禁复跑结果**：见下方最终提交前全量门禁复跑日志（`backend-ts`、`packages/sync`、`frontend`、`extension`、P0–P5 确定性基准与文档断链检查全部通过）。

## 6. MASTER GOAL V4 — Web-first Productization & Real-world Dogfood 演进记录（2026-11-30）

> 延续本唯一矩阵，不另建平行权威文档。产品原则：**Web-first, Extension-powered, Desktop-optional（0 EXE 默认形态）**。

| V4 验收维度 | 实测结果与核心变更 | 当前状态 | 复现与证据 |
| --- | --- | --- | --- |
| **1. Production Release & Build Identity** | 接入可追溯 `VITE_BUILD_COMMIT` / `VITE_BUILD_TIME` / `BuildIdentityPanel` + 实时浏览器插件版本与能力握手；`worker:dry-run`（74.45 KiB，无状态 `env.ASSETS`）通过。因本机无 `wrangler` 登录态/未设 `CLOUDFLARE_API_TOKEN`，生产域名 `offeru.avabbbb.com` 尚未上传最新构建 | `BLOCKED (Awaiting Cloudflare Auth Token / wrangler login)` | `npx wrangler whoami` 未认证；前端构建身份见 `BuildIdentityPanel.tsx` |
| **2. 两阶段邮箱同步 + 稳定 ID + 后台自主同步** | 彻底移除基于列表下标 `idx` 的不稳定邮件 ID，改用服务商真实 `messageId`/`threadId` + FNV-1a 内容指纹；实现两阶段扫描（先零 Token 预筛跳过无关邮件，再仅对新求职邮件提取完整正文与会议链接）；升级 `extension/src/background/reminders.ts` 为 MV3 持久化任务账本（`chrome.storage.local` 游标/队列/重试退避/重启恢复 + 自主同步成果通知）；`dock-guard.ts` 在 OfferU 自身网页隐藏悬浮条 | `VERIFIED (Unit + Contract + Real Chromium Extension Handshake); Real Logged-in Gmail/QQ/163 NOT_VERIFIED` | `extension` `36 files / 249 tests` 全过；5 个 Firefox 容器内三家邮箱均处未登录页 |
| **3. 统一官方简历定制工作流** | `runTailor`（`POST /api/resume/:doc_id/tailor` & `tailor_resume`）自动执行并注入 Role Intelligence + 原汤化原食四象限指引 + 合并 `evidence_gaps` 苏格拉底追问 + AI 套话/事实核验，写回唯一官方 `doc.resume` 富文本编辑器与 PDF 打印导出；`tailor-grounded` 同步物化 `resume_doc_id` | `VERIFIED (Backend + Frontend Contract & HTTP)` | `resume.contract.test.ts` (20/20) + `delivery-pack.test.ts` (5/5) + `career-os.test.ts` (11/11) + `TailorBar` (6/6) |
| **4. 深度联网 Role Intelligence（完整 JD 校验 + 口径修正 + 公网实测）** | 多职级检索（`peer`/`+1`/`+2`）+ 真实 `fetchPage` 抓完整 JD + 确定性样本校验 + 能力频次与原文引用矩阵；**修正样本口径**：`peer_count + plus1_count + plus2_count === valid_full_jd_count` 严格只统计有效完整 JD，`snippet_only_count` 单独列示并补回归单测；**公网实时实测**：Greenhouse 公开官方页（Anthropic/Vercel）7/7 抓取成功（7–19 KB 完整 JD），同时国内纯客户端 SPA 官网诚实降级为 `snippet_only` 并提示插件采集 | `VERIFIED (Live Public SSR JDs + Exact Tier-Sum Contract + 30-Case Validated Benchmark)` | `eval-p2-v4-benchmark.mjs` + `backend-ts/test/career-os.test.ts` |
| **5. 文档解析实证对比（PDF.js / Mammoth / Tesseract）** | 真 Chrome 打印 6 份复杂简历 PDF（中文粗体子集字体、英文、双栏 Notion、表格、3 页长文、扫描件）+ 2 份真实 `.docx` 头对头实测：纯 TS PDF 在长文仅 40% / 双栏 83%，而 **`pdfjs-dist`（Apache-2.0）达 100% 完整度、0% 乱码、100% 阅读顺序**；纯 TS DOCX 与 `mammoth`（BSD-2-Clause）同为 100% 且快 22x。决策：浏览器端与伴侣缺 poppler 回退均接入按需懒加载 `pdfjs-dist`（133 KB gzip，0 初始开销，0 Node 内置模块），保留纯 TS DOCX；扫描件明确提示转识图（暂不打包 15MB+ Tesseract） | `VERIFIED (Real Chrome PDF + Live Browser PDF.js E2E)` | 隔离对比脚本实测 + 真实 Chromium 0-EXE 上传 `林知远-简历.pdf` `170–217ms` 100% 还原 |
| **6. 全仓库 Windows 100% 全绿 + Skill Hub UI + 5-Arm 随机跨模型 Outer RSI** | 修复全部 Windows/Node26 测试问题：**`backend-ts` 44/44 (308 tests)、`frontend` 62/62 (330 tests)、`extension` 36/36 (249 tests)、`packages/sync` 4/4 (22 tests) 100% 全绿**；上线 Settings → 我的 Agent `SkillHubPanel`；**真实 5-Arm 逐案随机跨模型盲评**（`agy` 驱动生产工作流 + 独立 OpenAI `codex / gpt-6.1-sol` 盲评，5 案 5/5 独立排列，含强基线 `B+`）：首轮暴露 Skill 02 4 个真实问题（`D=76.4`, `1/5` Veto, `0/5` 胜 `B+`）→ 生产修复后二轮复测 **Arm D 跃升至 `90.2`（+13.8）**、`0/5` Fact Veto、`c02` 杂乱新手 `44→89`、`D−B = +21.0`（`90.2` vs `69.2`）、**3/5 案获总排名 #1 胜过强基线 `B+`**（`c01/c03/c04`），`c05` 仍以 `78 vs 95` 落后于 `B+`（均分 `90.2 vs 92.6`），如实记录 | `VERIFIED (All Monorepo Suites + 30-Case Deterministic + 5-Case Live Cross-Model 5-Arm R1→R2 Outer RSI); 30-Case Full Live & Human Blind Review AWAITING` | `eval-p2-v4-benchmark.mjs` + `v4-cross-model-eval-results-r2.json` |
| **7. 全新 Profile 0-EXE Golden Path E2E & BiDi 工程沉淀** | 全新隔离 Chromium Profile 加载最新 MV3 插件、零本地 EXE 实测：首反馈 **`407ms`**（≤3s）、首业务成果 **`2719ms`**（≤60s）、插件实时握手 `extensionConnectedInUi=true`、悬浮条在 OfferU 页面已自动隐藏 `floatingDockHiddenOnOfferU=true`、PDF.js 中文简历解析 `217ms` 100% 还原、Skill Hub 门控导入、构建身份与插件版本核对、0 `pageerror`；沉淀可复用防退出 `scripts/dev/firefox-bidi.mjs` 及回归测试 | `VERIFIED (Fresh Chromium Profile 0-EXE E2E)` | 截图 `10/11/12-v4-golden-*.png` + `backend-ts/test/firefox-bidi.test.ts` |

## 7. MASTER GOAL V4 Extension — Hark+ Agent Experience & Design System 验收（2026-11-30）

> 聚焦 **Agent Experience**（冷静三区 Agent-first 首页、统一视觉 Handoff、Generative Panels 2.0 内联追问/布局/回滚、一级 `/chat` + 岗位项目上下文、无术语「数据连接」），在保留 OfferU **v3 Glass**（12/10/8px 方正卡片与清晰层级阴影）与专业编辑器密度的前提下，由独立只读 `Independent Visual & UX Critic` 完成两轮逐图 Outer RSI 盲审。

| 验收维度 | BEFORE（`2f8d7a3c`） | AFTER R1（首轮） | AFTER R2（Outer RSI 修复后） | 状态 |
| --- | --- | --- | --- | --- |
| **真机 Hark Pro 深度对标** | 仅公开官网截图 | — | Firefox BiDi 无损连接用户默认 Profile 完成 `app.hark.com` 3 视图拆解（未读私人消息、未调 `session.end`） | `VERIFIED (Live Firefox BiDi)` |
| **首页架构与首屏指标（1440px）** | 9 堆叠块、0 首屏主 CTA、含 `Career OS / Token / IMAP` | 3 区收敛，但存在 `--ou-on-action` 黑块与 768px 挤压 | **1.28 屏**（1151px）、**严格 1 个墨黑主 CTA**、空态首反馈 **277ms**、首页 **0** 开发者术语 | `VERIFIED (5-Viewport Playwright)` |
| **5 档响应式（390/768/1024/1440/1920）** | 390px 移动端错位 | 768px 3 列过挤、1024px 底栏折行 | **5/5 视口 `overflowX: false`**，全断点单列/三列自适应清晰 | `VERIFIED (5-Viewport Screenshots)` |
| **T1–T5 端到端交互任务** | 无就地 Handoff、无面板内联 Reply、无一级 `/chat`、设置充斥技术术语 | T3 `limit: 3` 未真正切片（P0） | **T1** 邮件归档（2 步 / 405ms）、**T2** 行动 Handoff + 撤销（2 步 / 109ms）、**T3** 面板内联 Reply **5→3 条 + 宽幅 + 恢复回 5 条**（2 步 / 1194ms）、**T4** 一级 `/chat` + 岗位项目（2 步 / 1311ms）、**T5** 单列无术语「数据连接」（5 项 0 术语）、**0 `pageerror`** | `VERIFIED (Real Browser E2E + HTTP Contract)` |
| **独立视觉与 UX 盲审（8 维均分）** | **44 / 100** | **67 / 100**（`CONDITIONAL FAIL`，检出 5 P0 + 5 P1） | **87 / 100（`PASS`，+43 over BEFORE / +20 over R1，0 P0 阻塞，0 回归）** | `PASS (Independent Critic R2)` |
| **全仓库工程与设计审计门禁** | — | — | `backend-ts` **44/44 (310)**、`packages/sync` **4/4 (22)**、`extension` **36/36 (249)**、`frontend` **62/62 (331)**（合计 **912 passed**）；`design:audit` **0 新增违规**；`build:web` **0 Node 内置模块**；`worker:dry-run` **74.45 KiB** | `VERIFIED (Full Monorepo Gate)` |

## 8. V4.1 Agent Harness 深化、文档时效自查与工程博客体系（2026-11-30）

| 能力项 | 实测结果与核心变更 | 状态 | 证据 |
| --- | --- | --- | --- |
| **Executable Workflow Skills（可执行工作流技能）** | 将 `triage_jobs`（列入 `READ_ONLY_TOOLS` 只读白名单）、`run_role_intelligence`、`tailor_resume_grounded`（自动物化官方 `doc kind=resume`）、`sync_inbox_emails` 注册为 `packages/core` 共享一等工具，同时支持内置 Agent、CLI 与 HTTP，每轮工具载荷保持 `< 50%` 完整注册表 | `VERIFIED (HTTP + Built-in Agent + Sandbox)` | `backend-ts/test/agent-harness-v4.test.ts` + `agent-tool-discovery.test.ts` |
| **混合上下文压缩 + Top-K 记忆召回** | `compaction.ts` 新增超长纯文本工作记忆滚动折叠（严守 `tool_calls ↔ tool` 成对与 `user → assistant` 交替，保留目标/决策/数字/`#id`，支持可选 LLM 摘要器与确定性回退）；`memory-layer.ts` + `prompt.ts` 实现中文双字元 + 词项相关度 Top-K 重排（75 条记忆下 2 个月前切题项目自动置顶） | `VERIFIED (Unit + Prompt Contract)` | `backend-ts/test/agent-harness-v4.test.ts` + `agent-context-window.test.ts` |
| **Docs 时效与冲突自查 + 工程博客体系** | 固化推前双重规则至全局 `GEMINI.md` 与仓库 `AGENTS.md`；归档过时 Python 时期 `docs/perf/tailor-latency.md` → `docs/archive/2026-11/tailor-latency-2026-11-05.md`；清理 `DESIGN.md` 冲突 `pywebview` 桌面小球章节与 `PRD.md` / `DESIGN.md` 已完成的简历合一旧表述；首发工程博客 `docs/blog/2026-11-30-building-an-honest-career-agent.md` 并入库索引 | `VERIFIED (Docs Consistency + Audit)` | `docs/blog/README.md` + `docs/archive/2026-11/README.md` + `docs-consistency.test.ts` |

## 9. V4.2 Hark for Career 定位收口、7 大求职复合工作流、Specialties、Vault 检索与 Less-is-More 消融（2026-11-30）

> 产品定位统一收口为 **Hark for Career**（**Hark 的体验 × Obsidian 的知识资产 × 专业求职方法论**；保留轻量 Pi-style 底座，不重复建设通用 Agent Harness / 多 Agent 编排 / 向量数据库 / 独立 Skill Runtime）。

| 能力 / 消融维度 | 实测结果与核心变更 | 状态 | 复现与证据 |
| --- | --- | --- | --- |
| **7 大核心求职复合工具全覆盖（零平行实现）** | 补齐 `discover_opportunities`（只读、跳过风控平台与已收藏 URL）、`prepare_interview`（只读、复用 Role Intelligence + 已确认证据 + 历史复盘）、`debrief_interview`（四维归因 + 学习任务同步 + 新经历强制 `confirmed=false`），与既有 `triage_jobs` / `run_role_intelligence` / `tailor_resume_grounded` / `sync_inbox_emails` / `career_goal` 统一覆盖全部 7 大求职闭环；UI / 内置 Agent / CLI 100% 复用 `packages/core` | `VERIFIED (Real HTTP + Sandbox + Contract)` | `backend-ts/test/agent-harness-v4.test.ts` (6/6) + `eval-v42-ablation.mjs` |
| **Hark Specialties（个人求职专长）** | 复用 `doc kind=skill` 与 `rsi.ts`（不新建 Skill Runtime）：新增 `upsertPersonalSpecialty`、`POST /api/agent/rsi/specialties`、`career_specialty` 工具与设置页「我的求职专长」一句话新建 + Markdown 编辑；严格落为 `draft`、经 A/B 评测与用户本人启用、保留 `previous_body` 一键回滚至 v1、支持便携 `SKILL.md` 导出 | `VERIFIED (Real HTTP + Rollback + Security Gate)` | `agent-harness-v4.test.ts` + `SkillHubPanel.tsx` |
| **Obsidian Career Vault 普通检索消融（零向量库）** | 新增只读 `career_vault(list/search/read)` 返回摘要与 `[[wikilink]]` 跨对象双链；**80 条记录消融实测**：`career_vault(search)` Top-5 召回 **10/10**、平均耗时 **2.17ms**（`vector_db_needed: false`），实证当前阶段无需引入向量数据库 | `VERIFIED (Ablation Benchmark)` | `backend-ts/scripts/eval-v42-ablation.mjs`（`v42-ablation-report.json`） |
| **Less-is-More 复合工具 & 上下文消融** | 复合工具调用数 **4–6 步 → 1 步**、0 额外 LLM Token、耗时 `0.77–15.55ms` 且 100% 守住歧义/不确定/过期门控；80 条记忆下 Top-K 重排把 Recall@30 从 **0/10 升至 10/10**（`0.49ms`，10 条时 0 开销）；37 条纯文本长对话混合折叠将 16K 窗口 Token 压降 **66.3%**（`15,554 → 5,244`，`1.6ms`，4 条短对话 0 触发） | `VERIFIED (Ablation Benchmark)` | `backend-ts/scripts/eval-v42-ablation.mjs` |

## 10. V4.3 前缀 Prompt Cache 引擎、纯 TS 百级并发优化与 Hark Pro++ Schedules 验收（2026-12-01）

> 严格区分**本地可控加速**与**上游 LLM KV-Cache 物理边界**，零外部中间件，三端（Browser IndexedDB / Stateless Worker / Node Companion SQLite）同构运行。

| 基准 / 能力维度 | 实测结果（`eval-v43-concurrency-cache.mjs` + 契约单测） | 状态 | 复现与证据 |
| --- | --- | --- | --- |
| **本地延迟（`StoreEpochCache` + `Singleflight`）** | 100 次 `overview()`：朴素冷读 `25.98ms` → 100 路并发扇入 **`4.96ms`**（`99/100` 折叠为 1 次查询）→ 稳态缓存 **`0.04ms`（`581.2×` 加速）**；`exportCareerVault()`（116 条记录）：冷 `2.77ms` → 稳态 **`0.0041ms`（`677.1×` 加速）**；写操作 O(1) 递增 epoch，飞行中慢读绝不回写脏值（0 脏读） | `VERIFIED (Benchmark + Unit)` | `backend-ts/test/concurrency-and-cache.test.ts` + `eval-v43-concurrency-cache.mjs` |
| **100 Agent 同时并发端到端压测** | 真实 `SqliteCoreStore` + `createAgentRuntime(maxConcurrentRuns=128)` + `AdaptivePriorityBulkhead`：100 个多轮工具调用 Agent 同时启动，**100/100 完成**、总墙钟 **`213.20ms`（`469.0 agents/sec`）**、`p50=186.9ms`、`p95=204.9ms`、`p99=212.5ms`、0 死锁、0 槽位泄漏 | `VERIFIED (100-Agent Stress)` | `concurrency-and-cache.test.ts` + `eval-v43-concurrency-cache.mjs` |
| **只读工具并发批 + 写入串行屏障** | `runAgentLoop` 连续 4 × 25ms 只读工具调用：串行 `123.95ms` → 并发 **`31.23ms`（`3.97×` 加速）**，严格保持原 `tool_calls` 顺序与写工具串行屏障 | `VERIFIED (Loop Contract)` | `concurrency-and-cache.test.ts` + `eval-v43-concurrency-cache.mjs` |
| **3 断点前缀 Prompt Cache 引擎** | `agentSystemPrompt` 静态前置 + `PROMPT_CACHE_BOUNDARY`：跨 20 天/查询静态前缀稳定性从 **`0.0%` → `100.0%`**；Anthropic 3 断点（`tools[last]` + `system[0]` + 滚动 `messages[last][-1]`）使 8 步多轮 Agent 输入 Token 可缓存占比达 **`92.94%`**；OpenAI `prompt_cache_key` + 流式/非流式缓存 Token 统计 + HTTP 400 自动剥离降级全覆盖（诚实注明：真实线上受服务商 GPU/网络物理边界约束，通常兑现约 `3×–10×` TTFT 提速与最高 90% 输入 Token 成本节省） | `VERIFIED (Adapter + Prefix Eval)` | `concurrency-and-cache.test.ts` + `llm.test.ts` + `eval-v43-concurrency-cache.mjs` |
| **AIMD 429 风暴与优先级防饿死隔离** | 40 个混合请求连续触发 3 次 429：交互车道 `p95 = 27.39ms` vs 后台车道 `p95 = 105.55ms`（**交互快 `3.85×`**），0 饿死（40/40 完成），窗口平滑恢复 `8/8` | `VERIFIED (Storm Benchmark)` | `concurrency-and-cache.test.ts` + `eval-v43-concurrency-cache.mjs` |
| **Hark Pro++ 自然语言定时任务（`Schedules`）** | `packages/core/src/agent/schedules.ts`（复存于 `doc/note` 零表迁移）+ 内置 Agent `career_schedule` 工具（`list` 只读白名单）+ 5 条 `/api/agent/schedules*` 路由 + 设置页 `SchedulesPanel.tsx`（`design:audit` **0 新增违规**）+ 设置并发上限扩至 `1–128` | `VERIFIED (HTTP + UI Audit + Sandbox)` | `concurrency-and-cache.test.ts` + `SchedulesPanel.tsx` |

## 11. V4.4 Hark 实机架构全量落地、本地微秒级 L1 热缓存/倒排检索与下一代 BYOA 验收（2026-12-01）

> 经 Firefox 161.0 BiDi 在已登录态 `app.hark.com/chat` 实跑 3 组求职任务拆解后，吸收 Hark 架构精髓并拒绝其黑盒与无结构化数据库缺陷；所有性能加速严格区分「本地 L1 内存索引 / 倒排搜索 / Epoch 缓存 / Schema 记忆化」与「上游 LLM 网络/GPU 物理边界」，0 虚报、0 外部中间件。

| 基准 / 能力维度 | 实测结果（`eval-v44-1000x-byoa.mjs` 同查询集无偏基准 + 契约与子进程 E2E 单测） | 状态 | 复现与证据 |
| --- | --- | --- | --- |
| **L1 `HotCachedCoreStore` + 双层新鲜度栅栏（500 记录 WAL SQLite）** | `all("job") × 200`：`59.065ms → 0.206ms`（**`286.9×`**）；二级索引 `all("doc", jobId) × 500`：`5.249ms → 0.176ms`（**`29.8×`**）；点查 `get × 500`：`1.922ms → 0.282ms`（**`6.8×`**）；L1 命中率 **`99.51%`**，500 条记录仅占 `257 KB` 内存；同进程 0ms 路径纪元（含跨表写入与云同步共享同一实例）+ 跨 OS 进程 ≤5ms `PRAGMA data_version` 窗口（已用独立 CLI 子进程写入单测实证）；`GET /api/agent/runtime/perf` 实时暴露指标 | `VERIFIED (Benchmark + Cross-Process Subprocess Test)` | `packages/core/src/hot-store.ts` + `backend-ts/test/v44-hark-cache-byoa.test.ts` + `eval-v44-1000x-byoa.mjs` |
| **`FastSearchIndex` 全量双字元倒排索引 + O(1) 查询 LRU（500 记录 × 200 次同查询集）** | 同查询集 200 次**无缓存**查询：线性 `212.09ms` → 倒排剪枝 **`9.30ms`（`22.8×`）**；同查询集 200 次**重复**查询：线性 `214.08ms` → Epoch 校验 O(1) LRU **`0.326ms`（`656.1×`）**；冷构建一次仅 `4.96ms`；无 1024 双字元截断限制（>1,500 词长文档尾部精确命中），防返回数组篡改污染缓存 | `VERIFIED (Unbiased Benchmark + Long-Doc Test)` | `hot-store.ts` + `v44-hark-cache-byoa.test.ts` |
| **100 Agent `overview` 扇入 & BYOA 1-Shot Context Pack & `slimSchema`** | 100 路并发 `overview()`：`48.39ms → 0.077ms`（**`630.1×`**）；BYOA 1-Shot Context Pack（500 记录 + 501 Vault 文件）：冷组装 `10.11ms` → Epoch 稳态 **`0.001ms`（`10,214×`）**；100 Agent × 33 工具 `slimSchema` WeakMap 记忆化（预克隆在计时外）：`12.11ms → 0.267ms`（**`45.3×`**） | `VERIFIED (Unbiased Benchmark)` | `byoa.ts` + `catalog.ts` + `eval-v44-1000x-byoa.mjs` |
| **Hark 无锁运行中插话、批间抢占、并发幂等、引用溯源与冷静工作态** | 实测 `runAgentLoop` 5 步工具批在第 1 步后插话抢占：`226.79ms → 48.36ms`（**节省 `78.7%` 时延**，跳过 **4/5** 浪费工具且全部正确标记转向而非暂停）；`AgentHost` 显式 `admitting/running/finalizing` 生命周期 + 并发单飞 `idempotency_key` 去重（0 重复 LLM 调用、0 尾盘吞消息）+ `steered` / `reply_to_preview` 持久化；前端冷静单行 `工作中 · …` 默认折叠胶囊、`CornerDownRight` 弯曲引用头与 `AgentOutputPanels` 一键「固定到首页数据面板」，并修复侧栏「使用我的 Agent」副标题截断 | `VERIFIED (HTTP + Loop + UI Audit)` | `loop.ts` + `host.ts` + `EmbeddedAgentStreamView.tsx` + `AgentPanel.tsx` + `AgentOutputPanels.tsx` |
| **Next-Gen BYOA 协议（Context / Batch / 7 宿主熔断自愈 / Specialties 同步）** | 纯 TS `buildByoaContextPack` + Read-Parallel/Write-Serial `executeByoaBatch`（HTTP 默认 `AGENT_ACTOR` 防止静默继承用户特权）；伴侣端 7 宿主（`agy / claude / codex / gemini / opencode / omp / pi`）自愈故障转移链 + 30s 熔断冷却 + 无 `shell: true` 的 Windows `.cmd` 安全封装 + 4MB 输出上限 + `EPIPE` 容错；`POST /api/agent/byoa/sync-specialties` 严格仅同步用户已启用 `active` 专长（`realpathSync` + `O_EXCL` 原子落盘）；CLI `offeru context` / `offeru batch` / `offeru doctor --byoa` 端到端过测；4 份 `SKILL.md` 字节级同步一致；设置页挂载 `ByoaSyncCard`（`design:audit` **0 新增违规**） | `VERIFIED (HTTP + CLI E2E + Security Gate + Audit)` | `byoa.ts` + `super-agent.ts` + `agent-board.ts` + `cli.ts` + `ByoaSyncCard.tsx` + `v44-hark-cache-byoa.test.ts` |
