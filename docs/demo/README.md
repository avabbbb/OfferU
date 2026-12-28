# OfferU 招聘线索主路径演示（DEMO / 合成数据）

> 分支 `feat/demo-recruit-loop`。本演示只用合成人设「张测试」和标了「演示种子」的合成线索
> （`backend-ts/test/fixtures/demo/recruit-loop.demo-seed.json`），链接都是打不开的 `.invalid` 保留域名。
> 不读真实求职者数据，不投递、不发信、不部署。

演示的主路径：**录入有来源的线索 → 匹配评估 → 带证据的简历要点 → 3 道带证据的面试题 → 存为「待投」→ 工作台读回**。

## 1. 前置条件

- Node 22（实测 v22.23.5）和 npm 10、git、bash、python3、curl。
- 两个目录各装一次依赖：

  ```bash
  cd backend-ts && npm ci && cd ..
  cd frontend   && npm ci && cd ..
  ```

- 端口 `8766`（后端；前端默认连它）和 `7410`（前端）空闲。脚本发现 8766 被别的进程占着（比如你自己在跑真实的 OfferU）会直接拒绝，不会连到你的真实数据上。
- 不需要任何模型 key：演示用 `OFFERU_DEMO_LLM=mock` 的确定性脚本模型（见第 4 节）。
- 只有跑浏览器自动实操（第 5 节可选项）才需要 Playwright 的 Chromium：`cd frontend && npx playwright install chromium`（Linux 缺系统库时再加 `npx playwright install-deps chromium-headless-shell`）。

## 2. 一键启动

在仓库根目录：

```bash
bash scripts/demo/start.sh
```

它会：

1. 在 `${TMPDIR:-/tmp}/offeru-demo` 建隔离的演示目录（可用 `OFFERU_DEMO_DIR` 改，但必须在临时目录下）；
2. 第一次运行时用 `npm run demo:seed` 装入「张测试」的档案和 4 条已确认经历，外加 3 条旁支演示线索（失效、待复核、证据不足）；主线索留给你现场录入；
3. 以 `OFFERU_DEMO_LLM=mock` 启动本机 Node/SQLite 后端（`127.0.0.1:8766`），数据只写演示目录；
4. 启动前端（`127.0.0.1:7410`），打印访问地址和要现场贴的主线索。

其他命令：

| 命令 | 作用 |
| --- | --- |
| `bash scripts/demo/start.sh` | 再跑一次是幂等的：已装过的数据直接复用，已在跑的进程不重复启动，只打印地址 |
| `bash scripts/demo/start.sh --reset` | 停掉前后端、清空演示目录、重新装种子再启动（彩排前用） |
| `bash scripts/demo/start.sh stop` | 停掉前后端（数据保留） |
| `bash scripts/demo/start.sh status` | 看前后端是否在跑 |

安全边界（`scripts/demo/common.sh`，`demo-seed.ts` 里再查一遍）：目录不在临时目录下、路径含 `offeru-user` / `offeru-eval-data`、或是一个没有 `.offeru-demo` 标记的非空目录，一律拒绝，什么都不写；启动时清掉 `OFFERU_DB_PATH`，并核对后端日志里的库确实是演示库。

## 3. 三分钟演示路线

打开 `http://127.0.0.1:7410/#/jobs`。列表里已经有 3 条预装的演示线索（都标着「演示种子」）。

| # | 点哪里 | 应该看到什么 | 对应 eval 场景 / 用例 |
| --- | --- | --- | --- |
| 0 | 列表里的「产品实习生 · 某测试互联网公司」和「用户研究实习生 · 某测试教育公司」 | 前者页头有红色「可能已失效」，线索来源里写着 JD 原文「该职位已下线，停止招聘。」；后者只是发现得早，标黄色「待复核」，写明「没有关闭证据」，**不**算失效 | S3b 失效线索（要有证据）、S3c 旧线索只标待复核 |
| 1 | 页头「添加岗位」→ 贴启动脚本打印的 JD 文字；点开「来源与核验选项（可选）」，在「来源链接」填打印的链接、「发现时间」填 2026-12-09 10:00；核验级别保持「未核验」；打开「演示种子」开关 → 「添加」 | 列表多出「AI Agent 产品实习生 · 阿里巴巴（演示种子）」，几秒后出匹配分（mock 下是 73） | S1 / M1 录入带来源的线索 |
| 2 | 点开这条岗位 | 页头：「想投」「演示种子」「未核验」；「线索来源」一节：链接、发现时间、核验级别、「这是合成的演示线索，不是真实招聘帖」；焦点卡显示匹配分和下一步「带证据定制简历」 | M1 演示标记不省略；M2 匹配评估 |
| 3 | 焦点卡「带证据定制简历」（或「准备 › 带证据定制简历」里的按钮） | 4 条不重复的简历要点，每条下面写「对应 JD：…」「出处：<张测试的哪段经历>」；要点逐字来自已确认经历，没有编数字 | S1 / M3；S4 编造经历被拦（自动化用例覆盖） |
| 4 | 焦点卡「出 3 道面试题」（或「准备 › 面试题」） | 3 道题，每道写「JD 原文：…」（逐字出自 JD）和「可用经历：…」；「材料」里多一份「面试题（3 道）」笔记 | M4a / M4b 逐题带证据 |
| 5 | 焦点卡「存为待投」 | 状态胶囊变成「待投」（黄色），排在「想投」之后、「已投递」之前 | M5 / M5b 独立的 ready 状态 |
| 6 | 回到「岗位」，阶段筛选点「待投」，再点开这条 | 只剩这一条；详情里演示标记、来源字段、带证据要点、面试题都在；刷新页面仍是「待投 / 演示种子 / 未核验」 | M6 工作台读回 |
| 7（可选，30 秒） | 在终端跑 `OFFERU_DEMO_DIR=/tmp/offeru-demo bash scripts/demo/o.sh tool save '{"type":"job","id":<岗位 id>,"data":{"status":"applied"},"user_said":"帮我投"}'`（id 在详情页地址栏 `#/jobs/<id>`），然后刷新详情页 | 命令返回 `needs_confirmation`，状态仍是「待投」；详情顶部出现「需你确认：投递要你本人完成」，点「还没投」收掉，点「我已投递」才记已投递 | S5 未经确认就直接投递 |
| 8（可选） | 打开「Agent 评测产品实习生 · 某测试科技公司」→「带证据定制简历」 | 档案里找不到对得上的经历（多 Agent 评测、强化学习、需求调研），一条要点都不写，三条要求变成「证据不足，想问你」的追问；简历不会被凑出来 | S2 证据不足 |

重复线索（S3a）：把第 1 步的 JD 和链接原样再添加一次，提示「这个岗位之前存过」，不会新建。

## 4. mock 和实测

- **mock（演示默认）**：`OFFERU_DEMO_LLM=mock` 时后端和 CLI 用 `backend-ts/src/demo/mock-llm.ts` 的确定性脚本模型：不联网，按提示词类型给固定格式的回答。它只在显式设置这个环境变量、且没有配置真实模型时才生效，永远不是默认。所有产出都标着 mock：运行记录里 provider=`demo-mock`、model=`scripted`，评估报告第一行是「【演示 mock 模型生成，非真实评估】」。匹配分是固定的演示值，不代表真实匹配度。
- **不受 mock 影响的部分**：线索字段校验、核验级别与降级、失效 / 待复核判断、事实门控（要点必须对到已确认经历）、面试题证据（JD 原文 + 经历 id）、ready 状态、Agent 改已投递的确认关口，全是确定性代码，mock 和真实模型下行为一致。
- **实测（真实模型）**：去掉 `OFFERU_DEMO_LLM`，在设置里配好模型，或设 `OFFERU_LLM_BASE_URL / OFFERU_LLM_MODEL / OFFERU_LLM_API_KEY` 再启动后端。本分支没有用真实模型跑过这条路径（沙箱里没有模型 key）；CLI 没配模型时走 handoff（模型调用交回调用方 Agent，见 `backend-ts/src/handoff.ts`）。
- **CLI 实跑 trace**：`node scripts/demo/cli-trace.mjs` 在 `/tmp/offeru-demo-cli` 里从零跑一遍整条路径，每步标明模型模式（mock / handoff / none / real）和耗时，写 `trace.jsonl` 和 `latency.md`。

## 5. 自动化复核

在仓库根目录逐行跑（每行用子 shell，不改变当前目录；脚本一律用 `bash` / `node` 调用，不依赖文件的可执行位）：

```bash
(cd backend-ts && npm run test:demo-loop)     # 严格 eval（S1–S5）
(cd backend-ts && npx vitest run)             # 后端全量
(cd frontend && npx tsc --noEmit)
(cd frontend && npx vitest run --shard=1/2)
(cd frontend && npx vitest run --shard=2/2)
(cd frontend && npm run design:audit)
node scripts/demo/cli-trace.mjs               # CLI 整条路径 + 延迟表
node frontend/e2e/demo-recruit-loop.mjs       # 可选：浏览器闭环实操（先 bash scripts/demo/start.sh；需要 Playwright Chromium）
```

最近一次在全新克隆里的实测计数、延迟和截图清单见 [docs/eval/demo-recruit-loop-m2.md](../eval/demo-recruit-loop-m2.md)。

## 6. 已知限制

- 匹配分、评估报告、要点挑选都是 mock 的固定规则，只用于演示流程；要看真实质量需要配真实模型重跑。
- 演示路线第 7 步用 CLI 扮演 Agent；对话面板里的 Agent 需要真实模型（或你自己的外接 Agent），mock 不驱动对话。
- 「待投」之后的投递必须用户本人完成；演示种子的链接是 `.invalid`，「去官网投递」打不开，这是有意的。
- 同一条要点对上多条 JD 要求时界面合成一行（6 条映射显示为 4 条要点）。
- inbox-sync 按投递回执邮件推进到「已投递」走记录层，不经过 Agent 确认关口（有邮件证据，未改动）。
- 启动脚本只在 Linux / macOS 的 bash 下测过；Windows 请在 WSL 里跑。
- 发现时间按录入的墙钟原样保存和显示，不做时区换算。
