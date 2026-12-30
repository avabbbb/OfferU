import { Hono, type Context } from "hono";
import { isCoreError, setReportedTimeZone, syncUserTimeZoneFromStore, USER_ACTOR, withHotCache, ModelCallLimiter, limitLlm, MemoryAgentRunStore } from "@offeru/core";

import { BodyTooLarge, STATUS_OF, jsonBody, type AppDeps, type AppEnv } from "./app-context";
import { registerRoutes } from "./routes";
import { executeCanvasBatch } from "./routes/agent-canvas";
import { TOOL_NAMES } from "./tools";
import { EXTENSION_ALLOW_PATHS, ExtensionApprovals, classifyExtensionWrite } from "./extension-gate";

export { STATUS_OF, jsonBody, type AppDeps, type AppEnv };

const BRIDGE_ORIGIN = /^https:\/\/(?:offeru\.avabbbb\.com|offeru-showcase\.pages\.dev|[a-z0-9-]+\.offeru-showcase\.pages\.dev)$/;

const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]|tauri\.localhost)(?::(\d{1,5}))?$/i;

export function isAllowedLoopbackHost(host: string | undefined | null): boolean {
  if (!host) return false;
  const trimmed = host.trim();
  const match = LOOPBACK_HOST_HEADER_RE.exec(trimmed);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  }
  return true;
}

export function isBridgeOrigin(origin: string | undefined | null): boolean {
  return Boolean(origin && BRIDGE_ORIGIN.test(origin));
}

/** Constant-time comparison for local secrets (length is not secret; contents are). */
function sameSecret(supplied: string, expected: string): boolean {
  if (!supplied || supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < supplied.length; i += 1) diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** The writes an extension's ingest token makes without asking; derived from the gate allowlist (extension-gate.ts). */
export const INGEST_TOKEN_ROUTES = [
  ...[...EXTENSION_ALLOW_PATHS].map((path) => `POST ${path}`),
  "POST /api/tools/save (new deadline event)",
] as const;
export { ingestTokenAllows, classifyExtensionWrite } from "./extension-gate";

export function allowOrigin(origin: string | undefined | null): boolean {
  if (isBridgeOrigin(origin)) return true;
  if (!origin) return false;
  if (origin === "tauri://localhost" || origin === "http://tauri.localhost" || origin === "https://tauri.localhost") return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:")
      && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]");
  } catch {
    return false;
  }
}

/** x-offeru-actor is percent-encoded by the workbench (Python: unquote); missing = the user. */
function parseActor(header: string | undefined): { actor: string; explicit: boolean } {
  if (!header || !header.trim()) return { actor: USER_ACTOR, explicit: false };
  try {
    const decoded = decodeURIComponent(header).trim();
    return decoded ? { actor: decoded, explicit: true } : { actor: USER_ACTOR, explicit: false };
  } catch {
    const trimmed = header.trim();
    return trimmed ? { actor: trimmed, explicit: true } : { actor: USER_ACTOR, explicit: false };
  }
}

/** Deps whose llm factory already goes through the shared model-call limiter. */
const limitedDeps = new WeakSet<AppDeps>();

/**
 * One model-request budget per provider for everything this app runs (Agent turns, evaluate,
 * tailor, HTTP tools): wrap the llm factory once, in place, so agentHost(deps) and every route
 * that reads deps.llm share it.
 */
function limitModelCalls(deps: AppDeps): void {
  if (!deps.llm || limitedDeps.has(deps)) return;
  limitedDeps.add(deps);
  const limiter = deps.modelCalls ?? new ModelCallLimiter();
  deps.modelCalls = limiter;
  const factory = deps.llm;
  deps.llm = (choice) => {
    const client = factory(choice);
    return client ? limitLlm(client, limiter) : client;
  };
}

const isExtensionOrigin = (origin: string | undefined | null): boolean =>
  Boolean(origin && (origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://")));

/** Extension CORS applies to /api/* except /api/pairing (and its subpaths), which must never be readable by an extension. */
const extensionCorsAllowed = (path: string): boolean =>
  path.startsWith("/api/") && path !== "/api/pairing" && !path.startsWith("/api/pairing/");

/** 403 for an extension without a valid ingest token: what is wrong and how to fix it (the workbench pairs it). */
function needsPairingDetail(host?: string): string {
  const safeHost = host && isAllowedLoopbackHost(host) ? host.trim() : "127.0.0.1:8766";
  return `插件还没和本机 OfferU 配对（或采集 Token 已变化）：打开一次本机 OfferU 页面（http://${safeHost}）会自动配对，然后再试`;
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Transparent L1 hot-memory cache for SQLite (Node); skipped for IndexedDB (single source in BrowserDemoStore) and stateless Worker.
  if (deps.storage !== "none" && deps.storage !== "indexeddb" && deps.store) {
    deps.store = withHotCache(deps.store);
  }
  if (deps.storage !== "none") {
    deps.agentRuns ??= new MemoryAgentRunStore();
    deps.canvasBatch ??= (input) => executeCanvasBatch(deps, input);
  }
  limitModelCalls(deps);
  const approvals = deps.ingestToken ? new ExtensionApprovals(deps.storage !== "none" ? deps.store : null, Date.now, deps.extensionStore ?? null) : null;

  app.use("*", async (c, next) => {
    c.set("deps", deps);
    const parsedActor = parseActor(c.req.header("x-offeru-actor"));
    c.set("actor", parsedActor.actor);
    c.set("actorExplicit", parsedActor.explicit);
    const origin = c.req.header("origin");
    if (c.req.method === "OPTIONS") {
      const headers: Record<string, string> = { Vary: "Origin" };
      if (allowOrigin(origin)) {
        Object.assign(headers, {
          "Access-Control-Allow-Origin": origin!,
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-OfferU-Actor, X-OfferU-Pairing, X-OfferU-Ingest-Token, X-OfferU-TZ, Authorization",
          "Access-Control-Max-Age": "600",
          "Access-Control-Allow-Private-Network": "true",
        });
      } else if (origin && isExtensionOrigin(origin) && extensionCorsAllowed(c.req.path)) {
        Object.assign(headers, {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-OfferU-Ingest-Token, X-OfferU-Actor, X-OfferU-TZ",
          "Access-Control-Max-Age": "600",
        });
      }
      return c.body(null, 204, headers);
    }
    // 用户时区以档案 profile.timezone 为准：每个请求前从库里同步（别的进程 / CLI 改了也立即跟上）。
    if (deps.storage !== "none" && deps.store && c.req.path.startsWith("/api/")) {
      await syncUserTimeZoneFromStore(deps.store);
    }
    // 浏览器上报的时区（工作台每个请求带 X-OfferU-TZ）：档案没设时区时按它算「今天」，排在 OFFERU_TZ / TZ 之前。
    const reportedTz = c.req.header("x-offeru-tz");
    if (reportedTz) setReportedTimeZone(reportedTz); // 无效名不生效（返回 false），保持上一次的值
    await next();
    if (allowOrigin(origin)) {
      c.res.headers.set("Access-Control-Allow-Origin", origin!);
      c.res.headers.append("Vary", "Origin");
      // 导出全部数据 returns its summary in a header; a web page paired to this companion must be able to read it.
      c.res.headers.set("Access-Control-Expose-Headers", "X-OfferU-Export");
    } else if (origin && isExtensionOrigin(origin) && extensionCorsAllowed(c.req.path)) {
      c.res.headers.set("Access-Control-Allow-Origin", origin);
      c.res.headers.append("Vary", "Origin");
    }
  });

  // Web / showcase pages may only reach the local backend with the pairing token.
  // /api/health is read-only probe; /api/ui/pair trades a one-time high-entropy code minted by `offeru start`.
  app.use("/api/*", async (c, next) => {
    const origin = c.req.header("origin");
    const writes = c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS";
    // Cross-site writes never reach any /api route (tools, login windows, task control). This is a
    // CSRF guard, not the extension auth: extensions are allowed through only with the ingest token.
    if (writes && origin) {
      const extension = origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://");
      if (extension) {
        const supplied = c.req.header("x-offeru-ingest-token") || "";
        if (!deps.ingestToken || !sameSecret(supplied, deps.ingestToken())) {
          return c.json({ detail: needsPairingDetail(c.req.header("host")), code: "forbidden", reason: "needs_pairing" }, 403);
        }
        // Least privilege: the ingest token imports jobs (plus the deadline event the extension
        // hangs under a job it just saved). Record writes wait for the user's yes in their own
        // OfferU window; money, mail and wholesale overwrites are never open to an extension.
        const raw = await c.req.text();
        const tier = await classifyExtensionWrite(c.req.method, c.req.path, async () => JSON.parse(raw));
        if (tier === "confirm" && approvals) {
          const pending = await approvals.create(c.req.method, c.req.path, raw);
          if (!pending) return c.json({ detail: "插件排队等确认的请求太多了，先去 OfferU 处理一下", code: "rate_limited" }, 429);
          return c.json({ status: "pending_approval", approval: pending, detail: "已发到 OfferU，等你在「等你决定」里确认" }, 202);
        }
        if (tier !== "allow") {
          return c.json({ detail: "请求被拒绝：这类操作（花钱、对外发送或整体覆盖数据）不对浏览器插件开放", code: "forbidden" }, 403);
        }
      } else if (!allowOrigin(origin)) {
        return c.json({ detail: "请求被拒绝：写操作只能从本机 OfferU 发起", code: "forbidden" }, 403);
      }
    }
    if (isBridgeOrigin(origin) && c.req.path !== "/api/health" && c.req.path !== "/api/ui/pair") {
      const supplied = c.req.header("x-offeru-pairing") || "";
      if (!deps.pairingToken || !supplied || supplied !== deps.pairingToken()) {
        return c.json({ detail: "请求被拒绝：本机 OfferU 未配对或配对 token 已变化", code: "forbidden" }, 403);
      }
    }
    await next();
  });

  const replayRequest = async (method: string, path: string, body: string) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json" }, body });
    let parsed: unknown = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    return { status: res.status, body: parsed };
  };
  const wantsExpired = (c: Context<AppEnv>): boolean => {
    const value = c.req.query("include_expired");
    return value === "1" || value === "true";
  };

  // HITL for extension writes. The extension reads its request's status; only the user's own
  // OfferU window (or a local process) decides: the token gate above refuses approve/reject/retry/dismiss from an extension.
  // Web / Worker have no extension token, so no queue: an honest empty list and 501 for the rest.
  if (!approvals) {
    const none = (c: Context<AppEnv>) => c.json({ detail: "插件确认队列只在本机 OfferU 里有", code: "unsupported" }, 501);
    app.get("/api/companion/extension-approvals", (c) => c.json({ items: [], ...(wantsExpired(c) ? { expired: [] } : {}) }));
    app.get("/api/companion/extension-approvals/:id", none);
    app.post("/api/companion/extension-approvals/:id/approve", none);
    app.post("/api/companion/extension-approvals/:id/reject", none);
    app.post("/api/companion/extension-approvals/:id/retry", none);
    app.delete("/api/companion/extension-approvals/:id", none);
  } else {
    app.get("/api/companion/extension-approvals", (c) => c.json({
      items: approvals.list(),
      ...(wantsExpired(c) ? { expired: approvals.listExpired() } : {}),
    }));
    app.get("/api/companion/extension-approvals/:id", (c) => {
      const item = approvals.get(c.req.param("id"));
      return item ? c.json(item) : c.json({ detail: "没有这个请求，可能已过期", code: "not_found" }, 404);
    });
    app.post("/api/companion/extension-approvals/:id/approve", async (c) => {
      const outcome = await approvals.approve(c.req.param("id"), replayRequest);
      if (!outcome) return c.json({ detail: "没有这个请求，可能已过期", code: "not_found" }, 404);
      if (!outcome.ran || outcome.item.status !== "approved") return c.json({ ...outcome.item, detail: outcome.item.error ?? `这个请求已经是 ${outcome.item.status}` }, 409);
      return c.json({ ...outcome.item, result: outcome.result });
    });
    app.post("/api/companion/extension-approvals/:id/reject", (c) => {
      const item = approvals.reject(c.req.param("id"));
      return item ? c.json(item) : c.json({ detail: "没有这个请求，可能已过期", code: "not_found" }, 404);
    });
    app.post("/api/companion/extension-approvals/:id/retry", async (c) => {
      const id = c.req.param("id");
      const raw = await jsonBody(c);
      const execute = typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>).execute === true;
      const out = approvals.retry(id);
      if (!out) return c.json({ detail: "没有这个请求，可能已过期", code: "not_found" }, 404);
      if (out.full) return c.json({ ...out.item, detail: "等确认的请求已达上限（20），先处理现有请求再重试", code: "rate_limited" }, 429);
      if (!out.retried) return c.json({ ...out.item, detail: `这个请求已经是 ${out.item.status}，只有 expired / failed 可以重试` }, 409);
      if (!execute) return c.json(out.item);
      const outcome = await approvals.approve(id, replayRequest);
      if (!outcome) return c.json({ detail: "没有这个请求，可能已过期", code: "not_found" }, 404);
      if (!outcome.ran || outcome.item.status !== "approved") return c.json({ ...outcome.item, detail: outcome.item.error ?? `这个请求已经是 ${outcome.item.status}` }, 409);
      return c.json({ ...outcome.item, result: outcome.result });
    });
    app.delete("/api/companion/extension-approvals/:id", (c) => {
      const id = c.req.param("id");
      const out = approvals.dismiss(id);
      if (!out) return c.json({ detail: "没有这个请求，可能已过期", code: "not_found" }, 404);
      if (!out.removed) return c.json({ ...out.item, detail: `这个请求已经是 ${out.item.status}，只有 expired / failed 可以清除` }, 409);
      return c.json({ ok: true, id, removed: true });
    });
  }

  // Companion-only write path: web/Worker answer 501 honestly instead of 404.
  if (!deps.ingestToken) {
    app.post("/api/companion/ingest/jobs", (c) => c.json({ detail: "采集写入只在本机 OfferU 里可用", code: "unsupported" }, 501));
  }

  // The extension's 「检查连接」: a read-only probe of its ingest token (the CSRF gate above only checks writes).
  app.get("/api/companion/ingest/check", (c) => {
    if (!deps.ingestToken) return c.json({ ok: false, detail: "采集写入只在本机 OfferU 里可用", code: "unsupported" }, 501);
    const supplied = c.req.header("x-offeru-ingest-token") || "";
    if (!supplied || !sameSecret(supplied, deps.ingestToken())) {
      return c.json({ ok: false, detail: needsPairingDetail(c.req.header("host")), code: "forbidden", reason: "needs_pairing" }, 403);
    }
    return c.json({ ok: true });
  });

  app.get("/api/pairing", (c) => {
    const host = c.req.header("host");
    if (host !== undefined && !isAllowedLoopbackHost(host)) {
      return c.json({ detail: "配对信息只给本机 Host" }, 403);
    }
    const origin = c.req.header("origin");
    if (!deps.pairingToken || (origin && !allowOrigin(origin)) || isBridgeOrigin(origin)) {
      return c.json({ detail: "配对信息只给本机页面" }, 403);
    }
    return c.json({
      token: deps.pairingToken(),
      ingest_token: deps.ingestToken?.(),
      backend: `http://${host && isAllowedLoopbackHost(host) ? host.trim() : "127.0.0.1:8766"}`,
    });
  });

  app.get("/api/health", (c) => {
    const info = deps.runtimeInfo;
    const body: Record<string, unknown> = {
      status: "ok",
      service: "OfferU",
      runtime: deps.runtime,
      version: info?.appVersion ?? "0.1.0",
      storage: deps.storage,
      tools: TOOL_NAMES,
    };
    if (info) {
      // The desktop shell matches these against what it launched (runtimeIdentityApi.matchesDesktopRuntimeIdentity).
      const identity = info.identity();
      Object.assign(body, {
        build_mode: info.buildMode,
        runtime_mode: info.runtimeMode,
        runtime_instance_id: identity.runtime_instance_id,
        build_identity: identity,
      });
    }
    if (deps.startupRecovery) body.startup_recovery = deps.startupRecovery;
    return c.json(body);
  });

  registerRoutes(app);

  app.notFound((c) => c.json({ detail: "Not found" }, 404));

  app.onError((cause, c) => {
    if (cause instanceof SyntaxError) return c.json({ detail: "请求体不是合法 JSON", code: "invalid" }, 400);
    if (cause instanceof BodyTooLarge) return c.json({ detail: cause.message, code: "invalid" }, 413);
    if (isCoreError(cause)) return c.json({ detail: cause.message, code: cause.code }, STATUS_OF[cause.code] as 400);
    console.error(cause);
    return c.json({ detail: "服务器内部错误", code: "internal" }, 500);
  });

  return app;
}
