# 深色模式改成 Tapnow 那种纯中性灰

> 2026-12-05 · 用户：「深色模式的颜色也是他那个更好看，能否改成他的配色」

## Why
旧深色底是偏蓝的炭灰（页面 `#16171b`、侧栏 `#1c1e24`、次要字 `#959aa8`），和 Tapnow 录屏放在一起看，我们发冷发蓝，Tapnow 是不带色相的纯灰，更干净。

## Before / After
![左：旧深色（偏蓝）；右：新深色（纯中性灰）](assets/dark-neutral-2026-12/rail-before-after.webp)

![今天页，新深色](assets/dark-neutral-2026-12/today-dark-after.webp)

## Design / Implementation
- 只改 `frontend/src/styles/design-tokens.css` 的深色块，组件一行没动。
- 所有低饱和的灰（R/G/B 差 ≤ 22）按亮度换成纯灰，共 83 处；彩色（橙、紫、九色状态、奶油黄）保持不变。
- 关键几档直接取 Tapnow 原帧实测值：页面 `#141414`、侧栏 / Agent 栏 `#1c1c1c`、卡片 `#1e1e1e`、输入框 / 控件 `#252525`、次要字 `#909090`、正文 `#f2f2f2`（原来偏暖的 `#f4f2ec`）。
- 渲染后取色：Agent 栏 `(28,28,28)`、输入框 `(36,36,36)`，和 Tapnow 一致。

## Eval
- tsc 通过；vitest `src/lib src/app` 43 文件 259 用例通过；`build:web` 通过。
- 截图用 Playwright 在 1440 宽、2 倍屏实拍，样板数据。

### 补充（同日下午）
- 插件弹窗与页面里的浮层（`static/popup.css`、根目录 `popup.css`、`src/content.ts` 的深色规则）同样去蓝调，共 176 + 22 处，底色取同一组 Tapnow 值。蓝色的「打开 OfferU」字色与状态色没动。
- 用户指出右侧 Agent 栏左边框几乎看不见：旧规则把左边框设成透明，只剩 0.5px 的 ring。现在 ≥48rem 时四边都是和左侧栏一样的墨线，手机整屏抽屉不加边框。

![插件弹窗：左旧（偏蓝）右新](assets/dark-neutral-2026-12/extension-popup-before-after.webp)

![Agent 栏左边框补上](assets/dark-neutral-2026-12/rail-left-border-after.webp)

## Limitations
- 浅色模式没动。
- 选中态的奶油黄、Agent 紫在纯灰底上比原来略跳，先保持，看用户反馈。
- 插件里蓝色的链接字与「读取中」胶囊仍是蓝色，和网页版墨黑主色不一致，未改。

## 补充：插件图标换成 OfferU 笑弧标
插件左上角原来是奶蛙头像（12-03 已决定弃用奶蛙）。现在换成内联 SVG：粗笔画「U」+ 黄色笑弧，取自 `frontend/public/offeru-mark.svg` 字标。「U」用 `currentColor` 跟随 `--text-main`，深浅色自动切换；「奶蛙手账贴士」改名「使用小贴士」。`static/mascot.webp` 暂留未删。

![插件笑弧标（浅/深）](assets/dark-neutral-2026-12/extension-logo-mark.webp)

## 补充：全站去掉奶蛙
README logo、favicon / apple-touch-icon、Agent 头像、加载占位、错误页、配对页统一换成 OfferU 笑弧标：新组件 `frontend/src/components/brand/OfferUMark.tsx` 取代 `NaiwaThinking`，「U」跟随 `--ou-text-primary`，笑弧用 `--ou-brand-smile`，只在 Agent 运行中来回描一遍（尊重 reduced-motion）。启动 splash 去掉奶蛙，只留字标。「奶蛙档案巡检」「奶蛙睡前体检」等文案去掉奶蛙。`frontend/public/mascot/` 原图保留未删（唯一原件），只是不再引用。

![README 图标与侧栏 Agent 头像（浅/深）](assets/dark-neutral-2026-12/brand-mark-site.webp)

验证：frontend tsc 通过，vitest 70 文件 370 测试全过，build:web 通过。
