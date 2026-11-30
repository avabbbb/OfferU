# 插件跟上网页版：为什么复制 Token 而不是共享 Token

> **日期**：2026-11-30 · **视角**：OfferU 产品负责人
> **关联代码**：`extension/static/popup.css`、`extension/src/content/smartfill-v2/ui/field-overlay.ts`、`extension/src/mail/overlay.ts`、`extension/src/content.ts`

同一天早些时候，网页版按用户的原话「圆角太圆了，我还是喜欢更方一点，然后多加一点阴影」全站改方：面板 12、卡片 10、输入 8，卡片和输入框换上更实的阴影。插件没跟，于是用户在招聘官网上点「一键智填」、在 Gmail 里点「交给 OfferU」时，看到的还是 20px 的大圆卡和 999px 的长胶囊——同一个产品，两种手感。这次把插件补齐。

## 做了什么

- **同名同值的局部 Token**：弹窗在 `:root`、两个浮层在 Shadow DOM 的 `:host` 上各写一份 `--ou-radius-control/card/floating/panel`、`--ou-shadow-card-raised`、`--ou-shadow-field-raised`、`--ou-elev-menu` 等，名字和值都抄 `frontend/src/styles/design-tokens.css`。
- **按高度决定形状，和网页同一条规则**：高于约 40px 的不做胶囊。填表工具条（约 48px）、邮箱里的「交给 OfferU」（约 44px）、浮动坞（44–50px）从胶囊改成 12px；容器里的按钮改 8px，和外框同心。≤36px 的按钮、状态标签、开关不动。
- **阴影**：简历卡、设置卡、主纸面静止用 card-raised，输入框改成白底 + field-raised（悬停 field-hover）；浮层从 elev-3 换成更深的 elev-menu；字段旁的预览卡用 card-raised，悬停高亮用加强后的 elev-2-hover。深色主题卡片用深色版 card-raised。

## 为什么不共享一份 Token 文件

最直接的想法是让插件 import 网页版的 `design-tokens.css`。我们没这么做：

1. **两边运行环境不同**。浮层挂在第三方招聘页 / 邮箱页的 Shadow DOM 里，`all: initial` 隔离了宿主页面；整份网页 Token（几百个变量、含渐变画布和字体）塞进去，绝大部分用不上，还要处理 `:root` → `:host` 的改写。
2. **插件是独立打包、独立发版的产物**。共享文件意味着改网页 Token 会悄悄改变已上架插件的下一次构建，评审时很难看出来。
3. **代价可控**：插件只用到十来个 Token。复制一份、名字保持一致，再在 `visual-system.md` 写明「改这几个值时插件要一起改」，比引入跨包构建依赖更简单。

如果以后插件用到的 Token 多到一屏放不下，再考虑生成脚本。

## 怎么验证的

- 把弹窗（岗位 / 简历 / 设置 × 浅色 / 深色）、填表浮层（预览 / 全部填好 / 部分没写进去）、写信结果卡（全部填好 / 部分）、「交给 OfferU」胶囊、浮动坞用 Playwright 在真实尺寸下前后各截一张，左右拼图逐张看。
- 插件 `typecheck`、`vitest`、`wxt build` 全过；改动只在样式字符串和 CSS 里，没有动行为。
