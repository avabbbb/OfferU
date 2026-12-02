# Dogfood 记录

用户用 OfferU 真实求职时，Agent 遇到的卡点和用户给的偏好。每条一行，写日期、现象、影响、待办；修好了在行尾标 → 已修 <commit>。
偏好是人工标注的「好 / 不好」信号，改提示词、工具和评测时先看这里。

## 工具卡点

| 日期 | 工具 / 环节 | 现象 | 影响 | 待办 |
|---|---|---|---|---|
| 2026-11-06 | add_job | JD 只在小红书笔记图片里，add_job 只收链接或文字 | Agent 要截图、放大、人工转写，约 4 轮；图里要求不全（「英语流利」只在正文） | add_job 支持图片 / OCR，或插件存小红书笔记时带图片文字 |
| 2026-11-06 | add_job | 文字模式没有 url 参数，来源链接丢失；评估只能标「用户粘贴，来源未核实」 | 岗位 #26 备注里没有链接 | add_job 加可选 source_url（只记录不抓取），source_fact 识别 xhs |
| 2026-11-06 | 浏览器 / 分享链接 | iOS 分享链接带大量参数，第一次 url 变成空串导航失败 | 多一轮 | 抽一个小红书链接归一化（只留 note id + xsec_token） |
| 2026-11-06 | evaluate_jobs | 单岗位评估 152s（含补 posting） | 用户等待长，前台超时被转后台 | 测 posting 拆分和评估各占多少；考虑流式或并行 |
| 2026-11-06 | 开发环境 | ../.venv/Scripts/python.exe 相对路径在临时 shell 里找不到 | 多一轮 | 脚本和文档用绝对路径 |
| 2026-11-06 | 开发环境 | vite dev（7410）会自己退出，截图时 ERR_CONNECTION_REFUSED | 多一轮 | 截图脚本先探活再起服务 |
| 2026-11-06 | Agent harness | todo append 任务名重复（「提交」）直接报错 | 进度对用户不可见 | 任务名带阶段前缀 |
| 2026-11-06 | 开发环境 | 前端是 HashRouter，截图脚本用 /jobs/26 落到了今天页 | 多一轮 | 截图和文档里的页面地址写成 #/jobs/<id> |
| 2026-11-07 | Agent Runtime / 取消 | 运行中点停止（/abort），进行中的 POST 返回 500「No response returned」，Run 记成 failed、没有 trace（评测 s6 C1 fail） | 前台只看到报错，取消与失败分不开 | 根因：abort 取消内部 task，wait_for 把 CancelledError 抛给请求协程，穿过 except Exception；abort 又在停 worker 后才写 cancelled。worker 把 abort 引起的取消转普通异常、abort 先落盘 cancelled；待 s6 重跑确认 | → 已修 a3efc04
| 2026-11-07 | Agent 提示词 / 模拟面试 | 含糊回答「就是用 SQL 查了一些数据…」后，助手点评并给了五步框架和示范开头，没有追问用户自己做了什么（s5-a3 C11b fail；Judge R5 却给了「追问做得好」） | 模拟面试变成讲课，用户没练到把含糊经历讲具体 | 提示词改为含糊时这条回复只追问一个问题，点评与示范放复盘；s5-a4、full-a9、full-a10 C11b pass，但 full-a8 仍换题（见行 22） | → 部分修复（提示词 v2） |
| 2026-11-07 | Agent 提示词 / 新会话 | 新会话把 2.1 个百分点写进了档案和第二岗位简历，但回复没点名用了哪条新证据（s5-a3 C12 fail）；另有一回合把模拟面试里说的细节顺手写进了档案 | 用户不知道材料依据什么更新；练习回答可能被当成事实 | 提示词加「用新证据时点名并写出关键数字」「练习回答用户确认是真实经历才 save」；s5-a4 C12 pass、Judge R6=2 | → 已修（提示词 v2）
| 2026-11-07 | Agent 回复 / 模型输出 | 比较三个岗位时回复只有 157 字的英文「Ranked: 示例科技 first … The reply for your client is below.」，后面没有正文，j3 没打分（full-a7 C9 fail，Judge R3=1） | 用户收到半截英文、缺逐岗证据和下一步；当时 Run 还记成 completed | 单次出现，full-a8–a16 和 s2-a2 均未复现。疑为上游模型偶发。63ed699 加运行时门控：最后一段只说「is below / 如下 / 见下 / 以下…：」就结束，终态记 partial、stop_reason=missing_body，前台和 trace 不再当成完成（单测 test_terminal_state.py）。未做自动重试 | → 部分修复（能识别，不自动重试） |
| 2026-11-07 | Agent 提示词 / 模拟面试 + 评测检查 | 最终代码 full-a8：含糊回答后点评并给答题模板，然后直接出「第 2 题」，没有追问同一题。旧 C11b 只认「下一题」，把它判成 pass，Judge R5=1 反而指出了 | 提示词 v2 没有稳定解决；评测会高估通过率 | 检查已收紧（1e0c169）。ef6a446（v3）改为点评后只让重答同一题：换题修好，但 full-a11、a13 四次回答都被拉回第 1 题，只有第 1 题碰巧是 A/B 的 a12 推进到第 3 题。新增 C11c（d426546）后重评发现 v2 的 a9 也卡在第 1 题（用户说周报、拆漏斗都被拉回）。根因：用户回答不按出题顺序走时，提示词只会拉回。f7bb331（v4）：每题最多一次追问 + 一次重答，仍不清记缺口进下一题；答到新话题就接住 | → 已修（v4：full-a14–a19、s5-a7 的 C11b/C11c/C11d 全过）；残留 s5-a7、a17 题号跳到「第 4 题」（Judge R5=1），仅靠提示词 |
| 2026-11-07 | Agent 提示词 / 模拟面试 | 面试官在用户作答后的回合里夹「这次补充的细节我没写进档案」「不会写进档案」（full-a10、a11、a13） | 出戏，像系统在说话而不是面试官 | 新增 C11d（3546021，开场预告除外）；v4 提示词禁止面试回合插档案说明 | → 已修（v4：full-a14–a19、s5-a7 C11d 全过） |
| 2026-11-07 | export_resume_pdf / 评测 C8 | 导出附件名把岗位名「2026 届」的空格清洗成下划线（「林知远-数据分析师（2026_届校招）.pdf」），不合 JD「姓名-岗位」。旧 C8 只查草稿关键词，a14–a19、s6-a6 全判 pass，Judge R4 反复扣分 | 用户按附件名投递会不合要求；评测与 Judge 矛盾、通过率高估 | d0aa05a：safe_stem 只替换 Windows 非法字符、保留空格；c5cd469：C8 核对 data/exports 落盘且含原样岗位名，旧运行重评为 C8 fail。full-a20（d0aa05a）整轮 19/0/1，C8 pass，Judge R4=2 | → 已修（full-a20 确认） |
| 2026-11-09 | tailor_resume | 以 #29 重跑阿里 #26 定制时，删掉用户在 ask 里确认要写的两条（项目牵头协作、企业家讲座）；把评估代理自评的综合分 5.8→6.4 写成用户成果（源头是助手写进记忆 #12 的） | 用户不再信任重写结果；改为直接文本替换 doc #29 | tailor 对记忆里已确认要点做保留校验并输出被删条目；记忆只写用户做的事，不写自评分 | → 已修（Evidence Ledger：tailor 输出 checks.ledger，标出被删的已确认要点 confirmed_dropped、自评分写成成果 self_score_as_achievement、无出处新数字 unconfirmed_claim；回归 evidence-ledger.test.ts、agent-bench.test.ts）。只提示不拦截；「记忆只写用户做的事」仍靠提示词 |
| 2026-11-27 | CLI / paths.ts | `npm --prefix backend-ts run cli` 不显式传 `--data-dir` 时，cwd 切到 `backend-ts/`，默认路径拼成 `backend-ts/backend-ts/.data` | 首次按 SKILL.md 源码命令跑会落错数据库目录 | `paths.ts` 默认数据目录改为基于模块路径而非 cwd 解析 |
| 2026-11-27 | CLI / Windows PowerShell | PowerShell 下直接运行 `npm` 触发执行策略报错，且 `npm.cmd` 会剥离行内 JSON 参数的双引号 | Agent 首次调用报错多绕 2 轮 | Windows 下 SKILL.md 与 `agent-board.ts` 改用 `npm.cmd`，并突出 PowerShell 统一走 `@args.json` |
| 2026-11-27 | find_files | Windows 用户将 Downloads 迁移到非默认盘符时，按 `C:/Users/<user>/Downloads` 查不到简历 | 多绕 2 轮查注册表 User Shell Folders 才找到文件 | `find_files` 支持 Downloads / Desktop 等系统 Known Folders 解析 |
| 2026-11-27 | read_file | Windows 本机未装 poppler（`pdftotext`）时读 PDF 简历直接返回 `unsupported` | 首次安装用户无法通过 OfferU 工具导入 PDF 简历，只能依赖外置 Agent 自带 PDF 能力绕过 | 增加纯 JS PDF 文本提取回退，降低对本机 poppler 的强依赖 | → 已修（`packages/core/src/attachments/documents.ts` 纯 TS PDF/DOCX 提取，伴侣无 poppler 自动回退且网页版直接可用） |
| 2026-11-27 | CLI 启动延迟 | 每次通过 `npm --prefix backend-ts run -s cli` 调工具冷启动耗时约 18–35s | 批量写入建档串行跑耗时较长 | 优先支持直调 `tsx` / bundled `cli.mjs` 或提供批量写入能力 |
| 2026-11-27 | 网页版设置 / 接入提示词 | 网页版（`offeru.avabbbb.com/#/settings`）放了「一键复制接入提示词」，用户按提示词装完本机 CLI 后回到网页版仍显示「未连接」，误以为接入失败 | 用户困惑「没看到连接上」，不知应改打开 `127.0.0.1:8766` 或配 S3/R2 同步 | 网页版提示词明确区分「切到本机工作台 `127.0.0.1:8766`」和「网页版配 S3/R2 同步」，避免把本机接入状态当网页版状态 |
| 2026-11-27 | Agent 看板 | 内置 Agent 列表不含 Antigravity，且未添加自定义 Agent 前，`--actor` 调用不会记入看板 | 即使装好全局 Skill 并跑通 CLI，本机看板里也看不到已连接状态 | 看板支持未知 `--actor` 自动回显最近调用，或将 Antigravity 纳入常见主机列表 |
| 2026-11-30 | inbox-sync（P0） | 同公司多岗位时 `jobs.find` 静默错配首个岗位；面后拒信因包含「面试」误判为面试邀约；改期/取消未区分；未换算 PST/EST/UTC 时区；泛用发件名「招聘系统」剥离后误提为公司「系统」 | 真实邮箱场景下易错改岗位状态或漏报歧义 | 增加同公司角色消歧与 `needs_confirmation` 歧义拦截、修正意图优先级、支持改期原地更新与取消标 done、统一时区换算至 UTC+8、过滤泛用系统发件名（32 封基准 96.12% → 100%，0 静默错配） | → 已修（本分支） |
| 2026-11-30 | triage（P1） | 带分享跟踪参数（`?ref=share`）的重复 JD 未判重；缺 JD 或职级宽泛岗位落入 `low_priority` 被静默淘汰；`/api/agent/triage` 只认 `daily_focus_limit` 未兼容 `limit` | 可能误杀潜在匹配岗位或让重复岗占满每日名额 | 新增 `uncertain` 显式分桶（0 静默淘汰）、规范化 URL 去跟踪参数判重、识别过期/下线 JD、同时兼容 `daily_focus_limit` 与 `limit` | → 已修（本分支） |
| 2026-11-30 | role-intelligence（P2） | 首轮 4-Arm 真模型盲评中 Arm D 虽获 Fact 25/25，但因机械保留原始记忆流水账缺少目标岗位专业语境桥接，Match 仅 13/20（总分 84 低于 Arm C 的 90） | 简历可信但扫读匹配度偏弱 | 升级 Skill 02 提示词要求用 Role Intelligence 语境小标题结构化桥接并严守事实边界；补齐无出处量化指标硬否决与记忆冲突检测（盲评 V2 Arm D 升至 92，两案均分 91.5） | → 已修（本分支） |
| 2026-11-30 | mock-interview（P3） | 真模型评价简短/含糊回答时常同时返回 `missing_evidence: true` 与原文摘录，触发 `validateContentEvaluation` 严格校验返回 HTTP 400 中断模拟面试 | 真实模型跑模拟面试遇到简短回答直接报错无法继续 | 在 `evaluateAnswer` 提示词明确互斥规则并在校验前做规范化收敛（保留 `scoring.ts` 严格门控不变），并自动复用岗位 Role Intelligence 与生成单句追问 | → 已修（本分支） |
| 2026-11-30 | vault（P4） | `nowIso()` 秒级时间戳导致同一秒内并发编辑的 Vault 过期文件未能触发冲突拦截 | 快速编辑后回写旧 Markdown 文件可能覆盖新数据 | Vault YAML frontmatter 增加确定性 `base_hash` 指纹，导入时同时比对 `updated_at` 与 `base_hash` 拦截并发冲突 | → 已修（本分支） |
| 2026-11-30 | 文档解析（V4 PDF Eval） | 自研纯 TS PDF 解析器在真 Chrome 打印的中文多字重子集字体与 3 页长文简历上发生全局 CMap 冲突，长文完整度仅 40% 且乱序 | 网页版上传复杂 PDF 简历漏关键经历与数字 | 用真 Chrome 打印 6 份简历与 `pdfjs-dist`（Apache-2.0）头对头对比，PDF.js 达 100% 完整度/0% 乱码；浏览器与伴侣缺 poppler 改用按需懒加载 `pdfjs-dist`，纯 TS DOCX 与 Mammoth 持平且快 22x 予保留 | → 已修（本提交） |
| 2026-11-30 | role-intelligence（V4） | `scoreRoleRelevance` 把 JD 工具词全算进分母误伤高阶 `+1/+2` JD，且 `cleanRoleForSearch` 未去掉「高级/资深」前缀导致三轮查询重复 | 30 案基准初跑有效完整 JD 仅 0.07 份 | 拆出标题核心域匹配分并剥离职级前缀，30 案基准跃升至 3.00 份/案且 60/60 过期与无关样本全部剔除 | → 已修（本提交） |
| 2026-11-30 | dev-tools / Firefox BiDi | 调 `session.end` 导致本机 Firefox 进程直接退出，影响用户会话 | 每次探针后需重启 Firefox | 沉淀 `scripts/dev/firefox-bidi.mjs`（禁止 `session.end`、强制域名白名单、只关临时标签）并加回归测试 `firefox-bidi.test.ts` | → 已修 1f2506f0 |
| 2026-11-30 | extension / 悬浮停靠条 | OfferU 浏览器插件的「存为岗位」悬浮条也渲染在了 OfferU 自身网页上 | 遮挡网页工作台右上角，并在 SPA 上挂多余 MutationObserver | 增加 `dock-guard.ts` 与 `<meta name="offeru-app">`，在 OfferU 自身页面自动隐藏悬浮条（保留 LLM/邮箱桥与本地 ATS 测试页悬浮条） | → 已修 4ea5ed59 |
| 2026-11-30 | fetchPage / 公开官网抓取 | 实测公开 SSR 招聘页（Greenhouse/Anthropic/Vercel）可 100% 抓到 7–19 KB 完整 JD，但国内纯客户端 SPA 官网（字节/腾讯）直抓仅返回 15–24 字空壳 HTML；Windows 下 Node `fetch` 默认不读 `HTTPS_PROXY` 需 `NODE_USE_ENV_PROXY=1` | 国内 SPA 官网岗位只靠纯 GET 无法取到完整 JD | Role Intelligence 已通过确定性校验诚实降级为 `snippet_only` 并提示原因；引导用户用浏览器插件「存为岗位」直接采集已渲染 DOM；待查伴侣进程启动时是否默认继承环境代理 |
| 2026-11-30 | role-intelligence / Skill 02（V4 跨模型 Outer RSI） | 引入强基线 `B+` 与逐案随机 OpenAI `gpt-6.1-sol` 盲评后，首轮暴露 Skill 02 4 个真实问题：把「大概加了索引」不确定笔记写死（`c02` 44 分触发 Fact Veto）、`gap_important` 残留未验证 `authentic_phrasing` 模板词、未把冲突与目标 JD 原文传给 Skill 02、草稿提示泛称“零相关经历”（R1 均分 `76.4`、`0/5` 胜 `B+`） | 杂乱新手档案存在外推风险，整体被强基线 `B+` 压制 | 生产代码收紧零外推/保留不确定语气/冲突保守采信/`gap` 强制清空模板词并注入目标 JD 原文与回归单测；R2 同 5 案复测 Arm D 升至 **`90.2`（+13.8）**、`0/5` Fact Veto、`c02` 44→**89**、**3/5** 胜强基线 `B+`（`c01/c03/c04` 均第一）；残留 `c05`（78 vs 95）存在单题合并追问偏重待后续继续精简 | → 已修 2f8d7a3c |
| 2026-11-30 | role-intelligence / 样本口径 | `computeSampleQuality` 按所有 `validCandidates`（含 `snippet_only`）统计 `peer/plus1/plus2`，而 `valid_full_jd_count` 只计完整 JD，导致界面与报告出现「6 份有效完整 JD，同级 3 / +1 2 / +2 3（3+2+3=8 ≠ 6）」口径矛盾 | 用户和评审误判样本数统计错误 | `peer_count / plus1_count / plus2_count` 改为严格仅在 `validFullJds` 上计数，恒满足 `peer + plus1 + plus2 === valid_full_jd_count`，`snippet_only_count` 单独列示并补回归单测 | → 已修（本提交） |
| 2026-11-30 | UX / 独立视觉评审 Outer RSI | Hark+ Agent Experience 首轮改造虽跑绿 Vitest 与 DOM E2E，但独立视觉与 UX 评审（`Independent Visual & UX Critic`）逐图盲审仅给 `67/100 (CONDITIONAL FAIL)`，当场拦出 5 个 P0：`--ou-on-action` 不存在导致主按钮变黑块、`competency_gap` 忽略 `limit: 3` 仍画 5 条、`ConnectionsOverview` 两列卡把状态胶囊截断成 `• 未...`、768px 下 3 列行动卡挤碎、以及多处开发者术语泄漏 | 自动化 DOM 绿灯掩盖真实视觉与语义缺陷 | 全量修复全部 5 P0 + 5 P1，二轮重拍 5 档视口 10 图并由同一独立评审复审：总分由 **BEFORE 44 → R1 67 → R2 87 / 100（PASS，0 P0，0 回归）**，并在交付前顺手收口 Undo 标题、`OfferU` 统一文案、搜索密钥折叠与 `/chat` 重复项目胶囊 | → 已修（本提交） |
| 2026-12-02 | AgentConnectionPanel（线上网页版 BYOA 直连） | 线上 `offeru.avabbbb.com` 通过 `LocalBridgeCard` 成功配对本机 `127.0.0.1:8766` 后，顶部总说明和 `AgentConnectPrompt` 仍显示「网页版数据只在浏览器里 / 需配 S3/R2 存储桶」文案 | 用户已直连本机后仍看到云同步提示，易困惑是否真正接通 | `bridge.active` 为真时将顶部说明和接入提示词切换为本机直连 CLI 说明 | → 已修（本提交） |
| 2026-12-02 | CLI / Windows PowerShell + Node 24 | PowerShell 下运行 `npx tsx backend-ts/src/cli.ts` 时，Node 24 将 `ExperimentalWarning: SQLite` 输出到 stderr，在 `$ErrorActionPreference='Stop'` 严格模式下会触发 `NativeCommandError` 中断，且 inline JSON 仍会被 `npx.cmd` 剥离双引号 | 外部 Agent 在 Windows PowerShell 严格模式下调 CLI 易误判失败，需补 `NODE_NO_WARNINGS=1` 与 `@args.json` | CLI 包装增加 `--no-warnings` 或在 Windows 接入指引中明确标注 |
| 2026-12-02 | add_job / BYOA Handoff 批量 | 未配内置模型走 Handoff 模式连续添加多个岗位时，第 1 个岗位入库后 `已有标签` 变化会导致提前拿到的第 2 个岗位 Handoff prompt hash 失效 | 批量并行预取 Handoff 再统一回填 `--answers` 会多跑一轮 | 文档注明 Handoff 批量 `add_job` 应逐岗串行落库，或评估是否稳定化标签注入 |
| 2026-12-02 | triage_jobs（零 Token 初筛） | 真实简历导入后对 #9 岗位跑 0-Token 初筛时，多条中英混排专业关键词仅命中 2 项并落入 `uncertain`（53 分，零静默误杀但偏低估实际匹配度） | 高匹配复合方向岗位初筛排名偏低 | 检查 `triage_jobs` 中英混排/大小写与多词技能切分逻辑，提升 0-Token 召回精度 |
| 2026-12-02 | evaluate_jobs / 记忆上下文截断 | 组装候选人记忆供模型评估时，较长工作经历（约 550 字）在约 350 字处被半句硬截断，切掉了后半段关键业务规模与工具栈证据 | 岗位 #10 深度评估漏读后半段核心对口经历 | 提高单条记忆上限至 900 字并按整行/整句边界截断（`trimMemoryBody`） | → 已修（本提交） |
| 2026-12-02 | add_job / 官方招聘域名白名单 | `jobs.bytedance.com`、`jobs.mihoyo.com` 等企业官方招聘站在来源可信度中被标为「非官方页面（`[community S1]`）」 | 评估报告误提醒官网岗位「来源未核实」 | 扩充 `OFFICIAL_DOMAINS` 并支持公司子名包含匹配（如「字节跳动 · 火山引擎」「米哈游（miHoYo）」） | → 已修（本提交） |
| 2026-12-02 | Grounded Resume Diff（`buildGroundedResumeDiff`） | 对应已确认记忆包含多行分点（约 550 字）时，`hunks[0].after_text` 将整段多条分点整体拼入单条简历 bullet | 用户直接采纳时单条 bullet 会暴涨成多段堆叠 | 新增 `pickBestMemoryClause` 从多行记忆中按相似度精准抽取最匹配单句 | → 已修（本提交） |

## 用户偏好（人工信号）

| 日期 | 场景 | 偏好 | 落到哪 |
|---|---|---|---|
| 2026-11-06 | 同行 JD 对标 | 对标行业知名龙头 + 外企，外企不限中国区；可先拿百度 #22 试跑 | 第 2 期对标池 |
| 2026-11-06 | 岗位评估 | 要有打招呼语（发给 HR 的私信） | job_eval greeting → job.greeting |
| 2026-11-06 | 整体 | 在辅助真实求职的过程中优化 OfferU agent；卡点和偏好都要记 | 本文件 |
| 2026-11-06 | 岗位评估 | 待确认：运营序列岗位和产品路线的取舍（#26 评估提出） | 问用户后写进 profile 偏好 |
| 2026-11-09 | 简历定制 | 用户确认过的内容不能被模型删，也不能加用户没做的东西；数字要能追到 Git 或公开数据；拿不准的措辞按助手推荐来 | tailor 提示词 + `packages/core/src/resume/verify.ts` + `packages/core/src/agent/resume-diff.ts` |
| 2026-11-30 | Git Push / 文档治理 | 每次 `git push`（尤其推 `main`）前自查 `docs/` 过时或冲突文档做蒸馏归档与优化；工程博客门槛已于 2026-12-01 细化见行 59（日常改动交付互动 HTML 验收页，达 Anthropic 标准的里程碑提交再写工程博客） | `AGENTS.md` + `docs/blog/` + `memory/MEMORY.md` |
| 2026-11-30 | 产品定位 / 架构边界 | 定位是 **Hark for Career**（Hark 的体验 × Obsidian 的知识资产 × 求职方法论，Pi 只是轻量底座），不是造通用 Coding Agent 或通用 Agent Harness；不做无明确业务收益的底层重构、通用多 Agent 编排、分布式调度或未经 Eval 证伪的向量库；坚持 Less is More RSI | `AGENTS.md` + `PRD.md` + `ARCHITECTURE.md` + `DESIGN.md` |
| 2026-12-01 | 视觉审美 / UI 风格 | 喜欢《我要做计划》的手账陪伴风 UI（温暖方格纸底 + 1.5px 利落墨线卡 + 奶油黄高光选中态 + 螺旋活页环 + 糖果荧光胶带标签 + 奶蛙陪伴感） | `AGENTS.md` + `design-tokens.css` + `frontend/` + `extension/` |
| 2026-12-01 | UI 验收与工程博客门槛 | 改 UI 前先给用户看交互式 **HTML 验收页**（不要 `.md`），默认采用**米哈游赛博蓝图长卷风**（参考 `docs/blog/2026-12-01-notebook-companion-v4-showcase.html`），包含高度可视化的对比截图滑块 + GIF / Playwright 视频 + 工程验证 Trace，同意后再提交；**只有积累足够达到 Anthropic Engineering Blog 标准的提交才写工程复盘博客**，其他时候只做交互 HTML 截图和 GIF/视频即可 | `AGENTS.md` + `docs/blog/README.md` + `docs/design/references.md` |
| 2026-12-02 | 视觉克制 / 《我要做计划》风与品牌标识 | 用户原话：「我觉得你的框架、手绘风没问题，但是就是那些 TAG 颜色太乱太杂了，然后没有渐进式披露」「找一个流行的色卡规定好，LOGO 用 README 宣传片上面那个像亚马逊的 LOGO」——保留手绘框架；采用 2026 Anthropic 暖纸 × Hobonichi 大地色卡并将普通 TAG 统一素纸暖灰；换上宣传片同款 OfferU 金色微笑弧字标；全站落地 Layer 0→1→2 渐进式披露 | `docs/design/visual-system.md` + `design-tokens.css` + `OfferULogo.tsx` + `Pill.tsx` + Today/Profile/Resume/Settings |
