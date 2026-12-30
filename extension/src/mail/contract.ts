// 网页版「邮箱 via 插件」的消息契约：OfferU 网页 ⇄ 插件内容脚本 ⇄ 插件后台 ⇄ 邮箱网页。
//
// 不用任何邮件 API / OAuth：插件只在用户已经登录的邮箱网页里填写写信页（收件人、主题、正文、附件），
// 发送永远由用户自己在邮箱里点；读信只在用户在一封已打开的邮件上点「交给 OfferU」时读这一封。
//
// 网页 → 桥（window.postMessage，source = "offeru-page"）
//   { type: "mail-hello", id }
//   { type: "mail-set-provider", id, provider }
//   { type: "mail-compose", id, compose: ComposeRequest }
//   { type: "mail-inbox-take", id }
// 桥 → 网页（source = "offeru-ext"）
//   { type: "mail-ready" }                                   桥装好时
//   { type: "mail-hello-ack", id, mail: MailCapabilities }
//   { type: "mail-set-provider-ack", id, ok, provider }
//   { type: "mail-compose-ack", id, ok, provider?, error? }
//   { type: "mail-inbox-ack", id, messages: HandoffMessage[] }
//   { type: "mail-incoming" }                                有新的「交给 OfferU」，网页再发 mail-inbox-take 取
// 前端镜像：frontend/src/lib/local/extensionMail.ts（改这里要一起改，契约测试两边各一份）。

export const MAIL_PROTOCOL = 1;

export type WebmailId = "gmail" | "qq" | "163" | "outlook";

export const WEBMAIL_PROVIDERS: ReadonlyArray<{ id: WebmailId; label: string }> = [
  { id: "gmail", label: "Gmail" },
  { id: "qq", label: "QQ 邮箱" },
  { id: "163", label: "网易 163 邮箱" },
  { id: "outlook", label: "Outlook" },
];

export function isWebmailId(value: unknown): value is WebmailId {
  return value === "gmail" || value === "qq" || value === "163" || value === "outlook";
}

export interface MailCapabilities {
  protocol: number;
  version: string;
  providers: Array<{ id: WebmailId; label: string }>;
  /** 用户选过的默认邮箱；没选过是 null。 */
  provider: WebmailId | null;
  /** v1 只填写写信页 + 手动交出一封邮件；v1.1 扩展只读扫描当前打开收件箱可见列表 + 网页收岗队列；v1.2 扩展离线日程提醒与后台自动求职邮件同步（不发信）。 */
  compose: true;
  handoff: true;
  scanInbox?: true;
  webJobQueue?: true;
  reminders?: true;
  autoInboxSync?: true;
}

/** 网页版同步到插件的未完成日程，用于关掉 OfferU 标签页后仍由 chrome.alarms 准时提醒。 */
export interface ReminderEventItem {
  id: number;
  title: string;
  kind: "interview" | "test" | "deadline" | "todo";
  at: string;
  job_label?: string;
  url?: string | null;
}

export interface ReminderSyncRequest {
  events: ReminderEventItem[];
  enabled?: boolean;
  inbox_nudge_minutes?: number;
  auto_sync_enabled?: boolean;
  auto_sync_interval_minutes?: number;
  auto_sync_providers?: WebmailId[];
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
  auto_sync_enabled: boolean;
  auto_sync_interval_minutes: number;
  auto_sync_providers: WebmailId[];
  queued_emails_count: number;
  processed_count: number;
  last_auto_sync_at: number | null;
  recent_runs: ExtensionTaskLogItem[];
}

/** 网页版「插件存为岗位」队列条目（无本地 EXE 时经插件直达线上 OfferU IndexedDB）。 */
export interface QueuedWebJob {
  data: Record<string, unknown>;
  deadline?: string | null;
  queued_at: number;
}

export interface ComposeAttachment {
  name: string;
  type: string;
  /** 文件内容 base64（不带 data: 前缀）。 */
  base64: string;
}

export interface ComposeRequest {
  provider: WebmailId;
  to: string;
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  attachment: ComposeAttachment | null;
}

/** 一封「交给 OfferU」或自动同步的邮件：带稳定消息 ID（绝不依赖列表下标）与正文完整度标记。 */
export interface HandoffMessage {
  provider: WebmailId;
  from: string;
  subject: string;
  date: string;
  text: string;
  links: string[];
  url: string;
  /** 服务商稳定 message/thread ID 或不含列表位置的确定性内容指纹。 */
  messageId?: string;
  threadId?: string;
  bodyScope?: "full" | "snippet";
}

/** 附件上限：插件会话存储 10 MB，base64 再膨胀 4/3。 */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_HANDOFF_TEXT = 8000;
export const MAX_HANDOFF_LINKS = 30;

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** 校验网页发来的写信请求；不合法给一句中文原因。 */
export function parseComposeRequest(raw: unknown): Parsed<ComposeRequest> {
  const data = raw as Partial<ComposeRequest> | null;
  if (!data || typeof data !== "object") return { ok: false, error: "写信请求是空的" };
  if (!isWebmailId(data.provider)) return { ok: false, error: "先选一个邮箱（Gmail / QQ / 163 / Outlook）" };
  const to = String(data.to ?? "").trim();
  if (!EMAIL_RE.test(to)) return { ok: false, error: "收件人邮箱不对" };
  const cc = Array.isArray(data.cc) ? data.cc.map((item) => String(item).trim()).filter(Boolean) : [];
  if (cc.some((item) => !EMAIL_RE.test(item))) return { ok: false, error: "抄送里有不对的邮箱" };
  const bcc = Array.isArray(data.bcc) ? data.bcc.map((item) => String(item).trim()).filter(Boolean) : [];
  if (bcc.some((item) => !EMAIL_RE.test(item))) return { ok: false, error: "密送里有不对的邮箱" };
  const subject = String(data.subject ?? "").trim();
  if (!subject) return { ok: false, error: "标题是空的" };
  const body = String(data.body ?? "");
  let attachment: ComposeAttachment | null = null;
  if (data.attachment) {
    const att = data.attachment as Partial<ComposeAttachment>;
    const name = String(att.name ?? "").trim();
    const base64 = String(att.base64 ?? "");
    if (!name || !base64 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) return { ok: false, error: "附件读不出来" };
    if (Math.floor((base64.length * 3) / 4) > MAX_ATTACHMENT_BYTES) return { ok: false, error: "附件超过 5 MB，请在邮箱里手动添加" };
    attachment = { name, type: String(att.type || "application/pdf"), base64 };
  }
  return { ok: true, value: { provider: data.provider, to, cc, bcc, subject, body, attachment } };
}

function fnv1aHex(input: string, seed = 0x811c9dc5): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** 不依赖收件箱行号的稳定邮件 ID：优先使用服务商真实 messageId，否则基于归一化内容指纹生成（幂等，不重复加前缀）。 */
export function stableMessageId(msg: Pick<HandoffMessage, "provider" | "from" | "subject" | "date" | "messageId" | "threadId">): string {
  const rawId = String(msg.messageId ?? "").trim();
  if (rawId) {
    if (rawId.startsWith(`${msg.provider}:msg:`) || rawId.startsWith(`${msg.provider}:fp:`)) {
      return rawId.slice(0, 120);
    }
    return `${msg.provider}:msg:${rawId.slice(0, 96)}`;
  }
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const threadPart = String(msg.threadId ?? "").trim();
  const base = `${msg.provider}|${threadPart}|${norm(msg.from)}|${norm(msg.subject)}|${norm(msg.date)}`;
  return `${msg.provider}:fp:${fnv1aHex(base, 0x811c9dc5)}${fnv1aHex(base, 0x9e3779b1)}`;
}

const JOB_RELEVANT_RE = /(面试|笔试|测评|录用|offer|校招|实习|秋招|春招|社招|招聘|投递|简历|网申|改期|取消面试|初面|复面|终面|hr面|一面|二面|三面|牛客|北森|moka|飞书招聘|腾讯会议|interview|assessment|online test|recruiting|campus|application received|shortlisted|offer letter|career)/i;
const JOB_SENDER_RE = /(hr@|campus@|recruit|talent|career|jobs@|zhaopin|mokahr|beisen|nowcoder|feishu|bytedance|tencent|alibaba|meituan|mihoyo|pdd|jd\.com|baidu|netease|huawei|xiaohongshu)/i;
const JOB_NOISE_RE = /(验证码|verification code|登录提醒|账单|发票|促销|优惠券|订阅退订|newsletter|快递|物流)/i;

/** 零 Token 求职相关邮件预筛（第一阶段只看发件人/标题/摘要，无关邮件绝不点开读正文）。 */
export function isJobRelevantEmail(msg: Pick<HandoffMessage, "from" | "subject" | "text">): boolean {
  const head = `${msg.from} ${msg.subject}`;
  const full = `${head} ${msg.text.slice(0, 320)}`;
  if (JOB_NOISE_RE.test(head) && !JOB_RELEVANT_RE.test(head)) return false;
  return JOB_RELEVANT_RE.test(full) || JOB_SENDER_RE.test(msg.from);
}

/** 交出的邮件：截断正文和链接，只留 http(s) 链接，并补齐稳定 messageId。 */
export function normalizeHandoff(raw: HandoffMessage): HandoffMessage {
  const links = [...new Set(raw.links.filter((link) => /^https?:\/\//i.test(link)))].slice(0, MAX_HANDOFF_LINKS);
  const cleaned: HandoffMessage = {
    provider: raw.provider,
    from: raw.from.trim().slice(0, 300),
    subject: raw.subject.trim().slice(0, 300),
    date: raw.date.trim().slice(0, 100),
    text: raw.text.replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_HANDOFF_TEXT),
    links,
    url: raw.url,
    ...(raw.threadId ? { threadId: String(raw.threadId).trim().slice(0, 96) } : {}),
    ...(raw.bodyScope ? { bodyScope: raw.bodyScope } : {}),
  };
  cleaned.messageId = stableMessageId({ ...cleaned, messageId: raw.messageId });
  return cleaned;
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
