# OfferU = Hark for Career：为什么我们喊停「再造 Agent Runtime」，用 Less is More 消融验证 7 大求职工作流、Specialties 与零向量库 Vault

> **日期**：2026-11-30 · **视角**：OfferU 产品负责人  
> **关联代码**：`packages/core/src/tools/index.ts`、`packages/core/src/career-vault.ts`、`packages/core/src/agent/rsi.ts`、`frontend/src/components/settings/SkillHubPanel.tsx`、`backend-ts/scripts/eval-v42-ablation.mjs`

做 AI 产品最危险的诱惑，不是「技术做不出来」，而是**不知不觉把一个垂直业务产品，写成了半成品的通用 Agent 框架**。

上一轮我们把核心工作流暴露给内置 Agent 并补上混合上下文压缩后，很自然地冒出了一连串「听起来很酷」的架构冲动：要不要再写一套通用 Stop Hook 完成度验证器？要不要给 Career Vault 上本地向量数据库？要不要单独造一个独立 Skill Runtime 和多 Agent 编排调度层？

这一次，我们主动踩了刹车，把 OfferU 的产品边界钉死在一句话上：

> **OfferU = Hark for Career = Hark 的体验 × Obsidian 的知识资产 × 专业求职方法论。**  
> **现有的 Pi-style Runtime 只是让这三者运转起来的轻量底座；我们不做新的 Coding Agent，也不建设通用 Agent Harness。**

这篇文章记录我们在 V4.2 推向 `main` 时的核心取舍：**为什么我们刻意把 90% 的注意力拉回求职业务本身，拒绝了哪 5 个看似高大上的底层建设，以及真实消融实验给出的数据证据。**

---

## 一、为什么把 7 大求职闭环全部做成薄复合工具——且绝不建平行工作流？

一个普通校招生打开 OfferU，并不关心底层有多少个原子工具，也不应该靠安装外置 Coding Agent 才能跑通主流程。他们只需要用自然语言对内置 Agent 说：

- 「帮我从公开官网找几个匹配我目标的新机会，再初筛今天最该投哪两个」
- 「先给米哈游这个岗做同级/+1/+2 对标，再按原汤化原食改一版简历」
- 「明天要一面字节了，结合我以前的复盘帮我准备重点」
- 「刚面完一面，帮你记了复盘文档 #18，帮我拆一下到底是表达问题还是能力差距」

我们在 V4.2 仅用极薄的注册层，就让内置 Agent、网页按钮、CLI 和外置 Agent **100% 复用 `packages/core` 里已经过实战打磨的 7 大核心求职实现**，零平行代码：

| 求职主线 | 内置 Agent 复合工具 | 复用的既有核心实现 | 权限边界 |
| --- | --- | --- | --- |
| 1. 邮箱同步与状态更新 | `sync_inbox_emails` | `ingestJobEmails` / `syncConnectedMailbox` | 写库可撤销，歧义拦截，绝不自动发信 |
| 2. 公开机会发现 + 初筛 + 评估 | `discover_opportunities` + `triage_jobs` + `evaluate_jobs` | `discoverPublicOpportunities` / `runZeroTokenJobTriage` / `evaluateJobs` | 前两者纯只读；跳过风控平台；不确定岗永不静默淘汰 |
| 3. 岗位情报对标 | `run_role_intelligence` | `runRoleIntelligence` | 严格校验 `peer + plus1 + plus2 === valid_full_jd_count` |
| 4. 原汤化原食简历定制 | `tailor_resume_grounded` | `runGroundedResumeWorkflow` + `materializeGroundedResumeDoc` | 强制前置岗位情报 + Fact Veto + 直写官方简历 |
| 5. 经历挖掘与面试准备 | `prepare_interview` | `buildInterviewPrepPlan` | 纯只读，零重复调研，自动复用既往复盘 |
| 6. 面试复盘与档案进化 | `debrief_interview` | `debriefInterviewAndEvolve` | 四维归因，新经历强制 `confirmed=false` 待本人确认 |
| 7. 长期职业目标与学习计划 | `career_goal` | `getActiveCareerGoal` / `upsertCareerGoal` / `updateGoalItemStatus` | `get` 只读，变更可撤销 |

**为什么仍然保留原子工具和声明式 Skills，而不是把所有思考过程写死在工作流里？**  
因为求职者的真实提问永远有长尾：比如「把我的三段实习按产品经理和数据分析两个方向各拆一版自我介绍」。复合工具只锁死**不能靠概率赌博的业务依赖与事实安全门控**，把推理、追问和组合自由留给模型。

更重要的是，这决定了 **内置 Personal Agent 与外部 Super Agent 的共生关系**：
- **内置 Personal Agent** 是普通用户的默认入口——主动、有记忆、懂求职，**不需要安装 Codex / Claude Code** 就能独立走完整个求职闭环；
- **外部 Super Agent** 是高级用户的能力扩展——直接通过同一套 `offeru tool` CLI 共享同一份 Tools、Skills、Profile、Memory、Jobs 与 Career Vault，把复杂调研和外部自动化结果写回 OfferU。低门槛 TO C 与高上限极客扩展，靠同一套 `packages/core` 一次打通。

---

## 二、为什么 Obsidian Career Vault 坚持「普通搜索 + 按需读文件」，拒绝现在上向量数据库？

很多人一提「个人知识库」，条件反射就是接入 Embedding 模型 + 向量数据库。但从产品和工程成本看，引入向量库立刻带来三笔隐性负债：模型下载/API 成本、索引与 5 类记录主库的同步漂移、以及难以解释的黑盒召回失败。

我们的原则很明确：**先用普通搜索和按需读文件，只有真实 Eval 证明召回不够时才加复杂机制。**

于是我们只给现有无损 `exportCareerVault` 加了 ~130 行纯 TypeScript 的 `queryCareerVault`（暴露为只读工具 `career_vault(action="list"|"search"|"read")`）：支持多词加权关键词搜索、返回 Obsidian 双链 `[[Memory/...]]` / `[[Jobs/.../job]]`，并在读取单文件时顺带返回同一岗位关联的所有文档与日程 `linked_files`。

然后我们用 `backend-ts/scripts/eval-v42-ablation.mjs` 跑了真实消融基准（80 条混合记忆 + 岗位 + 面试复盘 + 长期目标，10 条覆盖中英文技术词与具体指标的真实查询）：

| 机制 / 消融对照 | 实测指标 | 耗时 | 结论 |
| --- | --- | ---: | --- |
| **复合工具 vs 原子链**（初筛 / 面试准备 / 邮件归档） | 工具调用 **4–6 步 → 1 步**，**0** 额外 LLM Token，100% 守住歧义与不确定门控 | `0.77–15.55 ms` | 显著降低步数、延迟与漂移风险，**保留** |
| **Obsidian Vault 普通关键词搜索**（80 条混合知识库） | Top-5 召回率 **`10 / 10 (100%)`**，自动附带 `[[wikilink]]` 与关联文件 | **`2.17 ms`** | 现阶段 **不需要向量数据库**（`vector_db_needed: false`） |
| **分层记忆 Top-K 相关重排**（10 条 vs 80 条） | 10 条时与倒序持平（10/10，0 额外 Token）；80 条时 Recall@30 从 **`0/10 → 10/10`** | **`0.49 ms`** | 仅 ~25 行零依赖代码，重度用户收益极大，**保留** |
| **混合纯文本滚动折叠**（4 条短聊 vs 37 条长聊） | 短聊 0 触发（0 开销）；37 条 16K 窗口 Token **`15,554 → 5,244 (-66.3%)`**，完整保留决策与 `#id` | **`1.60 ms`** | 零额外模型成本且保底线，**保留** |

**这组消融实验最值钱的结论不是「加了多少技术」，而是用数据证明了「向量数据库现在不需要加」。** 在 10/10 召回、2.17ms 延迟的前提下，提前造向量检索只会徒增维护债。同样地，长对话混合折叠也严格遵守**仅在逼近模型窗口上限时才触发**（绝不每隔十轮强行压缩）——因为**用户的原始文件和已确认事实才是真正资产，模型生成的摘要只是辅助索引**。

---

## 三、为什么做 Hark Specialties，却刻意不另造一个 Skill Runtime？

Hark 的 Specialties 让用户能用自然语言把个人习惯沉淀成可复用专长。放到求职场景里，这恰恰是最有护城河的差异化——因为每个校招生的投递方向、表达风格和踩过的坑都不一样。

但我们没有另起炉灶造一套复杂的插件沙箱或独立 Skill Runtime，而是**完全复用现有的 `doc(kind="skill")` + `rsi.ts` + 开放 `SKILL.md` 格式**：

1. **自然语言即建即改**：用户既可以在设置页「我的求职专长」一句话生成草案，也可以在 `/chat` 里让内置 Agent 调 `career_specialty(action="draft")` 帮自己起草或迭代；
2. **版本快照与安全门控**：每次修改都会把旧正文存进 `previous_body` 并递增版本号，且**任何新建或修改的专长一律强制落为 `draft`**（Agent 越权启用直接 403，未过评测直接 409）；
3. **验证 → 确认 → 回滚 → 便携导出**：必须过 A/B 评测并由用户本人点「启用」才注入提示词，不满意一键回滚至上一版本，并随时可导出标准 `SKILL.md` 给外部 Agent 复用。

简单、可读、可移植、零额外运行时负担。

---

## 四、我们刻意拒绝了哪 5 件事？（Less is More 清单）

站在产品负责人视角，以下 5 件事我们明确**现在不做**，把研发重心牢牢锁定在「求职 Skills/Workflow 与质量 Eval（45%）+ Hark 式产品体验（25%）+ 真实连接器自动化（20%）」：

1. **不重写 Pi-style Runtime**：现有循环、检查点恢复（`reconcile.ts`）、流式守卫和只读沙箱已经足够稳，继续精雕底座对求职者转化率边际收益极低；
2. **不建通用多 Agent 编排框架**：单岗位研究和 4 路只读 `delegate_research` 已经覆盖真实求职场景；
3. **不建分布式后台调度**：坚持本地优先 + 零服务端存储，伴侣 SQLite 账本 + 插件 MV3 `chrome.alarms` 足以覆盖合规提醒与扫描；
4. **不上向量数据库**：实测普通关键词搜索在 80 条知识库达到 10/10 Top-5 召回与 2.17ms 延迟；直到真实用户知识库增长到普通搜索 Eval 掉召回时再引入；
5. **不拍脑袋硬加通用 Stop Hook**：在没有复现真实自由对话半途偷懒的失败样本前，不凭空往主循环里塞额外拦截与重试逻辑。

---

## 五、下一步：回到真实求职者的手感与数据

底座收口完毕后，接下来的精力全部回到三个最贴近用户结果的地方：
1. 在真实登录态的 Gmail / QQ / 163 收件箱上逐一核验两阶段扫描与选择器稳定性；
2. 扩充 30 案跨模型简历与面试盲评（并引入人工招聘官盲评），把每一次失败归因直接回灌到求职 Skills 与 Specialties；
3. 在真实求职 Dogfood 中持续打磨「今天页 → 对话 → 专长 → 简历 → 复盘」的端到端顺滑度——少造概念，多拿 Offer。
