# 已知问题

当前（TS 后端 / 网页版 / 伴侣拆分之后）的已知缺口。2026-09 的发布台账在 [archive/2026-11](./archive/2026-11/KNOWN_ISSUES-2026-09.md)。修好一条就删一条。

## 网页版（local-web）

- **按链接抓网页**受浏览器 CORS 限制，多数招聘站直接贴链接会失败（Worker 刻意不做通用代理）；装了 OfferU 浏览器插件后在招聘页点「存为岗位」会自动直达线上网页写入 IndexedDB，也可直接粘贴 JD 文本。
- **联网搜索**：已在「设置 › 账号与来源」支持 Bocha / Tavily / Serper / Exa / Brave Key 加密存 IndexedDB，配合 OfferU 浏览器插件的 5 域名搜索转发白名单可直接在网页版使用；未装插件时部分搜索服务商可能受浏览器 CORS 限制。
- **一键导入模型服务商**（`/api/config/llm-providers/import`）未迁，回 501；在模型设置里手动添加。
- **Agent 运行跟着页面走**：关掉标签页会中断正在跑的运行，重开后标记为可恢复。
- `vite dev --mode local-web` 下没有 Worker，不允许浏览器跨域的模型服务商测试连接会失败；用 `npm run worker:dev` 验证转发。

## 伴侣（backend-ts Node）

- 模型 Key 存在 `<data>/offeru-ts-config.json`（0600），不接系统钥匙串。从 Python 桌面版升级的用户：首次启动会从旧 `<data>/config.json` 导入模型列表，但 Key 在系统钥匙串里，**需要重填一次**。
- `/api/bridge/proposals/*`、`/api/agent/runtime/skill`、`/api/research/*` 按决定不迁（见 [route-coverage](./route-coverage.md)）。
- BOSS 扫码登录要本机自装 boss CLI；安装包不再附带。
- **邮箱**（`mail` 工具，2026-11-26）：
  - 只在和真实服务器的离线假邮箱上测过（契约 + HTTP 用例），QQ / 163 / Gmail 的真实登录、草稿箱、发信还没人工验过。
  - Outlook.com 已要求 OAuth，用密码 / 应用密码连接多半被拒；没做 OAuth。
  - 授权码明文存在 `<data>/offeru-mail.json`（0600），和模型 Key 一样不接系统钥匙串。
  - 草稿箱靠服务器标的 `\Drafts`（或 imapflow 按常见文件夹名推断），找不到就存不了草稿；替换 / 删除旧草稿靠按 Message-ID 搜索，服务器不支持 HEADER 搜索时会留下旧草稿（`draft_removed: false`）。
  - 发出的邮件不追加到「已发送」：QQ / 163 / Gmail 通常由服务端保存 SMTP 发出的邮件，其他邮箱看各自设置。
  - 在确认卡里改的标题 / 正文照 OfferU 里的发出；用户在邮件客户端里改了草稿箱那份，OfferU 不会读回来。
  - `offeru tool mail` 默认 actor=agent，发信只回待确认；但 `--actor 你` 能直接发（和 import_data 一样信任本机调用者）。
- **网页版邮箱 via 浏览器插件**（2026-11-26）：
  - 只对着精简的静态夹具测过（jsdom），Gmail / QQ / 163 的真实网页还没人工验过；邮箱网页的 DOM 选择器随时可能因改版失效（Gmail 的 class 是混淆的），失效时退回「复制没填上的内容」和「下载简历 PDF」。
  - QQ 新版（wx.mail.qq.com）和 163 的写信页选择器是按公开页面结构推断的，最可能需要第一次真机验收时修。
  - 附件靠 `DataTransfer` 写进 `<input type=file>` 再发 change：Gmail 普遍认，其他邮箱若只认真实拖放 / 原生选择框，会显示「请确认」，用户需自己确认附件出现了。
  - 网页版不能直接生成 PDF 文件，附件要用户先打印另存为 PDF 再在确认卡里选；OfferU 不知道用户在邮箱里发没发，靠「已发出？标为已投递」。
- `node:sqlite` 在 Node 24 上仍是 experimental。

## 内置 Agent

- 确认卡等待期间模型不往下做：同批只读调用已先执行，但模型要等用户处理卡后才接着回复（没做「等卡时继续做只读工作」的多轮版本）。
- 投递状态改成「未通过」的口径仍有一处不同：`edit` 下 Agent 用 `save` 改成 rejected 要弹确认卡，`sync_inbox_emails` 识别到拒信会直接改成 rejected（只靠「最近改动」撤销）。往前推的状态两边已一致（都不弹卡）。

## 发布

- 安装包签名、上一版本升级路径、Tauri 自动更新、干净机器人工验收仍未完成（详见归档的发布台账）。
- 桌面安装包改为打包 Node + TS 伴侣（`backend-ts/scripts/build_sidecar.mjs`），Rust 侧（`src-tauri/src/lib.rs`）只在 CI 编译验证过。
- 发布前浏览器冒烟收窄为 `scripts/e2e/smoke.mjs`（伴侣 + 工作台主路径）；旧 Python 版的多场景 e2e（空状态矩阵、面试回放、CareerTask 并发 / 恢复）已随 Python 删除。

## 工程与验收待闭环（诚实标注）

- `npm run design:audit` 保留历史非阻塞旧债基线（`DemoAgentPanel.tsx` / `DemoDataDialog.tsx` / `DemoModeBar.tsx` 等早期 demo 组件）；每次提交严格守住 **0 新增违规**。
- **真实外部账户 / 人工验收未覆盖项**：
  - 线上域名 `offeru.avabbbb.com` 的 Cloudflare Workers 生产部署按用户分工交由外部负责（本仓库每次提交前均验证 `wrangler deploy --dry-run` 0 错误与无状态 Worker 边界）；
  - QQ / 163 / Gmail 真实账号在线 IMAP/SMTP 收发未人工实测（仅在隔离假邮箱与 32 封合成邮件基准中验证）；
  - 内置 BYOK 路线在当前开发机未配置第三方 API Key（`BLOCKED`），真实模型验证走已授权的本机外部 Super Agent（`agy` + `codex` 双宿主）完成；
  - P2 简历跨模型逐案随机 5-Arm 盲评（`agy` 生产流生成 + 独立 OpenAI `gpt-6.1-sol` 盲评，含强基线 `B+`）已在 5 案多样化子集完成 R1→R2 Outer RSI（Arm D 从 `76.4` 升至 `90.2`，`0/5` 事实否决，3/5 胜 `B+`，`D-B=+21.0`，`c05` 仍以 `78 vs 95` 待继续精简追问）；完整 30 案跨模型实跑与**人工招聘官盲评**仍标 `PENDING / AWAITING_HUMAN_BLIND_REVIEW`；
  - P4 多轮重启稳定测试覆盖 5 轮崩溃恢复（实测墙钟时间 < 1s），未做多日连续驻留压测；
  - 已通过本机 Firefox 161.0 WebDriver BiDi 完成已登录态 Hark (`app.hark.com/chat`) 深度拆解对照与 3 组实机求职任务实测，并在全新隔离 Chromium Profile（0 EXE + 加载 MV3 插件）跑通 Golden Path E2E 与 Hark+ 5 档视口 Before-vs-After UX 评测（独立视觉评审 `44 → 67 → 87 / 100 PASS`）；5 个 Firefox 容器内 Gmail / QQ / 163 当前均处于未登录页，真实已登录收件箱 DOM 选择器实测留待用户在任意容器登录后复核；UX 评审残留 1 项非阻塞 P2 细节（未配模型时失败消息的发送失败徽标；侧栏「使用我的 Agent」窄副标题截断已于 V4.4 修复）留待后续微调。
