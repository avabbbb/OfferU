---
name: offeru
description: OfferU 本机求职工作台：岗位、简历、档案、日程、网申和邮件草稿都存在用户电脑上。用户谈求职、实习、JD、简历、网申、笔试面试、offer 时用。
version: 2026-11-27
---

# OfferU

工作台、内置助手和命令行用的是同一张工具表。外置 Agent 只走命令行，不用注册 MCP。写入直接生效，用户可在「最近改动」撤销，不用先问。对外的事（网申、邮件、联系 HR）只写草稿，发出去永远要用户本人确认。

## 调用

全部走命令行，输出 JSON：

- `<offeru> context [--job <id>] [--query <text>]`：**开场首选（BYOA 一键上下文包）**，单次命令一次性返回求职阶段、待办、档案、长期目标、Top-K 相关记忆、目标岗位与个人专长，省去多次启动进程。
- `<offeru> batch '[{"tool":"overview"},{"tool":"triage_jobs"}]'`（或 `@batch.json` / `-`）：**单进程批量执行**（连续只读工具自动并发、写工具严格串行），共享内存 L1 缓存。
- `<offeru> tool`：工具清单，每个一行（`--json` 给机器读的版本）。开场先看一次，不用背。
- `<offeru> tool <名字> [<名字>…] --help`：完整说明和参数 schema。参数不确定时先查，只查要用的。
- `<offeru> recipe <id>`：常用流程（调研、证据对照、改简历、面试准备）该按什么顺序调哪些工具。
- `<offeru> tool overview`、`<offeru> tool get '{"type":"job","id":3}'`：调用。参数含中文或在 PowerShell 里，先写成 UTF-8 的 JSON 文件，再 `<offeru> tool save @args.json`（或 `-` 走标准输入）。
- 输出是 JSON，可以接 `jq` 或写文件；失败时打印 `{"error": …, "code": …}` 并以 1 退出。code 是固定的英文错误类型（参数不对、找不到、有冲突、只能用户本人做、这个环境做不了、缺配置、外部服务出错），按它决定改参数、先查 id、照实告诉用户还是稍后重试一次。命令不通看文末。
- 会调模型的工具（evaluate_jobs、tailor_resume、split_resume、apply_answer 等）用工作台「设置 → 模型」里存的模型。没配模型时不报错，而是返回 `{"handoff": {how, pending}}`：你就是模型。按每条 pending 的 messages 自己作答（json=true 只回严格 JSON），把 `{"<id>": "<回答>"}` 累积进 answers.json，同样的命令加 `--answers @answers.json` 再跑，直到返回正常结果（可能要两三轮）。不要自己找 key。

## 连接网页版数据

- **本机直连网页版（无需 S3 / R2）**：运行 `<offeru> start --web` 会在本机 127.0.0.1:8766 启动伴侣并打开 `https://offeru.avabbbb.com/#/pair/<配对码>`；配对后网页版与命令行直接共享同一份本机数据库，改动实时同步，本机 Agent 看板也会在网页版里生效。
- **通过 S3 / R2 同步连接网页版数据（纯浏览器 / 跨设备）**：用户用的是纯网页版（https://offeru.avabbbb.com，数据在用户浏览器里）时，本机命令行看不到那份数据；`<offeru> start` 起的是另一份空数据，不要拿它当数据源。桥是用户自己的 S3 / R2 存储桶上的端到端加密同步。用户只需要做登录 / 两步验证和输入口令，其余由你做：

1. 存储桶：没有就自己操作浏览器在 Cloudflare 建 R2 存储桶和只限这个桶的「Object Read & Write」令牌，并加 CORS（来源填网页版地址，方法 GET / PUT / HEAD / DELETE，暴露 ETag，请求头见仓库 docs/sync.md）。只在登录、验证码、两步验证时请用户动手。
2. 生成至少 20 位的随机同步口令，只告诉用户一次，请他记好（丢了数据就解不开）。`<offeru> sync configure --endpoint <Endpoint> --bucket <桶> --region auto --access-key-id <ID> --path-style`，Secret 和口令放环境变量 `OFFERU_SYNC_SECRET_ACCESS_KEY`、`OFFERU_SYNC_PASSPHRASE`（或标准输入传 JSON：`<offeru> sync configure -`），不要写进命令行参数或文件。用户已经在网页版设置里开了同步时，用同一个桶、前缀和口令。
3. `<offeru> sync pair`（网页版不在默认地址时加 `--web-origin <地址>`）：把输出的链接原样发给用户，30 分钟有效，过期重跑。用户打开链接、输入口令，网页版就连上并先同步一次。
4. 用户说连好后：`<offeru> sync now`，再 `<offeru> tool overview` 确认读到的是网页版的数据。
5. 之后开工前先 `<offeru> sync now`，每次改动数据之后再跑一次 `<offeru> sync now`，网页版打开或切回页面时就能看到。`<offeru> sync` 看状态（是否设置、待推送条数、上次结果）。

`<offeru>` 是装好的 `offeru` 命令；从源码运行时是 `npm --prefix <仓库>/backend-ts run --silent cli --`。

## 数据

profile 档案；memory 职业记忆（一条一件事；挂 job_id 为岗位项目记忆，不挂为跨岗位全局记忆，可用 promote_memory 提升为全局）；job 岗位；event 截止、笔试、面试；doc 文档（kind：resume、evaluation、research、apply_chat、email、review、note、goal、panel、skill、insight）。长期职业目标用 career_goal，动态业务面板用 dynamic_panel。

## 数据文件夹（导出全部数据）

用户要备份、换电脑，或你想用 rg / cat 成批读写时：

- `<offeru> data export <文件夹>`：全部数据写成一个文件夹的普通文件。记录是 Markdown + YAML frontmatter：一个岗位一个文件夹（`岗位/<公司>-<岗位>/岗位.md`，评估、定制简历等文档在同一文件夹），事项在 `事项/`，记忆在 `记忆/`，档案是 `档案.md`；上传的文件在 `附件/`；设置（不含密钥）、Agent 对话、备份在 `.offeru/`。根目录的 `OFFERU.md` / `AGENTS.md` 写着约定。文件夹要是空的或之前导出过的。加 `--zip` 另存一份 zip。
- 密钥和授权（模型 Key、邮箱授权码、同步密钥和口令）默认不导出。用户要带上时加 `--secrets`，口令放环境变量 `OFFERU_EXPORT_PASSPHRASE` 或标准输入第一行，绝不放命令行参数、绝不打印；它们只以加密形式进 `.offeru/secrets.enc`。口令由用户自己定、自己记，你不要替他保存。
- 改文件：frontmatter 的 `uid` 不能动（身份靠它，文件名随便改）；键是英文字段名；岗位正文是固定的 `## JD` 和 `## 备注`；挂岗位的事项和文档靠里面那行岗位 uid。新文件可以不写 uid。
- `<offeru> data import <文件夹或 zip> --dry-run --json` 先看会新建 / 更新什么，再去掉 `--dry-run` 写回。按 uid 走 save，有改动记录、可撤销；坏文件只跳过并列在 errors，同一 uid 的多个文件列在 conflicts、都不导入。记忆的 confirmed、岗位状态回退照样只有用户本人能改，你导入时会进 errors。导出带了密钥时，要同一个口令（同样走环境变量或 `--secrets` + 标准输入）才恢复密钥；口令不对整个导入不写任何东西。
- 现在数据仍以 OfferU 为准，文件夹是完整副本：单条改动照常用 `tool save`；文件夹里没有的记录不会被删除。格式规格见仓库 `docs/vault.md`。

## 主线：岗位收集到投递

1. 开场 overview。查经历和用户说过的话用 search；list 列表，get 看全文；save、delete 写删；改错用 changes + undo；记忆前后对不上用 reconcile_memory（只读，用户在档案页采纳）。
2. 旧简历：find_files → read_file → split_resume。
3. 用户贴链接、JD 或「公司 岗位」：add_job；贴的是文字又知道出处，把出处链接传 source_url（只记录不抓取）。抓不到（要登录、在图片里）就让用户贴正文或用插件存，不存空壳。add_job 会自动打标签（招聘类型、城市、方向、公司属性），用户要加或去标签就 save 改 tags。
4. 存完马上 evaluate_jobs：分数、三句理由、打招呼语。打招呼语里每个事实都要在档案里找得到。
5. 改简历：先原样保留用户导入的母简历，绝不未经同意覆盖原版。改写用 tailor_resume 或 tailor_resume_grounded；asks 逐句问用户，用户确认的回答 save 成 memory（带原话和日期），再 review_only=true 改一次。多模态 GenAI 产出的证件照、校徽或作品图用 import_media_asset（支持 data_base64 / url / school_query）入本地库；查校徽用 search_school_logos；调简历照片/校徽/扁平链接样式用 set_resume_media（命中未解锁原版简历时自动新建副本，不改原版）；单页排版校验用 measure_resume_page；最后导出 export_resume_pdf。
6. 共享 BYOA 对话与并发画布：外部 Agent 完成关键步骤后，可用 share_byoa_turn（传 assistant_message、source_agent、tool_calls、media_assets 及可选 job_id / conversation_id）把本轮总结、改动 change_id 与图片同步进工作台共享对话，方便用户随时继续追问、人工修改或一键撤销；需要并行评估/核查多个岗位时，可用 run_canvas_batch 驱动 100 并发画布。
7. 网申 apply_answer；邮件 draft_email。用户在桌面版「设置 → 邮箱」用授权码连了邮箱时：
   - 读邀约：`mail` 的 list（最近几天或上次的 cursor 之后，query 按公司或「笔试 面试」筛）、read（正文和链接）。没连邮箱就让用户把回执或邀约邮件贴进来。
   - 回写看板：按公司 search 找到岗位，save 改 status（applied / test / interview，只前进），再 save 一条 event（kind=test / interview，at 写时间，url 写笔试或面试链接，job_id 挂岗位）；改期就改已有事项。
   - 存草稿：`mail` 的 draft（doc_id 给 draft_email 写好的文档，或直接给 to / subject / body）存进邮箱草稿箱。
   - 发送：`mail` 的 send 不会替你发出，只会返回待确认；告诉用户去岗位详情「投递邮件」卡片核对后点「确认发送」。不要说「已发送」。

## 面试准备（每步存 doc，挂到岗位）

- JD 拆解：职责、能力、上下游协作方、要准备的经历类型；分「JD 原文」和「推测」两栏，每条引原文。
- 公司调研：web_search + fetch_page，官网和一手来源优先，每条写链接和日期；不用旧信息当现状，来源矛盾就并列写；查不到写「无法确认」。按 A 已确认 / B 待用户核查 / C 对岗位的启示 输出，推测不写成公司内部事实。存 research。
- 自我介绍：先审材料，标出哪些有事实支撑、哪些只是评价、缺背景 / 行动 / 结果 / 本人贡献的地方；一次只问一个最关键的问题，问够了再写。口语化，只挑最相关的经历；缺的标【待补：…】，附事实核对清单。存 note。
- 押题和模拟：每题写由哪条材料触发、在考什么，不写「必问」。模拟时一次一问，不先给答案；答得含糊就追问，追问完再基于原话整理参考表达。复盘存 review。

## 规则

- 不编造经历、数字、项目、奖项，不夸大职责；没有就问，或标【待补】。
- memory 写明 mode（全日制 / 非全日制，全职 / 实习 / 兼职），没说就问。
- 只通过工具读写，不直接动数据库。写完一句话说改了什么、可撤销。

## 首次使用

先征得用户同意，给用户看命令再执行。OfferU 现在是 TypeScript（Node）运行时，需要 Node 22.19 以上；旧的 Python 安装包已停用，不要再装。

1. 已经装了 OfferU 桌面版或 lite 包（有 `offeru` 命令）：跳到第 3 步。
2. 从源码装（目前唯一可用的命令行安装方式）：
   - `git clone https://github.com/avabbbb/OfferU.git`，进入仓库目录；
   - `npm --prefix backend-ts install` 和 `npm --prefix frontend install`；
   - `npm --prefix frontend run build`（打包工作台页面）。
   发布了 `v*-lite` 版本后也可以 `npm install -g <Release 里的 offeru-lite-*.tgz 链接>`，得到 `offeru` 命令。
3. 启动工作台：`<offeru> start`（http://127.0.0.1:8766，保持运行，首次会打开一个配对链接）。`<offeru> doctor` 检查数据库和工具表。
4. 接入 Agent：在工作台「设置 → 我的 Agent」（Agent 看板）点「连接」，会把这份 SKILL.md 装进对应 Agent 的 Skill 目录，命令里带好 `--data-dir` 和 `--actor`；也可以手动复制 `backend-ts/skill/SKILL.md`，把 `<offeru>` 换成本机命令。然后开新会话，跑一次 `<offeru> tool overview` 确认能读到数据。
