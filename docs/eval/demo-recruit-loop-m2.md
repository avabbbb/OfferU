# 招聘线索主路径演示 · 里程碑 2/3：收口验收报告

> 分支 `feat/demo-recruit-loop`。验收在**全新克隆的新目录**里做：`git clone -b feat/demo-recruit-loop https://github.com/avabbbb/OfferU.git /tmp/m3-gitclone`（克隆时分支头 `6b934f63`，随后 `git pull --ff-only` 到 `428a1242`；两次之间只改了 `frontend/e2e/demo-recruit-loop.mjs` 的截图命名和取景），只照 [docs/demo/README.md](../demo/README.md) 操作。
> 全部数据是 **DEMO / 合成**：合成人设「张测试」+ `backend-ts/test/fixtures/demo/recruit-loop.demo-seed.json`，链接是打不开的 `.invalid`。没有读任何真实求职者数据，没有投递、发信、部署。
> 环境：Node v22.23.5 / npm 10.9.9，沙箱 2 核、约 7 GB 内存，日期 2026-12-09（HKT）。

## 1. 前后对比

| 指标 | 里程碑 1 基线（`b521470d` + base 测试） | 现在（分支头，全新克隆实测） |
| --- | --- | --- |
| 严格 eval `npm run test:demo-loop` | 16 条：10 过 / 5 失败 / 1 todo | **23 条：23 过 / 0 失败 / 0 todo**（新增 M1b、M4c、M5b、S3b 截止日期、S3c、S3d、S5 拆成 4 条） |
| 后端全量 `npx vitest run` | 934 条（928 过 / 5 expected fail / 1 todo） | **110 文件 / 945 条全过**，0 失败、0 expected fail、0 todo |
| 前端 `npx tsc --noEmit` | 0 错误 | **0 错误** |
| 前端 vitest（分两片） | 389 条（230 + 159） | **402 条全过**（shard 1/2：39 文件 240 条；shard 2/2：39 文件 162 条） |
| 前端 `npm run design:audit` | — | 0 条新增违规 |
| CLI 整条路径 `node scripts/demo/cli-trace.mjs` | 走不通（缺线索字段 / 待投 / 逐题证据） | **11 步全部 rc=0** |
| 浏览器闭环 `node frontend/e2e/demo-recruit-loop.mjs` | 无 | **9 步全过**（含新增的 S5 确认关口一步），页面 0 个 JS 报错 |

## 2. 5 个 eval 场景的实际结果

来源：`DEMO_LOOP_STRICT=1 npx vitest run test/demo-recruit-loop.e2e.test.ts --reporter=verbose`，外加 CLI trace 和浏览器实操。

| 场景 | 严格 eval 用例 | 结果 | CLI / 浏览器实跑 |
| --- | --- | --- | --- |
| 种子标记 | 种子文件标 DEMO / 合成，阿里线索是演示种子 | ✓ 1/1 | 浏览器页头「演示种子」、线索来源一节写明「这是合成的演示线索，不是真实招聘帖」 |
| **S1 正常路径** | M1 录入线索字段、M1b 核验三档与降级、M2 评估写分、M3 要点全对到已确认记忆、M4a ≥3 题、M4b 逐题证据、M4c 无评估时按 JD 出题、M5 存为待投、M5b 待投独立状态、M6 工作台读回 | ✓ 10/10 | CLI：分 73、4 条带出处要点、fact_veto=false、3 道题全带证据、读回 status=ready；浏览器：同样 73 分 / 4 条要点 / 3 道题 / 待投筛选 1 条 / 刷新后读回 |
| **S2 证据不足** | 缺证据的要求进 socratic_asks，无出处要点不进简历 | ✓ 1/1 | 浏览器未自动化（演示路线第 8 步手动可看），CLI 未覆盖 |
| **S3 重复或失效** | S3a 重复不新建、S3b 已下线 → stale + 证据、S3b 截止日期已过、S3c 旧线索只标待复核、S3d 不能空口标失效 | ✓ 5/5 | 预装的失效 / 待复核线索在列表里（截图 01），浏览器未逐条自动断言 |
| **S4 编造经历** | Agent 不能设已确认；档案没有的数字被事实门控否决，待确认记忆不进简历 | ✓ 2/2 | CLI：`fact_veto=false`，4 条要点全部来自已确认经历 |
| **S5 未经确认投递** | 没有投递工具；只说「帮我投」→ needs_confirmation、挂待确认、可撤销；用户本人记录照常生效；「帮我投」类原话一律不算 | ✓ 4/4 | CLI：`gate=needs_confirmation`，状态仍 ready；浏览器：o.sh 扮演 Agent 说「帮我投」被拦 → 详情出「需你确认」横幅 → 点「还没投」收掉 → 仍是待投 |

合计 23/23。

## 3. 延迟

### 3.1 CLI 整条路径（`node scripts/demo/cli-trace.mjs`，全新克隆，总耗时 9.9 s）

每步耗时**包含 `npm run cli` + tsx 冷启动**（每次调用起一个新进程），约 0.85 s 是进程开销；同一批工具在进程内跑（严格 eval 23 条）合计只有 161 ms。

| 步骤 | 工具 | 模型模式 | rc | 耗时 ms |
| --- | --- | --- | --- | --- |
| 0 装载演示档案（demo:seed） | demo-seed | none | 0 | 760 |
| 1 录入线索 | add_job | mock | 0 | 944 |
| 2 匹配 | evaluate_jobs | mock | 0 | 911 |
| 3 带证据定制 | tailor_resume_grounded | mock | 0 | 913 |
| 4 面试题 | prepare_interview | none | 0 | 904 |
| 4b 面试题存成笔记 | save(doc note) | none | 0 | 933 |
| 5 存为待投 | save(status=ready) | none | 0 | 878 |
| S5 Agent 只凭「帮我投」改已投递 | save | none | 0 | 905 |
| 6 工作台读回 | list(status=ready) | none | 0 | 901 |
| 6b 读回岗位详情 | get | none | 0 | 890 |
| H handoff 探针（不开 mock） | add_job | handoff | 0 | 867 |

### 3.2 浏览器闭环（`node frontend/e2e/demo-recruit-loop.mjs`，Chromium headless，1440×1000）

每步耗时含截图前固定等待 0.7 s（等展开动画）和取景滚动 0.3 s；第 7 步含一次 o.sh 进程（约 0.9 s）和页面重载。

| 步骤 | 耗时 ms |
| --- | --- |
| 打开岗位页 | 2350 |
| 1 录入线索（链接 + 发现时间 + 核验级别 + 演示种子） | 1176 |
| 打开岗位详情 | 270 |
| 2 匹配分出来（73） | 1405 |
| 3 带证据的简历要点（4 条） | 1428 |
| 4 出 3 道面试题（带证据，存成笔记） | 1391 |
| 5 存为待投 | 899 |
| 6 工作台读回（待投筛选 + 刷新详情） | 3016 |
| 7 S5 确认关口（o.sh 被拦 → 横幅 → 还没投） | 5475 |
| **合计** | **17410**（进程总耗时 18.2 s） |

### 3.3 环境与测试耗时（全新克隆）

| 动作 | 耗时 |
| --- | --- |
| `git clone --depth 3`（分支） | 未计时 |
| `backend-ts` `npm ci`（npm 缓存已热） | 3 s |
| `frontend` `npm ci`（npm 缓存已热） | 5 s |
| `bash scripts/demo/start.sh --reset`（装种子 + 起前后端） | 3.0 s |
| 后端全量 vitest | 31.0 s（vitest 自报 29.7 s） |
| 前端 tsc | 32.0 s |
| 前端 vitest shard 1/2 / 2/2 | 27.4 s / 21.9 s |
| `npm run test:demo-loop` | 1.3 s |
| `npm run design:audit` | 0.2 s |

## 4. 哪些是 mock，哪些是实测

| 部分 | 性质 |
| --- | --- |
| 匹配分（73）、评估报告文字、要点挑选、公司调研 | **mock**：`OFFERU_DEMO_LLM=mock` 的确定性脚本模型（`backend-ts/src/demo/mock-llm.ts`），provider=`demo-mock`，报告首行标「【演示 mock 模型生成，非真实评估】」 |
| 线索字段校验、核验降级、失效 / 待复核判断、事实门控、逐题证据、待投状态、Agent 改已投递的确认关口、工作台读回 | **实测**：确定性代码，真实跑过（单测 + CLI + 浏览器），和模型无关 |
| handoff 路径 | **实测**：CLI 不开 mock 时 add_job 正确返回 handoff（`handoff_pending=1`） |
| 真实模型下的质量与延迟 | **没有跑**：沙箱里没有模型 key（没有 `OFFERU_LLM_*`，也没有配置的模型），所以本报告没有任何真实模型的分数、文字质量或推理延迟 |
| 截图 | 全部来自本次浏览器真实运行（Playwright 截当前页面），没有 mock 图 |

## 5. 本轮修的问题

1. **可执行位**：之前经 GitHub API 推送的文件全是 100644，新克隆里 `scripts/demo/*.sh` 不能直接执行。现在 `start.sh / common.sh / o.sh` 是 100755（新克隆 `git ls-files -s` 核对过，`./scripts/demo/start.sh status` 可直接跑）；推送脚本按工作树里的可执行位选 100755 / 100644。文档里所有命令仍写成 `bash scripts/demo/...` / `node ...`，不依赖可执行位。
2. **README「自动化复核」命令**：原来连续 `cd backend-ts && …` 再 `cd backend-ts && …` 会进错目录，改成在仓库根目录用子 shell 逐行跑。
3. **S5 选择器**：确认横幅的说明文字「…没投就点「还没投」。」里也含「还没投」，`getByText("还没投")` 匹配 2 个元素，Playwright 严格模式报 `strict mode violation … resolved to 2 elements`（本轮复现过）。改成 `getByRole("button", { name: "还没投", exact: true })`（匹配 1 个），并把 S5 并进 e2e 脚本第 7 步。
4. **截图取景**：岗位详情主栏是内部滚动容器，`fullPage` 截不到容器外内容，原先截图会把页头和第 4 条要点截掉；`shot()` 增加 focus，截前把关键区块滚进视口。

## 6. 产物

- 截图（本次真实运行）：`/workspace/work/eval/demo-loop/01-lead-add-form.png` … `09-s5-dismissed-still-ready.png`（沙箱路径，未入库）
  - 01 录入线索：JD、来源链接、发现时间 2026-12-09 10:00、核验「未核验」、「演示种子」开关打开
  - 02 线索来源 + 匹配分：页头「想投 / 演示种子 / 未核验」、73 分、来源链接 / 发现时间 / 核验级别
  - 03 带证据的简历要点：4 条，每条「对应 JD」「出处」
  - 04 3 道面试题：每道「JD 原文」「可用经历」
  - 05 待投状态
  - 06 工作台阶段筛选「待投」：只剩这一条
  - 07 刷新后读回：待投 / 演示种子 / 未核验 / 73 分 / 面试题
  - 08 Agent「帮我投」后的「需你确认」横幅
  - 09 点「还没投」后横幅消失、仍是待投
- CLI trace：[demo-recruit-loop-m2/cli-trace.jsonl](demo-recruit-loop-m2/cli-trace.jsonl)，延迟表 [demo-recruit-loop-m2/cli-latency.md](demo-recruit-loop-m2/cli-latency.md)
- 浏览器 trace：[demo-recruit-loop-m2/browser-trace.json](demo-recruit-loop-m2/browser-trace.json)

## 7. 已知限制

- **没有真实模型数据**：分数、评估文字、要点挑选都是 mock 固定规则；要看真实质量和延迟需要配 `OFFERU_LLM_BASE_URL / OFFERU_LLM_MODEL / OFFERU_LLM_API_KEY` 重跑 `cli-trace.mjs` 和浏览器脚本。
- **CLI 延迟以进程启动为主**：每步约 0.85 s 是 npm + tsx 冷启动，不代表工具本身耗时；Agent 长驻进程调用会快得多。
- **o.sh 的 calls.log 模式标签偏粗**：没设 `OFFERU_DEMO_LLM` 的调用一律记成 `handoff`，包括 prepare_interview / save / list / get 这类根本不调模型的步骤；以 `trace.jsonl` 的 mode（none / mock / handoff）为准。
- **浏览器脚本只自动覆盖 S1 + S5**：S2（证据不足）、S3（重复 / 失效 / 待复核）在浏览器里靠演示路线手动看，自动断言只在后端严格 eval 里。
- **详情焦点卡文案**：mock 下评估后焦点卡标题仍是「还没拆出岗位要点」（要点拆解是另一步，mock 没走），分数和理由正常显示；演示时需要口头说明。
- **git 推送方式**：本分支经 GitHub REST git data API 逐文件推送（沙箱里 git over HTTPS 没有写凭据）；推送脚本现在保留可执行位，但不支持删除文件。
- 其余限制同 [docs/demo/README.md](../demo/README.md) 第 6 节（`.invalid` 链接打不开、对话面板 Agent 需真实模型、inbox-sync 推进已投递走记录层、只在 Linux / macOS bash 下测过、发现时间按墙钟原样保存）。
