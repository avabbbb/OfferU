// Cloudflare Worker entry: static frontend + an optional, stateless LLM relay.
//
// Zero server state by design: no D1 / KV / Durable Objects / R2. The user's
// data lives in their browser (the in-page Hono app over IndexedDB, see
// frontend/src/lib/local) or in the desktop companion's SQLite. The Worker
// only:
//   1. serves frontend/dist through the ASSETS binding (SPA fallback is
//      configured in wrangler.toml);
//   2. relays model calls the browser cannot make itself because the provider
//      sends no CORS headers: POST /llm-proxy (GET only for .../models), the target URL in
//      X-OfferU-LLM-URL, the user's own key in the request's Authorization /
//      x-api-key header. The response streams straight back. Nothing is
//      logged or stored; the target host must be a known provider endpoint so
//      this is not an open proxy;
//   3. answers /api/health, and 501 for any other /api/* (data APIs run in the
//      page, never here). wrangler.toml runs this script first only for /llm-proxy,
//      so /api/* reaches it only as a fallback (a non-navigation request matching no
//      static file); the web page itself never calls /api/* over the network.
//
// No node:* imports: this bundles for workerd without nodejs_compat.

import {
  FORWARD_REQUEST_HEADERS,
  FORWARD_RESPONSE_HEADERS,
  LLM_PROXY_MAX_BODY_BYTES,
  RELAY_PATH_HOSTS,
  relayAllowed,
  relayHosts,
  validateLlmProxyTarget,
} from "@offeru/core";

export { RELAY_PATH_HOSTS, relayAllowed, relayHosts };

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** Optional comma-separated extra hosts the relay may reach (e.g. a self-hosted gateway). */
  LLM_PROXY_EXTRA_HOSTS?: string;
  /** "off" disables the relay entirely. */
  LLM_PROXY?: string;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

export async function relayLlm(request: Request, env: Env): Promise<Response> {
  if (env.LLM_PROXY === "off") return json(404, { detail: "模型转发已关闭", code: "unsupported" });
  // POST for completions; GET only for the model list (settings → 获取模型).
  if (request.method !== "POST" && request.method !== "GET") return json(405, { detail: "只支持 POST / GET", code: "invalid" });
  // Same-origin only: the page served by this Worker. Browsers send Origin on POST fetches.
  const origin = request.headers.get("origin");
  const self = new URL(request.url).origin;
  if (origin && origin !== self) return json(403, { detail: "只转发本站页面的请求", code: "forbidden" });

  // Worker stays strictly https-only (never allowLoopbackHttp).
  const check = validateLlmProxyTarget(
    request.headers.get("x-offeru-llm-url") || "",
    request.method,
    env.LLM_PROXY_EXTRA_HOSTS,
  );
  if (!check.ok) return json(check.status, { detail: check.detail, code: check.code });
  const length = Number(request.headers.get("content-length") || 0);
  if (length > LLM_PROXY_MAX_BODY_BYTES) return json(413, { detail: "请求体太大", code: "invalid" });

  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const upstream = await fetch(check.target.toString(), {
    method: request.method,
    headers,
    body: request.method === "POST" ? request.body : undefined,
    redirect: "manual",
  });
  const out = new Headers({ "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/llm-proxy") return relayLlm(request, env);
    if (url.pathname === "/api/health") {
      return json(200, { status: "ok", service: "OfferU", runtime: "worker", storage: "none", data: "browser" });
    }
    if (url.pathname.startsWith("/api/")) {
      return json(501, { detail: "网页版的数据在你的浏览器里，由页面内的本地后端处理；服务器不保存任何数据", code: "unsupported" });
    }
    return env.ASSETS.fetch(request);
  },
};
