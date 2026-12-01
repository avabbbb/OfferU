import type { Hono } from "hono";
import { CoreError, nowIso, todayIso } from "@offeru/core";

import { jsonBody, type AppEnv } from "../../app-context";
import { defaultDataFolder, exportDataToDir, importDataFromDir } from "../../data-folder";
import { uiPrefs } from "../data";

/**
 * 设置 › 数据 ›「导出全部数据」on the desktop: the data folder on this machine (docs/vault.md).
 *
 * GET  /api/data/export-all/target                          → {dir}: $OFFERU_DATA_FOLDER, else ~/Documents/OfferU 数据
 * POST /api/data/export-all/folder {dir?, passphrase?, ui?}  → {dir, zip, summary, orphans}: the folder plus <dir>.zip;
 *                                                              409 when dir has other files and is not an export
 * POST /api/data/import-all/folder {dir, passphrase?, dry_run?} → import report; 400 on a wrong passphrase (nothing written)
 * Both POSTs are the user's own (actor 你); an Agent uses `offeru data export|import`.
 */
export function registerDataFolderCompanion(app: Hono<AppEnv>): void {
  app.get("/api/data/export-all/target", (c) => c.json({ dir: defaultDataFolder() }));

  app.post("/api/data/export-all/folder", async (c) => {
    if (c.get("actor") !== "你") throw new CoreError("导出全部数据只能由用户本人在设置里操作", "forbidden");
    const body = await jsonBody(c) as { dir?: unknown; passphrase?: unknown; ui?: unknown };
    const dir = typeof body.dir === "string" && body.dir.trim() ? body.dir.trim() : defaultDataFolder();
    const passphrase = typeof body.passphrase === "string" && body.passphrase ? body.passphrase : undefined;
    return c.json(await exportDataToDir(c.get("deps"), dir, { now: nowIso(), passphrase, ui: uiPrefs(body.ui), zip: true }));
  });

  app.post("/api/data/import-all/folder", async (c) => {
    if (c.get("actor") !== "你") throw new CoreError("从导出恢复只能由用户本人在设置里操作", "forbidden");
    const body = await jsonBody(c) as { dir?: unknown; passphrase?: unknown; dry_run?: unknown };
    if (typeof body.dir !== "string" || !body.dir.trim()) throw new CoreError("要填导出的文件夹路径");
    const passphrase = typeof body.passphrase === "string" && body.passphrase ? body.passphrase : undefined;
    const ctx = { actor: c.get("actor"), now: nowIso(), today: todayIso() };
    const { writes: _writes, ...report } = await importDataFromDir(c.get("deps"), body.dir.trim(), ctx, { passphrase, dryRun: body.dry_run === true });
    return c.json(report);
  });
}
