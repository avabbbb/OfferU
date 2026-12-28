// Build mode of the web app.
//   local-web : the Cloudflare Worker / static build. /api/* is answered in the page by the
//               backend-ts Hono app over IndexedDB (see backend.ts); nothing is stored server-side.
//               When served directly by a local Node/SQLite companion (confirmed via strict
//               same-origin GET /api/health), main.tsx sets companionServedRuntime=true so the page
//               talks straight to SQLite and skips IndexedDB.
//   (unset)   : desktop (Tauri) and dev against the companion: /api/* goes to the real local server.
export const OFFERU_MODE: string = import.meta.env.VITE_OFFERU_MODE || "";
export const LOCAL_WEB = OFFERU_MODE === "local-web";
export const APP_VERSION: string = import.meta.env.VITE_APP_VERSION || "0.2.0";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const JSON_CONTENT_TYPE_RE = /^application\/json(?:\s*;|$)/i;

let companionServedRuntime = false;

export function setCompanionServedRuntime(value: boolean): void {
  companionServedRuntime = value;
}

export function isCompanionServedRuntime(): boolean {
  return companionServedRuntime;
}

export function isLocalWebRuntime(): boolean {
  return LOCAL_WEB && !companionServedRuntime;
}

/** Strict same-origin /api/health check distinguishing a Node/SQLite companion from Worker/Vite/static hosting. */
export async function probeCompanionServedRuntime(
  timeoutMs = 400,
  hostname = typeof window !== "undefined" ? window.location.hostname : "",
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<boolean> {
  if (!hostname || !LOOPBACK_HOSTS.has(hostname.toLowerCase())) return false;
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn("/api/health", {
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const contentType = (response.headers.get("content-type") ?? "").trim();
    if (!JSON_CONTENT_TYPE_RE.test(contentType)) return false;
    const payload = (await response.json()) as { runtime?: unknown; storage?: unknown } | null;
    return payload?.runtime === "node" && payload?.storage === "sqlite";
  } catch {
    return false;
  } finally {
    globalThis.clearTimeout(timer);
  }
}
