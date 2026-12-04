# Agent 栏的工具步骤与对话框：照 Tapnow 录屏逐帧复刻

2026-12-05 · 交互验收页：[2026-12-05-agent-steps-like-tapnow.html](./2026-12-05-agent-steps-like-tapnow.html) · 素材：[assets/agent-steps-tapnow-2026-12/](./assets/agent-steps-tapnow-2026-12/)

## Why

用户给了一段 Tapnow 的录屏，要求右侧 Agent 栏的工具步骤和对话框照它做。改前的步骤是彩色胶囊卡片 + 像素加载动画，失败是红字大卡；用户气泡右下角被拉成一大段弧（「歪胶囊」）。

## Before

- 每个工具一张卡，查询词、状态色、红色错误卡混在一起，跑长任务时一屏全是卡。
- 思考是单独的折叠框，运行时是像素加载动画。
- 用户气泡用了 `--ou-radius-check`（现为 999px）做右下角，再加 2px 硬投影。

![气泡改前改后](./assets/agent-steps-tapnow-2026-12/bubble-before-after.webp)

## Design

从录屏里逐帧量（3838×2366，第 136 秒）：正文、步骤、气泡、占位字同为 14px；步骤行距约 27px，标题行 32px；全部一种灰，状态不靠颜色；正在跑的那行文字上有一条亮光从左往右扫，约 83px/s；思考是组里第一行「已思考 1s ›」；停止键是灰圆 + 方块。

## Implementation

- `EmbeddedAgentStreamView.tsx` 的 `ToolExecutionList` 改为一组步骤：标题行「完成了 N 个操作」+ 极淡竖线 + 子项；运行中自动展开，跑完收起；失败只写「(没成功)」+ 一行灰字原因；查询词进 tooltip。
- `AgentThinkingBlock.tsx` 改为步骤行（运行中转圈「思考中… · Ns」，完成 Brain 图标「已思考 Ns」）；`thinkingLabel` 输出 `3s`、`2m 5s`。
- `AgentPanel.tsx`：思考与工具放进同一组；第一个工具开始即结束思考计时；完成的消息保存 `steps`，读历史时从事件流重建；删除 `PixelLoader`；运行中发送键变「停止」。
- `globals.css`：用户气泡四角 12px、6% 平涂、无阴影；输入框 12px 圆角、淡边、比底色浅一档；末尾 `.agent-step*` 一整块。

## After

![对比](./assets/agent-steps-tapnow-2026-12/tapnow-vs-offeru-running.webp)
![运行中](./assets/agent-steps-tapnow-2026-12/light-1440-1-running.webp)
![完成后收起](./assets/agent-steps-tapnow-2026-12/light-1440-2-done.webp)
![展开](./assets/agent-steps-tapnow-2026-12/light-1440-3-expanded.webp)

### 第二轮（用户说「差得远」之后）

第一轮的对比图两边比例不一样（Tapnow 缩到 0.81、我们是原尺寸），看起来像对上了，其实没有。第二轮把 Tapnow 原帧按 2.37 倍屏换算到同一比例再叠：

- 行距不对：Tapnow 行距约是字高的 2.2 倍，我们只有 1.9 倍。步骤固定 13.5px，行高 30px，标题行 36px。
- 正在跑的那行：Tapnow 用的是动作图标 + 流光 + 「· 17s」，不是紫色转圈。改成一样，1 秒起就显示秒数。
- 标题：跑的时候是最近做完的那组（「读取了 2 个节点」），图标跟着动作走；跑完同类说同类、混合说「完成了 N 个操作 · Ns」。
- 连续同类的步骤合成一行（「读取了 3 项内容」），具体每一步放进悬停提示；失败的不合并。
- 思考行运行中也是 Brain 图标 + 流光，不再转圈。
- 输入框默认两行高，边框和 + 钮更淡。

## Eval

- `frontend`：`tsc --noEmit` 通过；`vitest run src/components/workbench src/lib` 61 个文件 334 个用例全部通过；`build:web` 通过。
- 截图是 Playwright 真实渲染、样板数据，浅色与深色、1440 与 390 宽各一套。

## Limitations

- 只改了 Agent 栏的步骤、思考、气泡和输入框；侧栏墨线、切页动效、今天页「更多」等改动没有一起推。
- `--ou-radius-check` 还用在引用条、流式光标、排队行、技能焦点环上，没有逐一审计。
- 深色底仍是站点自己的偏蓝灰，Tapnow 是纯中性灰；这属于全站配色，没有在对话框里单独改。
- 思考秒数取自前端计时，模型不回思考事件时显示 1s。

## Lessons

量录屏要量像素和帧，不要凭感觉：字号、行距、光带速度一量就清楚，之前「差很多」主要差在颜色太多、卡片太重。
