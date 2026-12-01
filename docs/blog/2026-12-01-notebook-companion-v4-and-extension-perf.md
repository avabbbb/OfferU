# 为什么我们放弃「全站磨砂玻璃」，把 OfferU 做成一本带奶蛙的求职手账（v4 Notebook Companion + 浏览器插件性能治理）

> **日期**：2026-12-01  
> **配套交互式 HTML 高度可视化展示页（支持改前/改后滑块对比、HD `.webm` 录屏、`.gif` 动图与 12 图全屏画廊）**：[`2026-12-01-notebook-companion-v4-showcase.html`](./2026-12-01-notebook-companion-v4-showcase.html)

![Web 全链路手账陪伴风实机录屏](./assets/2026-12-01-notebook-v4/offeru-v4-walkthrough.gif)

---

## 一、一次诚实的「审美打回」：玻璃很好看，但求职者需要的是掌控感

上一个版本（v3 Glass）里，我们照着经典设计参考给 OfferU 铺了一层冷蓝到桃色的渐变底和半透明磨砂白卡。放在设计稿里它很「干净」，但放进每天打开、要盯几十个投递进度和面试时间的真实校招工作台里，三个问题很快暴露出来：

1. **视觉边界发虚，长时间看累眼**：没有轮廓线的半透明白卡叠在浅色背景上，到了岗位清单和 100-Agent 并发画布这种高密度视图，卡片之间只靠大范围扩散的灰影分隔，扫读节奏会变黏。
2. **情绪太「冷工具」，不像陪跑伙伴**：校招/实习冲刺期本身就很焦虑。全灰白的「冷静仪表盘」越看越像在给 HR 填 ERP，而不是在推进自己的求职计划。
3. **浏览器插件与主站割裂，而且藏着真实性能与连接 Bug**：插件默认打开「岗位」标签页竟然是一片空白、设置页还停留在早年蓝框风格；更严重的是代码里还留着 `health.runtime !== "python"`——**它会直接拒绝已经迁到 TypeScript 的本机伴侣服务（`backend-ts`）**，而且 `content.ts` 在 `<all_urls>` 挂着 `subtree: true` 的全 DOM `MutationObserver`，在招聘 SPA 站点上持续空转触发重排。

用户给出了非常直接的反馈：前端审美不够打动人，更喜欢**《我要做计划》**那种有温度、有条理的手账感，同时要求「**改 UI 之前必须先截图确认，以后视觉验收一律交付交互式 HTML（含对比截图与 GIF/录屏），不要再用纯 `.md` 堆图**」。

这其实帮我们确立了一个很关键的产品判断：**OfferU 是 Hark for Career，不是另一个冰冷的 B2B SaaS 后台。**

---

## 二、为什么是 Notebook Companion v4（以及我们刻意不做什么）

我们用 Playwright 实地体验了《我要做计划》的网页端与四象限/手账节奏，拆解出真正能提升求职工作台效率的五个视觉原语，并与 OfferU 原本的吉祥物 **奶蛙（`naiwa-thinking`）** 融合成 **v4 Notebook Companion**：

| 维度 | 为什么这么做 | 我们刻意不做什么 |
| --- | --- | --- |
| **画布底纹** | `#fcfbf7` 暖米白纸底 + `24px` 极淡（4.8%）手账方格线（`--ou-bg-wash` + `--ou-grid-size`），既像摊开的 Hobonichi 计划本，又不会干扰正文阅读 | 不做深色方格、不做噪点纹理图片、不在卡片上叠渐变 |
| **边界与层次** | `1.5px` 利落手绘墨线（`--ou-line-ink: #23252a`）+ 实心纸面偏移投影（`0 3px 0`），一秒区分外层主卡与内层弱边子块（`.ou-sheet .ou-sheet` 降级为软边暖纸） | 彻底淘汰 50px 扩散的「烟雾灰影」，绝不出现双层粗黑套框 |
| **选中态与进度** | 奶油黄荧光笔高光（`--ou-nb-butter-bg: #fff2b2`）+ 墨线偏移用于当前导航、视图切换、岗位匹配分圆章与 KV Cache 复用进度条 | 不破坏既有的语义纪律：**一屏仍只有一个墨黑主按钮**，橙/珊瑚表示紧急，紫色属于 Agent |
| **手账陪伴原语** | 在今天页加入**实时 7 天求职周历条**（从真实 `overview.todos` 渲染面试红点、笔试橙点、截止紫点）、**奶蛙贴纸徽章**、**活页螺旋环**与**彩色圆形打卡圈** | 绝不堆砌假数据挂件、不加花哨弹窗动效或额外动画库（全部纯 CSS + `--ou-motion-*`） |
| **深色模式** | 同步定义深炭灰方格纸（`#16171b`）+ 低饱和暗金奶油黄（`#473c17` / `#fbe594`），网页与插件双端一致 | 不做反白刺眼高亮 |

### 关键设计原则：所有视觉改版必须零违规通过 `design:audit`

我们没有为了赶进度放宽任何一条前端设计门禁。所有颜色、阴影、圆角和字号都收敛在唯一白名单文件 [`frontend/src/styles/design-tokens.css`](../../frontend/src/styles/design-tokens.css) 中；其余 `globals.css`、`components.css`、`jobs.css`、`settings.css` 以及所有 `.tsx` 均只引用 `--ou-*` 语义 Token。最终 `npm run design:audit` 结果为 **0 新增违规**。

---

## 三、改前 vs 改后实机对照（全量交互滑块见 HTML 展示页）

### 1. 今天手账工作台（Home）

| 改前（旧版） | 改后（v4 手账陪伴风 · 实机） |
| --- | --- |
| ![改前主页](./assets/2026-12-01-notebook-v4/before-home.webp) | ![改后主页](./assets/2026-12-01-notebook-v4/v4-home.webp) |

### 2. 100-Agent 并发手账画布（`/canvas`）

把原先堆叠杂乱的头部与多框卡片收敛为**5 列单行指标遥测带 + 100 节点圆点脉搏条 + 卡片 / `10×10` 矩阵切换 + 活页环奶蛙节点检查器**（实机点击「启动 100 并发」在本地浏览器约 54ms 完成 100/100 调度，Prompt Cache 94%、KV 前缀复用 81%，桌面与 390px 移动端均为 `0px` 横向溢出）：

| 改前（旧版） | 改后（v4 手账陪伴风 · 100/100 实跑） |
| --- | --- |
| ![改前画布](./assets/2026-12-01-notebook-v4/before-canvas.webp) | ![改后画布](./assets/2026-12-01-notebook-v4/v4-canvas-cards.webp) |

### 3. 岗位清单与详情（`/jobs`）

将岗位匹配分升级为**奶油黄圆形手账印章**，详情主卡加装活页环，列表选中态改为暖纸底 + 墨线偏移投影：

| 上一轮（v3.2 玻璃风） | 改后（v4 手账陪伴风 · 实机） |
| --- | --- |
| ![v3.2 岗位页](./assets/2026-12-01-notebook-v4/before-jobs-v3.webp) | ![v4 岗位页](./assets/2026-12-01-notebook-v4/v4-jobs.webp) |

---

## 四、浏览器插件：先治真实性能与 Bug，再做手账视觉统一

![浏览器插件手账交互录屏](./assets/2026-12-01-notebook-v4/offeru-v4-extension.gif)

很多人改插件只换皮肤，但审查 `extension/src/` 后，我们发现四个必须先根治的工程问题：

1. **修复 TS 伴侣连接误判（真实功能 Bug）**：[`extension/src/popup.ts`](../../extension/src/popup.ts) 原先校验 `health.runtime !== "python"`。Python 后端已彻底退役，这导致连接本机 TypeScript 伴侣（`127.0.0.1:8766`）被直接拒掉。现改为校验 `health.status !== "ok" || health.service !== "OfferU"`，同时把默认地址占位更新为 `8766`，未连接时给出温和中文指引而非生硬英文报错。
2. **终结 `<all_urls>` 全树 `MutationObserver` 风暴**：[`extension/src/content.ts`](../../extension/src/content.ts) 原先在用户访问的**每一个网页**上挂着 `{ childList: true, subtree: true }` 监听器，并在页面加载与每次 `mouseenter` 时同步全量扫描表单字段（`scanFieldsSync`）。现在收紧为仅监听 `document.body` 直接子节点（`subtree: false`）并在 `pagehide` 断开；表单字段扫描延后到用户真正展开悬浮面板时触发，并加 `3000ms` 按 URL 键控的 TTL 缓存。
3. **Background L1 内存缓存 + Popup 内存防泄漏**：[`extension/src/background.ts`](../../extension/src/background.ts) 为高频读取的配置与字段映射表增加 L1 内存缓存（写穿 + `chrome.storage.onChanged` 自动失效），避免重复跨进程序列化；`popup.ts` 为简历搜索加 `120ms` 防抖，并在 `pagehide` 回收所有缩略图 `ObjectURL`。
4. **消灭默认空白页 + 统一手账陪伴视觉**：默认「岗位」页不再是空白卡片，而是直接展示当前标签页域名、标题、连接状态胶囊、`+ 存为岗位 / 列表多选` 活页卡及「✦ 奶蛙手账贴士」，并同步适配手账深色模式与 Shadow DOM 填表/邮件浮层（仅 11 KB 的 `mascot.webp` 随插件打包）。

| 改前（空白岗位页 / 蓝框设置页） | 改后（v4 手账浅色 & 深色实机） |
| --- | --- |
| ![改前插件岗位页](./assets/2026-12-01-notebook-v4/before-ext-cart.webp) ![改前插件设置页](./assets/2026-12-01-notebook-v4/before-ext-settings.webp) | ![改后插件岗位页](./assets/2026-12-01-notebook-v4/v4-ext-cart.webp) ![改后插件深色](./assets/2026-12-01-notebook-v4/v4-ext-dark.webp) |

---

## 五、把「HTML 高度可视化验收 + 录屏」写进工程制度

这次改版中，我们在一次内部自检里亲眼验证了「肉眼看图 + 录屏」的价值：尽管自动化 DOM 检查全绿，但首轮截图立刻暴露了首页宽屏周历折行、移动端螺旋环顶边过紧、以及录屏开头 2.6 秒数据灌入闪烁三个细节，我们在 10 分钟内全部修完重录。

我们已将这条规则正式沉淀进 [`AGENTS.md`](../../AGENTS.md) 与 [`docs/DOGFOOD.md`](../DOGFOOD.md)：
- 所有 UI 改版对比与验收，一律交付**独立的交互式 HTML 可视化页**（含可拖动改前/改后对比滑块、HD `.webm` 录屏与 `.gif` 动图），不再用纯 `.md` 贴静态截图糊弄；
- 用户确认同意后再执行 `git commit` / `git push`，并且每次大 Push 撰写工程复盘博客时同步挂载交互式 HTML 证据。

---

## 六、实测验收清单

| 维度 | 验证结果 |
| --- | --- |
| `frontend` `npm run design:audit` & `design:audit:test` | **0 新增违规** · 4/4 规则测试通过 |
| `frontend` `typecheck` & `vitest` | **0 errors** · 62 文件 **331/331 passed** |
| `frontend` `build:web` & `build` | 通过（123 JS 文件，0 Node 内置模块） |
| `extension` `typecheck` & `vitest` & `wxt build` | **0 errors** · 36 文件 **249/249 passed** · 总包 471.67 kB |
| `backend-ts` 文档一致性 / 路由覆盖 / `worker:dry-run` | 8/8 passed · Cloudflare Worker 干跑打包通过 |
| Playwright 实机体检（1440px 桌面 / 390px 移动 / 插件） | **0 `pageerror`** · 桌面与移动端横向溢出均为 **0px** |

> 完整交互式滑块对比、HD `.webm` 视频与 12 图放大画廊请直接打开：[`2026-12-01-notebook-companion-v4-showcase.html`](./2026-12-01-notebook-companion-v4-showcase.html)。
