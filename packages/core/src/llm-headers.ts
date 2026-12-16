// Protocol headers for BYOK endpoints that need more than a plain
// `Authorization: Bearer`: OpenCode Go (`/inference/go/...`, legacy `/zen/go/...`)
// rejects inference requests without a stable `x-opencode-session` header
// (400 MissingSessionID). The session id lives for this process only; a
// user-configured header with the same name always wins.

const OPENCODE_SESSION_HEADER = "x-opencode-session";
let opencodeSessionId = "";

/** True for OpenCode Go model endpoints (Console Go and legacy Zen Go paths). */
export function isOpencodeGoUrl(baseUrl: string): boolean {
  try {
    const url = new URL(String(baseUrl || "").trim());
    return url.protocol === "https:" && url.hostname.toLowerCase() === "opencode.ai"
      && /^\/(?:inference|zen)\/go(?:\/|$)/.test(url.pathname);
  } catch {
    return false;
  }
}

function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers || {}).some((key) => key.toLowerCase() === lower);
}

/** Extra request headers implied by the endpoint URL; configured headers take precedence. */
export function llmProtocolHeaders(baseUrl: string, configured?: Record<string, string>): Record<string, string> {
  if (!isOpencodeGoUrl(baseUrl) || hasHeader(configured, OPENCODE_SESSION_HEADER)) return {};
  if (!opencodeSessionId) {
    const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    opencodeSessionId = cryptoApi?.randomUUID
      ? `offeru-${cryptoApi.randomUUID()}`
      : `offeru-${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
  }
  return { [OPENCODE_SESSION_HEADER]: opencodeSessionId };
}
