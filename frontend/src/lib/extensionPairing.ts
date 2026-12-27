// 采集 Token 自动配对：本机 OfferU 页面能读 /api/pairing（后端只给本机页面），浏览器插件不能。
// 页面把 ingest_token 经插件的 content script 桥（{ source: "offeru-page", type: "ingest-pair" }）交给插件后台，
// 后台只收本机 origin、先用 /api/companion/ingest/check 校验再存（extension/src/background/ingest-pair.ts）。
// 没装插件时没人回答，静默结束。

import { resolveApiBase } from "@/lib/apiBase";

const PAGE_SOURCE = "offeru-page";
const EXT_SOURCE = "offeru-ext";
const ACK_TIMEOUT_MS = 4000;
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export interface PairingWindow {
  location: { origin: string };
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

export type PairResult = "paired" | "no_extension" | "refused" | "unavailable";

type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "json">>;

/** 本机 OfferU 的 http(s) 地址：保留动态端口，把 localhost 统一成 127.0.0.1（与插件端一致）。 */
function localOriginOf(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:") return null;
    const host = url.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost") return null;
    return `http://127.0.0.1${url.port ? `:${url.port}` : ""}`;
  } catch {
    return null;
  }
}

/** 页面能确认的实际后端地址：优先 /api/pairing 返回的 backend（含动态端口），其次构建时 API base，最后本机页面 origin。 */
export function resolvePairingServerUrl(body: { backend?: unknown }, winOrigin: string): string | null {
  const fromPairing = localOriginOf(body.backend);
  if (fromPairing) return fromPairing;
  const fromBase = localOriginOf(resolveApiBase());
  if (fromBase) return fromBase;
  return localOriginOf(winOrigin);
}

export async function pairExtensionWithCompanion(
  win: PairingWindow = window,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  timeoutMs = ACK_TIMEOUT_MS,
): Promise<PairResult> {
  if (!LOCAL_ORIGIN.test(win.location.origin)) return "unavailable";
  let token = "";
  let serverUrl: string | null = null;
  try {
    const response = await fetchImpl(`${resolveApiBase()}/api/pairing`, { cache: "no-store" });
    if (!response.ok) return "unavailable";
    const body = await response.json() as { ingest_token?: unknown; backend?: unknown };
    token = typeof body.ingest_token === "string" ? body.ingest_token : "";
    serverUrl = resolvePairingServerUrl(body, win.location.origin);
  } catch {
    return "unavailable";
  }
  if (!token) return "unavailable";
  const id = `pair-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise<PairResult>((resolve) => {
    const done = (result: PairResult) => {
      clearTimeout(timer);
      win.removeEventListener("message", onMessage);
      resolve(result);
    };
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { source?: string; type?: string; id?: string; ok?: boolean } | null;
      if (event.origin !== win.location.origin || data?.source !== EXT_SOURCE || data.type !== "ingest-pair-ack" || data.id !== id) return;
      done(data.ok ? "paired" : "refused");
    };
    const timer = setTimeout(() => done("no_extension"), timeoutMs);
    win.addEventListener("message", onMessage);
    win.postMessage({
      source: PAGE_SOURCE,
      type: "ingest-pair",
      id,
      token,
      ...(serverUrl ? { serverUrl } : {}),
    }, win.location.origin);
  });
}
