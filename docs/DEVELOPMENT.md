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
| 连本机后端开发 | `cd backend-ts && OFFERU_TS_PORT=8766 npm run dev`，另开 `cd frontend && npm run dev` |
| 网页版构建 | `cd frontend && npm run build:web`（产物 `frontend/dist`，自带 Node 内置模块检查） |
| 桌面 / 普通构建 | `cd frontend && npm run build`；桌面壳 `npm run tauri -- dev` |
| 本地跑 Worker | `cd backend-ts && npm run build:web && npm run worker:dev` |
| 部署检查 | `cd backend-ts && npm run worker:dry-run` |
| CLI | `cd backend-ts && npm run cli -- doctor --byoa`、`npm run cli -- context`、`npm run cli -- batch '[{\"tool\":\"overview\"}]'`、`npm run cli -- tool`、`npm run cli -- tool get --help`、`npm run cli -- recipe resume.tailor` |

非网页版构建的前端固定连 `127.0.0.1:8766`（`frontend/src/lib/apiBase.ts`，刻意不允许指向别的地址），所以本机开发时让 TS 伴侣监听 8766；它默认 8767，避免和已装的桌面版抢端口。网页版开发模式下没有 Worker，所以模型服务商不允许浏览器跨域时，「测试连接」会失败；要完整验证转发，用 `npm run worker:dev`。

伴侣的数据目录：`OFFERU_DATA_DIR`（默认 `backend-ts/.data`），数据库 `OFFERU_DB_PATH`。开发和测试不要指向真实数据。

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
