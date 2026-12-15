# OfferU 数据文件夹格式（导出全部数据）

> 状态：**P0**（导出全部数据 + 从导出恢复）。数据仍以 SQLite / IndexedDB 为准，导出的文件夹是它的完整副本：可读、可改、可写回。下一阶段（P1）桌面版和 CLI 直接以这样一个 Markdown 文件夹为存储——文件就是数据本身，不再是「导出物」。
> 这份文档是文件夹格式的规格：P1（文件夹成为桌面 / CLI 的存储）、P2（网页版 File System Access / OPFS）、P3（文件成为唯一事实来源）都以它为契约。改格式先改这里，再改 `packages/core/src/vault/`（记录 ⇄ Markdown）和 `backend-ts/src/data-bundle.ts`（其余数据），并更新往返测试（`backend-ts/test/vault.test.ts`、`backend-ts/test/data-export.test.ts`）。
> 文件夹是普通文件：用任何编辑器都能打开，也可以用 Obsidian「打开文件夹作为库」浏览双链。代码里的 `vault` 只是内部名字。

## 1. 入口

| 入口 | 做什么 |
| --- | --- |
| 设置 › 数据 ›「导出全部数据」 | 一个按钮。桌面版：写到一个文件夹（默认 `$OFFERU_DATA_FOLDER`，否则 `~/Documents/OfferU 数据`），旁边另存同名 `.zip`；网页版：在页面里打成 zip 下载（不经过服务器）。打开「包含密钥和授权（需设口令）」并填口令（≥ 8 字符）才会带上密钥文件 |
| 设置 › 数据 ›「从导出恢复…」 | 桌面版填文件夹路径，网页版选 zip；导出时设了口令就填口令（可不填）。口令不对：什么都不写 |
| `offeru data export <dir> [--zip] [--secrets] [--json]` | 同上，写到 `<dir>`（必须是不存在、空，或之前导出过的文件夹，有 `.offeru/vault.json`；否则 `{"error","code":"conflict"}` 退出 1）。`--secrets`：口令从环境变量 `OFFERU_EXPORT_PASSPHRASE` 或标准输入第一行读，**没有命令行参数**（argv 会进 `ps` 和 shell 历史） |
| `offeru data import <dir 或 .zip> [--dry-run] [--secrets] [--json]` | 恢复：记录按 `uid` 新建或更新（走 `save`，记改动，可撤销）；设置、附件、Agent 对话放回原处；密钥文件只在给了口令时打开（`OFFERU_EXPORT_PASSPHRASE`，或 `--secrets` + 标准输入）。坏文件只跳过并报错 |
| `POST /api/data/export-all {passphrase?, ui?}` | 所有运行形态（网页版在页面里答）：回 zip，摘要在 `X-OfferU-Export` 头（URI 编码的 JSON）。只给用户本人（actor 你），Agent 走 CLI |
| `POST /api/data/import-all` multipart `{file, passphrase?, dry_run?}` | 所有运行形态：上传 zip 恢复。口令不对 400，什么都不写。只给用户本人 |
| `GET /api/data/export-all/target`、`POST /api/data/export-all/folder {dir?, passphrase?, ui?}`、`POST /api/data/import-all/folder {dir, passphrase?, dry_run?}` | 只在桌面伴侣（`routes/companion/data-folder.ts`） |

代码位置：记录 ⇄ Markdown 的纯映射（YAML 子集、文件名规则、zip 读写）在 `packages/core/src/vault/`，不 import `node:*`；「装什么、怎么恢复」在 `backend-ts/src/data-bundle.ts`（运行时无关，网页版、伴侣、CLI 共用）；密钥文件的加密在 `packages/sync/src/secrets-box.ts`；读写磁盘在 `backend-ts/src/data-folder.ts`。

## 2. 目录

```text
<数据文件夹>/
├── OFFERU.md              给人和 Agent 看的约定（AGENTS.md 是同一份内容，Agent 在这个文件夹里开会话自动读到）
├── AGENTS.md
├── 档案.md                 profile，只有一份
├── 记忆/<种类>-<标题>.md    memory；种类：经历 项目 教育 技能 奖项 偏好 其他
├── 岗位/<公司>-<岗位>/
│   ├── 岗位.md             job
│   ├── 评估.md             doc kind=evaluation
│   ├── 定制简历.md          doc kind=resume
│   ├── 网申问答.md          doc kind=apply_chat
│   ├── 投递邮件.md          doc kind=email
│   ├── 调研.md             doc kind=research
│   ├── 面试-<建档日期>-<标题>.md  doc kind=review
│   └── 笔记-<标题>.md       doc kind=note
├── 事项/<YYYY-MM-DD> <公司> <标题>.md   event；没有日期写「未定日期」
├── 简历/<标题>.md          不挂岗位的 doc kind=resume
├── 笔记/<标题>.md          不挂岗位的其他 doc
├── 附件/<文件名>            上传的证件照、校徽、旧简历；引用它的记录有 attachments 双链
├── 附件/导出的简历/<名>.pdf  导出过的简历 PDF（桌面版）
└── .offeru/
    ├── vault.json          {format:"offeru-vault", version:1, vault_id, exported_at, scope:"all", config:[…], secrets:{file, items}|null, secrets_left_out:[…]}
    ├── config/             model.json · mail.json · sync.json · consent.json · ui.json（都不含密钥）
    ├── agent/history.json  Agent 对话和运行记录；agent/attachments/ 对话附件
    ├── backups/            命名备份（offeru-data 快照）
    ├── history/changes.json 改动记录（只读存档）
    └── secrets.enc         只在设了导出口令时有：加密的密钥和授权（§6）
```

- 文件名只在**第一次导出**时由标题生成。再次导出到同一个文件夹时，已有 uid 的记录写回它现在所在的路径（在编辑器里改的名字、挪的位置都保留），改标题不改文件名。
- 文件名清洗（`safeName`）：NFC；`/ \ : * ? " < > | # ^ [ ]` 和控制字符换成 `-`；合并空白；去掉开头的点、结尾的点和空格；Windows 保留名（CON、NUL、COM1…）后加 `_`；最长 80 字；为空写「未命名」。同一目录重名（忽略大小写和 Unicode 规范化）依次加 ` 2`、` 3`。
- 记录导入时跳过：非 `.md`、任何以 `.` 开头的目录（`.offeru`、`.obsidian`、`.trash`）、根目录的 `OFFERU.md` / `AGENTS.md` / `CLAUDE.md`、`附件/`。读文件夹时 `.obsidian`、`.trash`、`.git` 整个不读。

## 3. 文件

```markdown
---
uid: job_d8e6639fa7d692e9
type: job
company: 字节跳动
title: 前端开发实习
status: interview
tags:
  - 实习
  - 北京
created_at: 2026-11-18T10:02:11.000Z
updated_at: 2026-11-25T13:40:03.000Z
---

## JD

- 负责抖音 Web 端……

## 备注

内推人：学长
```

### 3.1 frontmatter

- **键用英文**，与记录的 data 字段同名（status、url、tags、kind、at、done…），值可以是中文。core 的校验和工具 schema 不用改，Agent 不会认错。
- 文件夹自己的键：`uid`、`type`、`job`、`job_uid`、`resume_uid`、`applied_resume_uid`、`attachments`、`created_at`、`updated_at`。它们不进记录的字段。`attachments` 是导出时生成的双链列表（`[[附件/a1b2.png]]`）：记录的任何字段（`photo`、`style.logo`…）写着某个上传文件的名字，就链过去；导入时忽略。
- 键的顺序：`uid`、`type`、该 type 的常用字段（见下表）、其余字段按字母序、关联、`created_at`、`updated_at`。值为空的字段不写。
- 未知字段原样保留（Agent 会写新字段）。
- 写出的 YAML：字符串能不加引号就不加；会被读成别的类型的（`"123"`、`"true"`、`"12:30"`、含 `: ` 或 ` #`、以符号开头、首尾空格、多行）用 JSON 双引号。字符串列表用块列表（Obsidian 自己的写法），对象和对象列表用一行 JSON（JSON 是合法的 YAML flow）。
- 读入的 YAML（`packages/core/src/vault/yaml.ts`）：块映射、块列表（含 `- key: value`）、flow `[..]` / `{..}`（带或不带引号）、单 / 双引号、`|` / `>` 块文本（含 `-` `+`）、注释、`null/~/true/false/yes/no/数字`。日期和时间保持字符串。不支持锚点、引用、标签、多文档；Tab 缩进、重复的键、括号不闭合都报错（带行号）。

### 3.2 每种 type

| type | frontmatter 常用字段 | 正文 |
| --- | --- | --- |
| profile | name, school, major, degree, grad_year, phone, email, city, target, stage | `about` |
| memory | kind, title, start, end, mode, tags, source, confirmed, quote, said_at | `body` |
| job | company, title, status, url, city, source, tags, auto_tags, tags_muted, applied_at, score, images + `applied_resume_uid` | `## JD` 下是 `jd`，`## 备注` 下是 `notes`（两个固定标题；标题之外的文字归 notes） |
| event | title, kind, at, done, url, mail_stage + `job` / `job_uid` | `notes` |
| doc | kind, title, template + `job` / `job_uid`、`resume_uid` | `body` |

- 正文读入时去掉 frontmatter 后的一个空行和末尾空白。
- **简历 doc（kind=resume）**：`body` 由 `resume`（结构化简历，frontmatter 里一行 JSON）生成。导入时：`resume` 变了以 `resume` 为准；只改了正文则以正文为准（重新解析成结构化简历）；都没变不动。
- **面试复盘（kind=review）** 的 `questions` 目前是 frontmatter 里一行 JSON（P0 不拆成 `## Q1` 结构，见 §6）。
- 记录里指向别的记录的数字 id 换成 uid：`job_id` → `job_uid`（同时写 `job: "[[岗位/<文件夹>/岗位]]"` 给编辑器看的双链），doc 的 `resume_id` → `resume_uid`，job 的 `applied_resume_id`（投递用的简历）→ `applied_resume_uid`（岗位先于简历导入，导完简历再补上）。

### 3.3 uid

- 形如 `<前缀>_<16 位十六进制>`，前缀：`profile`、`mem`、`job`、`evt`、`doc`。**uid 是身份**：改名、挪目录、多设备都靠它。
- 导出不往数据库写任何东西：记录 data 里有 `uid` 就用它（导入建的记录会存），否则由 `(type, 本机 id, created_at)` 算出固定的 uid，同一条记录每次导出 uid 相同。
- 手写的新文件可以没有 uid（也可以没有 frontmatter）：导入时补一个新 uid，并把 `uid`、`type` 和从路径推出的 `kind` / `title` 写回文件（`--dry-run` 不写）。下次导入就是更新，不会重复新建。
- 没写 `type` 时按路径推断：`档案.md` → profile，`记忆/` → memory，`岗位/<x>/岗位.md` → job，`事项/` → event，其他 → doc（`简历/` 下 kind=resume，岗位文件夹里按文件名前缀推 kind，其余 note）。

## 4. 导入规则（`importVault`）

1. 逐个解析。YAML 坏了 → `errors[{path, code:"invalid_yaml"}]`；type / uid 不合法 → `code:"invalid"`。跳过这个文件，其他照常。
2. 多个文件同一个 uid（云盘冲突副本、手动复制）→ `conflicts[{uid, paths}]`，这些文件**都不导入**，删掉多余的再导。
3. 顺序：档案 → 记忆 → 岗位 → 事项 / 文档（被 `resume_uid` 引用的先建）。档案只认一份，按现有档案更新，不看 uid。
4. 挂岗位：`job_uid` → 否则 `job` 链接指向的岗位文件 → 否则（文档在 `岗位/<x>/` 里）该文件夹的 `岗位.md`。找不到 → `warnings`，先不挂。
5. 和现有记录比较（字符串比较忽略末尾空白）：只把变了的字段交给 `save`，文件里没有了的字段置 `null`（= 删掉），岗位变了改 `job_id`。没变 → `unchanged`。
6. 新建时保留文件里的 `created_at`；`updated_at` 是导入时刻。
7. 全部在一个事务里，每条记录一条改动（actor 是调用者，CLI 是 `--actor`，默认 `agent`），可在「最近改动」逐条撤销。`--dry-run` 跑同样的写入再整体回滚，报告一样，数据库和文件都不变。
8. core 的规则照常生效：非用户 actor 不能把记忆写成 `confirmed: true` / `source: user`，不能把岗位状态往回退——违反的文件进 `errors`（`code:"forbidden"`），其他文件照常。
9. 文件夹里没有文件的记录**不删**（P0 不做删除同步）。导出时，文件夹里已有、但 uid 已不对应任何记录的文件列在 `orphans`，不动它们。

报告：`{dry_run, created[{path,uid,type,id}], updated[…], unchanged, conflicts, errors, warnings, restored{config[], attachments, exported_pdfs, agent_attachments, backups, conversations, agent_runs}, secrets: restored|skipped|none, not_restored[], ui}`；CLI 另加 `uid_written`（写回了 uid 的文件；zip 和 `--dry-run` 不写回）。命令本身跑完即退出 0，有没有问题看 `errors` / `conflicts` / `warnings`；只有口令不对（`code:"invalid"`）和文件夹本身读不了才退出 1。
10. 其余数据（§5 表里「恢复」一列）：先开密钥文件（口令不对就整体中止，什么都没写），再导记录，再放回附件、导出的简历、对话附件、备份、Agent 对话（按 id 覆盖写）、登录态采集同意、模型设置。模型设置的 Key 取密钥文件里的，没有就保留本机同一服务（按 id）现有的 Key。邮箱、同步必须连同密钥一起恢复：没解开密钥文件就跳过并进 `warnings`。界面偏好原样回给页面写进 localStorage（CLI 只报告）。`--dry-run` 只跑记录的试写和计数，什么都不落盘。

## 5. 存了什么、落到哪、恢不恢复

盘点范围：桌面伴侣的数据目录（`OFFERU_DATA_DIR`，`offeru.db` 及旁边的文件）、网页版的 IndexedDB 和 localStorage。

网页版直连本机（`offeru start --web` 配对）时，页面的 `/api/*` 都转给本机伴侣，「导出全部数据」下载的是伴侣里的数据（和 `offeru data export` 同一份），浏览器 IndexedDB 里那份不在其中；要导出那份先断开直连。Agent 记忆就是 `memory` 记录，「主动建议」每次从记录现算、不落盘，都不需要另外导出。

| 数据 | 桌面（伴侣） | 网页版 | 导出到 | 导入恢复 |
| --- | --- | --- | --- | --- |
| 记录：档案、记忆、岗位、事项、文档 | `offeru.db` `records` | IndexedDB `offeru-local` | Markdown（§2–§3） | ✅ 按 uid 走 `save`，每条一条改动，可撤销 |
| 改动记录 | `offeru.db` `changes` | IndexedDB `offeru-local` | `.offeru/history/changes.json` | ❌ 只读存档：里面的数字 id 对应旧库；导入本身给每条记录记新改动 |
| 上传文件：证件照、校徽、旧简历 | `<data>/files/` | IndexedDB `offeru-local-files` | `附件/<文件名>`，记录里 `attachments` 双链 | ✅ |
| 导出的简历 PDF | `<data>/exports/` | 无（网页版用浏览器打印） | `附件/导出的简历/` | ✅ 桌面；网页版跳过并提醒 |
| Agent 对话附件 | `<data>/agent_attachments/` | IndexedDB `offeru-local-attachments` | `.offeru/agent/attachments/` | ✅ |
| Agent 对话（含岗位项目对话）、运行记录、事件、提问、会话 | `offeru.db` `agent_*` 表 | IndexedDB `offeru-local-agent` | `.offeru/agent/history.json`（项目对话另记岗位 uid `job_uid`） | ✅ 按 id 覆盖写；项目对话的岗位在新库里编号变了，就改用新编号的对话 id（运行记录跟着改），岗位不在就变成普通对话 |
| 命名备份 | `<data>/backups/` | IndexedDB `offeru-local-backups` | `.offeru/backups/` | ✅ |
| 模型设置（服务列表、模型、地址、超时、Agent 步数和上下文…） | `<data>/offeru-ts-config.json`（0600） | IndexedDB `offeru-local-config`（Key 用本机设备密钥加密） | `.offeru/config/model.json`（Key、自定义请求头清空） | ✅ |
| 模型 Key、自定义请求头（常带 token） | 同上 | 同上 | `.offeru/secrets.enc` | ✅ 要口令；没口令时保留本机已有的 Key |
| 邮箱账号：服务商、地址、IMAP / SMTP 服务器 | `<data>/offeru-mail.json`（0600） | 无（网页版连不了邮箱） | `.offeru/config/mail.json` | ✅ 要口令（和授权码一起写回 `offeru-mail.json`，0600） |
| 邮箱授权码 | 同上 | — | `.offeru/secrets.enc` | ✅ 要口令 |
| 同步设置：endpoint、桶、区域、前缀、path-style | `<data>/sync.json`（0600） | IndexedDB `offeru-local-sync` | `.offeru/config/sync.json` | ✅ 要口令（和密钥一起写回，不联网校验，下次同步时校验） |
| 同步 Access Key、Secret、session token、同步口令 | 同上 | 同上 | `.offeru/secrets.enc` | ✅ 要口令 |
| 登录态采集同意（版本、时间） | `<data>/platform-consent.json` | IndexedDB `offeru-local-config` | `.offeru/config/consent.json` | ✅ |
| 界面偏好：岗位视图、提示开关、栏宽、Agent 输入框、引导进度、模型中转记忆（localStorage `offeru.*` / `offeru_*`） | 页面 localStorage | 页面 localStorage | `.offeru/config/ui.json`（只有设置页导出时有；CLI 看不到页面） | ✅ 设置页恢复时写回；CLI 只报告 |
| 同步状态：三方合并基线、id 映射、设备 id | `<data>/sync-state.json` | IndexedDB `offeru-local-sync` | ❌ 不导出 | 设备运行态：带到新设备会让它以为已同步过；新设备第一次同步时重建 |
| 本机配对 token | `<data>/bridge_token`、localStorage `offeru.ui_token` | 直连本机（`offeru start --web`）时 localStorage `offeru.local_bridge_token`、`offeru.local_bridge_auth` | ❌ 不进 `ui.json`，恢复时也不写回 | 每台机器自己生成的网页 ↔ 本机伴侣配对，换机器无效；重新 `offeru start --web` 配对 |
| Agent 看板（这台机器装了哪些外置 Agent / Skill） | `<data>/agent_board.json` | — | ❌ | 记的是本机路径和安装状态，换机器无意义；重新在看板里装一次 |
| 浏览器设备密钥 | IndexedDB（不可导出的 CryptoKey） | — | ❌ | 设计上不可导出；导出时模型 Key 先解密，再按导出口令加密 |
| 旧 Python 桌面版 `config.json` | `<data>/config.json` | — | ❌ | 只在第一次启动时读一次模型列表 |
| 内置校徽库 | 安装包 | 静态资源 | ❌ | 随应用发布；用过的校徽已复制成上传文件 |
| BOSS 直聘等平台登录态 / cookie | OfferU 不存：扫码登录由外部 `boss` 命令行工具自己保存，二维码是系统临时目录里的临时文件 | — | ❌ | 没有 OfferU 能导出的东西（公开版不碰风控平台的登录态） |
| 搜索 Key（博查 / Tavily / Serper） | 只读环境变量 `BOCHA_API_KEY` 等，不落盘 | — | ❌ | 没有落盘的东西 |
| 展示站 / demo 数据（`offeru-demo-*`、`offeru-showcase`） | — | 只在展示站 | ❌ | 不是用户数据 |

档案里的手机号、邮箱会导出——这是用户自己的数据，`OFFERU.md` 提醒放进公开 git 仓库前检查。

## 6. 密钥文件 `.offeru/secrets.enc`

- 只在导出时给了口令（≥ 8 字符）才写；没给口令就没有这个文件，摘要里 `secrets:false`、`secret_items` 列出没带的东西，`.offeru/vault.json` 的 `secrets_left_out` 同样记一份（只有名字，没有值）。再次不带口令导出到同一个文件夹，会删掉旧的 `secrets.enc`，文件夹里不留过期密钥。桌面版写成 0600。
- 格式（`packages/sync/src/secrets-box.ts`）：一个可读的 JSON 头 + 密文。

  ```json
  { "format": "offeru-secrets", "version": 1,
    "kdf": { "alg": "PBKDF2-SHA256", "iterations": 600000, "salt": "<16 字节随机，base64>" },
    "cipher": "AES-256-GCM",
    "data": "<base64：seal(keys, JSON, aad)>" }
  ```

  密钥派生与同步完全相同（`deriveKeys`：PBKDF2-SHA256 → HKDF 分出 AES-256-GCM 密钥）；每次导出新盐；`aad = offeru-secrets/v1/<iterations>/<salt>`，改头部就解不开。迭代次数只认 1000–5,000,000。
- 明文内容：`{ model: { configs: { <服务 id>: { api_key, default_headers } }, legacy: {…} }, mail: { password }, sync: { accessKeyId, secretAccessKey, sessionToken?, passphrase } }`，每一块都可能没有。
- 口令不对 → `「导出口令不对，解不开密钥文件。这次什么都没有导入…」`（HTTP 400 / CLI `code:"invalid"` 退出 1），记录、设置、附件一样都不写。不给口令 → 其他照常恢复，`secrets:"skipped"`，`not_restored` 列出没恢复的密钥。
- 应用从不打印密钥：CLI 输出、HTTP 回包、日志里只有「模型 Key、邮箱授权码…」这样的名字。测试（`backend-ts/test/data-export.test.ts`、`cli.test.ts`、`frontend/src/lib/local/backend.test.ts`）逐个文件扫描导出结果，确认明文密钥只可能以密文形式存在于 `secrets.enc`。

## 7. 还没做（后续阶段）

- 文件夹作为存储（`VaultStore implements CoreStore`）、文件监听、外部编辑记成改动、写前冲突检查、`.offeru/changes/*.jsonl`、`.offeru/trash/`（P1）。
- 网页版直接读写文件夹（File System Access / OPFS）（P2）；目前网页版只能下载 / 上传 zip。
- 复盘题目拆成 `## Q1 / ### 回答` 结构、删除同步、同 uid 冲突自动合并（P1–P3）。
- 改动记录目前只导出不恢复；P1 改成 `.offeru/changes/*.jsonl` 后按 uid 记录，就能随文件夹一起走。
