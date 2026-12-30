// Pure-TS policy for the stateless /llm-proxy relay (shared by Cloudflare Worker and Vite dev).
// Zero Node built-ins: safe for workerd, browsers, and Node.

import { PROVIDER_PRESETS } from "./llm-presets";

export const FORWARD_REQUEST_HEADERS = [
  "authorization",
  "x-api-key",
  "x-opencode-session",
  "anthropic-version",
  "anthropic-beta",
  "content-type",
  "accept",
] as const;

export const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "retry-after",
  "x-request-id",
  "request-id",
] as const;

export const LLM_PROXY_MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Gateways that send no CORS on their completion endpoints (OpenCode Zen answers preflight with 404).
 * Always path-restricted even when a preset references the same hostname.
 */
export const RELAY_PATH_HOSTS: Record<string, readonly string[]> = {
  "opencode.ai": ["/zen/", "/inference/"],
};

export interface LlmProxyTargetOptions {
  /** Allow http: loopback targets ONLY when explicitly listed in extra hosts (Vite dev testing). */
  allowLoopbackHttp?: boolean;
}

export type LlmProxyValidationResult =
  | { ok: true; target: URL }
  | { ok: false; status: 400 | 403 | 405; detail: string; code: "invalid" | "forbidden" };

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function parseExtraHosts(extra = ""): Set<string> {
  return new Set(extra.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean));
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]";
}

function matchesHostList(hosts: Set<string>, target: URL): boolean {
  return hosts.has(target.hostname.toLowerCase()) || hosts.has(target.host.toLowerCase());
}

/** Hosts of the built-in provider presets (https only; path-restricted hosts stay out). */
export function relayHosts(extra = ""): Set<string> {
  const hosts = new Set<string>(["api.anthropic.com"]);
  for (const preset of PROVIDER_PRESETS) {
    try {
      const url = new URL(preset.default_base_url);
      const hostname = url.hostname.toLowerCase();
      if (url.protocol === "https:" && !hasOwn(RELAY_PATH_HOSTS, hostname)) hosts.add(hostname);
    } catch { /* custom preset has no default URL */ }
  }
  for (const host of parseExtraHosts(extra)) hosts.add(host);
  return hosts;
}

/** True when the relay may reach this URL (preset host, extra host, or an allowed gateway path). */
export function relayAllowed(target: URL, extra = ""): boolean {
  if (matchesHostList(relayHosts(extra), target)) return true;
  const hostname = target.hostname.toLowerCase();
  const prefixes = hasOwn(RELAY_PATH_HOSTS, hostname) ? RELAY_PATH_HOSTS[hostname] : undefined;
  return !!prefixes && prefixes.some((prefix) => target.pathname.startsWith(prefix));
}

/** Validate HTTP method, target URL, protocol, credentials, and host/path allowlist for /llm-proxy. */
export function validateLlmProxyTarget(
  rawUrl: string,
  method: string,
  extra = "",
  options: LlmProxyTargetOptions = {},
): LlmProxyValidationResult {
  const upperMethod = String(method || "").toUpperCase();
  if (upperMethod !== "POST" && upperMethod !== "GET") {
    return { ok: false, status: 405, detail: "只支持 POST / GET", code: "invalid" };
  }

  let target: URL;
  try {
    target = new URL(rawUrl || "");
  } catch {
    return { ok: false, status: 400, detail: "缺少 X-OfferU-LLM-URL", code: "invalid" };
  }

  if (target.username || target.password) {
    return { ok: false, status: 400, detail: "只转发 https 模型接口", code: "invalid" };
  }

  if (target.protocol !== "https:") {
    const loopbackAllowed = target.protocol === "http:"
      && options.allowLoopbackHttp === true
      && isLoopbackHost(target.hostname);
    if (!loopbackAllowed) {
      return { ok: false, status: 400, detail: "只转发 https 模型接口", code: "invalid" };
    }
    if (!matchesHostList(parseExtraHosts(extra), target)) {
      return { ok: false, status: 403, detail: `不转发到 ${target.hostname}：只支持内置的模型服务商`, code: "forbidden" };
    }
  }

  if (upperMethod === "GET" && !/\/models\/?$/.test(target.pathname)) {
    return { ok: false, status: 405, detail: "GET 只用于获取模型列表", code: "invalid" };
  }

  if (!relayAllowed(target, extra)) {
    return { ok: false, status: 403, detail: `不转发到 ${target.hostname}：只支持内置的模型服务商`, code: "forbidden" };
  }

  return { ok: true, target };
}
