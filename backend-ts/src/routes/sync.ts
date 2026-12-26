import type { Context, Hono } from "hono";

import { CoreError } from "@offeru/core";

import {
  jsonBody,
  requireUserActor,
  type AppEnv,
  type SyncConfigView,
  type SyncController,
  type SyncSettings,
  type SyncStatusView,
} from "../app-context";

export type { SyncConfigView, SyncController, SyncSettings, SyncStatusView };

/**
 * S3/R2 sync endpoints. The route only parses and maps errors; the engine is
 * @offeru/sync and the runtime-specific part (where config and state live) is
 * injected as AppDeps.sync, so this module stays Worker-safe.
 *
 *   GET  /api/sync/status      -> SyncStatusView
 *   POST /api/sync/configure   { endpoint, bucket, region, accessKeyId, secretAccessKey, prefix, pathStyle, passphrase } | { clear: true }
 *   POST /api/sync/now         -> { result, status }
 */

const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Sync settings from an export (.offeru/config/sync.json + the opened secrets), as both runtimes store them. */
export function restoredSyncSettings(input: Record<string, unknown>): SyncSettings {
  const settings: SyncSettings = {
    endpoint: str(input.endpoint) || undefined,
    bucket: str(input.bucket),
    region: str(input.region) || "auto",
    accessKeyId: str(input.accessKeyId),
    secretAccessKey: str(input.secretAccessKey),
    ...(str(input.sessionToken) ? { sessionToken: str(input.sessionToken) } : {}),
    prefix: str(input.prefix) || "offeru",
    pathStyle: typeof input.pathStyle === "boolean" ? input.pathStyle : undefined,
    passphrase: typeof input.passphrase === "string" ? input.passphrase : "",
  };
  if (!settings.bucket || !settings.accessKeyId || !settings.secretAccessKey || !settings.passphrase) {
    throw new CoreError("导出里的同步设置不完整，没有恢复");
  }
  return settings;
}

const STATUS_OF_SYNC: Record<string, number> = {
  config: 400,
  passphrase: 400,
  format: 422,
  decrypt: 422,
  auth: 401,
  network: 502,
  http: 502,
  locked: 409,
  conflict: 409,
};

function controller(c: Context<AppEnv>): SyncController | null {
  return (c.get("deps") as { sync?: SyncController }).sync ?? null;
}

async function guarded(c: Context<AppEnv>, run: (sync: SyncController) => Promise<unknown>) {
  const sync = controller(c);
  if (!sync) return c.json({ detail: "这个运行环境没有开启同步", code: "unsupported" }, 501);
  try {
    return c.json(await run(sync) as object);
  } catch (error) {
    const code = (error as { name?: string; code?: string }).name === "SyncError" ? (error as { code: string }).code : "";
    if (!code) throw error;
    return c.json({ detail: (error as Error).message, code: `sync_${code}` }, (STATUS_OF_SYNC[code] ?? 500) as 400);
  }
}

function unsupported(c: Context<AppEnv>, detail: string) {
  return c.json({ detail, code: "unsupported" }, 501);
}

export function registerSync(app: Hono<AppEnv>): void {
  app.get("/api/sync/status", (c) => guarded(c, (sync) => sync.status()));
  app.post("/api/sync/configure", async (c) => {
    const body = await jsonBody(c);
    return guarded(c, (sync) => sync.configure(typeof body === "object" && body !== null ? body as Record<string, unknown> : {}));
  });
  app.post("/api/sync/now", (c) => guarded(c, (sync) => sync.syncNow()));
  app.post("/api/sync/conflicts/resolve", async (c) => {
    requireUserActor(c, "处理同步冲突只能由用户本人操作");
    const sync = controller(c);
    if (!sync || !sync.resolveConflict) return unsupported(c, "这个运行环境不支持同步冲突解决");
    const rawBody = await jsonBody(c).catch(() => ({}));
    const body = (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? rawBody : {}) as Record<string, unknown>;
    const uid = typeof body.uid === "string" ? body.uid.trim() : "";
    const choice = body.choice === "local" || body.choice === "remote" ? body.choice : null;
    if (!uid || !choice) throw new CoreError("需要 uid 和 choice（local / remote）", "invalid");
    return guarded(c, (s) => s.resolveConflict!(uid, choice));
  });
  app.post("/api/sync/diagnose-cors", async (c) => {
    const sync = controller(c);
    if (!sync || !sync.diagnoseCors) return unsupported(c, "这个运行环境不支持 CORS 诊断");
    const rawBody = await jsonBody(c).catch(() => ({}));
    const body = (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? rawBody : {}) as Record<string, unknown>;
    const input = {
      ...body,
      ...(typeof body.origin === "string" && body.origin.trim() ? {} : { origin: c.req.header("origin") ?? "" }),
    };
    return guarded(c, async (s) => {
      try {
        return await s.diagnoseCors!(input);
      } catch (cause) {
        if (cause instanceof Error && (cause as { name?: string }).name !== "SyncError") {
          throw new CoreError(cause.message, "invalid");
        }
        throw cause;
      }
    });
  });
}
