// Optional local bridge for the hosted web build (offeru.avabbbb.com) and static showcase.
// When paired, every same-origin /api/* call is forwarded to the user's loopback OfferU
// companion (default 127.0.0.1:8766, or an explicit loopback port/origin) with X-OfferU-Pairing,
// so CLI / external Agents and the web UI share the exact same local offeru.db in real time —
// no server storage and no S3/R2 needed.

import { normalizeLoopbackOrigin } from "@/lib/apiBase";

export const LOCAL_BRIDGE_BASE = "http://127.0.0.1:8766";

const BRIDGE_TOKEN_KEY = "offeru.local_bridge_token";
const BRIDGE_AUTH_KEY = "offeru.local_bridge_auth";
const BRIDGE_BASE_KEY = "offeru.local_bridge_base";
const PORT_DIGITS_RE = /^\d{1,5}$/;

export type BridgeState = {
  active: boolean;
  checking: boolean;
  version: string;
  error: string;
};

let token = "";
let authToken = "";
let activeBase = LOCAL_BRIDGE_BASE;
let state: BridgeState = { active: false, checking: false, version: "", error: "" };
const listeners = new Set<() => void>();

export function normalizeBridgeOrigin(value: unknown): string | null {
  return normalizeLoopbackOrigin(value, { allowHttps: false, allowTauriHost: false });
}

export function bridgeBase(): string {
  return activeBase;
}

function parseBridgePort(rawPort: string): string | null {
  const trimmed = rawPort.trim();
  if (!PORT_DIGITS_RE.test(trimmed)) return null;
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return normalizeBridgeOrigin(`http://127.0.0.1:${port}`);
}

function readBridgeBaseFromParams(params: URLSearchParams): { base: string | null; invalid: boolean } {
  const companion = params.get("companion");
  if (companion !== null) {
    const normalized = normalizeBridgeOrigin(companion);
    return normalized ? { base: normalized, invalid: false } : { base: null, invalid: true };
  }
  const port = params.get("port");
  if (port !== null) {
    const normalized = parseBridgePort(port);
    return normalized ? { base: normalized, invalid: false } : { base: null, invalid: true };
  }
  return { base: null, invalid: false };
}

/** Extract a validated loopback companion origin from `?companion=` or `?port=` in search or HashRouter fragment. */
export function parseBridgeBaseFromSearch(search: string, hash = ""): string | null {
  const hashQueryIdx = hash.indexOf("?");
  if (hashQueryIdx >= 0) {
    const fromHash = readBridgeBaseFromParams(new URLSearchParams(hash.slice(hashQueryIdx + 1)));
    if (fromHash.invalid) return null;
    if (fromHash.base) return fromHash.base;
  }
  const fromSearch = readBridgeBaseFromParams(new URLSearchParams(search.startsWith("?") ? search.slice(1) : search));
  if (fromSearch.invalid) return null;
  return fromSearch.base;
}

function resolveBridgeBaseOption(base?: string): string {
  if (base === undefined) return activeBase;
  const normalized = normalizeBridgeOrigin(base);
  if (!normalized) {
    throw new Error("无效的本机伴侣地址，只允许 http://127.0.0.1 / localhost / [::1] 及有效端口（1–65535）。");
  }
  return normalized;
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function saveTokens(pairing: string, auth: string, base: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(BRIDGE_TOKEN_KEY, pairing);
    if (auth) store.setItem(BRIDGE_AUTH_KEY, auth);
    else store.removeItem(BRIDGE_AUTH_KEY);
    if (base && base !== LOCAL_BRIDGE_BASE) store.setItem(BRIDGE_BASE_KEY, base);
    else store.removeItem(BRIDGE_BASE_KEY);
  } catch {
    // ignore quota / private mode restrictions
  }
}

function clearSavedTokens(): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(BRIDGE_TOKEN_KEY);
    store.removeItem(BRIDGE_AUTH_KEY);
    store.removeItem(BRIDGE_BASE_KEY);
  } catch {
    // ignore
  }
}

function publish(next: Partial<BridgeState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export function subscribeBridge(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getBridgeState(): BridgeState {
  return state;
}

export function bridgeActive(): boolean {
  return state.active;
}

export function bridgeHeaders(): Record<string, string> {
  return state.active && token ? { "X-OfferU-Pairing": token } : {};
}

export function bridgeAuthToken(): string {
  return state.active ? (authToken || token) : "";
}

export function hasSavedBridgeToken(): boolean {
  return Boolean(storage()?.getItem(BRIDGE_TOKEN_KEY));
}

function parseBridgeInputWithOrigin(
  raw: string,
): { kind: "code" | "token"; value: string; base?: string; explicitBase: boolean; invalidBase?: boolean } {
  const trimmed = raw.trim();
  const urlMatch = trimmed.match(/#\/pair\/([A-Za-z0-9_-]+)/);
  if (urlMatch) {
    let base: string | undefined;
    let explicitBase = false;
    let invalidBase = false;
    try {
      const parsedUrl = new URL(trimmed);
      const hashQueryIdx = parsedUrl.hash.indexOf("?");
      const hashParams = hashQueryIdx >= 0
        ? readBridgeBaseFromParams(new URLSearchParams(parsedUrl.hash.slice(hashQueryIdx + 1)))
        : { base: null, invalid: false };
      const searchParams = readBridgeBaseFromParams(parsedUrl.searchParams);
      if (hashParams.invalid || searchParams.invalid) {
        explicitBase = true;
        invalidBase = true;
      } else if (hashParams.base) {
        base = hashParams.base;
        explicitBase = true;
      } else if (searchParams.base) {
        base = searchParams.base;
        explicitBase = true;
      } else {
        const fromOrigin = normalizeBridgeOrigin(parsedUrl.origin);
        if (fromOrigin) {
          base = fromOrigin;
          explicitBase = true;
        }
      }
    } catch {
      // Relative fragment or partial URL without origin; keep default base.
    }
    return { kind: "code", value: urlMatch[1], ...(base ? { base } : {}), explicitBase, ...(invalidBase ? { invalidBase: true } : {}) };
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { pairing_token?: unknown; token?: unknown; backend?: unknown };
      const extracted = typeof parsed.pairing_token === "string"
        ? parsed.pairing_token.trim()
        : typeof parsed.token === "string"
          ? parsed.token.trim()
          : "";
      if (extracted) {
        if (typeof parsed.backend === "string" && parsed.backend.trim()) {
          const normalized = normalizeBridgeOrigin(parsed.backend);
          if (!normalized) {
            return { kind: "token", value: extracted, explicitBase: true, invalidBase: true };
          }
          return { kind: "token", value: extracted, base: normalized, explicitBase: true };
        }
        return { kind: "token", value: extracted, explicitBase: false };
      }
    } catch {
      // fall through to raw token handling
    }
  }
  if (/^[A-Za-z0-9_-]{12,23}$/.test(trimmed)) return { kind: "code", value: trimmed, explicitBase: false };
  return { kind: "token", value: trimmed, explicitBase: false };
}

export function parseBridgeInput(raw: string): { kind: "code" | "token"; value: string; base?: string } {
  const parsed = parseBridgeInputWithOrigin(raw);
  if (parsed.base && parsed.base !== LOCAL_BRIDGE_BASE) {
    return { kind: parsed.kind, value: parsed.value, base: parsed.base };
  }
  return { kind: parsed.kind, value: parsed.value };
}

export async function probeLocalBridge(timeoutMs = 1800, base?: string): Promise<{ available: boolean; version?: string; base?: string }> {
  publish({ checking: true, error: "" });
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  let targetBase = LOCAL_BRIDGE_BASE;
  try {
    targetBase = resolveBridgeBaseOption(base);
    const response = await fetch(`${targetBase}/api/health`, {
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.service !== "OfferU" || (payload?.runtime !== "python" && payload?.runtime !== "node")) {
      const host = new URL(targetBase).host;
      publish({ checking: false, error: `本机 ${host} 有响应，但不是 OfferU 后端。` });
      return { available: false };
    }
    const version = String(payload.version || "");
    publish({ checking: false, version });
    return { available: true, version, base: targetBase };
  } catch (cause) {
    const message = cause instanceof Error && cause.message.startsWith("无效的本机伴侣地址")
      ? cause.message
      : `没有发现本机 OfferU。请先运行 offeru start --web（${new URL(targetBase).host}）。`;
    publish({ checking: false, error: message });
    return { available: false };
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export async function connectLocalBridge(
  pairingToken: string,
  options: { authToken?: string; persist?: boolean; base?: string } = {},
): Promise<void> {
  const next = pairingToken.trim();
  if (!next) throw new Error("请粘贴本机 OfferU 的配对链接或配对 token。");
  const targetBase = resolveBridgeBaseOption(options.base);
  const nextAuth = (options.authToken ?? next).trim();
  publish({ checking: true, error: "" });
  try {
    const response = await fetch(`${targetBase}/api/tools/overview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-OfferU-Pairing": next,
      },
      body: "{}",
      redirect: "error",
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(String(payload.detail || `本机后端拒绝了连接（HTTP ${response.status}）`));
    }
    token = next;
    authToken = nextAuth;
    activeBase = targetBase;
    if (options.persist !== false) saveTokens(next, nextAuth, targetBase);
    publish({ active: true, checking: false, error: "" });
    if (!state.version) void probeVersionQuietly(targetBase);
  } catch (cause) {
    token = "";
    authToken = "";
    activeBase = LOCAL_BRIDGE_BASE;
    const message = cause instanceof Error ? cause.message : "连接本机失败";
    publish({ active: false, checking: false, error: message });
    throw new Error(message);
  }
}

export async function pairLocalBridgeWithCode(code: string, options: { base?: string } = {}): Promise<void> {
  const clean = code.trim();
  if (!clean) throw new Error("配对码不能为空。");
  const targetBase = resolveBridgeBaseOption(options.base);
  publish({ checking: true, error: "" });
  try {
    const response = await fetch(`${targetBase}/api/ui/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: clean }),
      redirect: "error",
    });
    const payload = await response.json().catch(() => ({})) as { token?: string; pairing_token?: string; detail?: string };
    if (!response.ok) {
      throw new Error(String(payload.detail || "配对码无效或已过期，请重新运行 offeru start --web"));
    }
    const pairing = String(payload.pairing_token || payload.token || "").trim();
    const auth = String(payload.token || pairing).trim();
    if (!pairing) throw new Error("本机后端没有返回配对 token。");
    await connectLocalBridge(pairing, { authToken: auth, persist: true, base: targetBase });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "配对失败，请确认本机已运行 offeru start --web";
    publish({ active: false, checking: false, error: message });
    throw new Error(message);
  }
}

export async function connectLocalBridgeInput(raw: string): Promise<void> {
  const parsed = parseBridgeInputWithOrigin(raw);
  if (parsed.invalidBase) {
    throw new Error("无效的本机伴侣地址，只允许 http://127.0.0.1 / localhost / [::1] 及有效端口（1–65535）。");
  }
  if (!parsed.value) throw new Error("请粘贴本机 OfferU 的配对链接、配对码或配对 token。");
  const baseOption = parsed.explicitBase && parsed.base ? { base: parsed.base } : {};
  if (parsed.kind === "code") return pairLocalBridgeWithCode(parsed.value, baseOption);
  return connectLocalBridge(parsed.value, { persist: true, ...baseOption });
}

export async function restoreLocalBridge(timeoutMs = 1200): Promise<boolean> {
  const store = storage();
  const saved = store?.getItem(BRIDGE_TOKEN_KEY)?.trim() || "";
  if (!saved) return false;
  const savedAuth = store?.getItem(BRIDGE_AUTH_KEY)?.trim() || saved;
  const targetBase = normalizeBridgeOrigin(store?.getItem(BRIDGE_BASE_KEY)) ?? LOCAL_BRIDGE_BASE;
  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  publish({ checking: true, error: "" });
  try {
    const response = await fetch(`${targetBase}/api/tools/overview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-OfferU-Pairing": saved,
      },
      body: "{}",
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status === 403) {
      clearSavedTokens();
      token = "";
      authToken = "";
      activeBase = LOCAL_BRIDGE_BASE;
      publish({ active: false, checking: false, error: "本机配对 token 已变化，请重新连接。" });
      return false;
    }
    if (!response.ok) {
      publish({ active: false, checking: false });
      return false;
    }
    token = saved;
    authToken = savedAuth;
    activeBase = targetBase;
    publish({ active: true, checking: false, error: "" });
    void probeVersionQuietly(targetBase);
    return true;
  } catch {
    publish({ active: false, checking: false });
    return false;
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

async function probeVersionQuietly(base = bridgeBase()): Promise<void> {
  try {
    const response = await fetch(`${base}/api/health`, { cache: "no-store", redirect: "error" });
    const payload = await response.json().catch(() => null);
    if (response.ok && payload?.version) publish({ version: String(payload.version) });
  } catch {
    // ignore background version lookup failure
  }
}

export function disconnectLocalBridge(): void {
  token = "";
  authToken = "";
  activeBase = LOCAL_BRIDGE_BASE;
  clearSavedTokens();
  publish({ active: false, checking: false, version: "", error: "" });
}
