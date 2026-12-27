export const DEFAULT_OFFERU_SERVER_URL = "http://127.0.0.1:8766";
export const DEFAULT_OFFERU_FRONTEND_PORT = "7410";
export const DEFAULT_OFFERU_FRONTEND_URL = `http://127.0.0.1:${DEFAULT_OFFERU_FRONTEND_PORT}`;
/** 网页版 OfferU（Cloudflare 部署），扩展 popup 的「打开 OfferU」按钮打开它。 */
export const OFFERU_WEB_APP_URL = "https://offeru.avabbbb.com/";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "tauri.localhost"]);
/** Old local ports that never served the backend (or served the old web UI): migrate to 8766. */
const LEGACY_DEAD_LOCAL_PORTS = new Set(["8080", "8000", "7410"]);
const MIN_LOCAL_PORT = 1024;
const MAX_LOCAL_PORT = 65535;

function verifiedLocalPort(raw: string): number | null {
  if (!raw) return null; // implicit :80 is a legacy dead default
  if (LEGACY_DEAD_LOCAL_PORTS.has(raw)) return null;
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < MIN_LOCAL_PORT || port > MAX_LOCAL_PORT) return null;
  return port;
}

export function normalizeOfferUServerUrl(input: unknown): string {
  const value = typeof input === "string" && input.trim()
    ? input.trim()
    : DEFAULT_OFFERU_SERVER_URL;
  try {
    const parsed = new URL(value);
    if (!/^https?:$/i.test(parsed.protocol)) {
      return DEFAULT_OFFERU_SERVER_URL;
    }
    const host = parsed.hostname.toLowerCase();
    if (LOCAL_HOSTS.has(host)) {
      if (parsed.protocol !== "http:" || host === "tauri.localhost") {
        return DEFAULT_OFFERU_SERVER_URL;
      }
      // Verified local custom ports (1024..65535) are preserved and localhost is
      // canonicalized to 127.0.0.1; dead legacy defaults keep migrating to 8766.
      const port = verifiedLocalPort(parsed.port);
      if (port === null) return DEFAULT_OFFERU_SERVER_URL;
      return `http://127.0.0.1:${port}`;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_OFFERU_SERVER_URL;
  }
}

/** The desktop web UI has one supported local port; stale custom values fail closed. */
export function normalizeOfferUFrontendPort(_input: unknown): string {
  return DEFAULT_OFFERU_FRONTEND_PORT;
}
