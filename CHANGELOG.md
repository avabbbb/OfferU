# OfferU 0.2.0 内测版 Demo

状态：内测 demo（GitHub pre-release `v0.2.0`），不是公开发布版本；未重新打包 installer，按 docs/DEVELOPMENT.md 从源码启动。

## 包含

- 一套共用工具层（HTTP / MCP / CLI）+ 撤销记录，今天和岗位页（#134）；
- Agent 面板：逐个 Agent 的接入清单、/skill 选择器、默认不预设模型服务（#154）；
- 设置页渐进式披露：6 行，点开弹窗；删除无效的搜索、邮箱推送、档案同步配置（#154）；
- 今天页投递进度看板（#155）；
- 版本号统一为 0.2.0（#156）。

## 未发布（main）

- 改简历 SOP 第二轮（12 张原图逐张对照，2026-12-15）：**投递记下用的哪版简历**——已有岗位第一次改成已投递时自动记 `applied_resume_id`（岗位定制版，没有就最新主简历；新建即已投递的邮件 / 导入不猜；可显式传，不是简历报错），Career Vault 存成 `applied_resume_uid`，导到新库仍指向同一份。**面试准备出简历深挖题**——`prepare_interview` 新增 `resume_questions` / `resume_doc_id`：从投递用的那份简历里挑带数字、写了主导 / 负责、用了英文术语的说法，各配一道追问（纯规则，最多 5 道，跳过教育、联系方式和流水账）。技能：`experience-mining` 加「档案就是母稿」（分类、按时间列全、大白话、【待补】、不筛不润色）和从聊天记录 / 周报 / PPT 找细节前先去掉保密信息，触发词补「母稿」「记不清」；`resume-tailoring` 加不同方向各一份、逐段改（做了什么 + 怎么做 + 结果，1–2 行）、JD 核心能力逐条找支撑、自查冒领 / 用错版本 / 错别字、投递后按简历版本复盘（每组少于 5 个不下结论）、触发词补「没回音」「投递结果」；`interview-practice` 先用 `resume_questions`。同步 save / prepare_interview 工具说明、recipes、外部 SKILL.md（4 份）、DESIGN、vault.md。测试：新增 `resume-sop-loop.test.ts`（7 条）和 9 条触发 / 正文用例。真模型小样本（deepseek-v4.1-flash，4 题 × 3 次，对比 d72ad8b，宽松正则）25/39 → 29/39，样本小只看方向。
- 内置 Agent 技能吸收《草履虫级改简历 SOP》（2026-12-14）：新增 `experience-mining`（经历挖掘：先读档案不重复问，一次只问当前经历最缺的一项，原话整理成事实给用户确认后存记忆，分清确认事实 / 待确认 / 团队成果 / 推断能力，没数字不编），技能清单变为 8 个；`resume-tailoring` 加内容取舍（最相关在前、每段 3–5 条、经历少尽量一页、删的内容档案里还在）、只改不满意的段落、投递前三问自查与 PDF 检查提醒；`interview-practice` 加简历深挖（关键说法出追问，按讲得清 / 讲不清 / 不懂原理 / 没做过 / 团队成果五种处理，改简历须用户点头）；`job-evaluation` 方向不明确时先给 1–3 个写明依据的初步方向，再只问一个问题。`agent-skills.test.ts` 新增 13 条触发与正文用例（旧代码 8 条失败）。真模型小样本（deepseek-v4.1-flash，5 题 × 3 次，无工具，宽松正则）改前 30/42、改后 35/42，样本小只看方向。投递记录绑定简历版本、招聘官浏览评测框架未做。
- 内置 Agent 技能补四条求职做法（2026-12-14）：`role-research` 加 HR 面离职原因（只用真实原因、不抱怨前公司）、反问「新增还是替补」、团队风险 2 个以上独立来源才下结论；`job-evaluation` 分硬门槛（JD 写明必须）和弹性要求（「优先」），差一点时可以投并准备 Gap 题，拿到书面 offer 并确认背调 / 体检前提醒先别提离职；`interview-practice` 约面时间能挪时建议热身在前，由用户定。触发词：修「找工作室」误触发，补年限 / 口头 offer / 离职原因 / 替补 / 先面哪家；`agent-skills.test.ts` 新增 11 条触发与正文用例（旧代码 6 条失败）。评分代码（年限封顶 10）未改。
- 内置 Agent 技能：`job-evaluation` 增加机会发现（triage_jobs → career_goal → discover_opportunities，候选由用户挑了才收藏）和 Offer 取舍（只做对比，接不接由用户定）；`interview-practice` 增加面试策略（考点配已确认证据，复盘缺口带进下一轮）。不新增技能，技能清单仍是 7 个。新增开发者用的 `.agents/skills/engineering-taste/`（简短入口，细节放 references/ 按需读，OfferU 与 Iris 共用）。
- 布局：多比例设备适配——viewport 加 `viewport-fit=cover`；手机底部导航与悬浮状态条避开 iPhone 底部横条（safe-area），横屏左右避开刘海；手机横屏 / 矮窗口（高 ≤ 30rem）压缩底部导航与侧栏留白；弹窗、列表、表格等高度 `vh` 改 / 补 `dvh`，地址栏伸缩时不再跳动。
- 邮箱能力 v2（PR #242 luyishui，经 #246 审查修复后合入）：两阶段识别（摘要预筛 → 按需读正文，分离引用链和 .ics），90 天回填 + UID 双向翻页，按 Message-ID / UID 去重，跨周期 / 多岗歧义进「待你确认」（归属 / 新建 / 忽略，可撤销），`mail(action=send)` 只出确认卡、仍须你点「确认发送」。审查修复：链接不被脱敏吃掉、模型编造的公司 / 岗位 / 时间 / 引用不过校验、恶意长邮件不再卡死、并发同步不重复建岗、确认幂等且不回退状态、撤销不留半截。时区：邮件里没写时区的时间按你的时区（档案 profile.timezone）原样记，写了时区（PST、UTC+8、北京时间…）才换算，不再默认 UTC+8；`mailLocalDate` 默认用户时区。`sync_inbox_emails` 的 message_id / account 去掉与 anyOf 冲突的 `type`（有守护测试）；伴侣端大邮箱不再因 `Math.max(...)` 爆栈；确认卡样式与岗位详情同级卡一致。
- 岗位页去掉「画廊」视图：切换器只剩 列表 / 表格 / 看板 / 甘特 / 日历。以前存过 gallery 的（本机 `offeru.jobs.mode.v1` / `offeru.jobs.views.v1`、导入档案带回的界面偏好、`#/jobs?view=gallery` 旧链接）打开岗位页回到默认的「列表」，不白屏（`resolveJobsMode`，有单测和页面测试）。删除 `JobsGallery.tsx`、`lib/jobGallery.ts` 及其测试和约 220 行画廊样式。
- 修复：Agent 输入框两侧的拖宽把手不再在鼠标进入输入框时就亮起（看着像两条深色竖条压在 + 号和发送键旁），只在指到把手、键盘聚焦或拖动时出现；把手热区不再伸进输入框。
- 岗位采集安全（PR #243 审查修复）：登录态站点的 Cookie 不再另存明文 `offeru-cookies.json`（旧文件启动即删），会话 Cookie 只按本站域名留在进程内存、退出登录即清；插件采集 Token 分三档：导入岗位和新建截止日直接放行；存档案 / 记忆 / 记录、删除、启动采集、开关登录窗口进「等你决定」由你确认（插件自己批不了，单次有效、5 分钟作废、记录被改过就拒绝）；改模型配置 / API Key、会调模型的工具、发邮件、整体导入覆盖一律 403；CDP 断连 / 关闭时所有挂起命令立即失败，单条命令 30 秒上限；采集被取消时立即关闭浏览器并释放该来源的锁；`boss` CLI 的 JS 入口在所有系统上都用 Node 启动（原测试在 Linux CI 必挂）。属性测试 + 4 处变异检查均能抓到回退。
- CI：RustSec 审计改用 rustsec 官方预编译 `cargo-audit` 0.22.2（sha256 固定），不再在缓存被挤掉时 `cargo install` 源码编译（约 140 秒 → 约 2 秒）；Pages 部署的触发路径补上 `backend-ts/src/**`（页面在浏览器里跑后端代码，之前改后端不会重新部署）。
- 清理：删除无人引用的 `frontend/src/components/workbench/AutonomyControlDialog.tsx`（299 行，knip 检出、全仓 grep 零引用）。
- 修复：GitHub Pages 展示站从 11-30 起每次部署都失败（页面内跑的 backend-ts 源码引用 `fast-png`/`jpeg-js`/`@offeru/sync`，而 Pages 只装 frontend 依赖）。frontend 补上这两个图片编解码依赖，Vite `dedupe` 让它们和 `@offeru/sync` 都从 frontend 解析；在没有 `backend-ts/node_modules` 的环境里 `VITE_SHOWCASE=true npm run build` 与 `build:web` 均已通过。没改 workflow。
- 测试：两类历史 bug 改成属性测试。`redaction.property.test.ts`：敏感字段里长得像机器 id 的凭据（da670fc 那类）必须被抹掉、嵌套任意深度也一样、`sk-`/`Bearer` 不出现在自由文本、脱敏幂等、真机器 id 在普通字段可读；回退 da670fc 后测试当场给出反例 `password: run_000000`。`fact-guard.property.test.ts`：同数不同单位不算出处、量词同义可互换、否定句和别的项目里的「主导」不算出处、证据越多旗子只减不增；两处变异（去掉单位、去掉否定判断）均被抓到。
- 修复：main 的 Build & Release 连续红灯。`react-router-dom` 升到 7.18.7（修 6 个 high 级 advisory，`npm audit --omit=dev` 归零）；Tauri `Cargo.lock` 中 `cookie` 0.18.2→0.18.3（RUSTSEC-2026-0594）、`url` 2.5.8→2.5.9（RUSTSEC-2026-0592）及其依赖 `form_urlencoded` 1.2.3，仅补丁版本；`test-budget` 在 push 的浅克隆里取不到 `HEAD~1` 会崩溃而不是检查，现在先补一层历史再比；README 与测试标题里「auto-submit / auto-send」措辞被产品声明审计误判，改为不含歧义的说法（审计规则未放松）。
- 工程：文本消融第一刀。8 份引用已删 Python 后端的 `statemachine-*` Skill 移出 Agent 加载路径（归档到 `docs/archive/2026-12/`），其中仍成立的不变式改成 fast-check 属性测试 `backend-ts/test/invariants.property.test.ts`；`architecture-boundaries` 新增 Worker 不绑存储、5 种 type、无 Python、Skill 不得引用已删代码四道门禁；AGENTS.md 删掉已由测试执行的重复规则，新增「修 bug 先写反例」。
- 文档：新增 `SOUL.md`（Agent 协作理念）；`AGENTS.md` 按 SOD 六节重写为导航入口，合并与报告细则移到 `docs/DEVELOPMENT.md`；新增 `docs/assets/INDEX.md` 素材索引。只改文档，不改代码。

## 历史：0.4.0 Release Candidate（已被 0.2.0 内测 demo 取代）

状态：`INTERNAL_RELEASE_CANDIDATE`，不是公开发布版本。

## 本候选版本包含

- local-first Profile、Job、Application、Today 和 Pipeline 工作流；
- Job 上下文中的 Role Intelligence、Resume Workspace、Application Packet 和 Interview Learning；
- Resume 手动编辑、AI Proposal diff、stale protection、版本和 PDF 导出；
- Python sidecar、Operation Registry、Replay/Fixture 验收路径、Doctor 和本地数据备份/恢复边界；
- Windows NSIS/MSI bundle。

## 当前已验证

- Windows 安装、卸载、重装和 sidecar health/integrity smoke；
- Replay/Fixture 核心浏览器路径和 Resume Conflict 路径；
- 失败可见、保存重试、SQLite integrity、结构化导出和本地恢复路径。

## 发布前仍需完成

- 合法代码签名证书和签名验证；
- previous-release upgrade/migration 与真正 clean-machine 人工验收；
- 完整隐私/保留期限/删除语义和历史本地数据决定；
- live Role Intelligence Provider 的真实 E2E；
- 2 小时或完整代表性 worker/browser soak、远程 CI tag 验证和最终产品所有者验收。

在上述 Gate 全部通过前，不要把本文件或当前 bundle 当成公开下载版本。
