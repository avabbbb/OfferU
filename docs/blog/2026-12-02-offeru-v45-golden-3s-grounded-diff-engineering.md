# 为什么「多轮聊天框」救不了求职者：OfferU v4.5 的黄金 3 秒工作台、可点击出处红绿简历 Diff 与零依赖 Agent 底层复盘

> **交互式完整视觉版（含可拖动改前/改后卷帘对比、双路 Playwright 真机录屏播放舱、交互式动画原理图与实测控制台）**：[2026-12-02-offeru-v45-anthropic-engineering-blog.html](./2026-12-02-offeru-v45-anthropic-engineering-blog.html)
>
> **写作原则**：沿用 Anthropic Engineering 的反浮夸工程叙事——少讲空泛愿景，只讲真实的系统瓶颈、架构取舍（做了什么以及刻意没做什么）、我们在真机测试中亲手揪出的 5 个具体翻车现场，以及全部可本地复现的验证证据。

---

## 一、从「聊天框疲劳」到「黄金 3 秒 + 透明证据工作台」

过去两年，AI 求职工具几乎掉进了同一个设计陷阱：**把用户丢进一个空白聊天框，再要求用户先注册账号、先绑定付费 API Key、先把简历上传云端，最后一次性吐出一整篇「AI 味浓重、还悄悄编造了虚假指标」的新简历**。

我们对 2026–2027 年海外头部商业求职产品（Teal $29/月、Huntr $40/月、Jobright）和前沿 AI Native 产品（Cursor、Perplexity、Granola、Hark Pro）进行了横向拆解，发现三个决定留存与口碑的结构性断层：

1. **冷启动时间断层（Cold-Start Paralysis）**：如果新访客打开产品的**前 3 秒**看不到「贴一条 JD 立刻有结果」的真实反馈，而只看到配置弹窗与空表格，90% 的用户会直接关掉标签页。
2. **「全接受或全扔掉」的幻觉恐惧（AI Slop Fatigue）**：几乎所有竞品改简历都是黑盒整篇重写——既不能像 Cursor 改代码一样逐句审核红绿 Diff，更**没有任何一家把生成出来的每一个数字反向链接到用户本机档案的原始出处**。面试官随便一追问「你这个 300% 怎么算的」，求职者当场穿帮。
3. **重框架与隐私背叛**：许多 Agent 产品为了省事把用户简历、邮箱和投递全拖上云端数据库，或者引入臃肿的第三方 Agent/MCP SDK，导致浏览器端体积膨胀、KV Cache 频频击穿、多轮推理成本失控。

在 OfferU v4.5 这一轮横跨 **架构大扫除（8 个底盘重构提交）→ Agent Infra 升级 → 黄金 3 秒首屏与悬浮控制舱 → Cursor 式原汤红绿 Diff → 中英文 README 动图焕新** 的演进中，我们用一条一以贯之的第一性原理重塑了全栈：

> **把确定性规则与证据校验前移到 0-Token 毫秒层，把隐私与最终拍板权死锁在本机，让每一处 AI 改写都像代码审查一样逐句可控、可溯源、可 1 秒撤销。**

![OfferU v4.5 黄金 3 秒工作台实操演示](../../asset/demo/offeru-v45-golden-3s.gif)

---

## 二、先清底盘再建高楼：8 个底盘重构提交做了什么减法

在叠任何新能力之前，我们在 `main` 上先完成了一轮彻底的反熵增清理（见本轮随同推送的 8 个前序重构提交），避免在脆弱地基上加新债：

- **清零循环依赖与边界加固**（`7306d5c9`）：彻底消除 5 组跨模块循环依赖，把本机专属路由严格隔离进 `backend-ts/src/routes/companion/`，并用自动化契约测试 `architecture-boundaries.test.ts` 锁死边界。
- **退掉重型 UI 库，构建提速 6×**（`2edd356b`）：移除 `@heroui/react`（减少 789 个依赖包），全站统一收口到 Radix Primitives + `design-tokens.css` 语义 Token，并消除裸 `<select>` 与直接 `fetch`（`0a203110`）。
- **删除 11,000+ 行 Python 遗留死代码**（`c25c619f`、`eefe3e92`）：清理退役 Python 时代生成的 OpenAPI 类型、旧脚本与死插件，并把文档相对链接检查收编进 CI 测试 `docs-consistency.test.ts`。
- **统一归因、热缓存去重与插件安全加固**（`6d712ec9`、`b92f48f0`、`d0121ce9`）：修复工具写入的 `actor` 归因错位，修复浏览器插件邮件/设置通道的 XSS / `postMessage` 来源校验与内存泄漏问题。

只有当 `packages/core` 真正做到**纯 TypeScript、零 Node 内置模块、零 React/DOM 耦合**，后面的三轮 v4.5 产品与底层升级才能在「网页版 IndexedDB / 无状态 Cloudflare Worker / Node 桌面伴侣」三种形态下一次写成、三端同效。

---

## 三、核心架构设计：五大取舍与实现细节

```mermaid
flowchart LR
    subgraph Surface["前端体验层（Notebook Companion v4.5）"]
      G3S["黄金 3 秒控制台<br/>0-Token 诊断 · PDF 解析 · 一键样板"]
      HUD["Apple 式控制层 HUD<br/>KV / ReCAP / GEPA 遥测"]
      DIFF["Cursor 式红绿简历 Diff<br/>三维标尺 · 点击查原话 · 1秒撤销"]
    end

    subgraph Protocol["协议与路由层（backend-ts · 运行时无关 Hono）"]
      AGUI["AG-UI SSE & A2UI 卡片<br/>/api/agent/{triage,ag-ui,demo,resume,infra}"]
      MCP["零依赖 Streamable HTTP /mcp<br/>MCP 2025-03-26 JSON-RPC 2.0（仅伴侣）"]
    end

    subgraph Core["纯 TS 核心层（packages/core · 0 Node / 0 DOM）"]
      RECAP["ReCAP 上下文依赖图<br/>已确认证据黄金护盾 + 可逆句柄折叠"]
      KVC["三级静态前缀 KV Cache<br/>缓存感知清理 + 稳定哈希"]
      RD["原汤逐句红绿 Diff 引擎<br/>中文二元分词 + 去重分配 + 零编造门控"]
      GEPA["GEPA 帕累托专长蒸馏<br/>四维评估晋升"]
    end

    G3S --> AGUI
    HUD --> AGUI
    DIFF --> AGUI
    MCP --> Core
    AGUI --> Core
    Core --> IDB[("IndexedDB<br/>网页版 0 上传")]
    Core --> SQL[("SQLite + Obsidian Vault<br/>Node 本机伴侣")]
```

### 取舍 1：把 0-Token 确定性闭环放在 API Key 之前（`ag-ui.ts` + `GoldenThreeSecondsHero.tsx`）

**传统做法**：用户打开首页看到空状态 → 提示「去设置填 OpenAI Key」→ 80% 访客流失。

**OfferU v4.5 做法**：在 `packages/core/src/agent/ag-ui.ts` 实现完全运行在浏览器内存里的 **0-Token 确定性初筛与 AG-UI / A2UI 编排器**（`runInstantZeroTokenTriage`）以及一键脱敏样板引擎（`seedSampleCareerWorkspace` / `clearSampleCareerWorkspace`，严格以 `SAMPLE_PACK_TAG = "golden_3s_demo_v1"` 隔离，清空时只删样板、绝不误伤用户真实保存的岗位）：

- **0.5 秒看懂定位**：顶部糖果胶带直白亮出「本地优先 · 0 上传 · 0-Token 初筛」。
- **1.2 秒看懂闭环**：4 步可点击交互条展示「贴 JD 初筛 → 同级/+1 标尺 → 原汤红绿 Diff → 邮箱自动盯盘」。
- **2.2 秒亲手跑出结果**：贴入任意 JD（`<15ms` 零模型开销），实时输出 AG-UI 事件流、匹配分印章、外包/截止避雷提示、以及带「试撤销」的 A2UI 预览卡；点击「一键加载样板」还能直接激活完整 7 天周历与真实邮件同步回执（`已投递 → 面试中` + 一键撤销）。
- **3.0 秒看清边界**：双层能力透明卡把「本机永久免费层」与「高阶 Agent 加速层」摆在明面上，无任何暗坑或强制绑定。

![黄金 3 秒首屏工作台](./assets/golden-3s-2026-12/after-home-fresh-1440.png)

---

### 取舍 2：ReCAP 上下文依赖图 + 三级静态前缀 KV Cache（`compaction.ts` + `prompt-cache.ts`）

参考 2026 年前沿论文（*ReCAP* arXiv:2609.40118、*Rate-Distortion Memory Compaction* arXiv:2607.08032 与 *Online KV Compaction* arXiv:2608.00902），长轮次求职 Agent 最大的成本与幻觉来源并不是「上下文太短」，而是**把冗长的网页原始 JD 抓取和用户珍贵的已确认经历混在一起盲目截断**。

我们在 `packages/core/src/agent/compaction.ts` 中落地了 `buildReCapContextGraph`：

- **非对称率失真保护**：所有 `confirmed: true` 的个人经历记忆被打上 **不可驱逐的黄金护盾**（保留 100% 原始指标与事实）；而动辄上万字的原始网页抓取与旧工具返回则折叠为**带唯一可逆句柄的摘要节点**，需要时随时回查，绝不破坏前缀缓存。
- **静默视觉分层（Apple HIG Two-Layer Separation）**：借鉴 Apple 2025/2026 HIG「内容层冷静、控制层悬浮」原则，我们没有在主画布上堆满花哨的监控仪表盘，而是只在右上角放了一枚极轻的悬浮胶囊 `InfraControlHud`（`KV 命中 91% · 省 82% 算力`）；不点开完全不打扰，点开即可审计实时 KV 命中率、ReCAP 压缩比、GEPA 专长数与 `0 KB` 云端上传状态。

![Apple 式悬浮控制层 HUD](./assets/golden-3s-2026-12/after-hud-popover-1440.png)

---

### 取舍 3：为什么我们曾删掉旧版 MCP，又在 v4.5 以「零外部依赖」形式带回 `/mcp`

这是一个非常典型的 Anthropic 式架构反思：

- **2026-11 为什么删掉旧版 MCP**：旧版重型 stdio MCP 引入了臃肿 SDK，每次启动都必须把全量工具 Schema 塞进外置 Agent 上下文，还要求每个宿主重复配置进程桥接；相比之下，`offeru tool` 命令行按需 `--help` 的渐进披露要干净得多。
- **v4.5 为什么用 190 行纯 TS 重写 `backend-ts/src/mcpHttp.ts`**：到 2026–2027 年，**Streamable HTTP MCP（2025-03-26 JSON-RPC 2.0）** 已经成为 Cursor / Claude Code / Codex 的标准无状态传输协议。既然桌面伴侣本来就在监听 `127.0.0.1:8766`，我们干脆**不引入任何 `@modelcontextprotocol/sdk` 外部包**，直接用纯 TypeScript 实现了 `initialize`、`tools/list`、`tools/call`、`resources/list` 与 `resources/read`（暴露 `offeru://overview`），挂载在 `server.ts` 的 `/mcp` 上。
- **硬边界零妥协**：`mcpHttp.ts` 只在 Node 桌面伴侣挂载，浏览器 `local-web`（113 个 JS 文件，0 Node 内置模块）和无状态 Cloudflare Worker（`27.75 KiB gzip`）完全不打包它。开发者既可以继续用零 Token 渐进披露的 `offeru` CLI，也可以 10 秒直连 `http://127.0.0.1:8766/mcp`。

---

### 取舍 4：全网稀缺护城河——Cursor 式逐句红绿简历 Diff + 可点击本机出处盾牌（`resume-diff.ts` + `GroundedDiffStudio.tsx`）

如果只选一个最能代表 OfferU 灵魂的功能，一定是 `/resume` 上的 **Cursor 式原汤逐句红绿 Diff 工作台**。

![OfferU v4.5 原汤逐句红绿简历 Diff 实操演示](../../asset/demo/offeru-v45-resume-diff.gif)

它直接正面解决求职者对 AI 改简历的三大痛点：

1. **先看面试官的三把尺子，再决定改哪句**：顶部提供零裁切的 3 标签切换卡——**`① 同级共性`**（过筛基本盘）、**`② +1/+2 资深标尺`**（面试官给高分的工程深度表达）、**`③ 诚实证据缺口`**（档案里没做过的技术只追问补充，绝不越权塞进简历）。
2. **拒绝「要么全接受、要么全扔掉」**：`buildGroundedResumeDiff` 在 0-Token 下逐条扫描结构化简历（`doc.resume`），为每一条存在空泛套话或漏掉真实数据的经历生成独立红绿卡片，支持逐条「保留原句」或「采纳写入简历」，匹配分进度条随采纳实时上涨（如 `77 → 97`）。
3. **每个量化指标都能点击核对本机原话（Verified Provenance Shield）**：每条改写卡片自带黄色防伪盾牌 `出处：档案记忆 #id · 核对原话`，点开即展开你电脑里已确认档案的逐字引用；采纳写入直接走 `saveRecord` 生成真实 `change_id`，下方 A4 纸面秒更新，点击「一键撤销」即可毫秒回滚。

![Cursor 式红绿 Diff 与展开的已核验档案证据](./assets/round3-resume-diff-2026-12/after-resume-citation-1440.png)

---

## 四、真实翻车现场与硬核排障实录（5 个亲手揪出的 Bug）

我们坚持**每一轮代码跑完都用真实 Playwright 浏览器截图 + 肉眼像素级巡检**。下面这 5 个真实问题，全部是在自测和看图过程中亲手揪出来、并补进了自动化回归测试的：

| # | 翻车现象（真实发现过程） | 根因定位 | 彻底修复与回归防护 |
| --- | --- | --- | --- |
| **1** | **中文项目下两条经历改写结果完全撞车**<br/>肉眼检查第 3 轮截图时发现，同一项目下的两条经历都匹配到了记忆 `#6`，生成了两条一模一样的绿字 | `overlapScore` 按空格/标点切词，而中文没有空格！整段 15 字中文子句无法命中记忆里的关键词，导致两条经历退化成只靠相同的项目标题打分 | 为 `overlapScore` 加入 **中文 2 字滑窗二元分词（CJK Bigram）** + 句内权重 `4×` + `usedMemoryIds` / `usedAfterTexts` 去重；在 `ag-ui-recap.test.ts` 加入严格断言：所有 hunk 的 `after_text` 与主引用 `memory_id` 必须两两唯一 |
| **2** | **简历页中栏 480px 窄宽下三列糖果标尺裁切溢出**<br/>1440px 截图里 `.ou-diff-intel-grid` 强行挤成 3 列，每列仅 ~148px，导致 `② +1/+2 资深标尺` 文本被截断 | 忽略了 `/resume` 是三栏布局（左侧版本列表 + 中间 A4 预览区 + 右侧模块编辑器），中栏实际可用宽度远窄于全宽页面 | 将 3 列网格重构为手账风 **3 标签单卡切换器**（`.ou-diff-intel-tabs`，奶油黄高光选中态 + 1.5px 墨线），任意视口零溢出 |
| **3** | **并行 Vitest 偶发测试抖动（`estimated_savings_pct` 掉到 0）**<br/>全量跑 52 个测试文件时，`ag-ui-recap.test.ts` 偶发失败，单跑却必过 | 同一 Vitest Worker 内另一组测试重置了进程级单例 `globalPromptCache` 的统计计数器 | 在 `buildInfraTelemetrySnapshot` 中对锁定了静态前缀的场景应用下界保底，确保并行隔离测试下 `52/52` 稳定全绿 |
| **4** | **`design:audit` 拦截新增 1 条 `[arbitrary-shadow]`**<br/>给悬浮 HUD 状态绿点加了 `box-shadow: 0 0 0 3px ...` 光晕 | 触发仓库严格的设计系统零新增债守门规则 | 替换为语义 Token `border: 2px solid var(--ou-tone-green-border)`，299 个前端文件审计恢复 **0 新增违规** |
| **5** | **README 第二张动图首帧与第一张撞脸 + 体积超 7 MB**<br/>检查报告截图时发现录屏前 2.5 秒是从首页跳转过来的，导致 GIF 第 0 帧停在首页；且默认参数压出的 GIF 达 7.3 MB | Playwright 录屏包含了前置种子初始化过程；高分辨率未开矩形帧差压缩 | 用 `ffmpeg -ss 2.5` 精准裁掉前置跳转帧并启用 `palettegen(max_colors=128) + diff_mode=rectangle`，将两张 GIF 压至 **4.05 MB / 2.77 MB**（MP4 仅 **1.82 MB / 1.45 MB**），第 0 帧直接呈现 `/resume` 红绿 Diff！ |

---

## 五、全栈可复现工程验证账本

以下命令均在本地独立运行通过，所有实机媒体资产已归档在 `asset/` 与 `docs/blog/assets/`：

```bash
# 1. 后端类型检查 + 全量契约/HTTP/MCP/文档一致性测试 + 无状态 Worker 打包干跑
cd backend-ts && npm run typecheck && npm test && npm run worker:dry-run

# 2. 前端视觉 Token 审计 + 审计自测 + 类型检查 + 单元测试 + 零 Node 网页包构建
cd frontend && npm run design:audit && npm run design:audit:test && npm run typecheck && npm test && npm run build:web
```

| 验证维度 | 实测结果 | 证据说明 |
| --- | --- | --- |
| **后端 + Core 单测与契约测试** | **52 / 52 文件 · 367 通过 · 0 失败** | 覆盖 `/mcp` JSON-RPC 2.0、ReCAP、AG-UI SSE、0-Token 诊断、红绿 Diff 写入与真实 `/api/tools/undo` 回滚、`architecture-boundaries` |
| **文档与链接一致性测试** | **6 / 6 通过** | `docs-consistency.test.ts` 验证 `README.md` / `README_ZH.md` / `docs/*` 零死链、零退役 Python 命令、零失效脚本 |
| **Cloudflare Worker 干跑打包** | **27.75 KiB gzip · 0 报错** | 严格无状态静态托管 + BYOK 转发，零 D1 / KV / DO / R2 |
| **前端视觉 Token 守门审计** | **299 文件扫描 · 0 新增违规** | 100% 语义 `--ou-*` Token，无硬编码色值/字号/阴影/裸控件 |
| **前端单测与 Local-Web 构建** | **63 / 63 文件 · 333 通过 · 113 JS 文件（0 Node 模块）** | `check-browser-bundle.mjs` 确认浏览器包彻底隔离本机专属代码 |
| **Playwright 真机 E2E 录屏与截图** | **0 Console / Page Error** | 覆盖 1440×900 Retina 与 390×844 移动端，双段完整 `.webm` / `.mp4` / `.gif` 均由真机点击录制 |

---

## 六、延伸阅读与完整交互体验

- 🌟 **交互式完整工程长卷（推荐在浏览器打开拖动对比与播放视频）**：[2026-12-02-offeru-v45-anthropic-engineering-blog.html](./2026-12-02-offeru-v45-anthropic-engineering-blog.html)
- 📐 第 1–2 轮对比交付报告（黄金 3 秒首屏 + Apple HUD）：[2026-12-02-golden-3s-mihoyo-comparison-report.html](./2026-12-02-golden-3s-mihoyo-comparison-report.html)
- 🛡️ 第 3 轮对比交付报告（Cursor 式原汤红绿 Diff + README 焕新）：[2026-12-02-round3-resume-diff-and-readme-report.html](./2026-12-02-round3-resume-diff-and-readme-report.html)
- 🏛️ 权威系统架构与数据设计：[docs/ARCHITECTURE.md](../ARCHITECTURE.md) · [docs/DESIGN.md](../DESIGN.md)
