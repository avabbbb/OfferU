// 插件 ⇄ 本机 OfferU 的采集 Token 配对。
// 本机 OfferU 页面（http://127.0.0.1 / localhost）能读 /api/pairing，插件不能（后端只把它给本机页面）；
// 所以由页面通过 content script 桥把 ingest_token 推给后台（OFFERU_INGEST_PAIR），后台先用只读探针
// /api/companion/ingest/check 校验，对了才存。「检查连接」和存岗 403 都用同一套判断和恢复文案。

import { DEFAULT_OFFERU_SERVER_URL, normalizeOfferUServerUrl } from "./server-url.js";

export const INGEST_PAIR_MESSAGE = "OFFERU_INGEST_PAIR";

/** 存岗被 403 时给用户的话：是什么问题、怎么修（打开本机页面即自动配对）。 */
export const NEEDS_PAIRING_MESSAGE = "插件还没和本机 OfferU 配对（或采集 Token 已变化）：打开一次本机 OfferU 页面（http://127.0.0.1:8766）会自动配对，然后再试";

/** 按实际本机地址生成配对恢复提示；默认 8766 时与原句完全一致。 */
export function needsPairingMessage(serverUrl?: string | null): string {
  const normalized = normalizeOfferUServerUrl(serverUrl);
  if (normalized === DEFAULT_OFFERU_SERVER_URL) return NEEDS_PAIRING_MESSAGE;
  return `插件还没和本机 OfferU 配对（或采集 Token 已变化）：打开一次本机 OfferU 页面（${normalized}）会自动配对，然后再试`;
}

export type IngestCheck =
  | { ok: true }
  | { ok: false; reason: "unreachable" | "needs_pairing" | "error"; message: string };

const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

/** 只有本机 OfferU 页面拿得到 ingest_token；线上网页版的 origin 不接受配对消息。 */
export function isLocalOfferUOrigin(origin: string | null | undefined): boolean {
  return Boolean(origin && LOCAL_ORIGIN.test(origin));
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

/** 带 token 调只读探针：200 才算连好；403 = 没配对；网络错误 = 后端没开。 */
export async function checkIngestToken(serverUrl: string, token: string, fetchImpl: FetchLike = fetch): Promise<IngestCheck> {
  let resp: Awaited<ReturnType<FetchLike>>;
  try {
    resp = await fetchImpl(serverUrl + "/api/companion/ingest/check", { headers: token ? { "x-offeru-ingest-token": token } : {} });
  } catch {
    return { ok: false, reason: "unreachable", message: "连不上 OfferU（" + serverUrl + "），后端启动了吗？" };
  }
  if (resp.ok) return { ok: true };
  if (resp.status === 403) return { ok: false, reason: "needs_pairing", message: needsPairingMessage(serverUrl) };
  // 旧版本后端没有探针（404）：无法确认 token，按没配对处理，提示同一条恢复路径。
  if (resp.status === 404) return { ok: false, reason: "needs_pairing", message: needsPairingMessage(serverUrl) };
  return { ok: false, reason: "error", message: "OfferU 返回了 " + resp.status };
}

export interface IngestPairDeps {
  serverUrl(): Promise<string>;
  saveToken(token: string): Promise<void>;
  /** Persist a verified local serverUrl with a dynamic port (optional for older callers). */
  saveServerUrl?(url: string): Promise<void>;
  fetch?: FetchLike;
}

function verifiedPairServerUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!isLocalOfferUOrigin(trimmed)) return null;
  const normalized = normalizeOfferUServerUrl(trimmed);
  return isLocalOfferUOrigin(normalized) ? normalized : null;
}

/** 后台处理页面推来的 token：只收本机页面的，校验通过才存。 */
export async function handleIngestPair(
  message: { token?: unknown; serverUrl?: unknown },
  origin: string,
  deps: IngestPairDeps,
): Promise<{ ok: boolean; error?: string }> {
  if (!isLocalOfferUOrigin(origin)) return { ok: false, error: "只接受本机 OfferU 页面的配对" };
  const token = typeof message.token === "string" ? message.token.trim() : "";
  if (token.length < 24) return { ok: false, error: "配对信息无效" };

  let pairServerUrl: string | null = null;
  if (message.serverUrl !== undefined && message.serverUrl !== null && message.serverUrl !== "") {
    pairServerUrl = verifiedPairServerUrl(message.serverUrl);
    if (!pairServerUrl) return { ok: false, error: "配对地址必须是本机 OfferU（127.0.0.1 / localhost）" };
  }

  const currentServerUrl = normalizeOfferUServerUrl(await deps.serverUrl());
  const targetServerUrl = pairServerUrl ?? currentServerUrl;
  const check = await checkIngestToken(targetServerUrl, token, deps.fetch);
  if (!check.ok) return { ok: false, error: check.message };
  if (pairServerUrl && deps.saveServerUrl) {
    await deps.saveServerUrl(pairServerUrl);
  }
  await deps.saveToken(token);
  return { ok: true };
}
