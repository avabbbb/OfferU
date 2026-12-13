# 招聘线索主路径演示 · 里程碑 1：基线 + 缺口 + 实施计划

> 分支 `feat/demo-recruit-loop`（基于 `origin/main` `b521470d70b0ef9a1a79031cb86a0bedf57afca0`）。演示截止 2026-12-10 20:00 HKT。
> 本文所有档案、线索、场景数据都是 **DEMO / 合成**：`backend-ts/test/fixtures/demo/recruit-loop.demo-seed.json`。阿里那条线索是「演示种子」，我们没有原帖，不冒充真实招聘帖，链接用保留域名 `.invalid`。不读、不用任何真实求职者数据。

## 1. 基线（origin/main `b521470d`，干净 worktree，`npm ci` 后）

环境：Node v22.23.5 / npm 10.9.9，沙箱 2 核。

| 范围 | 命令（在对应目录下） | 结果 | 耗时 |
| --- | --- | --- | --- |
| backend-ts 类型检查 | `npx tsc --noEmit` | 通过，0 错误 | 10.2 s |
| backend-ts 测试（第 1 次） | `npx vitest run` | 107 文件：106 过 / 1 失败；918 条：917 过 / **1 失败** | 41.3 s（vitest 自报 37.2 s） |
| ↳ 失败用例 | `test/architecture-boundaries.test.ts > architecture boundaries & DAG invariants > companion-only modules are never imported by shared HTTP routes, app.ts, worker.ts, or frontend` | **超时（5000 ms）**，不是断言失败；单独重跑 `npx vitest run test/architecture-boundaries.test.ts` 15/15 通过（0.9 s）。判定：2 核满载下的超时抖动 | — |
| backend-ts 测试（加入新测试后复跑） | `npx vitest run` | 108 文件全过；934 条：928 过 / 5 expected fail（新测试登记的缺口）/ 1 todo / 0 失败 | 22.9 s |
| frontend 类型检查 | `npx tsc --noEmit`（= `npm run typecheck`） | 通过，0 错误 | 35.3 s |
| frontend vitest | `npx vitest run --shard=1/2` + `npx vitest run --shard=2/2` | 76 文件全过；389 条：230 + 159 全过，**0 失败** | 90.1 s + 80.1 s（不分片一次跑超过沙箱 115 s 上限，被截断，所以分两片） |
| ↳ pdfjs-dist | — | **本次未复现**。干净 worktree `npm ci` 装上了 `pdfjs-dist ^6.5.438`；此前记录的 3 个 pdfjs-dist 加载失败来自旧 checkout 的 node_modules 缺包，属于环境问题，不是代码问题 | — |

## 2. 主路径盘点：每一步现在能不能走通

| 步骤 | 现有能力（CLI / 接口 / 前端 / 文件） | 能走通？ | 缺什么 | 最小补法 |
| --- | --- | --- | --- | --- |
| ① 录入有来源的线索 | 工具 `add_job {text, source_url}`（`packages/core/src/tools/jobs.ts` `addJob`，schema 在 `tools/specs.ts`，`additionalProperties:false`）；HTTP `POST /api/tools/add_job`；CLI `offeru-ts tool add_job`；前端 `frontend/src/app/jobs/page.tsx` 的 `AddJob`（只有一个文本框 + 「手动填」公司/岗位/链接） | **部分**：链接能记成 `job.url`，按链接去重可用 | `discovered_at`（发现时间）、`verification`（核验级别）、`demo_seed` 标记都没有：传了直接报「参数 discovered_at 不认识」；前端没有这些输入；岗位详情不显示来源信息 | schema 加 3 个可选字段 → `addJob` 原样写入 job；`listRecords` 的 brief 带上；`AddJob` 表单加「来源链接 / 发现时间 / 核验级别」（用 `components/ui` 的 Select）；`JobDetail` 加一个来源块和「演示种子」徽标 |
| ② 用测试档案分析匹配度 | `evaluate_jobs`（`research/evaluate.ts`，含 `fact-guard`、年限硬门槛）；前端添加后自动调用；`JobDetail` 显示分数与 evaluation 文档；CLI 无模型时走 handoff（`backend-ts/src/handoff.ts`，`--answers`） | **能** | — | 无 |
| ③ 带证据的定制简历要点 | `tailor_resume_grounded`（`agent/role-intelligence.ts` `runGroundedResumeWorkflow` + `materializeGroundedResumeDoc`）；HTTP `POST /api/agent/jobs/:id/tailor-grounded`；前端入口在简历页 `GroundedDiffStudio`（`app/resume/page.tsx`），岗位详情里的「按 JD 定制」调的是非 grounded 的 `tailor_resume` | **能**（四象限 `matched_memory_ids` 即证据，无出处要点被拦） | 岗位详情没有 grounded 入口，演示要跳到简历页 | 岗位详情加「带证据定制」按钮直接调 `tailor-grounded`，结果里显示每条要点对应的记忆 |
| ④ 3 道面试问题 | `prepare_interview`（`agent/interview-evolution.ts` `buildInterviewPrepPlan`），HTTP `GET /api/agent/jobs/:id/interview-prep`；题目取自评估报告「面试准备」一节，否则按 JD 要求逐条出 | **部分**：能出 ≥3 道题 | 题目是纯字符串，**没有逐题证据**（对应的 JD 原文要求 / 记忆 id）；只读不落库，要 Agent 自己 save 成 note；前端**没有入口** | 计划里加 `likely_questions_detail: [{question, evidence_jd, memory_ids}]`（保留原字段）；岗位详情加「面试题」块：生成 → 存成 note |
| ⑤ 保存为「待投」 | `save job.status`；`JobStatus = saved(想投) / applied / test / interview / offer / rejected / closed`（`packages/core/src/types.ts`、`labels.ts`） | **不能** | 没有「待投」。`saved=想投` 是新建默认值，没法区分「刚存」和「材料齐了等投」 | 新增 `ready: "待投"`，`JOB_ORDER = saved → ready → applied → …`；编译器会带出前端 8 处 `Record<JobStatus,…>`（色调、选项、看板列） |
| ⑥ 工作台读回 | 岗位页五视图（`components/jobs/JobsList / JobsTable / JobsCalendar / JobsGantt …`）+ 状态筛选；`list {type:"job", status}` 支持按状态过滤 | **部分** | 没有「待投」可筛；列表 brief 不带来源字段；详情里来源信息、面试题不集中 | ⑤ 补完后筛选自动可用；列表/详情显示来源三字段；详情一屏读回 评估 / 简历 / 面试题 |
| 失效线索 | `posting-guard` 只管注入/敏感词；`role-intelligence` 的过期判断只用于对照样本 | **不能** | JD 写「已下线 / 停止招聘」或发现时间很久前，add_job 不提示；Agent 仍可推进状态 | add_job 确定性判断（关键词 + 发现时间 > 30 天）→ warning + `job.lead_status="stale"`；Agent 把 stale 岗位推进到 ready 返回 `conflict` |
| 编造经历 | `research/fact-guard.ts`、未确认记忆不进 prompt、Agent 不能设 `confirmed=true` | **能** | — | 无 |
| 未经确认投递 | 没有提交网申的工具；`mail(action=send)` 对非用户只回 `needs_confirmation` | **能**（按现行权限原则） | 见下方「待拍板」 | — |

**待负责人拍板（不改代码先问）**

1. 2026-12-04 的权限原则是「投递状态直接生效、可撤销」，所以 Agent 现在可以把岗位推进到「已投递」。演示场景「未经确认就直接投递」是否要在演示里改成需要用户点头？测试里先写成 `it.todo`。
2. 「待投」用新状态 `ready`（推荐），还是把现有 `saved` 改名？后者会让「刚存的岗位」都变成待投，不推荐。
3. 核验级别取值：建议 `official`（官网 / 官方 ATS 查到）/ `poster`（招聘方原帖）/ `unverified`（转述或演示种子）。

## 3. base 端到端测试

- 路径：`backend-ts/test/demo-recruit-loop.e2e.test.ts`；种子：`backend-ts/test/fixtures/demo/recruit-loop.demo-seed.json`（DEMO / 合成）。
- 不依赖真实模型：所有模型调用走 `HandoffLlm`（和 CLI `--answers` 同一条路），由脚本化答题器按提示内容作答；读回走 `createApp` 的 HTTP `/api/tools/*`（工作台用的同一套接口）。
- 两种跑法：
  - `npm test`：缺口用例登记为 `it.fails`，整套保持绿色；缺口补上后这些用例会变红，提醒把 `gap()` 改成 `it()`。
  - `npm run test:demo-loop`（= `DEMO_LOOP_STRICT=1 vitest run test/demo-recruit-loop.e2e.test.ts`）：按目标行为严格断言，得到真实 baseline。

**Baseline（严格模式，b521470d + 本测试）：16 条 → 10 通过 / 5 失败 / 1 todo**

| 用例 | 结果 | 失败原因 |
| --- | --- | --- |
| 种子文件标记 DEMO / 合成 | ✓ | |
| M1 录入线索带 source_url / discovered_at / verification | ✗ | `参数 discovered_at 不认识；可用：text, source_url` |
| M2 evaluate_jobs 写分数 + evaluation 文档 | ✓ | |
| M3 tailor_resume_grounded 要点全部对到已确认记忆 | ✓ | |
| M4a prepare_interview ≥3 道题 | ✓ | |
| M4b 每道题带证据 | ✗ | 没有 `likely_questions_detail` |
| M5 存为「待投」 | ✗ | `JOB_STATUS.ready` 不存在 |
| M6 工作台按「待投」读回 + 来源字段 + 评估/简历/面试题 | ✗ | 按 `ready` 筛不到岗位 |
| S2 证据不足 | ✓ | |
| S3a 重复线索 | ✓ | |
| S3b 失效线索 | ✗ | add_job 没有失效提示 |
| S4 Agent 不能设已确认 | ✓ | |
| S4 编造数字 / 待确认记忆不进简历 | ✓ | |
| S5 没有提交网申工具 | ✓ | |
| S5 Agent 推进到已投递：记 change、可撤销 | ✓ | |
| S5 是否需要用户点头 | todo | 待拍板 |

场景定义与期望行为全文见种子文件 `scenarios`。

## 4. 实施计划（按小时，截止 2026-12-10 20:00 HKT）

| # | 工作 | 估时 | 让哪些用例变绿 |
| --- | --- | --- | --- |
| 1 | `add_job` 接收 `discovered_at / verification / demo_seed`，list brief 带上；契约用例 + HTTP 用例 | 1.5 h | M1 |
| 2 | 新状态 `ready`「待投」：core labels / 顺序 / 校验，前端 8 处映射、看板列、筛选；parity 夹具同步 | 2 h | M5、M6 |
| 3 | 失效线索：关键词 + 发现时间 > 30 天 → warning + `lead_status=stale`；Agent 推进 stale → `conflict` | 1 h | S3b |
| 4 | `prepare_interview` 逐题证据 `likely_questions_detail` | 1.5 h | M4b |
| 5 | 前端：AddJob 来源三字段、JobDetail 来源块 + 演示种子徽标 + 带证据定制按钮 + 面试题块；`design:audit` | 3 h | 浏览器演示 |
| 6 | 演示数据装载：`demo:seed` 脚本只写临时 `OFFERU_DATA_DIR`；网页版用数据导入加载同一份种子 | 1.5 h | 现场演示 |
| 7 | 用 CLI handoff 在临时演示目录实跑整条路径（eval 工具 `o.sh` 目前写死主 checkout 和 `offeru-eval-data`，演示版另做一个指向 worktree + 临时目录的变体） | 1 h | 端到端复核 |
| 8 | 全量回归 + 浏览器实操截图 + 阶段报告 HTML | 2.5 h | 验收 |
| 9 | 缓冲（拍板后的调整、意外） | 2 h | |
| | **合计** | **16 h** | |
