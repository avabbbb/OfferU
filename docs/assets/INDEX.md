# 素材索引（Dreaming 素材层）

仓库里开发素材（截图、GIF、视频）的唯一索引。做 README、报告、博客或宣传片时先查这里，引用已有文件，不再复制一份。规则见 [AGENTS.md §4](../../AGENTS.md)。

- **不搬家**：素材留在原目录（`asset/`、`docs/blog/assets/`、`docs/design/assets/`、`docs/assets/`、`docs/archive/`），这里只记录。
- **新增素材**：Push 前先筛选，只提交精选截图和压缩后的演示视频，并在下表加一行。大型原始录屏放 GitHub Release Assets 或其他经授权的持久存储，在这里记下链接。
- **来源**列：`真实渲染` = 真实运行的产品截图 / 录屏；`示例数据` = 画面里是虚构或样板数据，不是任何真实用户的资料；`设计稿` / `mock` = 不是运行中的产品。
- 不收录产品自身资源（`frontend/public/`、`frontend/src-tauri/icons/`、`extension/static/`、`backend-ts/assets/school_logos/`）。

整理于 2026-12-04（`main` @ 3720c65f）。逐张的「示例数据」标注按所在目录的说明与报告上下文判断，未逐张人工核对。

## README 与宣传（`asset/`）

| 功能 | 版本 | 路径 | 用途 | 来源 |
| --- | --- | --- | --- | --- |
| 产品界面截图 01–09（今天、看板、岗位表、岗位详情、档案、日历、设置、简历优化、接入 Agent） | v0.2 前后 | [asset/screenshots/](../../asset/screenshots/) | README 截图区；生成方法见 [STORYBOARD.md](../../asset/demo/STORYBOARD.md)（`capture.mjs` + `demo-seed.json`） | 真实渲染 · 示例数据（虚构公司与候选人） |
| 产品界面截图 10–12（即时初筛、样板工作台、简历工作室） | v4.5 | `asset/screenshots/10-instant-triage.png` 等 | README 截图区 | 真实渲染 · 样板数据 |
| 黄金 3 秒工作台演示 | v4.5 | `asset/demo/offeru-v45-golden-3s.gif`、`asset/video/offeru-v45-golden-3s.mp4`（含 poster） | README 顶部演示 | 真实渲染（Playwright 录制） · 样板数据 |
| 逐句红绿简历 Diff 演示 | v4.5 | `asset/demo/offeru-v45-resume-diff.gif`、`asset/video/offeru-v45-resume-diff.mp4`（含 poster） | README 演示 | 真实渲染（Playwright 录制） · 样板数据 |
| 60 秒宣传片 | 2026-10 | `asset/video/offeru-launch-60s.mp4`（约 15 MB，含 poster） | README 宣传片 | 剪辑成片 |
| 英文产品演示 | 2026-10 | `asset/video/offeru-walkthrough-en.mp4`（约 22 MB，含 poster） | 目前没有文档引用 | 剪辑成片 |
| Logo | — | `asset/logo.png` | README 页头 | 品牌资源 |
| 早期首页图、操作文档海报、视觉参考图 | 2026-10 前 | `asset/offeru-home.png`、`asset/OfferU-操作文档海报.png`、`asset/visual-fabric-reference.png` | 目前没有文档引用 | 来源未标注 |

## 阶段报告与博客（`docs/blog/assets/`）

| 功能 | 版本 | 目录 | 被谁引用 | 来源 |
| --- | --- | --- | --- | --- |
| Notebook Companion 手账风改版 + 插件性能 | v4 | [2026-12-01-notebook-v4/](../blog/assets/2026-12-01-notebook-v4/) | [v4 博客](../blog/2026-12-01-notebook-companion-v4-and-extension-perf.md)、v4 showcase HTML | 真实渲染（改前 / 改后截图、走查 GIF / webm） |
| 黄金 3 秒工作台 | v4.5 | [golden-3s-2026-12/](../blog/assets/golden-3s-2026-12/) | [v4.5 博客](../blog/2026-12-02-offeru-v45-golden-3s-grounded-diff-engineering.md)、golden-3s 报告 HTML | 真实渲染 · 样板数据 |
| 简历 Diff 与 README 焕新（第 3 轮） | v4.5 | [round3-resume-diff-2026-12/](../blog/assets/round3-resume-diff-2026-12/) | v4.5 博客、round3 报告 HTML、v4.5 工程长卷 HTML | 真实渲染 · 样板数据 |
| 本机 Product Dreaming（档案复盘） | v4.6 | [product-dreaming-2026-12/](../blog/assets/product-dreaming-2026-12/) | [双大脑博客](../blog/2026-12-02-offeru-dual-brain-dreaming-and-v46-editorial-restraint.md)、dual-brain 报告 HTML | 真实渲染 · 样板数据 |
| 克制重构与渐进式披露 | v4.6 | [v46-editorial-restraint-2026-12/](../blog/assets/v46-editorial-restraint-2026-12/) | 双大脑博客、v4.6 showcase HTML | 真实渲染 · 样板数据 |
| 暖纸启动页与统一加载态 | v4.7 | [v47-loading-splash-2026-12/](../blog/assets/v47-loading-splash-2026-12/) | v4.7 showcase HTML | 真实渲染 |
| Agent 侧栏取代对话页、手账今天页、输入框墨迹对齐、浅色加载页 | 2026-12-04 | [agent-rail-2026-12/](../blog/assets/agent-rail-2026-12/)（7 张 webp + 1 段 webm，共约 590 KB） | [2026-12-04 博客](../blog/2026-12-04-agent-rail-replaces-chat-page.md)、同名 HTML 验收页 | 真实渲染（Playwright） · 样板数据；改前图为 `3720c65` |
| Agent 工具步骤、思考行、用户气泡、输入框照 Tapnow 复刻 | 2026-12-05 | [agent-steps-tapnow-2026-12/](../blog/assets/agent-steps-tapnow-2026-12/)（5 张 webp，共约 200 KB） | [2026-12-05 博客](../blog/2026-12-05-agent-steps-like-tapnow.md)、同名 HTML 验收页 | 真实渲染（Playwright） · 样板数据；对比帧取自用户提供的 Tapnow 录屏 |
| 深色模式改纯中性灰（照 Tapnow） | 2026-12-05 | [dark-neutral-2026-12/](../blog/assets/dark-neutral-2026-12/)（6 张 webp，约 190 KB） | [2026-12-05 博客](../blog/2026-12-05-dark-mode-neutral-like-tapnow.md) | 真实渲染（Playwright） · 样板数据 |
| 简历工作室 Notion 式标签 | v5.0 | [v50-resume-studio-2026-12/](../blog/assets/v50-resume-studio-2026-12/) | v5.0 showcase HTML | 真实渲染 · 样板数据 |

`golden-3s-2026-12/naiwa-thinking.webp` 同时被前端页面引用（`frontend/src/app/page.tsx` 等），移动前先改代码。

## 红队审计阶段验收（`docs/reports/2026-12-24-redteam-audit/`）

| 功能 | 版本 | 路径 | 用途 | 来源 |
| --- | --- | --- | --- | --- |
| Module B v2 多源岗位采集验收（B01–B14：WOFF 解码 / 北森与 9 公开 ATS / 4 登录站 / SQLite 配置 API / 60 家 9 行业目录 / 9-ATS 解析 / 两层路由 / Settings & `/jobs` UI / Live Smoke） | 2026-12-25 · `fix/module-b-acquisition`（`0fc91815` + 复审修复） | [assets/wave-b/](../reports/2026-12-24-redteam-audit/assets/wave-b/)（before/after 截图、Before/After `ui-flow.gif`、`report.json`、`live-smoke.json`） | [wave-b-verify.html](../reports/2026-12-24-redteam-audit/wave-b-verify.html)（Human Gate #2 验收）；回放 35/35、Live Smoke exit 0 | 真实渲染（独立 companion `:18770` + 隔离数据目录 Playwright 录制）· 公开岗位目录与示例数据；无用户私有数据 |
| Module E 简历工作台（E01–E17）Before/After 验收 | 2026-12-28 | [wave-e-verify.html](../reports/2026-12-24-redteam-audit/wave-e-verify.html) · [assets/wave-e/](../reports/2026-12-24-redteam-audit/assets/wave-e/) | Module E 红队修复验收：同一脚本 before/after report.json（clean SHA `714b4ea8`, `distHasLocalWeb: false`）、PDF 像素/字体校验、16 张 Before/After 真实渲染截图与 PDF | 真实渲染（Playwright Chromium）· 示例数据 |
| Module F 投递闭环（F01–F08）Before/After 验收 | 2026-12-27 | [wave-f-verify.html](../reports/2026-12-24-redteam-audit/wave-f-verify.html) · [assets/wave-f/](../reports/2026-12-24-redteam-audit/assets/wave-f/) | Module F 红队修复验收：同一脚本 before/after report.json、API 响应对比、11 张真实 MV3 Chromium E2E 截图 | 真实渲染（Playwright MV3 Chromium）· 示例数据 |
| Module G：面试准备/复盘、档案确认、Vault、Dreaming、策略/遥测、定时与同步 | 2026-12-26 | [wave-g-verify.html](../reports/2026-12-24-redteam-audit/wave-g-verify.html) · [assets/wave-g/](../reports/2026-12-24-redteam-audit/assets/wave-g/)（`before/` + `after/`） | 离线 Before/After 验收报告：23 项断言 `0/23 → 23/23`，含 `infra-hud-honest.png`、`profile-unified-queue.png`、`schedules-local-web.png`、`sync-conflict-ui.png`、`review-debrief.png`、`interview-debrief-flow.gif` | 真实渲染（Playwright，本地 mock LLM/S3）· 样板/合成数据 |

## 设计、评测与归档

| 功能 | 版本 | 路径 | 用途 | 来源 |
| --- | --- | --- | --- | --- |
| 色卡 | v2 | `docs/design/assets/palette-v2.png` | visual-system 与设计文档 | 设计稿 |
| HIG 审计改前 / 改后 | 2026-11-13 | `docs/design/assets/before-2026-11-13.png`、`after-2026-11-13.png` | 对应 [hig-audit-2026-11-13.md](../design/hig-audit-2026-11-13.md)，目前没有文档直接引用 | 真实渲染 |
| 定制简历 → 编辑 → 改动记录 → 撤销 端到端 | 2026-11-04 | [e2e-2026-11-04/](./e2e-2026-11-04/) | 归档的 ITERATION-2026-11-04 | 真实渲染 |
| 数据安全评测截图 | 2026-08 | `docs/archive/pre-2026-10/evals/reports/artifacts/` | 归档的 data-safety 评测报告 | 真实渲染 |
| 纸感简历对比、重新定制交互 | 2026-10 前 | `docs/archive/pre-2026-11/product/assets/` | 归档的产品设计文档 | `tailor-regenerate-mock.png` 为 mock；另一张来源未标注 |

## 待用户决定的清理候选

下面这些是同一文件的重复副本（内容哈希相同）或没有任何文档引用。按 SOD 规则，删除或合并前先问用户；已提交的文件即使删除也仍在 Git 历史里，所以这只影响以后的仓库体积。

- 完全相同的副本：
  - `asset/demo/offeru-demo.gif` = `asset/demo/offeru-v45-golden-3s.gif` = `docs/blog/assets/round3-resume-diff-2026-12/offeru-v45-golden-3s.gif`（约 4.1 MB × 3）
  - `asset/demo/offeru-v45-resume-diff.gif` = `docs/blog/assets/round3-resume-diff-2026-12/offeru-v45-resume-diff.gif`（约 2.8 MB × 2）
  - `asset/screenshots/01-today-workbench.png` = `golden-3s-2026-12/after-home-fresh-1440.png` = `after-home-fresh-full.png`
  - `asset/screenshots/02-active-hud.png` = `golden-3s-2026-12/after-hud-popover-1440.png`；`10-instant-triage.png` = `after-instant-triage-risk.png`；`11-sample-active-today.png` = `after-sample-active-1440.png` = `after-sample-active-full.png`
  - `golden-3s-2026-12/before-home-fresh-1440.png` = `before-home-fresh-full.png`
  - `asset/screenshots/05-profile.png` = `product-dreaming-2026-12/before-profile-1440.png` = `round3-resume-diff-2026-12/v45-profile-1440.png`；`03-jobs-list.png` = `round3-resume-diff-2026-12/v45-jobs-1440.png`；`08-resume-optimize.png` = `after-resume-citation-1440.png`；`12-resume-studio.png` = `after-resume-studio-1440.png`
- 没有文档引用：`asset/offeru-home.png`、`asset/OfferU-操作文档海报.png`、`asset/visual-fabric-reference.png`、`asset/video/offeru-walkthrough-en.mp4`（约 22 MB）、`asset/screenshots/11-sample-active-today.png`、`golden-3s-2026-12/after-*-full.png`、`before-home-fresh-full.png`、`round3-resume-diff-2026-12/after-resume-a4-live-1440.png`、`v45-profile-1440.png`、`v46-editorial-restraint-2026-12/after-hero-1440.png`、`after-resume-l1-1440.png`、`v50-resume-studio-2026-12/editor-before-classic.png`、`docs/design/assets/before-2026-11-13.png`、`after-2026-11-13.png`、`docs/archive/pre-2026-11/product/assets/paper-kami-before-after.png`。
