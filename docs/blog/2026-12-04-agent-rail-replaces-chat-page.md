# 把「对话」页收进每页右侧：Agent 侧栏、手账今天页与按墨迹对齐的输入框

2026-12-04 · 交互验收页：[2026-12-04-agent-rail-replaces-chat-page.html](./2026-12-04-agent-rail-replaces-chat-page.html) · 素材：[assets/agent-rail-2026-12/](./assets/agent-rail-2026-12/)

## Why

主线 `3720c65` 里，和 Agent 说话有三个入口：今天页中间的输入框、一级导航「对话」（`/chat`）、Ctrl+K。用户的反馈很直接：今天页太挤，像落地页和数据页拼在一起；「对话」单独一页，意味着做岗位、改简历时要切走才能问 Agent。另外 `/canvas` 是 100 个 Agent 并发的演示画布，和求职任务没有关系。

## Before

- 导航 6 项：今天 / 对话 / 岗位 / 简历 / 面试 / 设置。
- 今天页：中间 Composer + Agent 卡 + 行动卡 + 动态面板，右侧又有一条「下一步」条，和今天页内容重复。
- 输入框是彩色流光小球 + 氛围光，底栏「+」有底色、「模型 / 权限」没有，窄栏只剩两个认不出的图标。
- 加载页跟随系统深色变黑，可应用本身只有浅色，深色系统的电脑会先黑一下再变白。

![改前 1440](./assets/agent-rail-2026-12/before-today-1440.webp)

## Design

| 方案 | 结果 | 取舍 |
| --- | --- | --- |
| 保留「对话」页，今天页再瘦身 | 入口仍然两处，做事时要切页 | 不选 |
| Agent 做成每页右侧侧栏（选） | 任何页面都能直接问，上下文就是当前页 | 窄屏要单独处理 |
| 浮动气泡 | 遮挡内容，长对话不好读 | 不选 |

- 宽屏（≥80rem）侧栏默认展开；窄于这个宽度默认收起；手机（<48rem）从底栏「Agent」按钮全屏打开。
- 今天页不再放输入框；新用户首屏保留一个输入框，降低第一次开口的门槛。
- 100 并发调度**只删网页演示页**，后端 `/api/agent/canvas/*` 与 CLI `offeru batch` 保留，因为多 Agent 调用确实要用。

## Implementation

- `navModel.ts` 改为 5 项；删除 `app/chat`、`app/canvas`、`/chat` 与 `/agent` 路由、`canvasApi` 和 HUD 里的遥测链接。
- `WorkbenchShell` 每页挂 `ContextRail`；新增 `openAgentRail()` 事件，今天页「去回答」、`composeToAgent` 都改成打开侧栏，不再跳 `/chat`。
- 删除 `ProactiveActionStrip`（与今天页重复）和 `GoldenThreeSecondsHero` / `HomeActionDeck`（今天页改为手账式一页）。
- 输入框：白纸卡 + 1px 细边，聚焦变墨线；去掉 `AgentOrb` 与 `::before` 光晕；底栏三个控件统一幽灵样式，悬停才出底；发送键无字时是细边圆。
- 加载页删掉 `prefers-color-scheme: dark` 分支，跟应用一致只有浅色。

### 视觉对齐，而不是盒子对齐

量的是截图里的墨迹，不是 DOM 盒子（2x 截图逐像素找非白像素）：

| 位置 | 改前 | 改后 |
| --- | --- | --- |
| 正文左缘 vs 标题栏图标 vs 输入框外框 | 23 / 13 / 13 px | 13 / 13 / 13 px |
| 「+」墨迹左缘 vs 输入文字左缘 | 浅底方块 26 px，加号本身在 34 px | 27.0 / 27.5 px（去底） |
| 右上「×」墨迹右缘 vs 输入框右框 | 373 / 377 px | 376 / 377 px |
| 底栏三控件墨迹中线 | — | 800.5 / 800.5 / 800.75 px |

做法很朴素：正文容器内边距从 14 改到 12，去掉空状态多余的 8px；「+」按钮 `margin-left: -0.625rem`，让加号的笔画而不是按钮盒子贴住文字；标题栏按钮缩到 28px，最后一个按钮 `margin-right: -0.5625rem`。触屏和 <48rem 隐藏左右拖宽手柄。

## After

![改后今天页 1440](./assets/agent-rail-2026-12/after-today-1440.webp)
![手机 Agent 全屏](./assets/agent-rail-2026-12/after-agent-390.webp)
![侧栏对齐 改前/改后](./assets/agent-rail-2026-12/agent-rail-align-before-after-390.webp)

演示录像：[agent-rail-walkthrough.webm](./assets/agent-rail-2026-12/agent-rail-walkthrough.webm)（Playwright 真实录制，切换今天 / 岗位 / 简历，侧栏一直在，最后在侧栏输入）。

## Eval

- `frontend`：`npm run typecheck` 通过；`npx vitest run` 66/67 文件通过，失败的 `src/lib/local/backend.test.ts` 审批用例在主线上同样失败，与本次无关；`npm run build:web` 通过。
- `npm run design:audit -- --base <base>`：0 条新增违规（三处新加的 `box-shadow` 描边改成了 `border` / `outline`）。
- 截图宽度 390 / 768 / 1440 都检查过；后端未改动。

## Limitations

- 没有用真实模型跑过侧栏对话（沙箱无模型 Key）。
- 新用户首屏仍是方格纸背景和两处输入（页面中间 + 侧栏），是否只留一处待定。
- BYOA 与 BYOK 合并成一个「接入 Agent」按钮、Ctrl+K 只做搜索，都还在等决定。
- 加载页里还有奶蛙插画，是否换成中性标记待定。

## Lessons

- 「代码对齐」和「看起来对齐」常差 4–10px：图标在按钮里有留白，CJK 字形有侧边距。验收要量墨迹。
- 删页面先确认后端是否还有别的调用方：`/canvas` 页删了，调度器留给 CLI。
- 加载页是在 JS 之前就渲染的独立 HTML，主题要和应用的真实主题来源一致，不能各跟各的。
