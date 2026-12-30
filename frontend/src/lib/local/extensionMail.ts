// 网页版的「邮箱 via 浏览器插件」：不用任何邮件 API / OAuth，插件在用户已经登录的邮箱网页里填好写信页，
// 由用户自己点发送；读信只收用户在一封邮件上点「交给 OfferU」交过来的那一封。
//
// 和 extensionLlm.ts 共用同一条 window.postMessage 通道（source "offeru-page" / "offeru-ext"），消息契约见
// extension/src/mail/contract.ts（改那边要一起改这里，两边各有一条契约测试）。

import { useEffect, useState } from "react";

export type WebmailId = "gmail" | "qq" | "163" | "outlook";

export const WEBMAIL_LABEL: Record<WebmailId, string> = { gmail: "Gmail", qq: "QQ 邮箱", "163": "网易 163 邮箱", outlook: "Outlook" };
export const WEBMAIL_OPTIONS = (Object.keys(WEBMAIL_LABEL) as WebmailId[]).map((id) => ({ value: id, label: WEBMAIL_LABEL[id] }));

export const MAIL_PROTOCOL = 1;
const PAGE_SOURCE = "offeru-page";
const EXT_SOURCE = "offeru-ext";
const HELLO_TIMEOUT_MS = 1500;
const REQUEST_TIMEOUT_MS = 8000;
const HANDOFF_TIMEOUT_MS = 1500;
/** useExtensionMail 的兜底时限：无插件或旧插件不回应时，必须在 1.6s 内落到「没检测到插件」，不能一直检测中。 */
export const EXTENSION_MAIL_DETECT_TIMEOUT_MS = 1500;
/** 和插件的上限一致（storage.session 10 MB，base64 再膨胀 4/3）。 */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export interface ExtensionMailCapabilities {
  protocol: number;
  version: string;
  providers: Array<{ id: WebmailId; label: string }>;
  provider: WebmailId | null;
  scanInbox?: boolean;
  webJobQueue?: boolean;
  reminders?: boolean;
  autoInboxSync?: boolean;
}

export interface ReminderEventItem {
  id: number;
  title: string;
  kind: "interview" | "test" | "deadline" | "todo";
  at: string;
  job_label?: string;
  url?: string | null;
}

export interface ExtensionTaskLogItem {
  id: string;
  kind: "event_reminder" | "auto_inbox_sync";
  status: "ok" | "retrying" | "failed";
  attempts: number;
  summary: string;
  at: number;
  error?: string;
}

export interface ReminderStatus {
  enabled: boolean;
  tracked_count: number;
  next_alarm_at: number | null;
  inbox_nudge_minutes: number;
  last_synced_at: number | null;
  auto_sync_enabled?: boolean;
  auto_sync_interval_minutes?: number;
  auto_sync_providers?: WebmailId[];
  queued_emails_count?: number;
  processed_count?: number;
  last_auto_sync_at?: number | null;
  recent_runs?: ExtensionTaskLogItem[];
}

export interface QueuedWebJob {
  data: Record<string, unknown>;
  deadline?: string | null;
  queued_at: number;
}

export interface ScanInboxResult {
  ok: boolean;
  scanned_tabs: number;
  stage2_fetched?: number;
  messages: HandoffMessage[];
  opened?: boolean;
  error?: string;
}

export interface ComposeAttachment { name: string; type: string; base64: string }
export interface ComposeRequest { provider: WebmailId; to: string; cc: string[]; bcc: string[]; subject: string; body: string; attachment: ComposeAttachment | null }
export interface HandoffMessage {
  provider: WebmailId;
  from: string;
  subject: string;
  date: string;
  text: string;
  links: string[];
  url: string;
  messageId?: string;
  threadId?: string;
  bodyScope?: "full" | "snippet";
}

function fnv1aHex(input: string, seed = 0x811c9dc5): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** 不依赖收件箱列表位置的稳定邮件 ID（优先使用插件提取的服务商真实 messageId）。 */
export function stableEmailFingerprint(msg: Pick<HandoffMessage, "provider" | "from" | "subject" | "date" | "messageId" | "threadId">): string {
  const raw = String(msg.messageId ?? "").trim();
  if (raw) return raw.slice(0, 120);
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const base = `${msg.provider}|${String(msg.threadId ?? "").trim()}|${norm(msg.from)}|${norm(msg.subject)}|${norm(msg.date)}`;
  return `${msg.provider}:fp:${fnv1aHex(base, 0x811c9dc5)}${fnv1aHex(base, 0x9e3779b1)}`;
}

export interface ExtensionMailWindow {
  location: { origin: string };
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface ApplyHandoff {
  job_id: number;
  company: string;
  title: string;
  url: string;
  resume_id: number | null;
  resume_title: string | null;
  resume_pdf_url: string | null;
}

export interface ExtensionMail {
  /** 握手（每次都问，便于拿到最新的默认邮箱）；没有插件或插件太旧回 null。 */
  detect(): Promise<ExtensionMailCapabilities | null>;
  setProvider(provider: WebmailId): Promise<WebmailId>;
  /** 让插件打开邮箱写信页并填好；返回后草稿还没发，由用户在邮箱里点发送。 */
  compose(request: ComposeRequest): Promise<void>;
  /** 把「去官网投递」的岗位与绑定简历交给插件，由插件记录投递上下文并打开官网。没插件/插件不回时返回 false。 */
  handoffApply(handoff: ApplyHandoff): Promise<boolean>;
  /** 取走用户「交给 OfferU」的邮件。 */
  takeInbox(): Promise<HandoffMessage[]>;
  /** 两阶段只读扫描当前已打开的 Gmail / QQ / 163 / Outlook 邮箱收件箱；默认只读列表摘要（fetchFullBody 仅在显式 true 时读正文）。 */
  scanInbox(options?: { limit?: number; openIfNone?: boolean; openProvider?: WebmailId; fetchFullBody?: boolean; skipMessageIds?: string[] }): Promise<ScanInboxResult>;
  /** 取走插件在无本地伴侣时直送线上网页版的岗位快照队列。 */
  takeJobInbox(): Promise<QueuedWebJob[]>;
  /** 同步即将到来的未完成日程与后台自动同步设置到扩展 chrome.alarms 持久化账本。 */
  syncReminders(payload: {
    events: ReminderEventItem[];
    enabled?: boolean;
    inbox_nudge_minutes?: number;
    auto_sync_enabled?: boolean;
    auto_sync_interval_minutes?: number;
    auto_sync_providers?: WebmailId[];
  }): Promise<ReminderStatus | null>;
  /** 查询扩展后台离线提醒状态。 */
  remindersStatus(): Promise<ReminderStatus | null>;
  /** 插件装好 / 有新邮件交过来时通知。 */
  onIncoming(listener: () => void): () => void;
  /** 插件装好 / 有新岗位从浏览器插件直送过来时通知。 */
  onJobIncoming(listener: () => void): () => void;
}

let seq = 0;
const nextId = () => `mail-${Date.now().toString(36)}-${(seq += 1)}`;

function capable(value: unknown): ExtensionMailCapabilities | null {
  const caps = value as Partial<ExtensionMailCapabilities> | null;
  if (!caps || caps.protocol !== MAIL_PROTOCOL || !Array.isArray(caps.providers)) return null;
  const provider = caps.provider && caps.provider in WEBMAIL_LABEL ? caps.provider : null;
  return {
    protocol: caps.protocol,
    version: String(caps.version ?? ""),
    providers: caps.providers,
    provider,
    scanInbox: Boolean(caps.scanInbox),
    webJobQueue: Boolean(caps.webJobQueue),
    reminders: Boolean(caps.reminders),
    autoInboxSync: Boolean(caps.autoInboxSync),
  };
}

export function createExtensionMail(win: ExtensionMailWindow, options: { helloTimeoutMs?: number; requestTimeoutMs?: number; handoffTimeoutMs?: number } = {}): ExtensionMail {
  const origin = win.location.origin;
  const listeners = new Set<() => void>();
  const jobListeners = new Set<() => void>();
  const fromExtension = (event: MessageEvent): Record<string, unknown> | null => {
    if (event.source !== (win as unknown) || event.origin !== origin) return null;
    const data = event.data as Record<string, unknown> | null;
    return data && data.source === EXT_SOURCE ? data : null;
  };
  win.addEventListener("message", (event) => {
    const type = fromExtension(event)?.type;
    if (type === "mail-incoming" || type === "mail-ready") listeners.forEach((listener) => listener());
    if (type === "job-incoming" || type === "mail-ready") jobListeners.forEach((listener) => listener());
  });

  /** 发一条请求等它的 ack；超时回 null。 */
  function ask(type: string, ack: string, payload: Record<string, unknown>, timeout: number): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const id = nextId();
      const done = (value: Record<string, unknown> | null) => {
        win.removeEventListener("message", onMessage);
        clearTimeout(timer);
        resolve(value);
      };
      const onMessage = (event: MessageEvent) => {
        const data = fromExtension(event);
        if (data?.type === ack && data.id === id) done(data);
      };
      const timer = setTimeout(() => done(null), timeout);
      win.addEventListener("message", onMessage);
      win.postMessage({ source: PAGE_SOURCE, type, id, ...payload }, origin);
    });
  }

  const requestTimeout = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const fail = (data: Record<string, unknown> | null, fallback: string): never => {
    throw new Error(String(data?.error || fallback));
  };

  return {
    async detect() {
      const data = await ask("mail-hello", "mail-hello-ack", {}, options.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
      return data?.ok ? capable(data.mail) : null;
    },
    async setProvider(provider) {
      const data = await ask("mail-set-provider", "mail-set-provider-ack", { provider }, requestTimeout);
      if (!data?.ok) fail(data, "插件没有回应，确认插件已启用后刷新页面");
      return provider;
    },
    async compose(request) {
      const data = await ask("mail-compose", "mail-compose-ack", { compose: request }, requestTimeout);
      if (!data?.ok) fail(data, "插件没有回应，确认插件已启用后刷新页面");
    },
    async handoffApply(handoff) {
      const data = await ask(
        "apply-handoff",
        "apply-handoff-ack",
        { handoff },
        options.handoffTimeoutMs ?? HANDOFF_TIMEOUT_MS,
      );
      return Boolean(data?.ok);
    },
    async takeInbox() {
      const data = await ask("mail-inbox-take", "mail-inbox-ack", {}, requestTimeout);
      return data?.ok && Array.isArray(data.messages) ? (data.messages as HandoffMessage[]) : [];
    },
    async scanInbox(opts = {}) {
      const data = await ask(
        "mail-scan-inbox",
        "mail-scan-inbox-ack",
        {
          limit: opts.limit ?? 25,
          open_if_none: Boolean(opts.openIfNone),
          // Strict opt-in: only an explicit fetchFullBody === true reads message bodies (default: list snippets only).
          fetch_full_body: opts.fetchFullBody === true,
          ...(opts.openProvider ? { open_provider: opts.openProvider } : {}),
          ...(opts.skipMessageIds?.length ? { skip_message_ids: opts.skipMessageIds } : {}),
        },
        requestTimeout,
      );
      if (!data) return { ok: false, scanned_tabs: 0, messages: [], error: "插件没有回应，确认插件已更新并启用后刷新页面" };
      return {
        ok: Boolean(data.ok),
        scanned_tabs: Number(data.scanned_tabs ?? 0),
        stage2_fetched: Number(data.stage2_fetched ?? 0),
        messages: Array.isArray(data.messages) ? (data.messages as HandoffMessage[]) : [],
        opened: Boolean(data.opened),
        error: typeof data.error === "string" ? data.error : undefined,
      };
    },
    async takeJobInbox() {
      const data = await ask("job-inbox-take", "job-inbox-ack", {}, requestTimeout);
      return data?.ok && Array.isArray(data.jobs) ? (data.jobs as QueuedWebJob[]) : [];
    },
    async syncReminders(payload) {
      const data = await ask("reminders-sync", "reminders-sync-ack", payload, requestTimeout);
      return data?.ok && data.status && typeof data.status === "object" ? (data.status as ReminderStatus) : null;
    },
    async remindersStatus() {
      const data = await ask("reminders-status", "reminders-status-ack", {}, requestTimeout);
      return data?.ok && data.status && typeof data.status === "object" ? (data.status as ReminderStatus) : null;
    },
    onIncoming(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onJobIncoming(listener) {
      jobListeners.add(listener);
      return () => { jobListeners.delete(listener); };
    },
  };
}

let instance: ExtensionMail | null | undefined;

/** 页面唯一的邮箱插件通道（不在浏览器里时为 null）。 */
export function getExtensionMail(): ExtensionMail | null {
  if (instance !== undefined) return instance;
  instance = typeof window !== "undefined" && typeof window.postMessage === "function" ? createExtensionMail(window) : null;
  return instance;
}

export type ExtensionMailState = { status: "checking" } | { status: "missing" } | { status: "ready"; caps: ExtensionMailCapabilities };

/**
 * React：插件在不在、默认邮箱是哪个。插件晚于页面装好（mail-ready）时会自动重查；
 * 无插件 / 插件不回应时最迟 1.5s 落到 missing，第三项 recheck() 可手动重新检测。
 */
export function useExtensionMail(enabled = true): [ExtensionMailState, (provider: WebmailId) => Promise<void>, () => void] {
  const [state, setState] = useState<ExtensionMailState>({ status: enabled ? "checking" : "missing" });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    const ext = enabled ? getExtensionMail() : null;
    if (!ext) { setState({ status: "missing" }); return undefined; }
    let cancelled = false;
    let resolved = false;
    setState({ status: "checking" });
    const timer = setTimeout(() => {
      if (!cancelled && !resolved) setState({ status: "missing" });
    }, EXTENSION_MAIL_DETECT_TIMEOUT_MS);
    const check = () => {
      let pending: Promise<ExtensionMailCapabilities | null>;
      try {
        pending = ext.detect();
      } catch {
        resolved = true;
        if (!cancelled) setState({ status: "missing" });
        return;
      }
      void pending.then((caps) => {
        if (cancelled) return;
        resolved = true;
        setState(caps ? { status: "ready", caps } : { status: "missing" });
      }).catch(() => {
        if (cancelled) return;
        resolved = true;
        setState({ status: "missing" });
      });
    };
    check();
    const off = ext.onIncoming(check);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      off();
    };
  }, [enabled, nonce]);
  const choose = async (provider: WebmailId) => {
    const ext = getExtensionMail();
    if (!ext) return;
    await ext.setProvider(provider);
    setState((current) => (current.status === "ready" ? { status: "ready", caps: { ...current.caps, provider } } : current));
  };
  const recheck = () => setNonce((value) => value + 1);
  return [state, choose, recheck];
}

/** 本地文件（用户选的简历 PDF）转成插件能带过去的附件。 */
export async function fileToAttachment(file: File): Promise<ComposeAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new Error("PDF 超过 5 MB，请在邮箱里手动添加附件");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { name: file.name, type: file.type || "application/pdf", base64: btoa(binary) };
}

/** 交过来的邮件写成一段给 Agent 的话：和用户手动贴邀约邮件走同一条流程。 */
export function handoffPrompt(message: HandoffMessage): string {
  const lines = [
    `这是我在${WEBMAIL_LABEL[message.provider] ?? "邮箱"}里打开的一封邮件，请按邀约邮件处理：找到对应岗位，推进投递状态，有时间或链接就记成事项（带上链接）。`,
    "",
    `发件人：${message.from || "（未读到）"}`,
    `主题：${message.subject || "（无主题）"}`,
  ];
  if (message.date) lines.push(`时间：${message.date}`);
  if (message.links.length) lines.push("链接：", ...message.links.map((link) => `- ${link}`));
  lines.push("", "正文：", message.text);
  return lines.join("\n");
}

/**
 * 线上网页版（local-web）里，插件无法直接读写页面内的 IndexedDB 后端：
 * 插件把运行时消息经内容脚本转发到页面（source "offeru-ext"），页面用本地后端处理后回 ack（source "offeru-page"）。
 * 兼容运行时 uppercase 常量与短横线消息名两种写法；ack 同时回两种命名，方便内容脚本按自身约定匹配。
 *   OFFERU_SMARTFILL_PROFILE_READ { id, resume_id? } -> { ok, profile }
 *   OFFERU_SUBMIT_RECEIPT { id, receipt } -> { ok, result, ...result }
 *   OFFERU_BOARD_ACTIVITY_SYNC { id, items } -> { ok, result, ...result }
 */
export type LocalWebBridgeKind = "smartfill_profile" | "submit_receipt" | "board_activity_sync";

export function localWebBridgeKind(type: unknown): LocalWebBridgeKind | null {
  switch (String(type ?? "").trim()) {
    case "OFFERU_SMARTFILL_PROFILE_READ":
    case "smartfill-profile-read":
    case "smartfill-profile-request":
      return "smartfill_profile";
    case "OFFERU_SUBMIT_RECEIPT":
    case "submit-receipt":
      return "submit_receipt";
    case "OFFERU_BOARD_ACTIVITY_SYNC":
    case "board-activity-sync":
      return "board_activity_sync";
    default:
      return null;
  }
}

const BRIDGE_ACK_NAMES: Record<LocalWebBridgeKind, [string, string]> = {
  smartfill_profile: ["OFFERU_SMARTFILL_PROFILE_READ_ACK", "smartfill-profile-read-ack"],
  submit_receipt: ["OFFERU_SUBMIT_RECEIPT_ACK", "submit-receipt-ack"],
  board_activity_sync: ["OFFERU_BOARD_ACTIVITY_SYNC_ACK", "board-activity-sync-ack"],
};

export function localWebBridgeAckTypes(kind: LocalWebBridgeKind): [string, string] {
  return BRIDGE_ACK_NAMES[kind];
}
