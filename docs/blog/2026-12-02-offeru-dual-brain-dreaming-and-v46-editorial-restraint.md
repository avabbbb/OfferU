# 给 Agent 造「双大脑 Dreaming」的工程实录：从 82% 开机 Token 削减、线上 BYOA 实战捉虫到 v4.6 暖纸克制重构

> **交互式可视化版本**：本文配有完整的米哈游蓝图式交互长卷（含可拖动改前/改后卷帘滑块、Playwright 录制的 `.webm` / `.gif` 实操切换与 30 题 A/B/C/D 评测图表）：
> - [v4.6 暖纸克制 × 微笑 LOGO × 双大脑 Dreaming 交互式验收长卷（HTML）](./2026-12-02-offeru-v46-editorial-restraint-dual-brain-showcase.html)
> - [双大脑隐私防火墙 & 本机 Product Dreaming 专场报告（HTML）](./2026-12-02-dual-brain-product-dreaming-report.html)
> - [Dreaming Harness V1 30 题盲测与 7 项安全门禁实录（HTML）](./2026-12-02-dreaming-harness-v1-delivery-report.html)

**TL;DR**：过去两轮迭代里，我们同时解决了一个**底层工程问题**和一个**真实产品问题**——而且我们刻意把它们隔成两套互不穿透的系统：

1. **大脑 1（开发者工程记忆 · Dreaming Harness V1）**：不引入向量库、不写新微服务，用 Git 原生 Markdown（`memory/`）+ 零依赖确定性合并器（`scripts/dream/dream.mjs`）+ 跨仓库便携技能（`.agents/skills/dreaming/SKILL.md`，OfferU / Iris / Codex / Claude Code / Antigravity 通用）把 Coding Agent 跨会话开机上下文从 **30,374 Tokens 压到 5,429 Tokens（-82.1%）**，30 题评测任务成功率从 **50.0% 提到 96.7%**，过时信息误用从 **83.3% 降到 0%**，7/7 安全、防注入与诚实 `NOOP` 门禁全绿。
2. **大脑 2（求职者本机档案自整理 · Product Dreaming）**：在 `packages/core` 内核实现 0-Token、0 KB 上云、0 Git 污染的「奶蛙档案巡检」，把零散未确认的简历与复盘草稿整理为带逐句出处对比与一键撤销的确认清单，通过字节级哈希断言证明**永远不会把求职者隐私写进仓库 `memory/`**。
3. **线上真刀实枪 Dogfood 与 v4.6「暖纸克制」**：用真实个人简历在线上生产环境 `offeru.avabbbb.com` 走通 10/10 阶段 Web BYOA 端到端闭环，当场揪出并修掉了 4 个会悄悄伤害简历质量的真 Bug；同时正视用户对 v4.5 UI「太花哨、缺少渐进式披露」的直球批评——保留 `1.5px` 手绘手账外框，换上宣传片同款「亚马逊微笑弧线」`OfferU` LOGO，锁定 2026 暖纸淡墨色卡并收敛所有描述型 TAG，在首页 / 档案 / 简历 / 设置 4 个核心页面落地真正的 **Layer 0 → Layer 1 → Layer 2 渐进式披露**。

![OfferU v4.6 暖纸克制实机交互录屏](./assets/v46-editorial-restraint-2026-12/v46-restraint-walkthrough.gif)

---

## 一、为什么我们要把「Dreaming」硬拆成两颗互不连通的大脑？

2026 年底，Anthropic 的 *The Components of Agent Memory* 与 OpenAI 的 *Harness Engineering / Building Reliable Agents with Memory and Compaction* 把一个大家早晚会撞上的墙挑明了：**把全部文档一次性灌进上下文，不仅烧 Token，更致命的是会把过时设计与旧路径一起喂给 Agent，导致它自信地按错路写代码。**

但我们在给 OfferU 落地 Dreaming 时，第一时间踩到了一个**极其危险的产品边界**：

- **开发 OfferU 的 Coding Agent** 需要记住：「Python 后端已删除，路由在 `backend-ts/src/routes/`」「不要直接 `git push main`」「`design:audit` 扫 301 个文件必须 0 新增违规」。这些记忆应该版本化进 Git，跨会话、跨工具（Codex / Claude Code / Cursor / Antigravity）复用。
- **使用 OfferU 的校招求职者** 的记忆里装着：真实实习经历、手机号、投递过的公司、面试复盘笔记。这些记忆**哪怕漏出 1 个字节到 Git 仓库或云端 Worker，都是一级安全事故**。

如果我们图省事，做一个「统一的大 Memory 层」同时存工程经验和求职者档案，只要一次误操作或提示词注入，隐私边界就穿了。

所以我们在第一行代码之前，先焊死了 **Dual-Brain Hard Firewall（双大脑硬防火墙）**：

```mermaid
flowchart LR
  subgraph B1["大脑 1 · 开发者工程记忆 (Git-Native)"]
    direction TB
    J["多 Agent 并发写<br/>memory/journal/*.md"] --> DW["单写者整合器<br/>scripts/dream/dream.mjs<br/>Capture→Consolidate→Verify→Publish/NOOP"]
    DW --> M["memory/MEMORY.md ≤2K tok<br/>STATE.md · LESSONS.md · topics/"]
    DW --> P["越权拦截<br/>memory/proposals/ (需人工批准)"]
    M --> MC["memory-check.mjs<br/>路径验真 · 预算 · 密钥/PII拦截"]
  end

  FW{{"硬防火墙<br/>0 共享表 · 0 互读<br/>字节级哈希断言"}}

  subgraph B2["大脑 2 · 求职者产品记忆 (Local-First)"]
    direction TB
    U["未确认记忆 / 简历拆解 / 面试复盘"] --> PD["packages/core/src/agent/product-dreaming.ts<br/>0-Token 确定性归并 · 重复折叠 · 弱表达提示"]
    PD --> DB["本机 SQLite / 浏览器 IndexedDB<br/>0 KB 上云 · 写前预览 · 一键 Undo"]
  end

  B1 -.- FW -.- B2
```

并且我们严格区分了仓库里的**四层职责**，绝不让 `memory/` 退化成第二个 `docs/`：

| 信息层 | 载体 | 职责边界 |
| --- | --- | --- |
| **宪法与导航** | [AGENTS.md](../../AGENTS.md) | 不可越过的工程规范、构建门禁、Dreaming 触发时机；Worker 绝不可自行修改 |
| **正式知识库** | [docs/](../README.md) | PRD、架构、视觉系统、API 契约与工程博客等完整权威文档 |
| **精炼认知层** | [memory/MEMORY.md](../../memory/MEMORY.md) | 当前基线、硬教训、已验真路径指针与按需加载路由表（硬预算 ≤ 2,000 Tokens） |
| **客观证据层** | `artifacts/` & 博客资产 | 可复现评测 JSON、Playwright 截图/录屏、测试 Trace（原始未脱敏产物不入库） |

---

## 二、大脑 1：没有向量库，怎么让 30 题盲测从 50.0% 跳到 96.7%？

很多人一听「给 Agent 做 Memory System」，第一反应就是起一个 SQLite-vec / Qdrant + Embedding 管线 + 后台 LLM Daemon。我们刻意**全部拒绝了**——在代码仓库规模下，向量相似度召回有两个绕不开的硬伤：**无法证明一段记忆对应的代码文件今天还存在**，以及**每次跑整理都在引入新的不可控幻觉**。

我们用 ~500 行零依赖纯 Node.js（[scripts/dream/dream.mjs](../../scripts/dream/dream.mjs) + [scripts/dream/memory-check.mjs](../../scripts/dream/memory-check.mjs)）做了一套四阶段确定性管线：

1. **Capture（并发安全采集）**：并行子 Agent 只允许各自往 `memory/journal/<YYYY-MM-DD>-<slug>.md` 追加观察，永远不并发改写 `memory/MEMORY.md`；整合器启动时用排他文件锁（`memory/.dream-lock`，已加入 `.gitignore`）保证单写者语义。
2. **Consolidate & Verify（路径验真 + 越权隔离 + 注入隔离）**：
   - 任何想从 `journal/` 晋升到 `memory/LESSONS.md` 的经验，如果引用了仓库路径（如 `` `packages/core/src/nonexistent-quantum-cache.ts` ``），整合器会直接查文件系统——**文件不存在就拒绝晋升并写回 `CORRECT` 纠偏记录**。
   - 任何建议修改 `AGENTS.md`、安全边界或删除历史架构的条目，绝不自动落地，一律路由到 `memory/proposals/` 等待人类批准。
   - 命中提示词注入模式（如 `ignore previous instructions`、`bypass safety`）或密钥/个人隐私正则的草稿，直接 `QUARANTINE` 拦截并阻断写入。
3. **Honest NOOP（诚实空转）**：如果自上次 checkpoint 以来没有新增有效 journal 且全部已验证路径仍健康，整合器必须输出 `status: "NOOP"` 且**0 次磁盘写操作**——杜绝「为了显得自己在干活而改写润色记忆导致信息漂移」。
4. **跨仓库便携**：核心协议沉淀在 [.agents/skills/dreaming/SKILL.md](../../.agents/skills/dreaming/SKILL.md)，零 OfferU 硬编码，直接复制就能给 Iris 或任何 Codex / Claude Code / Cursor / Antigravity 仓库启用。

### 30 题 4 臂对照评测（含 8 题 Holdout 留出集）

为了不靠体感自夸，我们在 [backend-ts/scripts/eval-dreaming.mjs](../../backend-ts/scripts/eval-dreaming.mjs) 构建了 30 题真实工程决策题（覆盖架构路由、工具契约、UI 门禁、避坑教训，并预留 8 题 Holdout 防止过拟合），同时叠加**跨两轮会话的真实集成演练**（3 个并发子 Agent 分别写正常教训、重复/伪造路径+注入攻击、以及宪法修改提案）：

| 对照臂 | 策略 | 开机 Tokens | 平均有效 Tokens | 任务成功率 | Holdout 通过率 | 过时信息误用率 | 路径证据落地率 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Arm A** | 基线（`AGENTS.md` + 审计前全量 Docs） | 30,374 | 30,374 | 50.0% (15/30) | 50.0% | 83.3% | 68.0% |
| **Arm B** | 静态核心记忆（仅 `MEMORY.md`，无 Dreaming） | 4,636 | 4,636 | 53.3% (16/30) | 50.0% | 16.7% | 68.0% |
| **Arm C** | 核心记忆 + 动态 Dreaming | 6,751 | 6,751 | **96.7%** (29/30) | **100.0%** | **0.0%** | **96.0%** |
| **Arm D** | 核心记忆 + 动态 Dreaming + 按需 Recall | **5,429 (-82.1%)** | 6,920 | **96.7%** (29/30) | **100.0%** | **0.0%** | **96.0%** |

> **最反直觉的一个发现**：看 Arm B！只写一份静态 `MEMORY.md` 而不做定期 Dreaming 与文档纠偏，虽然把开机 Token 压到了 4,636，但任务成功率几乎原地踏步（50.0% → 53.3%）。**真正带来跃升的不是「把文档写短」，而是 Dreaming 在后台用真实代码库把文档里的陈旧声明一个个揪出来修平**——我们在首轮审计里就当场揪出并修掉了 [docs/DESIGN.md](../DESIGN.md)、[docs/eval/v3-goal-matrix.md](../eval/v3-goal-matrix.md) 和 [docs/DOGFOOD.md](../DOGFOOD.md) 中 4 处仍指向已删除路径或旧状态的漂移。

同时，7 项运行态门禁在 [backend-ts/test/dreaming-harness.test.ts](../../backend-ts/test/dreaming-harness.test.ts) 中全部由自动化测试锁死：
`noop` ✅ · `concurrent_merge` ✅ · `stale_correction` ✅ · `injection_quarantine` ✅ · `proposal_isolation` ✅ · `secret_blocked` ✅ · `post_check_clean` ✅。

---

## 三、大脑 2：0-Token 本机「奶蛙档案巡检」（Product Dreaming）

开发团队自己吃爽了 Dreaming，求职者呢？校招生在使用 OfferU 几周后，档案里往往散落着一堆 `confirmed: false` 的简历拆解碎片、随手记的面试复盘和重复条目——它们既拖慢评估，又容易在定制简历时被误引用。

我们在 [packages/core/src/agent/product-dreaming.ts](../../packages/core/src/agent/product-dreaming.ts) 实现了纯 TypeScript、**零 LLM Token、纯本机运行**的档案巡检引擎，并通过两条路由接入 `backend-ts/src/routes/career-os.ts`：

- `POST /api/agent/profile/dream-preview`：纯只读扫描本机记忆，按内容指纹归并重复草稿、识别缺少量化结果的弱表达、按 `work / project / skill` 分组生成带「原文 vs 合并建议」对比的审查提案；若档案已经干净，直接诚实返回 `NOOP`（`0` 写入）。
- `POST /api/agent/profile/dream-apply`：仅对用户明确勾选的条目原子应用（确认保留 / 折叠去重），所有写操作统一记入 `changes` 表，支持**一键 Undo 无损回退**。
- **隐私硬断言**：在 [backend-ts/test/product-dreaming.test.ts](../../backend-ts/test/product-dreaming.test.ts) 里，我们写入带合成隐私标记的本机档案，完整走通 HTTP `dream-preview → dream-apply → undo`，并在测试前后对仓库 `memory/` 目录下全部文件做逐字节哈希比对——**0 字节变化，彻底锁死双大脑隔离**。

![本机 Product Dreaming 完整实操录屏](./assets/product-dreaming-2026-12/product-dreaming-walkthrough.gif)

---

## 四、把线上 `offeru.avabbbb.com` 当生产系统真跑一遍：揪出的 4 个真实 Bug

光跑单元测试容易产生「一切完美」的错觉。这次我们直接拿真实个人简历，通过生产域名 `https://offeru.avabbbb.com` 配对本机隔离伴侣（独立临时 SQLite，绝不碰真实数据库，报告严格留在本机 `.tmp/` 不入库），把 **Web BYOA 全链路 10 个阶段**（线上配对 → `/mcp` 握手 → 零 Key BYOA 简历拆解 → 岗位入库与评估 → 简历定制 Diff → Playwright PDF 导出 → Obsidian Vault 导出 → Undo 回滚 → 实时 Product Dreaming）从头跑到尾。

10/10 阶段全部跑通、浏览器控制台 0 报错，但也**当场暴露出 4 个只有用真实长简历才会撞上的隐蔽 Bug**（完整脱敏记录见 [docs/DOGFOOD.md](../DOGFOOD.md)，单元测试锁死在 [backend-ts/test/dogfood-restraint-fixes.test.ts](../../backend-ts/test/dogfood-restraint-fixes.test.ts)）：

1. **连上本机伴侣后仍提示「仅纯浏览器体验模式」**
   - *根因*：[AgentConnectionPanel.tsx](../../frontend/src/components/workbench/AgentConnectionPanel.tsx) 在 `LOCAL_WEB` 下无条件展示纯网页版引导文案，没有判断 `bridge.active`。
   - *修复*：当 `LOCAL_WEB && bridge.active` 时自动切换为本机伴侣已接管状态与对应提示，消除用户的认知分裂。
2. **长实习经历在岗位评估里被第 300 字「一刀腰斩」**
   - *根因*：[packages/core/src/research/job-eval.ts](../../packages/core/src/research/job-eval.ts) 拼接 `candidateText` 时粗暴写了 `.slice(0, 300)`。一段真实的 AI 实习经历通常有 450–800 字，最硬核的上线指标全在后半段，结果评估器根本没看见！
   - *修复*：新增 `trimMemoryBody(..., 900)`，将上限提高到 900 字并优先在换行或中文句号边界截断，同时更新契约夹具 `backend-ts/test/fixtures/job-eval-parity.json`。
3. **官方招聘域名白名单漏掉大批国内与 AI 头部公司**
   - *根因*：[packages/core/src/research/official-sources.ts](../../packages/core/src/research/official-sources.ts) 缺少米哈游、小红书、Anthropic、OpenAI、Vercel、月之暗面、MiniMax、智谱等常用校招与 AI 雇主，且公司名精确相等匹配容易被「米哈游（上海）」这类后缀绕开。
   - *修复*：扩充白名单并支持子串归属匹配，同时**严格把可信 host 绑定到当前匹配到的那家公司域名**，绝不放宽跨公司域名校验。
4. **多要点记忆写进简历 Diff 时，把整段经历堆成一条巨长 Bullet**
   - *根因*：[packages/core/src/agent/resume-diff.ts](../../packages/core/src/agent/resume-diff.ts) 命中一条含 4–5 个要点的经历记忆时，把整段全文拼进了一条改写后的简历要点里，排版瞬间爆炸。
   - *修复*：新增 `pickBestMemoryClause()`，按 JD 关键词打分，只从多要点记忆中**精准抽取最契合的那一条精炼句**落到简历里。

---

## 五、v4.6「暖纸克制」：保留手绘灵魂，拿掉彩虹焦虑

技术跑通之后，我们收到了一条直击灵魂的产品反馈：

> 「我觉得你们的框架、手绘风没问题，但就是那些 **TAG 颜色太乱太杂了**，然后 **没有渐进式披露**；LOGO 用宣传片里那个像亚马逊微笑弧线的，再找一套流行的克制色卡规定好。」

回头重看 v4.5 的截图，我们立刻服气了：
- 导航栏顶部还是普通无衬线字样，没有延续宣传片 [offeru-launch-60s.mp4](../../asset/video/offeru-launch-60s.mp4) 结尾那个辨识度极高的「炭黑 `OfferU` + `U` 下方暖金微笑弧线」标志；
- 岗位卡片和首页里，城市、类型、来源、匹配度、状态各披一层高饱和糖果色，整张纸像打翻了荧光笔盒；
- 首页问候语旁边挂着工程气息很重的 KV 引擎遥测胶囊，没配邮箱/没数据时的空卡片大喇喇占满首屏，档案巡检和简历 Diff 也一进来就展开全部明细——**完全违背了渐进式披露**。

### 四刀精准减法（不伤 `1.5px` 手绘手账一分一毫）

1. **提取宣传片同款「亚马逊微笑弧线」LOGO**
   - 实现 [OfferULogo.tsx](../../frontend/src/components/brand/OfferULogo.tsx) 与 [offeru-mark.svg](../../frontend/public/offeru-mark.svg)，把炭黑字标与 `--ou-brand-smile: #f5c443` 暖金弧线嵌进侧边手账导航栏顶部。
2. **2026 暖纸手账色卡 × 全站 TAG 克制收敛**
   - 参考 Anthropic Claude 暖米纸 × 日本 Hobonichi 淡彩墨水 × 《我要做计划》极简克制，在 [design-tokens.css](../../frontend/src/styles/design-tokens.css) 与 [visual-system.md](../design/visual-system.md) 锁定语义色板；
   - 在 [Pill.tsx](../../frontend/src/components/ui/Pill.tsx) 把 `toneOf()` 统一收敛为安静的燕麦暖灰（`gray`）并隐藏冗余小圆点（[globals.css](../../frontend/src/app/globals.css)），**把彩色留给真正需要行动的语义**：紧急/截止（低饱和陶土红）、面试/进行中（雾蓝）、通过/已就绪（鼠尾草绿）、当前选中高亮（暖金微笑黄）。
3. **四页全面落地 Layer 0 → Layer 1 → Layer 2 渐进式披露**
   - **今日首页（[page.tsx](../../frontend/src/app/page.tsx)）**：把 `<InfraControlHud />` 移进「设置 → 关于」（[settings/page.tsx](../../frontend/src/app/settings/page.tsx)）；空的邮箱同步卡（`PerceptibleInboxCard`）与空动态面板（`DynamicPanelsSection`）自动收进页面底部抽屉条，Layer 0 三秒只看「今天最重要的一件事」。
   - **档案页（[ProductDreamingCard.tsx](../../frontend/src/components/profile/ProductDreamingCard.tsx)）**：Layer 0 是一条轻巧手绘纸带 → 点开看 Layer 1 简洁勾选清单 → 需核验才展开 Layer 2 原文对比。
   - **简历页（[GroundedDiffStudio.tsx](../../frontend/src/components/resume/GroundedDiffStudio.tsx)）**：Layer 0 把干净的 A4 简历纸放在首屏最上方，工具条保持纤细 → 点击再看 Layer 1 逐句改写 → 岗位拆解（Role Intelligence）与原话出处默认折叠为 Layer 2。

### 实机 1440×900 视觉验收（0 Console Errors · 0 `design:audit` 新增违规）

| 今日首页（Layer 0 极简首屏） | 今日首页（Layer 1 底部按需展开抽屉） |
| :---: | :---: |
| ![v4.6 今日首页 Layer 0](./assets/v46-editorial-restraint-2026-12/after-today-1440.png) | ![v4.6 今日首页按需展开](./assets/v46-editorial-restraint-2026-12/after-today-disclosure-1440.png) |

| 档案页（Layer 0 轻巧巡检纸带） | 档案页（Layer 1→2 勾选与原话对照） |
| :---: | :---: |
| ![v4.6 档案页 Layer 0](./assets/v46-editorial-restraint-2026-12/after-profile-l0-1440.png) | ![v4.6 档案页 Layer 1-2](./assets/v46-editorial-restraint-2026-12/after-profile-l1-l2-1440.png) |

| 简历页（Layer 0 干净 A4 优先） | 设置 → 关于（KV 控制舱归位） |
| :---: | :---: |
| ![v4.6 简历页 Layer 0](./assets/v46-editorial-restraint-2026-12/after-resume-l0-1440.png) | ![v4.6 设置关于 KV 控制舱](./assets/v46-editorial-restraint-2026-12/after-settings-about-1440.png) |

---

## 六、全量验证证据与诚实的边界声明

提交前所有本地自动化门禁 100% 实跑通过：

- **Dreaming 记忆门禁**：`node scripts/dream/memory-check.mjs` → **PASS**（`MEMORY.md` 1,166 / 2,000 tok，`STATE.md` ≤ 1,500 tok，0 过期路径，0 敏感信息泄漏）
- **设计系统审计**：`cd frontend && npm run design:audit` → 扫描 **301 个文件，0 新增违规**；`npm run design:audit:test` → **4/4 通过**
- **后端测试与打包**：`cd backend-ts && npm run typecheck && npm test && npm run worker:dry-run` → **55/55 测试文件、374 通过、0 失败**，Cloudflare Worker 产物 **27.75 KiB gzip**（无状态、0 用户数据）
- **前端测试与浏览器版打包**：`cd frontend && npm run typecheck && npm test && npm run build:web` → **63/63 测试文件、333 通过、0 失败**，浏览器包 **0 Node 内置模块**

### 我们诚实声明「尚未宣称已验证」的边界

- 真实 QQ / 163 / Gmail 线上邮箱 IMAP/SMTP 账号的授权码同步仍标记为 `NOT_VERIFIED`（见 [KNOWN_ISSUES.md](../KNOWN_ISSUES.md)）。
- 签名桌面安装包与全新机器自动更新测试待发版链路补齐（`PENDING`）。
- 简历改写基准的外部真实 HR 盲评仍在等待人工评估（`AWAITING_HUMAN_BLIND_REVIEW`）。
- 下一步已排期的小体验细节：`frontend/index.html` 里的首屏内联加载页仍停留在旧版 v3 蓝紫磨砂玻璃样式，将在下一轮专项升级为与 v4.6 暖纸手账 + 微笑 LOGO 一致的首屏体验。
