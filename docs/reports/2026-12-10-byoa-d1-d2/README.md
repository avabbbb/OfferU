# BYOA 两个高危缺陷修复：agy 挂死（D1）与提示词原文泄露（D2）

日期：2026-12-10 · 基于 main `e78af2f`（提交前用 GitHub API 取到的实时 main）· 范围：只修 D1、D2

> 放在 `docs/reports/` 是按本次任务的要求。仓库里的 `docs/` 默认被 `.gitignore` 忽略、只有白名单进版本库；这份文件是直接提交进去的，所以已被跟踪，没有改 `.gitignore`。
> 这是小型修复，按 AGENTS.md §3 不做 HTML 长卷，也不写工程博客。

## 一句话

1. **agy 不再傻等**：OfferU 把提示词放在 agy 的命令行参数里，但以前没有关它的“输入口”（stdin），agy 只要去读输入口就会一直等到超时（默认约 95 秒），然后被悄悄换成别的 Agent。现在启动 agy 时输入口直接接到“空文件”（stdin = `ignore`），它一读就知道“没有了”。
2. **失败信息里不再有你的简历**：以前 agy 失败时，错误文字是 Node 自带的 `Command failed: <整条命令行>`，整条命令行里就有提示词原文（简历、邮件），它被存进健康度 `last_error`，又从 `/api/agent/byoa/status`、`/api/agent/autonomy` 原样返回。现在错误文字只剩 **退出码 + 截断后的 stderr**，命令行里的 `-p=<提示词>` 换成 `[prompt redacted]`，CLI 在 stderr 里回显的提示词片段也会被抹掉；抛给调用方的错误一样处理。

## 打个比方（ELI5）

- D1：你给快递员一张纸条写着地址，但门一直开着没关。快递员很守规矩，觉得“门没关，可能还有话要说”，就一直站在门口等。现在我们把门关上，他读完纸条马上就走。
- D2：快递员送错了，回来汇报时把你写的整张纸条（含你的私人信息）贴在公告栏上，谁来看状态都能看到。现在只贴“送失败了，错误码 3，原因：没登录”，纸条内容一律打码。

## 改了什么（文件:行，均为改后行号）

| 文件 | 行 | 改动 |
|---|---|---|
| `backend-ts/src/routes/companion/super-agent.ts` | 81-112 | 新增 `PROMPT_REDACTED` 和 `redactPromptText()`：先把 `-p=…` / `--prompt=…` 的参数值换成 `[prompt redacted]`；再把输出里与提示词有 ≥12 个连续相同字符的整段都换掉（完整回显、截断回显、前面加了 CLI 自己文字的回显都能抓到） |
| 同上 | 114-198 | `runCommandWithPrompt` 合并成一条 `spawn` 路径：提示词走参数时 stdin = `"ignore"`（D1），走 stdin 时照旧写完就 `end()`；去掉 `execFile`，失败时只报 `外部 Agent 退出码 N: <脱敏后的 stderr 前 260 字>`，启动失败只报固定文字和错误码，不再用会带命令行的 `error.message`（D2）。Windows `.cmd/.bat` 禁止参数传提示词的保护原样保留 |
| 同上 | 242, 244-252 | 每个 CLI 调用把本次提示词交给脱敏函数（agy 额外交出截断版） |
| 同上 | 366-371 | 接力循环里兜底：不管执行器抛什么，写进健康度和抛给调用方之前再按 system/user 提示词脱敏一次 |
| `backend-ts/test/byoa-d1-d2-stdin-redact.test.ts` | 全文（新增） | 4 条测试，见下 |
| `backend-ts/test/career-os.test.ts` | 438-439 | 第二个提交：修一个过期的测试日期，让 CI 回绿（不是产品代码） |

没有改：D3–D7 和所有低级项（多 Agent 接力、只报最后一个错误、超时提示、共享 `/tmp`、简历流不看 `preferred_executor` 等）。

## 测试（先写反例，再修）

新增 `backend-ts/test/byoa-d1-d2-stdin-redact.test.ts`，测试里的 agy / claude 都是临时写的**假 CLI（stub）**：

1. **D1**：假 agy 先报告自己的 stdin 接的是什么，再读到结束。断言：agy 看到的是 `/dev/null`（即 spawn 用了 `stdio[0] = "ignore"`），5 秒内返回，提示词确实在 `-p=` 参数里；假 claude 看到的是管道且读到了提示词。
2. **D2（走 HTTP）**：假 agy 失败时把整条命令行打到 stderr，假 claude 失败时把一段截断、带前缀的提示词打到 stderr。提示词里放哨兵字符串 `SENTINEL-简历原文-…-私密手机号13800001111`。断言：抛出的错误、`GET /api/agent/byoa/status`、`GET /api/agent/autonomy` 的原始返回里都**没有**哨兵、手机号和“重要执行约束”，但仍保留“退出码 3”和“not logged in”这类有用信息。
3. 注入执行器抛出带提示词的错误 → 健康度和重新抛出的错误都已脱敏。
4. `redactPromptText` 单测：参数、截断回显都被抹掉，无关的 stderr 保留。

反例确认：把 `super-agent.ts` 换回修复前的版本，4 条全部失败（D1 那条挂到 20 秒超时）；换回修复后全部通过。

| 检查 | 结果 |
|---|---|
| 新测试 + 现有 BYOA 相关测试（6 个文件 51 条） | 全过 |
| 后端全量 `vitest`（108 个文件 922 条） | 本地第一轮 921 过、1 失败：`career-os.test.ts` 的收件箱同步用例，邮件里写死的面试时间“2026年12月2日”已经过去，过去的面试邀请不再推进状态。**在未改动的 main 上同样失败**，与 D1/D2 无关。推上去后 CI 也因这一条变红，于是第二个提交把它改成“明年 12 月 2 日”（`backend-ts/test/career-os.test.ts:438-439`，只改测试数据） |
| `npm run typecheck`（tsc --noEmit） | 通过 |

## stub 复跑（沿用上轮复核的 harness，结果是 stub，不是真 CLI）

| 项 | 修复前（上轮） | 修复后（本次） |
|---|---|---|
| D1：只有 agy，正常模式 | 20,050 ms 超时，被换成 claude | 60 ms，`executor=agy` 正常返回 |
| D1：7 个 CLI 都在 | 同上 | 55 ms，agy 直接成功 |
| D2：直接调运行时，agy+claude 都失败并回显提示词 | agy 的 `last_error` 含提示词原文 | 错误与健康度中无哨兵；`-p=[prompt redacted]`、`stdin=[prompt redacted]` |
| D2：真实后端（端口 37595）走 `/api/agent/panels/generate` | `/byoa/status` 里出现“重要执行约束…”原文 | 假 CLI 自己确认收到了哨兵（`saw_sentinel=yes`），但 `panels/generate` 的 502 返回、`/byoa/status`、`/autonomy` 里哨兵、手机号、“重要执行约束”出现次数都是 0 |

## 还没验证的

- **真实 agy 和其他真实 CLI 都没有在真机上跑过**：沙箱里没有已登录的 CLI，按约束不安装、不登录。所以“agy 在 stdin 为 `/dev/null` 时行为正常”只经过 stub 验证。
- 推 main 会自动触发 “Deploy to GitHub Pages”（它监听 `backend-ts/src/**`）。这不是手动部署；改动的 `super-agent.ts` 只在桌面伴侣里加载，网页版不使用它。Cloudflare Worker 部署是手动触发的，没有触发，也没有发版。
- Windows 上没有跑；Windows 只改了 stdio 写法，`.cmd/.bat` 的防注入逻辑没动。
- 脱敏按“与提示词有 ≥12 个连续相同字符”判断：CLI 若只回显少于 12 个字符的零碎片段，理论上可能漏掉；反过来，若 stderr 恰好有一段与提示词完全相同的 ≥12 字符文字，也会被打码（宁可多打码）。
