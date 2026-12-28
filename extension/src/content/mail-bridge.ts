// OfferU 网页 ⇄ 插件后台的邮箱桥（契约见 src/mail/contract.ts）。
// 和 llm-bridge 一样：只在 OfferU 顶层页面安装，网页用 window.postMessage 发 { source: "offeru-page" }，
// 桥转成 runtime 消息交给后台，再把回答以 { source: "offeru-ext" } 发回同一个 origin。不记录邮件内容。
import { isOfferUOrigin } from "../background/llm-relay.js";

import { EXT_SOURCE, PAGE_SOURCE, type BridgeWindow } from "./llm-bridge.js";

export interface MailBridgeRuntime {
  sendMessage(message: unknown, callback: (response: unknown) => void): void;
  lastError(): unknown;
  /** 后台推来的消息（有新的「交给 OfferU」）；监听器处理了返回 true，后台据此知道送达了。 */
  onMessage(listener: (message: unknown) => boolean): void;
}

const ROUTES: Record<string, { runtime: string; ack: string; payload: (data: Record<string, unknown>) => Record<string, unknown> }> = {
  "mail-hello": { runtime: "OFFERU_MAIL_HELLO", ack: "mail-hello-ack", payload: () => ({}) },
  "mail-set-provider": { runtime: "OFFERU_MAIL_SET_PROVIDER", ack: "mail-set-provider-ack", payload: (data) => ({ provider: data.provider }) },
  "mail-compose": { runtime: "OFFERU_MAIL_COMPOSE", ack: "mail-compose-ack", payload: (data) => ({ compose: data.compose }) },
  "mail-inbox-take": { runtime: "OFFERU_MAIL_INBOX_TAKE", ack: "mail-inbox-ack", payload: () => ({}) },
  "mail-scan-inbox": { runtime: "OFFERU_MAIL_SCAN_INBOX", ack: "mail-scan-inbox-ack", payload: (data) => ({ limit: data.limit, open_if_none: data.open_if_none, open_provider: data.open_provider, fetch_full_body: data.fetch_full_body, ...(Array.isArray(data.skip_message_ids) ? { skip_message_ids: data.skip_message_ids } : {}) }) },
  "job-inbox-take": { runtime: "OFFERU_JOB_INBOX_TAKE", ack: "job-inbox-ack", payload: () => ({}) },
  "reminders-sync": {
    runtime: "OFFERU_REMINDERS_SYNC",
    ack: "reminders-sync-ack",
    payload: (data) => ({
      events: data.events,
      enabled: data.enabled,
      inbox_nudge_minutes: data.inbox_nudge_minutes,
      auto_sync_enabled: data.auto_sync_enabled,
      auto_sync_interval_minutes: data.auto_sync_interval_minutes,
      auto_sync_providers: data.auto_sync_providers,
    }),
  },
  "reminders-status": { runtime: "OFFERU_REMINDERS_STATUS", ack: "reminders-status-ack", payload: () => ({}) },
  // 本机 OfferU 页面把 ingest_token 推给插件（后台只收本机 origin、先验证再存，见 background/ingest-pair.ts）。
  "ingest-pair": { runtime: "OFFERU_INGEST_PAIR", ack: "ingest-pair-ack", payload: (data) => ({ token: data.token, serverUrl: data.serverUrl }) },
  // JobDetail「去官网投递」：页面把岗位 + 绑定简历交给插件，后台记 apply session 并打开官网。
  "apply-handoff": { runtime: "OFFERU_APPLY_HANDOFF", ack: "apply-handoff-ack", payload: (data) => ({ handoff: data.handoff }) },
};

/** local-web 页面桥：插件内容脚本把三类请求经 window.postMessage 交给页面用 IndexedDB 后端处理。 */
export const LOCAL_WEB_BRIDGE_TYPES = [
  "OFFERU_SMARTFILL_PROFILE_READ",
  "OFFERU_SUBMIT_RECEIPT",
  "OFFERU_BOARD_ACTIVITY_SYNC",
] as const;
export type LocalWebBridgeType = (typeof LOCAL_WEB_BRIDGE_TYPES)[number];

const LOCAL_WEB_ACKS: Record<LocalWebBridgeType, readonly string[]> = {
  OFFERU_SMARTFILL_PROFILE_READ: ["OFFERU_SMARTFILL_PROFILE_READ_ACK", "smartfill-profile-read-ack"],
  OFFERU_SUBMIT_RECEIPT: ["OFFERU_SUBMIT_RECEIPT_ACK", "submit-receipt-ack"],
  OFFERU_BOARD_ACTIVITY_SYNC: ["OFFERU_BOARD_ACTIVITY_SYNC_ACK", "board-activity-sync-ack"],
};

export function isLocalWebBridgeType(type: unknown): type is LocalWebBridgeType {
  return typeof type === "string" && (LOCAL_WEB_BRIDGE_TYPES as readonly string[]).includes(type);
}

export function localWebBridgeAckNames(type: LocalWebBridgeType): readonly string[] {
  return LOCAL_WEB_ACKS[type];
}

export interface LocalWebBridgeWindow extends BridgeWindow {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

function newBridgeId(): string {
  return `lwb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Ask the OfferU web page (local-web IndexedDB backend) to handle one bridge request.
 * Uses the page window postMessage channel documented in frontend/src/lib/local/extensionMail.ts;
 * accepts both uppercase and kebab ack names and resolves null on timeout.
 */
export function requestLocalWebBridge(
  win: LocalWebBridgeWindow,
  type: LocalWebBridgeType,
  payload: Record<string, unknown> = {},
  timeoutMs = 4000,
): Promise<Record<string, unknown> | null> {
  const origin = win.location.origin;
  if (!isOfferUOrigin(origin)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = newBridgeId();
    const ackTypes = LOCAL_WEB_ACKS[type];
    let settled = false;
    const done = (value: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      try { win.removeEventListener("message", onMessage); } catch { /* ignore */ }
      clearTimeout(timer);
      resolve(value);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== (win as unknown) || event.origin !== origin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.source !== PAGE_SOURCE || data.id !== id) return;
      if (typeof data.type !== "string" || !ackTypes.includes(data.type)) return;
      done(data);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    try {
      win.addEventListener("message", onMessage);
      win.postMessage({ source: EXT_SOURCE, type, id, ...payload }, origin);
    } catch {
      done(null);
    }
  });
}

/**
 * Handle a background→content runtime message that must be served by the
 * OfferU web page itself (local-web backend). Returns null when not a bridge type.
 */
export function serveLocalWebBridgeRuntimeMessage(
  win: LocalWebBridgeWindow,
  message: unknown,
  timeoutMs = 4000,
): Promise<Record<string, unknown>> | null {
  const raw = message as Record<string, unknown> | null;
  if (!raw || !isLocalWebBridgeType(raw.type)) return null;
  const type = raw.type;
  const payload: Record<string, unknown> = {};
  if (type === "OFFERU_SMARTFILL_PROFILE_READ") {
    if (typeof raw.resume_id === "number" || typeof raw.resume_id === "string") payload.resume_id = raw.resume_id;
  } else if (type === "OFFERU_SUBMIT_RECEIPT") {
    payload.receipt = raw.receipt;
  } else if (type === "OFFERU_BOARD_ACTIVITY_SYNC") {
    payload.items = raw.items;
  }
  return requestLocalWebBridge(win, type, payload, timeoutMs).then((reply) => (
    reply ?? { ok: false, error: "网页版 OfferU 未响应，请保持 OfferU 页面打开" }
  ));
}

/** 装桥；不在 OfferU 顶层页面时什么都不做并返回 false。 */
export function installMailBridge(win: BridgeWindow, runtime: MailBridgeRuntime): boolean {
  const origin = win.location.origin;
  if (!isOfferUOrigin(origin) || win.top !== win) return false;
  const reply = (message: Record<string, unknown>): void => win.postMessage({ source: EXT_SOURCE, ...message }, origin);

  win.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== win || event.origin !== origin) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || data.source !== PAGE_SOURCE || typeof data.id !== "string" || typeof data.type !== "string") return;
    const route = ROUTES[data.type];
    if (!route) return;
    const id = data.id;
    try {
      runtime.sendMessage({ type: route.runtime, ...route.payload(data) }, (response) => {
        void runtime.lastError();
        const body = (response && typeof response === "object" ? response : { ok: false, error: "插件没有回应" }) as Record<string, unknown>;
        reply({ ...body, type: route.ack, id });
      });
    } catch {
      reply({ type: route.ack, id, ok: false, error: "插件已更新，请刷新这个页面" });
    }
  });

  runtime.onMessage((message) => {
    const type = (message as { type?: string } | null)?.type;
    if (type === "OFFERU_MAIL_INCOMING") {
      reply({ type: "mail-incoming" });
      return true;
    }
    if (type === "OFFERU_JOB_INCOMING") {
      reply({ type: "job-incoming" });
      return true;
    }
    return false;
  });

  reply({ type: "mail-ready" });
  return true;
}
