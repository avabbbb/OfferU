# Session 2026-12-13 — 存储一致性：删进程内缓存换索引、演示库写失败可重试、Agent 筛选值校验

## Task
排查并修复记录存储层「读到旧值 / 报成功其实没存上 / 改动历史 before 不真」三类一致性问题（分支 `feat/storage-integrity`，基于 main 4f2e24a5）。

## Observations
- `[VERIFIED]` 反例先行：新测试在旧代码上后端 5/9 失败（跨连接新 id 撞号、今日邮箱计数漏另一连接刚写的、读缓存给旧值、list 状态/类型拼错静默返回 0 条），前端演示库 4/5 失败（读 20 次写盘 20 次、IndexedDB 写失败仍报成功、回滚后读到的对象残留脏改动、忽略邮件后 before 已被就地改掉），AddJob 写失败无提示 1/1 失败。修复后全部通过。
- `[VERIFIED]` `backend-ts/src/store.ts`：删掉邮箱统计结果缓存、新 id 高水位缓存、按路径的进程内写计数与 ≤5ms 探测节流；改为每次读都探测 `PRAGMA data_version`（约 1.5µs），并新增索引 `changes_record(record_id)`、`changes_actor_at(actor, at)`。合成库 6,501 条记录 + 5 万条改动：首次写入中位 5.4ms→0.43ms（1.2KB 正文 79ms→0.57ms），稳态写 0.1–0.15ms 不变；邮箱统计 5.6ms→0.08ms（1.2KB 82ms→0.08ms）。
- `[VERIFIED]` 消融：只删缓存不加索引，稳态写每次 ≈12ms（会把成本搬到每次写），所以两个索引是删缓存的前提。
- `[VERIFIED]` 代价：页占用 +21.8%（小正文最坏）/ +1.04%（1.2KB 正文）；旧库首次打开建索引 50–110ms（1.2KB 正文约 250ms），之后 0.2ms。
- `[VERIFIED]` 演示/网页版 `frontend/src/lib/demo/store.ts`：记录与改动行深冻结；写盘失败让事务回滚并抛「没存上…可以重试」；`tools.ts` 删掉每个工具调用后的 `finally flush`，读 20 次写盘 20→0；工具回放 50 次 0.93 vs 0.87ms，在噪声内。
- `[VERIFIED]` `packages/core/src/operations.ts`：`list` 的 status / kind 拼错直接报错并列出可选值；`inbox-sync.ts` 先复制再改，before 是真的「改之前」。Agent 反例 0/2→2/2。
- `[VERIFIED]` 回归：后端 958/958，前端 vitest 448/448（8 分片，均在最后改动后），demo-loop 23/23，design:audit 0 新增，build:web 与 worker dry-run 通过，真浏览器写失败重试闭环截图 + 录屏。
- `[INFERRED]` 跨进程「5ms 窗口内读到旧值」在真实使用里多常见没有测过，只能说可能发生；本次是把窗口消掉，不是修复已观测到的线上事故。
- `[VERIFIED]` 失败实验：给后端 `HotCachedCoreStore` 读结果也冻结，3000 岗位装表 +3ms，且后端没有用户可见错误可防，未采用。

## Decision
- 后端走「索引 + 每读探测」，不再在进程内缓存派生结果；网页版冻结记录（有回归风险：仍有就地修改读到记录的代码会直接抛错，测试覆盖到的路径已改为先复制）。

## Open
- 测试环境给后端加冻结探针（只在测试里冻结，找出就地修改）；补岗位挂岗位、`javascript:` 链接校验；`apiBase` 强制 8766 是否修。

## Evidence
- 评测目录（本机）：`/workspace/work/eval/integrity/`（ablation-storage.json、raw/、ui/、demo-loop/）
- 测试：`backend-ts/test/storage-integrity.test.ts`、`frontend/src/lib/demo/storeIntegrity.test.ts`、`frontend/src/components/jobs/AddJob.test.tsx`
- 基准：`backend-ts/bench/*.bench.ts`；浏览器复现：`frontend/e2e/write-failure-retry.mjs`
