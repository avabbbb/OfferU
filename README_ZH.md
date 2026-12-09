<p align="center">
  <img src="./asset/logo.png" width="104" alt="OfferU logo" />
</p>

<h1 align="center">OfferU · 本地优先的 AI 求职工作台（Career OS）</h1>

<p align="center">
  <strong>贴一条 JD，3 秒出真实匹配分、原汤逐句红绿简历 Diff 与本机零上传求职工作台。</strong><br/>
  免登录即试 · 0 Token 体验核心闭环 · 绝不胡编经历数字 · 每一步改写都能 1 秒撤销。
</p>

<p align="center">
  <em>手账陪伴风 v4.5 · Hark 级 Agent 底层（KV / ReCAP / GEPA）· Obsidian 兼容知识库 · Streamable HTTP MCP</em>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="#实操动态演示">实操演示</a> ·
  <a href="#界面一览-v45">高清截图</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="./docs/PRD.md">产品需求</a> ·
  <a href="./docs/ARCHITECTURE.md">技术架构</a>
</p>

<p align="center">
  <a href="https://github.com/avabbbb/OfferU/blob/stats/stats/history.json"><img src="https://raw.githubusercontent.com/avabbbb/OfferU/stats/stats/card.svg" alt="OfferU repository stats, updated daily" /></a>
  <br />
  <img src="https://tally.yuki.sh/counters/github/avabbbb-offeru/badge?theme=rule34" alt="OfferU README views" />
  <br />
  <sub>仓库数据由 GitHub Actions 每日更新 · README 访问数为第三方计数器，不等于独立访客</sub>
</p>

---

## 实操动态演示

### 1. 黄金 3 秒工作台 — 0-Token JD 诊断、一键加载真实样板与苹果级控制舱 HUD

不需要先配 API Key，直接贴入任意岗位 JD（`<15ms` 确定性初筛），秒出匹配分、外包/截止避雷提醒与 AG-UI 执行流；点一下「加载样板求职周」即可进入完整工作台，右上角悬浮控制舱实时透明展示 **KV 前缀命中率、ReCAP 压缩省算力与本机 0 上传状态**。

<p align="center">
  <img src="./asset/demo/offeru-v45-golden-3s.gif" alt="OfferU v4.5 实操演示：黄金3秒0-Token诊断、一键样板与悬浮控制舱 HUD" width="840" />
</p>

### 2. Cursor 式原汤逐句红绿简历 Diff — 可点击核对本机出处 + 一键撤销

彻底告别传统 AI 改简历的“黑盒整篇重写 + 瞎编数据”焦虑！先看目标岗位的 **「① 同级共性 / ② +1/+2 资深标尺 / ③ 诚实证据缺口」**，再像 Cursor 改代码一样逐句审核红绿 Diff；**点击每一条量化指标旁的黄色盾牌，立刻展开你本机档案里的真实原话**；采纳直接写入下方 A4 简历预览，不满意 1 秒撤销回滚。

<p align="center">
  <img src="./asset/demo/offeru-v45-resume-diff.gif" alt="OfferU v4.5 实操演示：Cursor式逐句红绿简历Diff、点击核对本机档案出处、写入A4与一键撤销" width="840" />
</p>

<h3 align="center" id="高清演示视频">高清实操视频（1280×800 / 1080p）</h3>

<table>
  <tr>
    <td width="33%"><a href="./asset/video/offeru-v45-golden-3s.mp4"><img src="./asset/video/offeru-v45-golden-3s-poster.jpg" alt="播放 OfferU v4.5 黄金3秒实操视频" /></a></td>
    <td width="33%"><a href="./asset/video/offeru-v45-resume-diff.mp4"><img src="./asset/video/offeru-v45-resume-diff-poster.jpg" alt="播放 OfferU v4.5 Cursor式简历Diff实操视频" /></a></td>
    <td width="33%"><a href="./asset/video/offeru-launch-60s.mp4"><img src="./asset/video/offeru-launch-60s-poster.jpg" alt="播放 OfferU 60 秒概念宣传片" /></a></td>
  </tr>
  <tr>
    <td align="center"><a href="./asset/video/offeru-v45-golden-3s.mp4"><strong>v4.5 黄金 3 秒全流程</strong></a><br/><sub>0-Token 诊断 → 样板工作台 → KV/ReCAP HUD（1.8 MB MP4）</sub></td>
    <td align="center"><a href="./asset/video/offeru-v45-resume-diff.mp4"><strong>v4.5 原汤逐句简历 Diff</strong></a><br/><sub>+1/+2 标尺 → 点击核对出处 → 写入 A4 与撤销（1.5 MB MP4）</sub></td>
    <td align="center"><a href="./asset/video/offeru-launch-60s.mp4"><strong>60 秒产品宣传片</strong></a><br/><sub>为什么每一次投递都该从证据出发，而不是从零开始</sub></td>
  </tr>
</table>

<p align="center">
  <sub>以上动态图与 MP4 均由 Playwright 自动化测试直接从 OfferU v4.5 网页版真实录制，无 PPT 摆拍。Internal Beta 状态见 <a href="./docs/KNOWN_ISSUES.md">已知问题</a>。</sub>
</p>

---

## 界面一览（v4.5 手账陪伴风）

<p align="center">
  <img src="./asset/screenshots/01-today-workbench.png" alt="OfferU v4.5 黄金3秒首屏工作台" width="920" /><br/>
  <sub><strong>黄金 3 秒首屏工作台</strong>：0-Token JD 诊断、本机 PDF 解析、一键体验样板与双层透明能力边界。</sub>
</p>

<table>
  <tr>
    <td width="50%" valign="top"><img src="./asset/screenshots/08-resume-optimize.png" alt="Cursor式原汤逐句红绿Diff与展开的本机档案原话出处" /><br/><strong>Cursor 式原汤逐句红绿 Diff</strong><br/><sub>逐条「保留原句 / 采纳写入」；点击「出处：档案记忆 #id · 核对原话」直接验明真身，彻底消灭 AI 幻觉。</sub></td>
    <td width="50%" valign="top"><img src="./asset/screenshots/02-active-hud.png" alt="苹果级悬浮控制舱 HUD 弹层" /><br/><strong>苹果级悬浮控制舱 HUD</strong><br/><sub>不打断手账阅读体验，点开右上角胶囊即可实时查看 KV 命中率、ReCAP 省算力、GEPA 专长与本机 0 上传主权状态。</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="./asset/screenshots/12-resume-studio.png" alt="同级共性 / +1/+2 资深标尺 / 诚实证据缺口三维标尺" /><br/><strong>同级 / +1 / +2 岗位情报标尺</strong><br/><sub>在改简历前先看清面试官的加分项与诚实证据缺口（缺证据只追问、绝不代编），匹配分随采纳实时上涨。</sub></td>
    <td width="50%" valign="top"><img src="./asset/screenshots/10-instant-triage.png" alt="0-Token 极速初筛与外包避雷提示" /><br/><strong>0-Token 极速诊断与避雷门控</strong><br/><sub>贴入 JD 毫秒级返回匹配分、官网识别、外包/截止风险警示与实时 AG-UI 执行流；模糊岗位绝不静默淘汰。</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="./asset/screenshots/03-jobs-list.png" alt="OfferU v4.5 岗位多维视图" /><br/><strong>持久化岗位工作区 &amp; 五视图联动</strong><br/><sub>列表、表格、看板、甘特、日历共用同一份底层事件流，不再手动同步多个 Excel。</sub></td>
    <td width="50%" valign="top"><img src="./asset/screenshots/05-profile.png" alt="OfferU v4.5 职业证据档案与待确认记忆" /><br/><strong>证据驱动的个人求职档案库</strong><br/><sub>所有简历改写与面试复盘都锚定这里；AI 发现的新经历必须先进入「待确认」队列，由你点头才生效。</sub></td>
  </tr>
</table>

<p align="center"><sub>截图均来自 OfferU v4.5 local-web 网页版 1440×900 Retina（2× DPI）实机渲染，使用脱敏虚构样板（林沐 · 2027 届）。</sub></p>

---

## 为什么是 OfferU？

普通求职工具把你切成了五块：JD 在网页里、简历在 Word 里、投递靠 Excel 记、改简历靠复制粘贴给通用聊天框、面完复盘关掉标签页就全丢了——**每投一个岗位都得从零开始，还经常被 AI 瞎编出面试官一问就穿帮的数据**。

OfferU 把工作单位从「一次性聊天」升级成 **持续复利增长的本机 Career OS**：

```text
贴入 JD / 插件一键存岗 / 多来源批量采集（0-Token 确定性初筛，<15ms）
          ↓
同级共性 × +1/+2 资深标尺 × 诚实证据缺口（看清面试官真正要什么）
          ↓
Cursor 式逐句红绿 Diff + 可点击本机档案出处盾牌（绝不胡编数字，1 秒撤销）
          ↓
五视图投递看板（列表 / 表格 / 看板 / 甘特 / 日历）+ 公开官网逐字段预览填表（提交按钮永远由你亲手点）
          ↓
四维面试复盘 → GEPA 帕累托自动蒸馏个人求职专长 ↺
```

### 核心护城河与架构亮点

- **全网稀缺的「红绿 Diff + 可点击本机出处」护城河**：拒绝整篇盲改！每条改写都拆成独立红绿卡片，想留哪句留哪句；每个量化指标都带 **黄色验证盾牌**，点开就能逐字对照你本机档案里的真实原话；档案里没写过的技能只在「诚实证据缺口」里追问你，绝不越权瞎编。
- **黄金 3 秒零门槛体验**：打开网页版即用，不用注册账号、不用先把简历上传云端、甚至不用先填 API Key，就能直接体验 0-Token JD 诊断、样板工作台与原汤红绿 Diff。
- **多来源岗位采集（本机桌面伴侣）**：除了手动贴 JD 和插件一键存岗，还能按你勾选的来源批量采集公开岗位：北森、飞书招聘、Moka、实习僧，以及 Greenhouse / Lever / Ashby / Workable / SmartRecruiters / Workday 六个海外 ATS；BOSS 直聘等需要登录的招聘站在你本机的 Chrome 里登录后采集（智联 / 猎聘 / 前程无忧适配仍在完善）。会话 Cookie 只按站点域名留在进程内存、退出登录即清，不落盘明文。
- **Hark 级前沿 Agent 底层（纯 TypeScript）**：
  - **三级静态前缀 KV Cache**：锁死系统提示词前缀并执行缓存感知清理，多轮对话大幅省 Token 与提速。
  - **ReCAP 上下文依赖图**：为「已确认经历证据」加上不可驱逐的黄金护盾，同时把冗长原始 JD/网页抓取折叠成可逆句柄。
  - **GEPA 帕累托个人专长自进化**：把每次面试复盘与你的偏好反馈蒸馏成可验证的个人求职专长，仅在事实忠实度、JD 命中、深挖抗压、表达精炼多维提升时自动晋升。
  - **AG-UI / A2UI + 零依赖 Streamable HTTP MCP（`/mcp`）**：界面采用结构化 AG-UI 事件流与 A2UI 卡片；本机桌面伴侣原生开放 MCP 2025-03-26 JSON-RPC 2.0 端点，Cursor / Claude Code / Codex 可直接接入。
- **100% 本机隐私主权与人类最终拍板权**：
  - 数据只留在你的浏览器（`IndexedDB`）或你的电脑（`SQLite` + 无损 Obsidian Markdown 知识库）；Cloudflare Worker 只发静态资源与无状态转发你自带的 BYOK 模型请求，**不建任何云端数据库、不存任何用户数据**；可选的 S3 / R2 云同步也只把本机加密后的密文传到**你自己的**存储桶（见 [docs/sync.md](./docs/sync.md)）。
  - 所有写入记入可回滚日志（随时一键撤销）；邮件发送与官网网申提交永远由你亲手确认。
  - 浏览器插件的权限分三档：导入岗位、新建截止日直接放行；存档案 / 记忆 / 记录、删除、启动采集等进「等你决定」由你确认（单次有效、5 分钟作废）；改模型配置 / API Key、调用模型、发邮件、整体导入覆盖一律拒绝。

---

## 系统架构

一套纯 TypeScript 核心规则（`packages/core`），一个运行时无关的 Hono 应用（`backend-ts`），跑在三个地方：

```mermaid
flowchart LR
    UI["React 手账界面 v4.5<br/>黄金3秒 · 原汤Diff · 悬浮控制舱"] -->|fetch /api/* & AG-UI SSE| APP["Hono 应用<br/>backend-ts createApp"]
    EXT["WXT 浏览器插件<br/>一键存岗 · 官网填表预览"] --> APP
    AG["Cursor / Claude Code / Codex"] -->|Streamable HTTP /mcp 或 CLI| APP
    APP --> CORE["packages/core（纯 TS）<br/>工具表 · ReCAP · KV · GEPA · Diff · 撤销"]
    CORE --> IDB[("IndexedDB<br/>网页版 local-web")]
    CORE --> SQL[("SQLite + Obsidian 知识库<br/>本机 Node 桌面伴侣")]
```

| 模块 | 职责边界 |
| --- | --- |
| **`packages/core`** | 纯 TypeScript 领域规则（零 React / DOM / `node:*` 依赖）：工具表、0-Token 诊断、Cursor 式原汤红绿 Diff、ReCAP 依赖图、KV 前缀缓存、GEPA 专长蒸馏、AG-UI/A2UI 构建器、撤销日志与内置 Agent 循环。 |
| **`backend-ts`** | 运行时无关的唯一 Hono 应用（`createApp`）+ 各形态适配器：网页版直接**跑在浏览器页面内**；桌面伴侣跑在 **Node 本机**（SQLite、PDF、邮箱草稿、Streamable HTTP `/mcp`）；**Cloudflare Worker** 仅托管静态站与无状态转发模型请求。 |
| **`frontend`** | Vite + React + Radix Primitives 界面，严格遵循手账陪伴风语义 Token（`design-tokens.css`）与 `npm run design:audit` 自动化审计。 |
| **`extension`** | WXT 浏览器插件，负责公开招聘页一键存岗、官网网申逐字段预览/填入/回读/撤销（不碰密码证件号、永不静默提交），以及网页版的邮箱写信辅助；操作按三档权限放行 / 待你确认 / 拒绝。 |

详细技术边界见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)、[docs/DESIGN.md](./docs/DESIGN.md) 与 [AGENTS.md](./AGENTS.md)。

---

## 快速开始

> 环境要求：**Node.js 24+**（最低 22.19+）。原 Python 后端已退役归档在 tag `python-backend-final`，路由对照见 [docs/route-coverage.md](./docs/route-coverage.md)。

### 方式一：纯网页版 Local-Web（零后端、数据只存你浏览器里）

```bash
npm --prefix backend-ts install && npm --prefix frontend install
cd frontend && npx vite --mode local-web --port 7410
```

浏览器打开 `http://localhost:7410`，无需配置任何 Key，直接点「一键加载样板」或贴入任意 JD 即可体验 0-Token 初筛与原汤红绿简历 Diff；需要接入完整大模型时，到 **设置 → 模型** 填入任意 OpenAI / Anthropic 兼容 Key 即可。

部署自己的免费 Cloudflare Workers 静态托管（见 [docs/DEPLOY-CLOUDFLARE.md](./docs/DEPLOY-CLOUDFLARE.md)）：

```bash
cd frontend && npm run build:web
cd ../backend-ts && npm run worker:dev   # 或执行 npm run deploy
```

### 方式二：本机桌面伴侣 + 外置 Agent（SQLite + CLI + Streamable HTTP `/mcp`）

```bash
npm --prefix backend-ts install && npm --prefix frontend install
npm --prefix frontend run build
npm --prefix backend-ts run cli -- start          # 启动工作台、HTTP API 与 /mcp（http://127.0.0.1:8766）
npm --prefix backend-ts run --silent cli -- tool  # 查看外置 Agent 可调用的全部工具与参数 Schema
```

接入 **Cursor / Claude Code / Codex / OpenCode** 的两种方式：
1. **零依赖 Streamable HTTP MCP**：将任意支持 MCP 2025-03-26 的客户端直连 `http://127.0.0.1:8766/mcp`，即可原生调用 OfferU 全量工具并读取 `offeru://overview` 资源。
2. **Agent Skill + 命令行**：使用 [`.agents/skills/offeru/SKILL.md`](./.agents/skills/offeru/SKILL.md)（在「设置 → 我的 Agent」可一键生成本机接入配置）。

---

## 验证与工程门禁

```bash
# 后端 + Core 契约测试 + Worker 打包校验
cd backend-ts && npm run typecheck && npm test && npm run worker:dry-run

# 前端视觉 Token 审计 + 单元测试 + 零 Node 内置模块网页构建
cd frontend && npm run design:audit && npm run design:audit:test && npm run typecheck && npm test && npm run build:web
```

- **v4.5 已落地并全量验证**：5 类核心记录与一键撤销、网页版 IndexedDB + 无状态 Cloudflare Worker、黄金 3 秒 0-Token 诊断与 AG-UI/A2UI、Cursor 式原汤逐句红绿简历 Diff + 可点击本机出处 + 同级/+1/+2 标尺、ReCAP 可逆上下文依赖图 + KV 前缀缓存 + GEPA 帕累托专长蒸馏、零依赖 Streamable HTTP `/mcp`、S3/R2 端到端加密同步（`packages/sync`）、Obsidian 无损知识库、WXT 官网填表预览/回读/撤销 E2E、多来源岗位采集（北森 / 飞书 / Moka / 六个海外 ATS / 登录态招聘站）与插件三档权限。
- **待补充验收 / 路线图**：真实 QQ / 163 / Gmail 账号在线 IMAP/SMTP 与网页邮箱写信验收、Outlook OAuth、智联 / 猎聘 / 前程无忧登录态采集完善、签名桌面安装包与自动更新。详见 [docs/KNOWN_ISSUES.md](./docs/KNOWN_ISSUES.md) 与 [docs/eval/v3-goal-matrix.md](./docs/eval/v3-goal-matrix.md)。

---

## 参与贡献与安全

- 安全架构与本机加密说明：[SECURITY.md](./SECURITY.md)
- 产品需求与开发指南：[docs/PRD.md](./docs/PRD.md) · [docs/DESIGN.md](./docs/DESIGN.md) · [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md) · [docs/CONTRIBUTING.md](./docs/CONTRIBUTING.md)
- AI Coding Agent 协作规范：[AGENTS.md](./AGENTS.md)

## License

[MIT](./LICENSE)
