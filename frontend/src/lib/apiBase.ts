import { isCompanionServedRuntime, isLocalWebRuntime } from "@/lib/local/mode";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEFAULT_API_BASE = "http://127.0.0.1:8766";
const AUTHORITY_PORT_RE = /^(?:\[[^\]]+\]|[^:/?#]+):(\d+)$/;

export interface NormalizeLoopbackOriginOptions {
  allowHttps?: boolean;
  allowTauriHost?: boolean;
  requireExplicitPort?: boolean;
}

export function normalizeLoopbackOrigin(
  value: unknown,
  options: NormalizeLoopbackOriginOptions = {},
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const allowHttps = options.allowHttps ?? true;
  const allowTauriHost = options.allowTauriHost ?? true;
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "http:" && !(allowHttps && protocol === "https:")) return null;
    if (parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.toLowerCase();
    const isAllowedHost = LOOPBACK_HOSTS.has(hostname) || (allowTauriHost && hostname === "tauri.localhost");
    if (!isAllowedHost) return null;

    const authority = trimmed.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
    const explicitPortMatch = AUTHORITY_PORT_RE.exec(authority);
    if (explicitPortMatch) {
      const explicitPort = Number(explicitPortMatch[1]);
      if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) return null;
    } else if (options.requireExplicitPort) {
      return null;
    }

    if (parsed.port) {
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveApiBase(): string {
  // Companion-hosted or in-page local-web builds talk to same-origin /api/*.
  if (isCompanionServedRuntime() || isLocalWebRuntime()) return "";
  const configured = normalizeLoopbackOrigin(
    import.meta.env.VITE_API_URL || process.env.NEXT_PUBLIC_API_URL,
  );
  if (configured) return configured;
  return DEFAULT_API_BASE;
}
