# 开发指南

面向源码开发。架构见 [ARCHITECTURE](./ARCHITECTURE.md)，部署见 [DEPLOY-CLOUDFLARE](./DEPLOY-CLOUDFLARE.md)。Python 后端已删除（tag `python-backend-final`），旧的 Python 开发指南在 [archive/2026-11](./archive/2026-11/DEVELOPMENT-python-2026-09.md)。

## 环境

- Node.js 24+（伴侣用 `node:sqlite`），npm。
- 只有跑桌面壳时需要 Rust / Tauri。不需要 Python。

```bash
npm --prefix backend-ts install
npm --prefix frontend install
```

`packages/core` 没有自己的依赖，两边通过 `file:../packages/core` 引用源码。前端的网页版构建会编译 `backend-ts/src`，所以两个目录都要装依赖。

## 常用命令

| 目的 | 命令 |
| --- | --- |
| 网页版开发（页面内后端，数据在浏览器） | `cd frontend && npx vite --mode local-web --port 7410` |
| 连本机后端开发 | `cd backend-ts && npm run dev`（默认 8766），另开 `cd frontend && npm run dev` |
| 网页版构建 | `cd frontend && npm run build:web`（产物 `frontend/dist`，自带 Node 内置模块检查） |
| 桌面 / 普通构建 | `cd frontend && npm run build`；桌面壳 `npm run tauri -- dev` |
| 本地跑 Worker | `cd backend-ts && npm run build:web && npm run worker:dev` |
| 部署检查 | `cd backend-ts && npm run worker:dry-run` |
| CLI | `cd backend-ts && npm run cli -- doctor --byoa`、`npm run cli -- context`、`npm run cli -- batch '[{\"tool\":\"overview\"}]'`、`npm run cli -- tool`、`npm run cli -- tool get --help`、`npm run cli -- recipe resume.tailor` |

非网页版构建的前端固定连 `127.0.0.1:8766`（`frontend/src/lib/apiBase.ts`，刻意不允许指向别的地址），TS 伴侣默认也监听 8766。桌面版或 `offeru start` 已经占着 8766 时，开发后端会以退出码 98 退出并提示「Address already in use：127.0.0.1:8766 已被占用」，关掉占用的进程即可。网页版开发模式下没有 Worker，所以模型服务商不允许浏览器跨域时，「测试连接」会失败；要完整验证转发，用 `npm run worker:dev`。

伴侣的数据目录：`OFFERU_DATA_DIR`（默认：源码运行是仓库里的 `backend-ts/.data`，与启动目录无关；Lite / 打包运行是系统应用数据目录下的 `com.offeru.app`，与桌面版相同），数据库 `OFFERU_DB_PATH`。开发和测试不要指向真实数据。

## 测试

```bash
cd backend-ts && npm test && npm run typecheck      # 路由、工具、契约、Worker（CLI 用例默认进程内零孵化；设 OFFERU_TEST_SUBPROCESS=1 切回子进程）
cd backend-ts && npm run test:changed               # 仅跑本次改动影响的后端测试 + 固定冒烟（不确定时自动回退全量）
cd backend-ts && npm run test:fast                  # 低内存线程池极速后端回归（带 .ci-cache 内容寻址缓存）
cd frontend   && npm test && npm run typecheck      # 组件、lib、页面内后端（4 通道安全复用；设 OFFERU_VITEST_ISOLATE=1 强制全隔离）
cd frontend   && npm run test:changed               # 仅跑本次改动影响的前端测试 + 固定冒烟
cd frontend   && npm run design:audit               # 只拦新增的视觉违规
cd extension  && npm run test:changed               # 仅跑本次改动影响的插件测试
node scripts/ci/fast-ci.mjs --affected --all        # 全仓确定性自适应 CI（符号级反向导入图 + SHA-256 闭包缓存 + 资源限流；设 OFFERU_CI_SELECTION=full 强制全量）
node scripts/ci/test-budget.mjs --check-diff        # 测试面占比统计与净增测试行预算检查
```

- **契约测试**：`backend-ts/test/*.contract.test.ts`、`*-parity.test.ts` 用 `backend-ts/test/fixtures/` 里的期望比对 TS 的输出。这些夹具由旧 Python 版生成（`gen_*.py` 只能在 tag `python-backend-final` 上跑），现在是 TS 行为的基线：有意改行为时直接改夹具并在 PR 里说明。
- **HTTP 测试**：路由测试用 `createApp(deps).request(...)` 走完整 Hono 管线；伴侣端到端测试（`server.test.ts`）起真实 HTTP 服务。
- **页面内后端**：`frontend/src/lib/local/backend.test.ts` 在 jsdom 里把 `createApp` 跑在浏览器适配器上。
- 不写只为覆盖率的测试；每个新工具 / 路由至少一条走 HTTP 的测试和一条契约用例；前端新增 `/api` 调用要有 TS 路由（`route-coverage.test.ts`）。

## 数据和密钥

- 网页版的数据库名：`offeru-local`（记录）、`offeru-local-files` / `-attachments` / `-backups`、`offeru-local-agent`、`offeru-local-config`。展示站 demo 用 `offeru-demo`，互不影响。
- 网页版的模型 Key 加密后存 IndexedDB，设备密钥不可导出；这只防磁盘上的明文，同源脚本仍能使用 Key。
- 伴侣的模型设置在 `<data>/offeru-ts-config.json`（0600）。不要提交 `.data/`。

## 提交与合并

> 2026-12-04 从 `AGENTS.md` 移来，`AGENTS.md` 只保留导航与硬规则。

目标：多数 PR 当天合进 `main`，最多一个人参与（可以就是作者自己）；靠小改动、本地验证和快速回滚兜底，而不是靠等。参考 Anthropic Claude Code 团队的做法（《How the Claude Code team does code review》，2026-10-15）。

1. **开 PR 前先自证**：Agent 自己跑完相关检查并贴出结果（前端 `npm run typecheck` + `npm run design:audit` + 相关 vitest；后端 vitest + typecheck；UI 改动附截图或写明怎么看），再用新上下文做一次自审（只看 diff：有没有 bug、能不能更简单）。
2. **PR 要小**：一天内能合完的大小。大功能拆小、新行为先放在开关后面合进去。
3. **按风险分档，看改动不看人**（写进 PR 模板的「风险」）：

   | 档 | 典型改动 | 合并方式 |
   | --- | --- | --- |
   | 低 | 文档、文案、样式 / Token、`docs/design`、测试、开关后面的新增功能 | required checks 绿了就合（开 auto-merge），不等人 |
   | 中 | 普通前后端功能和修复 | 作者自审后自己合，合完自己盯 |
   | 高 | `.github/workflows/`、打包与自动更新（`frontend/src-tauri/`、安装包脚本）、BOSS 登录 / keyring / 凭据、`security_redaction`、数据库迁移与删除数据、发布脚本 | **必须等 @avabbbb 在对话或 PR 里点头** |

   拿不准就往高一档算。
4. **required checks**（`.github/workflows/build.yml`，按改动路径触发，一般 1–3 分钟）：`Backend tests`、`Frontend typecheck and build`、`Browser extension typecheck, test and build`、`Agent runtime install and audit`。红了先修，不绕过，不直接 push `main`（用户在对话里对某一次明确授权的除外）。
5. **重活不挡合并**：Windows / macOS 安装包、安装后冒烟、跨进程恢复每天 05:00 CST 跑一次（`schedule`），打 `v*` tag 和手动触发时也跑；成功后发布 rolling nightly。nightly 红了，第二天第一件事是修或 revert。
6. **你合的你负责**：合进去出问题，作者优先修；修不了就直接 revert（`git revert` 走低档 PR），不追责。
7. `test` 分支：没有保护，不用等 CI，可以直接合进去试。
8. 不要碰用户自己没提交的改动；需要干净工作区时用 `git worktree`。合完同步本地 `main`。
9. 开发机可能是 Windows + Git Bash。`git status` 里 `integrations/dsh/dsh-home /` 的 warning 是本地一个带尾空格的目录，不用管。

## 阶段报告与工程博客

> 2026-12-04 从 `AGENTS.md` 移来；流程原则见 `AGENTS.md` §3–§5。

- **HTML 验收页**：UI 改版对比、技术方案报告与验收交付都做成独立的交互式 HTML 页面，不用 `.md` 交付截图对比；待用户在页面上确认后再 commit / push。默认版式参考 `docs/blog/2026-12-01-notebook-companion-v4-showcase.html`（米哈游赛博蓝图长卷：深色噪点单栏长卷、半调点阵封面、高对比三色、技术全景图、章节跑马灯条、可拖动改前 / 改后卷帘滑块、Playwright 真实交互 `.webm` / `.gif` 切换、底部仿 Trace 工程验证控制台）。
- **工程博客门槛**：常规提交（含 UI / 交互改动）不凑博客，只交 HTML 验收页（改前 / 改后截图 + Playwright 录制的交互 GIF / `.webm`）。只有积累了扎实的产品 / 架构取舍、非显而易见的踩坑与可复现基准数据的里程碑，才写 `docs/blog/<YYYY-MM-DD>-<主题>.md`，同时挂上 HTML 与素材，并在 `docs/blog/README.md`、`docs/README.md` 登记。
- **素材**：报告与博客引用的截图、视频登记在 [assets/INDEX.md](./assets/INDEX.md)；多个报告引用同一份文件，不复制。
- **Push 前文档自查**：`docs/` 现行文档与最新技术路线冲突或过时的，先蒸馏有价值部分并入权威文档，再把原文移到 `docs/archive/<年-月>/`（不删），在该目录 README 和 `docs/archive/README.md` 记一笔。
