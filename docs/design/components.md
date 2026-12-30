# OfferU 组件规范

> 配合 [visual-system.md](visual-system.md)。代码在 `frontend/src/components/ui/`，样式在 `frontend/src/styles/components.css`，只用 `--ou-*` Token。

## 为什么要有组件层

此前规范只有「颜色和禁令」，没有现成组件，所以每次写界面（无论人还是 AI）都在用 Tailwind 从零拼一个下拉、菜单、表单，细节全靠即兴：两层标题、灰底里套白卡、原生下拉框、等宽字体的输入框、大段说明堆在正文。组件层把这些决定一次做对：

- **行为层：Radix Primitives**（无样式，React 18 可用）。键盘导航、焦点锁定与归还、碰撞翻转、屏幕阅读器语义这些最容易做差的部分交给它。shadcn 和 Motif 都建在 Radix 上，所以以后从它们拷组件只需换样式。
- **样式层：`components/ui`**，每个组件只有少数几个变体。
- **Agent 层：`components/ui/agent`**，从 [Motif](https://motif.sweetretry.com)（MIT，© SweetRetry）拷源码后改用 OfferU Token；不运行 `shadcn init`，避免引入第二套颜色变量。

规则：**新 UI 只组合 `components/ui`；缺组件就先在这里加组件、写进本文件，再在页面里用。** `design:audit` 的 `raw-control` 规则拦截裸 `<select>`、手写 `role="menu"` / `role="listbox"`。

## Button

| 变体 | 外观 | 何时用 |
| --- | --- | --- |
| `primary` | 墨黑胶囊、白字 | 这一屏唯一的主操作（添加岗位、保存、下载 PDF） |
| `secondary` | 白胶囊 + 极淡阴影（`--ou-capsule-shadow`），悬停阴影变大，无描边 | 并列的次要操作 |
| `ghost` | 无底，悬停半透明墨底 | 工具栏图标、行内操作 |

高 32px（`sm` 28px），≤36px 的是胶囊（`--ou-radius-button`）；2026-11-30 起 44px 的触控按钮改用 `--ou-radius-card`（10px），见 visual-system.md §4，13px / 550。图标按钮 `.ou-icon-button` 是 32px 圆形；一串图标按钮放进 `.ou-button-group`（磨砂胶囊轨道，悬停的那颗变白胶囊），对应 Bleep 的 ‹ › / 搜索 / 「…」。禁止彩色按钮；破坏性操作用 `secondary` + 二次确认，不用红底。

## Field / Input / Textarea

标签（13px / 500）→ 控件 → 一行提示或错误（12px）。输入框与多行文本域（`Textarea`）实白 + 白胶囊阴影、12px 圆角、无描边，悬停阴影加深，聚焦是焦点环。正文字体，不用等宽。说明超过一行就放「了解更多」。文档里的字段（简历编辑器）不用输入框外观，见下面「文档视图」。

## Select（Radix Select）

替代所有原生 `<select>`。触发器同 Input；选项面板是 L3 浮层，至少与触发器同宽；选项可带图标和一行描述（例如模型预设：图标 + 名称 + 「Base URL 自动填好」）。 支持 `disabled`（整个触发器禁用，如 Agent 正在改写时的「按哪个岗位改」）。

## Switch（开关）

`<Switch checked onCheckedChange aria-label>`：`role="switch"` 的原生按钮（空格 / 回车切换），胶囊轨道 + 白圆钮；开 = 墨黑轨道（同主按钮那支墨，不用彩色），关 = 半透明墨（`--ou-line-control`）；圆钮弹簧滑动，reduced-motion 下不动画；禁用 45% 透明（如简历「基础信息」锁定常开）。只表示「显示 / 启用」这类即时生效的二元状态；要提交的选项用勾选。必须有 `aria-label` 或可见文字。

看：`#/resume` 左栏「我的模块 / 更多模块」。

## DatePicker（`components/ui/DatePicker.tsx`，Radix Popover）

替代原生 `<input type="date">` / `type="datetime-local"`（系统弹层不跟玻璃风格、深色下发白、中文格式不统一）。值的格式与原生一致：`YYYY-MM-DD`，`withTime` 时 `YYYY-MM-DDTHH:mm`，空串 = 未填，可直接替换。

- 触发器同 Input（`size="sm"` 是 28px 胶囊，同 Select）：日历图标 + 「11月16日 周一 14:00」，不是今年才带年份；未填显示占位（默认「选日期」/「选日期和时间」）。
- 浮层同 Popover 的浅色玻璃：「2026 年 11 月」+ ‹ ›（`.ou-button-group`）→ 周一开头的 6×7 日期格（`.ou-date-day`，圆形；非本月浅色；**今天橙字**、选中墨黑实心，今天又被选中时橙底墨字——与周日历一致）→ `withTime` 时「时间」一行两个 `Select`（时 00–23、分 00/15/30/45）→ 底部「清除」「今天」（ghost），`withTime` 再加「完成」。
- 只选日期时点一下就关；带时间时选日期不关，接着调时间。键盘：打开后焦点在当前日期，←→ 一天、↑↓ 一周、PageUp / PageDown 换月，回车选中，Esc 关并把焦点还给触发器。
- 纯逻辑 `parseDateValue / monthGrid / formatDateValue` 有 vitest（`ui.test.ts`）。
- 表格单元格就地编辑：`defaultOpen` 挂载即打开，`onOpenChange(false)`（选完、清除、Esc、点别处都会触发）时退出编辑态；值在 `onChange` 里即存，不等失焦。
- 放进自己处理 Esc 的容器（抽屉、行内表单）时，容器先看 `event.defaultPrevented`：Radix 关浮层时会 `preventDefault`，这样 Esc 只关浮层。行内表单「失焦即关」要放过焦点进出 `[data-radix-popper-content-wrapper]`（浮层 portal 在 body 上，但 React 事件仍冒泡回表单）。

看：今天页「要做的事」底部「加一件事」的时间胶囊；`#/jobs?view=calendar` 右上 + →「时间」；面试复盘页的「面试日期」；岗位表格「投递日」双击；岗位详情抽屉「投递日」。

## Menu（Radix DropdownMenu）

「更多」、行操作、状态切换。v3.1 是**浅色玻璃**（参考 Inspora · Mona「feature menu」改成浅色）：面板 `--ou-glass-menu`（白 70%）+ `--ou-glass-blur-heavy`（40px）模糊、`--ou-radius-menu`（12px）、`--ou-elev-menu`。每项是一行 `--ou-menu-row`（40px）胶囊 = 16px 图标 + 文字 + 可选 `description`（第二行小字）+ 可选快捷键；层级只靠同一支墨色的透明度（`--ou-alpha-*`），不靠字重。悬停 / 键盘高亮 = 白胶囊浮起 + 文字右挪 `--ou-nudge` + 右侧小箭头淡入（`--ou-ease-spring-soft`）。`{ heading }` 项是分组小标题；危险项放最后、红字（`--ou-tone-red-text`），中间用 `"separator"`。可选 `label` 作为浮层的 `aria-label`。

看：`#/jobs` 任一行的「…」、日历色块右上「…」、Agent 头部「…」。

可选 `checked`：单选组（Agent 输入框的模型 / 思考强度 / 模式）里当前那一项，行尾一个对勾，读屏读作 `menuitemradio`；带 `description` 的两行项上下各留 4px。

级联子菜单：一项写成 `{ label, items, description?, checked? }` 就是 Radix `Sub`——行尾固定一个 `›`（`.ou-menu-caret`），→ / Enter 展开、← / Esc 收回，展开的那一行保持白胶囊（`.ou-menu-subtrigger[data-state=open]`）；子面板是同一块玻璃，可以再套一层。例：Agent 输入框的模型胶囊是「服务 › 模型 › 思考强度」三级，强度档位由后端 `GET /api/agent/runtime/models` 按服务 / 模型给出，前端不写死；模型没有可调强度时它就是叶子项。

可选 `side`，以及受控的 `open / onOpenChange`：调用方自己决定何时打开。例：简历要点的「⋮⋮」把手——按下后移动是拖动排序，没移动松手才开菜单；触发器的 `onPointerDown` 里 `preventDefault()` 就能跳过 Radix 默认的「按下即开」，键盘 Enter / Space 仍由 Radix 打开。可选 `onCloseAutoFocus`：某一项要把焦点放到别处（如「在下面加一条」后的新块）时在这里 `preventDefault()`，否则关菜单会把焦点还给触发器。

## ListboxPopover（Radix Popover + `lib/useListboxKeyboard`）

「边打字边选」的候选列表（Agent 输入框的 `/` 命令）。和 Menu 同一块玻璃、同一种 40px 胶囊行（`.ou-menu-item`，高亮 = `data-highlighted`），限高滚动（`.ou-listbox`）。**焦点始终留在输入框**：打开 / 关闭不抢焦点（`onOpenAutoFocus` / `onCloseAutoFocus` 都阻止），高亮项用 `aria-activedescendant` 表示；↑/↓ 移动（回绕）、Enter 或 Tab 选中、Esc 关闭，输入法组字期间不接管任何键。贴着 `anchorRef`（`virtualRef`，不改输入框 DOM）；点回带 `data-ou-listbox-anchor` 的元素不算「点外面」。选项可带 `group`（相邻同组只出一次小标题）、`description`、`hint`（行尾小字，如 `/new`）。

`lib/useListboxKeyboard.ts`（移植自 Flovart，MIT）是所有带搜索框的列表浮层的共用键盘规则：打开即聚焦搜索框、可打印字符转给搜索框、Esc 先清空再关闭、悬停同步高亮。Agent 的历史对话浮层（`AgentHistoryList`）也用它，另加 Delete 删除高亮那条。

看：Agent 输入框里打 `/`；Agent 头部标题 ▾ 打开历史对话，直接打字搜索。

## Popover（Radix Popover）

筛选、排序、字段、行高、上下文用量、日历「新建事项」。和 Menu 同一块浅色玻璃（12px 圆角、白 70% + 40px 模糊、`--ou-elev-menu`），内边距 12px，最小宽 16rem，贴边自动翻转（`collisionPadding` 12）。可选 `side`、`style`、`label`（`aria-label`）。

## LabelPicker / Tag / BrailleLoader（`components/ui/LabelPicker.tsx`）

参考 Inspora · kian bazza「Morphing braille loader」。

- **LabelPicker**：标签（多选）或状态（`multiple={false}`，点一下选中并关闭）选择器。浅色玻璃浮层，顶上一行搜索（`placeholder` 默认「搜索或创建标签…」）；下面一行一个「色点 + 名字」（`.ou-label-row`），悬停 / 方向键高亮是浅灰圆角底；勾选框（`--ou-check-size` 18px、`--ou-radius-check`）只在悬停或已选时出现，已选 = 墨黑实心 + 白勾。传了 `onCreate` 才出现「创建标签：xxx」行；返回的 Promise 结束前整块浮层变淡（`data-busy`）。选项颜色走 `toneOf()`，与表格 / 看板 / 甘特同色。
- 列表放不下时底部渐隐（`.ou-scroll-fade-y`，`--ou-scroll-fade-y` 2rem），滚到底渐隐消失，不再硬切半行。
- **Tag**：`<Tag tone>` = 色点（`--ou-tag-dot` 8px）+ 名字的 chip（`.ou-tag`），和选择器里的行一个样子；传 `onClick` 时是按钮。
- **BrailleLoader**：`state = idle | creating | created`，同一个字形位置上 标签图标 → 2×4 盲文点阵轮流亮 → 对勾画出；头部动词同步「创建 → 创建中 → 已创建」。`prefers-reduced-motion` 下不轮播。

看：`#/jobs` 表格视图，点状态胶囊（`button[title="改状态"]`）或标签格（`button[title="改标签"]`），输入一个不存在的名字回车看创建动画。

## Dialog（Radix Dialog）

L4 磨砂（20px 圆角）+ 带 6px 模糊的遮罩。宽 min(32rem, 视口 − 两侧留白)。标题一行 → 描述 → 内容 → 底部右对齐操作（主按钮在最右）。Esc 和点遮罩关闭，焦点锁定与归还由 Radix 负责。

## Panel（侧栏面板：Agent 栏、详情抽屉）

- **一个标题行**：磨砂小方块里的图标 + 标题 + 一行副标题 + 右侧图标按钮。不要「应用名标题 + 面板标题」两层叠着。v3 标题行下面不画分隔线。
- 分节直接铺在面板底色上，节与节之间靠留白分开（v3 不画分隔线）；**不在灰底里再套白卡**。
- 示例（Agent 模型配置）：标题「OfferU Agent · 未配置模型」→ 预设（Select，带 Provider 图标）→ API Key（Input + 显示 / 隐藏）→ 「高级」折叠里放 Base URL 和模型名（选了预设自动填）→ 一行安全提示 +「了解更多」→ 主按钮「保存并开始」。

## ActivePill（共享滑动选中胶囊，`components/ui/ActivePill.tsx`，参考 Inspora · Rolando「Bleep App」）

一组导航 / 分段里只有**一颗**白胶囊（`--ou-capsule-bg` + `--ou-capsule-shadow`），点击切换时从旧项平移到新项，图标与文字留在原地、只变深。

- 用法：宿主加 `.ou-pill-host`，`<ActivePill />` 放在宿主第一个子节点；宿主里带 `aria-current="page"` / `aria-selected="true"` / `aria-checked="true"` 的那一项就是胶囊的目标。路由变化（点击、前进后退、⌘K）、键盘切换都会跟上；宿主尺寸变化（窗口缩放、侧栏变宽）直接对齐、不播动画。
- 动效：`--ou-motion-glide`（300ms）+ `--ou-ease-glide`，只平移不拉伸、无回弹；跨多行时按行数略放慢，最多 1.45 倍。减少动效时时长为 0，切换瞬时。
- 脚本接管后（`data-pill-ready`），`.ou-capsule-row` / `.ou-segment-item` / `.offeru-command-segment-item` 自己的选中白底让给胶囊；脚本没跑时退回逐项白胶囊，不会丢选中态。没有选中项或宿主被隐藏时胶囊淡出。
- 已接入：侧栏主导航（`Sidebar`）、二级分段（`SectionTabs`）、岗位视图条（`jobs/ViewBar`）、`PageHeader` 的 `ViewSwitch`、简历页标签、⌘K 命令面板分段。新的分段 / 导航组直接复用，不另写滑块。

## Pill（状态 / 标签胶囊）

浅底 + 深字 + 同色极淡 1px 内描边 + 6px 圆点，12.5px / 500，全圆角。`<Pill tone={toneOf(text)}>`；状态用 `STATUS_TONE`。胶囊里的字必须能单独说明含义。

## StatusIsland / StatusLine（`components/ui/StatusIsland.tsx`）

- StatusIsland：墨色小胶囊，适合浮在页面角落的短状态（「已保存」）。它和墨黑主按钮同色，**不要**放在按钮旁边当结果说明，否则一屏看起来有两个主按钮。
- StatusLine（2026-11-27）：卡片里按钮下方的一行结果说明，次要色文字 + 小圆点（busy 呼吸、error 红点红字）/ 绿勾（done），文字可换行，适合带路径和计数的结果（设置 › 数据 ›「导出全部数据」）。`role=status`（出错时 `alert`），`aria-live=polite`。

## NotebookConfirmCard（手账确认卡基座，`components/workbench/confirm-cards/NotebookConfirmCard.tsx`）

所有 Agent 交互式确认卡（邮件 / 删除 / 主简历 / 候选经历 / 多来源采集）共用的纸卡壳。样式在 `frontend/src/styles/confirm-cards.css`，只组合 `components/ui` 的 Button / Pill / StatusLine。

- **骨架**：`.ou-confirm-card` = `--ou-bg-surface-solid` 纸底 + `--ou-border-ink` 1.5px 墨线 + `--ou-radius-panel` + `--ou-shadow-card-raised` 偏移纸影；`container-type: inline-size` 支撑 `ContextRail` 窄栏。
- **顶栏**：类型线性图标 + 标题（信封 · 邮件草稿 / 垃圾桶 · 删除 N 条记录 / 盾牌 · 修改主简历 / 文件 · 候选经历 / 搜索 · 多来源岗位采集）；待处理卡不放状态胶囊；终态 / 真实状态才用 `<Pill tone>`（已发送 / 已取消 / 待投递）。右侧 `tools` 槽放紧凑图标按钮（撤销 / 重做 / 附件 / 复制），`terminal` 时自动隐藏。
- **底栏**：`.ou-nb-card-foot` 虚线撕线；`footer` 里用 `.ou-confirm-card-actions` 排左侧辅助操作与右侧主操作；`ConfirmCardPrimaryButton` 读取 `isPrimaryActive`（默认取卡片上下文），只有最新待处理卡用 `primary`，更早的自动降为 `secondary`。`statusLine` 用 `ConfirmCardStatusLine` 渲染在按钮下方。
- **变体**：`variant="note"` 用 `--ou-nb-note-bg` 暖黄便签底（候选经历）；`embedded`（以及 `.jb-card` / `.ou-sheet` 内的卡）自动降级为 `--ou-bg-control` 暖纸底 + `--ou-border-soft` + 零阴影，避免双层粗黑套框。
- **窄栏**：`@container (max-width: 22.5rem)` 收紧内边距、标题降到 `--ou-type-xs`；`@container (min-width: 22.5625rem)` 恢复完整留白；`pointer: coarse` 下按钮与图标触控目标 ≥ 2.75rem。
- **挂载**：`InlineConfirmCards` 在 `AgentPanel` 的助手消息下按 `ConversationCardRef` 渲染；同一实体只在最新引用消息下出现一次，`AgentOutputPanels` 通过 `managedEntityIds` 按 ID 去重旧面板行。

### EmailConfirmCard（`components/workbench/confirm-cards/EmailConfirmCard.tsx`）

邮件投递 / 回复 HR 的业务卡，复用 `NotebookConfirmCard`。状态只从 `doc` 记录派生：`sent_at` → 已发送、`cancelled_at` → 已取消、记录不存在 → 已删除，其余为草稿。待处理卡可编辑收件人 / 抄送 / 密送 / 主题 / 正文、切换简历附件、撤销重做、一键复制；「帮我写」在卡内顺排展开 4 枚素纸芯片 + 一行指令，结果回填并进入撤销栈。顶栏附件按钮统一为回形针（网页版打开 PDF 选择器，桌面版定位到附件区），选择时立即拒绝超过 5 MB 的 PDF。底栏唯一主按钮：桌面「确认发送」；网页插件「在 Gmail 中打开草稿 ⌄」（渠道收进下拉）+「标为已投递」；无插件退回 `mailto:`。已发送终态隐藏编辑图标，保留右上角复制、单行浅绿盖章条与居中 secondary「查看岗位」按钮；无关联岗位的回复不宣称推进投递状态。已取消终态保留「重新编辑 / 删除草稿」。`embedded` 传入 `JobDetail`，自动降级为暖纸软边。

### MainResumeConfirmCard（`components/workbench/confirm-cards/MainResumeConfirmCard.tsx`）

覆盖原版主简历的确认卡（正文 / 结构 / 媒体变更），复用 `NotebookConfirmCard` 的盾牌 ·「修改主简历」壳。正文先给文档名与「共 N 处字段变更」，再按字段成对渲染 `- 旧 …`（淡红）与 `+ 新 …`（淡绿）行；diff 文案由后端 `buildApprovalPreview` 从数据库记录和 `profile.photo` 生成，字段名用中文，`null` 只在工具确实会清空/忽略时才进入预览。底栏左侧唯一墨黑主按钮「改为另存定制副本」（`action_overrides.mode = save_as_copy`；`save` 与媒体工具都会原版零改动地新建副本，写入 `source_resume_id` + `origin: "tailored_copy"` 并返回新 `doc_id`），右侧次级按钮「确认覆盖原版」；提交中 / 底部输入框重定向期间两键同时禁用。静态推荐行用 `ConfirmCardStatusLine state="done"` 的轻量勾，不显示待处理胶囊。仅用于单条 `main_resume` 审批；混合批次仍走通用确认卡。

### AcquisitionConfirmCard（`components/workbench/confirm-cards/AcquisitionConfirmCard.tsx`）

多来源岗位采集启动卡，`NotebookConfirmCard` 白纸壳 + 搜索线性图标。确认前展示并允许修改关键词、城市、招聘类型（实习 / 校招 / 社招 / 不限）和每个来源条数（1–100），按「公开来源 · 无需登录」与「需登录 / 有风控 · 默认关闭」两组勾选 14 个来源；未开启/未就绪来源不可选（已选中的可取消），模型预选中的不可用来源会被跳过并在状态行说明，不复用「需登录」药丸。确认通过 `action_overrides.edited_args` 只回传白名单字段（`query`、`location`、`hire_type`、`source_ids`、`max_results`、`include_login_sources`），后端 `run_job_acquisition` 再校验来源已开启与登录态条款；未同意/未开启时诚实拒绝，绝不绕过验证或反爬。底栏唯一墨黑「开始采集」与次级「取消」；取消等同拒绝整张卡。

### MemoryConfirmCard（`components/workbench/confirm-cards/MemoryConfirmCard.tsx`）

候选经历入档卡，`NotebookConfirmCard` 的暖黄便签变体（`--ou-nb-note-bg`，无胶带贴纸）。通过 SWR `get(type=memory)` 实时取记录：`confirmed=false` 时可现场改类型、性质（按 `MEMORY_MODE` 的真实枚举）、标题与正文；正文用内联 `<mark>` 高亮数字，接入 `useDraftHistory` 撤销 / 重做，底部保留用户原话 `quote`。唯一墨黑主按钮「确认入档」先 `save` 编辑后的字段，再以用户身份 `POST /api/agent/memories/:id/confirm-fact`；次级「忽略」删除候选。终态只读：绿色胶带「已入档」或素纸灰「已忽略」，刷新后由记录 `confirmed` / 404 还原。`InlineConfirmCards` 注册 `memory_confirm` 后，`AgentOutputPanels` 通过 `managedEntityIds.memoryIds` 去掉重复的旧待确认小条。

## Card（`.ou-card`）

L2：白 84%、**无描边**、`--ou-elev-2`（0 12 32 / 10%）、18px 圆角；悬停 `--ou-elev-2-hover`、上移 2px。

## 玻璃材质类（v3，`components.css`）

| 类 | 是什么 | 用在 |
| --- | --- | --- |
| `.ou-glass` | 磨砂窗格：`--ou-glass-bg` + 模糊 + 顶部一道高光 + `--ou-elev-pane` | 侧栏（`.offeru-sidebar`）、右上角 Agent 开关 |
| `.ou-sheet` | 半透明白纸：`--ou-bg-surface` + `--ou-elev-2` + 20px 圆角 | 今天页「要做的事 / 最近改动」、面板 |
| `.ou-tile` | 28px 磨砂图标方块（`--ou-radius-tile`） | 侧栏导航、面板标题图标 |
| `.ou-capsule-row` | 玻璃上的列表行：悬停半白、`aria-current` / `data-selected` 是实白胶囊 | 侧栏导航 |
| `.ou-segment` + `.ou-segment-item` | 玻璃轨道 + 白胶囊选中段（认 `aria-current` / `aria-checked` / `aria-selected`） | 二级标签、视图切换、岗位视图 tab |
| `.ou-button-group` | 一串圆形 ghost 钮的磨砂胶囊 | 岗位工具条 |
| `.ou-chip` + `.ou-chip-check` | 筛选 chip，空心圆勾选，`aria-pressed` 时填墨黑 | 筛选（待接入） |
| `.ou-fade-bottom` | 底部渐隐遮罩 | 卡片放不下的文字 |
| `.ou-scroll-fade-x` / `-y` + `useScrollEdges()`（`lib/scrollEdges.ts`） | 滚动容器边缘渐隐：只在那一侧还有内容时出现（`data-more-start / -end`），滚到头消失；横向尾部宽 `--ou-scroll-fade-x`（5rem），一眼看出还能横滚 | 看板轨道、LabelPicker 列表 |
| `.ou-jobs-sheet` | 岗位表格的大圆角实白纸 | JobsTable |

## 简历编辑器三栏（v3.1，2026-11-14，参考 offershow）

左栏 `ModuleList`（`.rm-*`：把手 · 名字 · … · Switch，选中白胶囊）· 中 `ResumePreview` · 右栏 `.ou-segment` 标签 + `ModuleEditor`（`.re-item`：条目头「名称 N · 删除 · 虚线 · ↓ ↑」+ `.re-fields` 两列 `Field / Input / Select` + 带常驻格式条的 `RichText toolbar`）/ `StyleTab` / `TemplateTab`；顶栏 `ResumeActions`（保存 · 导出 ▾ 主按钮 · 分享 ▾，菜单都是 `Menu`）。样式在 `styles/resume-editor.css`，规格见 DESIGN.md「简历编辑器」。

## 文档视图（简历编辑器，v3）

参照 Bleep 文档视图 / Notion：一张半透明白纸，模块是 20px 粗体标题，正文 16px / 1.6 直接写在纸上（`RichText` 无框无聚焦环，空块只在聚焦时显示占位）；属性（公司 / 职位 / 城市 / 时间、联系方式）是「灰色小标签 + 纸上的值」，悬停浅底、聚焦浅灰底。要点一行一块，左侧留白里悬停出「+」和「⋮⋮」（拖动排序 / 单击开 `Menu`），绝对定位、不占正文宽度。低频操作悬停或键盘聚焦才出现。样式在 `globals.css` 的 `.resume-shell .rf-*` / `.rt-*`。

## 色块（`.ou-swatch`，参考 Inspora · sam「Event Swatch」）

粉彩面 = 语气色浅底与中间色按 `--ou-swatch-mix` 混合；内白边 `--ou-swatch-rim`；底边深一截 `--ou-swatch-edge`（3px，表示厚度）；`--ou-radius-swatch`（16px）；阴影 `--ou-swatch-shadow`。颜色用 `.ou-tone-{hue}` 指定。悬停 / 键盘聚焦：上浮 + 放大 `--ou-swatch-scale`（1.04，spring-soft）+ `--ou-swatch-shadow-hover`；拖动：`lib/dragLift.ts` 在屏幕外放一张已倾斜 `--ou-swatch-tilt`（-5°）+ `--ou-swatch-shadow-drag` 的副本当拖动图（光标保持箭头），原卡 `data-dragging` 变淡。子元素：`.ou-swatch-top`（左上类型图标）、`.ou-swatch-more`（右上「…」，开 Menu）、`.ou-swatch-meta`（时间 · 类型 · 公司）、`.ou-swatch-title`（粗体标题）、`.ou-swatch-hidden`（「+N 隐藏」胶囊）。

## 周日历（JobsCalendar，`#/jobs?view=calendar`）

- 岗位页视图分段「表格 / 看板 / 甘特 / 日历」的第四项；旧的 `#/calendar` 跳到这里。纯逻辑在 `lib/weekCalendar.ts`（周起止、ISO 周、按天叠摞、15 分钟吸附），有 vitest。
- 网格无框：只有 `--ou-line-faint` 整点线，周末列再淡一层；高度 `--ou-cal-hour`、时间列 `--ou-cal-gutter`、一天最窄 `--ou-cal-day-min`。
- 工具条（`.ou-cal-toolbar`）只有胶囊：「今天」白胶囊、‹ › `.ou-button-group`、「2026 年 11 月 · 第 46 周」、右侧白色 + 圆钮（`.ou-cal-plus`，开 Popover：标题 / 类型 Select / 时间）。
- 只有「今天 / 现在」用橙色：今天的日期是橙色实心圆（墨色字），现在是一条橙线 + 左侧时间胶囊。
- 事项是 `.ou-swatch`，按类型取色；同时段的叠成一摞（后面的下移、略小、只露底边），最上面一张带「+N 隐藏」，点开并排展开。拖到别的格子按 15 分钟吸附改 `at`（走现有 `save`，可撤销）。事项只有开始时间，按 110 分钟画高度。

## 看板（JobBoard）

- 今天页「投递看板」和岗位页看板是同一个组件。
- 轨道 `.ou-kanban-track`：横向滚动、按列吸附（proximity），左右出血到页面边缘。放不下时（开着 Agent 栏、窄窗口）右缘 5rem 渐隐（`.ou-scroll-fade-x`），滚过之后左缘也渐隐，滚到最右边右缘渐隐消失。
- 列 `.ou-kanban-column`：玻璃底（`--ou-glass-subtle`）、20px 圆角、8px 内边距；`flex: 1 0 0`，在 `--ou-kanban-column-min`（12.5rem）和 `--ou-kanban-column`（≤ 22rem）之间平分宽度——1440×900 下五列完整放下。列头「状态胶囊 + 灰色数量」。
- 卡片 `.ou-kanban-card` = `.ou-swatch` + 按状态取色（想投灰、已投递蓝、笔试黄、面试橙、offer 绿）；公司 600、岗位 / 元数据用 `--ou-pill-text`；标签是 `Tag`。悬停放大、拖动倾斜同色块。
- 标签筛选是分段胶囊（`.ou-segment`）；「已结束 N」收起钮在筛选那一行右端，不占轨道宽度。
- 列底「+ 新建」：无描边灰字，悬停白胶囊。拖拽悬停列：焦点环（`--ou-ring-focus`）。

看：`#/`（今天）、`#/jobs` → 看板。

## 表格（JobsTable）

Notion 式：整张表放在 20px 圆角的实白纸上（`.ou-jobs-sheet`，L2 阴影）；只有极淡横线；表头 13px 三级色 + 字段类型小图标；行悬停半透明墨底。视图 tab 是分段胶囊，右侧工具是 `.ou-button-group`。状态 / 标签用 Pill。勾选列 + 主字段冻结。筛选 / 排序 / 字段 / 行高用 Popover（迁移中）。

## ⌘K 命令面板

浅色玻璃外壳（`--ou-glass-menu` + 重模糊、`--ou-radius-menu`、`--ou-elev-menu`），遮罩 `--ou-scrim`，层级 `--ou-layer-command`。v3.1 两栏：左边**索引**（顶上输入框 + 分组列表，行同 Menu：40px 白胶囊、悬停右挪 + 箭头）；右边**预览**（`.offeru-command-preview`：磨砂图标块——Agent 动作是紫色——+ 标题 + 一行说明 + 一张小卡「打开页面 · 路径」或「会交给右侧 OfferU · 提示词」+ 底部「↵ 打开 / 提问 / 执行」），随方向键高亮就地换。窄屏只留索引。行为见 `docs/DESIGN.md` §11.2。

看：任意页按 ⌘K / Ctrl K，方向键上下。

## Agent 窗格 + 输入框（`AgentPanel.tsx`，参考 Inspora · Seb Cornelius「composer mockup」）

- **窗格**：`ContextRail` / 专注模式的 `.offeru-focus-agent` 都是 `.ou-glass` 浮动窗格，和左侧侧栏对称（离边 `--ou-pane-inset`、`--ou-radius-panel`）；`xl` 以下是抽屉，层级 `--ou-layer-drawer`，遮罩 `.offeru-rail-scrim`（`--ou-layer-drawer-scrim` + `--ou-scrim`）。
- **头部一行**（`.agent-head`）：紫色身份小方块（`--ou-tone-purple-*`，紫色只属于 Agent）+「对话标题 ▾」胶囊（展开历史）+ 圆形 ghost 钮「…」（Menu：新对话 / 历史对话 / 外部执行器会话）和「×」收起。标题行下不画分隔线。
- **空状态**：只有欢迎语时画成问候「今天想让 OfferU 帮你做什么？」+ 一行说明 + 建议胶囊（量化实习、今天要做的事、整理面试邀约、先投哪个），点了直接发。
- **输入框**（`.agent-composer`，`data-testid="agent-composer"`）：一张 `--ou-radius-composer`（26px）浅色玻璃卡、`--ou-elev-composer`；从上到下 正文 → 附件 → 底栏（方形「+」附件钮、模型 / 模式胶囊——点开是 `Menu`（`side="top"`，模型 + 思考强度一张、模式一张，当前项打勾）、右侧墨黑「发送 ↑」胶囊，没东西可发时 32% 透明度）。聚焦是整卡 `--ou-ring-composer`；拖入文件是整卡紫环 `--ou-ring-agent` + 一行「松开即可添加…」，不用虚线框。回车发送（输入法选词时不发），Shift+Enter 换行。发送时整卡轻压（`data-sent`）；正在跑且没东西可发时，发送键收成 5×5 像素格加载（`.agent-pixel`，格子圆角 `--ou-radius-pixel`，`steps()`，reduced-motion 下静止）。
- **附件**（`AgentAttachmentTray`）：图片按 1 → 2 → 1+2 → 田字拼贴（`.agent-mosaic`，`--ou-radius-swatch`），悬停出删除钮，超过 4 张显示「+N」；文档是小胶囊，出错时红色内环 `--ou-ring-error`。

- **对话导航**（`AgentConversationNav.tsx` + `lib/agentConversationNav.ts`，移植自 Flovart@28c79bf）：两轮以上时消息区右缘每轮一道短刻度，当前可视轮墨黑、悬停 / 聚焦变紫并弹出这一轮的问答预览（`--ou-glass-menu`），指针靠近时刻度按距离放大（磁吸）；点刻度平滑滚过去。键盘：刻度上 ↑↓ / Home / End，面板里 Alt+PageUp / Alt+PageDown 逐轮跳、Alt+End 回到最新。
- **跟随底部**：只在用户没往上翻时自动滚到最新；往上翻就停（流式输出不会把人拉回去），离底超过 1/3 屏时输入框上方出圆形「↓ 回到最新」胶囊（`--ou-capsule-*`），点它或回到底部恢复跟随。
- **消息操作**（`.agent-msg-actions`）：悬停 / 键盘聚焦某条消息时气泡下方出小图标钮，现在是「复制」（回答复制 Markdown 原文，成功后一瞬变紫勾）。
- **引用**（`lib/agentQuote.ts`，`AgentQuoteChip`）：消息操作里的「引用」把整条消息（选区落在这条消息里时只取选中部分）放进输入框上方的引用条（紫色左线、`--ou-tone-purple-*`），× 或空输入时 Esc 取消；发送时以 Markdown 引用块放在正文前，用户气泡里拆回成顶部的引用块 `.agent-msg-quote`。
- **分叉**（`lib/agentMessageBranch.ts`，`POST /api/agent/conversations/:id/branch`）：从某条已保存的消息「分叉」成新对话（复制这条及之前的消息，原对话不动、不复制 Run）并直接打开。欢迎语和本地提示（`assistant-abort-*`）不算消息条数、也没有分叉按钮；Run 进行中按钮禁用。
- **流式**（`lib/agentStreaming.ts`）：思考过程走只在线推送、不落盘的 `reasoning.delta`，回答上方画思考块 `AgentThinkingBlock`——思考中标题扫高光（`.ou-shimmer`）并按秒计时，正文一开始自动收起成「已思考 N 秒」（用户手动开合后不再自动改）；正文流式渲染时补齐未闭合的代码块、末尾一个紫色闪烁光标（`.agent-md[data-streaming]`，减少动效时不闪）；增量每帧合并一次再更新界面；Run 中断或失败时已经流出的文字留成一条本地消息（`assistant-partial-*`，下方一行灰字说明没写完，不计入分叉条数）。
- **插话 / 排队**（`lib/agentSteerQueue.ts`，`AgentQueueTray`）：同一时间只跑一个 Run。Run 在跑时发送键变「插话」，Enter 把这句话经 `POST /runs/:id/steer` 交给正在跑的这一轮（用户气泡上方紫色小标「插话」；没送到就放回队首）；Tab 把它排进输入框上方的托盘（胶囊玻璃，紫色标题），这一轮结束且不在等用户、没报错时依次自动发出。托盘存 localStorage（`offeru.agent.queue.v1`），按对话分开；刷新后读回的条目不自动发，要点「发送」。别处（简历画布、建议胶囊）在 Run 进行中发来的请求也进队列，不再并发第二个 Run。
- **Skill Hub / 沙箱**（`AgentSkillHub`，`GET /api/agent/skills`；`packages/core agent/sandbox.ts`）：`/skills` 打开对话框，列出技能注册表（`agent/skills.ts`）：标题、什么时候用、自动加载的触发词（紫色小胶囊）、展开看完整方法、「试一下」把示例说法填进输入框。沙箱分「可写」（默认）/「只读」：输入框「模式」菜单、Skill Hub 底部分段开关、`/readonly` `/write` 三处改的是同一个设置；只读时模式胶囊显示锁和「只读」，Run 带 `sandbox: read_only`，后端只放行读类工具白名单，写类工具一律回 `{ok:false, error:{code:"read_only", …}}`，不执行。
- **图片**：用户发的图按张数排（1 张大图、2 张对半、3 张以上两列方格，`[data-images]`）；回答里的 Markdown 图片圆角、可点。任意图片点开是 `Dialog` 大图（`AgentImageViewer`），同一条消息里多张时 ←→ 切换、Esc 关闭。

看：任意页点右上角 bot 钮（1440 宽约在 (1408, 32)），再在输入框里打字。

## Agent 运行（参考 Inspora · Jessy Barret「agent dashboard」，Minimal / Rounded）

- **一行步骤就地替换**：运行中的任务标题下只有一行动名词短句（「正在读岗位 JD」→「对比你的经历」→「写打招呼」），200ms 淡入淡出替换；结果也写进这一行（「找到 3 个匹配岗位」）。完整步骤时间线折叠在后面。
- **运行胶囊**：输入框上方一个小胶囊：「OfferU 正在想 ···」→「2/4 正在改简历」→「已完成 ✓」。
- **进度靠收起和计数**，不用进度条：完成的行打勾、变淡、收起，标题旁的计数递减。
- **一个饱和色**：橙色只给「交给 OfferU」这一个委托动作；蓝色只表示完成 / 选中；其余黑白灰。
- **悬停不加描边**：行悬停是一块稍深的圆角底。
- **任务与 Agent 对得上**：同一个小图标同时出现在岗位卡和 Agent 运行里。

### 已实现（2026-11-13）

- `AgentRunPill`（`AgentPanel.tsx`）：运行中的那一行变成浮起胶囊：呼吸紫点 + 扫光文字（换字时 `.ou-swap` 就地淡入）+ 「N 步 · 秒数」。
- 完成后的工具调用默认折叠成「› 已处理 · N 次工具调用」（参考 Motif agent-activity），展开后逐行错开进场。

### Context Meter 数据（2026-11-13）

后端 `embedded_agent_worker` 在每轮 `kernel.turn_end` 事件里带 `context_usage: { used, window, compact_at, estimated }`（窗口 64k，56k 起压缩）。模型回传 usage 就用真实值，网关不回传时按消息估算并标 `estimated`。前端 `lib/agentContextUsage.ts` 解析，拿到才在发送键左边显示环，56k 起转琥珀。字段名避开 `token`，否则会被脱敏抹掉。

## ContextUsageRing（改编自 Motif context-usage）

放在 Agent 输入框角落：20px 圆环 + 百分比；80% 起琥珀、100% 红，颜色之外始终有百分比文字。点开是 L3 Popover：「已用 / 上限」「百分比」、一条用量条、「还剩 N tokens」。数据需要后端在 run 事件里给 token 用量，接上之前不在界面显示。

## Hark+ Agent Experience 组件（2026-11-30）

配合 [personal-agent-hark.md](personal-agent-hark.md)，新增以下基于 `components/ui` 与 `--ou-*` Token 的产品级组合组件（0 裸控件、0 任意阴影、0 卡片套卡片）：

- **ActionHandoffCard**（`components/workbench/ActionHandoffCard.tsx`）：统一的视觉 Handoff 执行卡，覆盖 `running / awaiting_approval / completed / error` 四态与可逆撤销态；展示中文步骤列表、耗时、结果依据展开与「撤销」按钮（撤销后切灰态、步骤划线并隐藏主结果 CTA）。
- **HomeActionDeck**（`components/workbench/HomeActionDeck.tsx`）：首页 Zone 2 行动队列，合并去重面试准备、新经历确认、简历与每日精修卡片；默认最多展示 3 项，严格只在首卡使用 `ou-button-primary` 墨黑胶囊；390/768/1024px 自适应单列、1440/1920px 均衡三列，空态单项自动全宽。
- **DynamicPanelsSection（Panels 2.0）**（`components/workbench/DynamicPanelsSection.tsx`）：每个声明式面板底部内嵌单行追问/改造输入框（支持真实模型与确定性命令，如「只看前 3 项并加宽」）、紫色 OfferU 内联回复气泡、快捷改造胶囊、顶部 `Menu`（置顶/宽窄切换/排序/删除）与版本历史 `Popover`（一键恢复任一历史快照）。
- **ConnectionsOverview**（`components/settings/ConnectionsOverview.tsx`）：设置页「数据连接」单列细线分隔总览（邮箱 / 浏览器插件 / 简历档案 / AI 模型 / 外部工具），统一状态 `Pill` 与胶囊操作，不嵌套白卡、不截断状态标签、主视图零开发者术语。
