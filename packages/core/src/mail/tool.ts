// The `mail` tool: read the inbox, save a draft to the mailbox, send a saved draft.
// IO is the injected MailClient (companion: IMAP + SMTP, routes/companion/mail.ts);
// the rules live here: what a list / read returns, how an email doc becomes a message,
// and the send gate — only the user (actor「你」, the workbench's 确认发送) sends;
// any other caller gets needs_confirmation and nothing leaves the machine.

import { USER_ACTOR, label, userTimeZone } from "../labels";
import { saveRecord } from "../operations";
import { CoreError, type Json, type StoredRecord } from "../types";
import type { ToolDeps } from "../tools/deps";
import type { MailBodyPolicy } from "./body-extractor";
import { extractMailBody, extractMailLinks, htmlToText } from "./body-extractor";
import type { MailClient, MailDraftRef, MailMessage, MailSummary, OutgoingMail } from "./account";
import { mailLocalDate } from "./account";

const PREVIEW_LIMIT = 140;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
export const MAIL_UNSUPPORTED = "邮箱只在 OfferU 桌面版可用：网页版不能连 IMAP / SMTP。在桌面版 设置 › 邮箱 连上后再用";
export const MAIL_NOT_CONNECTED = "还没连邮箱：到 设置 › 邮箱 选服务商、填邮箱地址和授权码，连上后再用";
export const MAIL_CONFIRM = "没有发出：发信要用户本人确认。在对话里的确认卡或岗位详情「投递邮件」卡片上核对后点「确认发送」";

/** Read-only actions (sandbox read_only lets these through). */
export const MAIL_READ_ACTIONS: ReadonlySet<string> = new Set(["list", "read"]);

/** HTML mail body → plain text (previews and html-only mails). */
export function mailHtmlText(html: string): string {
  return htmlToText(html);
}

/** First ~140 chars of a body, whitespace collapsed. */
export function mailPreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_LIMIT ? `${flat.slice(0, PREVIEW_LIMIT - 1)}…` : flat;
}

/** http(s) links from the html hrefs and the text, in order, deduplicated, max 20. */
export function mailLinks(text: string, html: string | null): string[] {
  return extractMailLinks(text, html).map((item) => item.url);
}

function client(deps: ToolDeps): MailClient {
  if (deps.mail === undefined) throw new CoreError(MAIL_UNSUPPORTED, "unsupported");
  if (deps.mail === null) throw new CoreError(MAIL_NOT_CONNECTED, "not_configured");
  return deps.mail;
}

const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");
// "张三 <zs@x.com>" stays one recipient (its address is what gets checked);
// otherwise whitespace separates addresses, so "xx yy a@b.com" is three entries.
const addresses = (value: unknown): string[] => (Array.isArray(value) ? value : String(value ?? "").split(/[,，;；\n]+/))
  .flatMap((item) => {
    const entry = String(item).trim();
    return /^[^<>]*<[^<>\s]+>$/.test(entry) ? [entry] : entry.split(/\s+/);
  })
  .filter(Boolean);
const bareAddress = (entry: string) => /<([^<>\s]+)>$/.exec(entry)?.[1] ?? entry;

async function emailDoc(deps: ToolDeps, id: unknown): Promise<StoredRecord> {
  const doc = typeof id === "number" ? await deps.store.get("doc", id) : null;
  if (!doc || doc.kind !== "email") throw new CoreError(`邮件草稿 #${String(id)} 不存在（要 doc kind=email，先 draft_email 或 mail draft）`, "not_found");
  return doc;
}

/** An email doc → the message to append / send. Checks the fields a mail server would reject. */
export function outgoingOf(doc: Json): OutgoingMail {
  const to = addresses(doc.to);
  const cc = addresses(doc.cc);
  const bcc = addresses(doc.bcc);
  const bad = [...to, ...cc, ...bcc].filter((item) => !EMAIL.test(bareAddress(item)));
  if (!to.length) throw new CoreError("草稿没有收件人：先补上 to");
  if (bad.length) throw new CoreError(`收件人地址不对：${bad.join("、")}`);
  const subject = str(doc.subject);
  if (!subject) throw new CoreError("草稿没有标题：先补上 subject");
  const files = [doc.attachment, ...(Array.isArray(doc.files) ? doc.files : [])].filter((item): item is string => typeof item === "string" && Boolean(item));
  return { to, cc, bcc, subject, text: String(doc.body ?? ""), attachments: [...new Set(files)].map((path) => ({ path })) };
}

const draftRef = (doc: Json): MailDraftRef | null => {
  const ref = doc.draft as Partial<MailDraftRef> | null | undefined;
  return ref && typeof ref.folder === "string" && typeof ref.message_id === "string" ? { folder: ref.folder, message_id: ref.message_id } : null;
};

const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

async function list(deps: ToolDeps, args: Record<string, unknown>): Promise<Json> {
  const mail = client(deps);
  const limit = Math.max(1, Math.min(100, Math.trunc(typeof args.limit === "number" ? args.limit : 20)));
  const days = Math.max(1, Math.min(90, Math.trunc(typeof args.days === "number" ? args.days : 7)));
  const words = str(args.query).toLowerCase().split(/\s+/).filter(Boolean);
  const out = await mail.list({
    sinceDays: days,
    cursor: str(args.cursor) || null,
    beforeUid: str(args.before_uid) || null,
    max: words.length ? 200 : limit,
  });
  const hit = (item: MailSummary) => {
    const hay = `${item.from}\n${item.subject}\n${item.preview}`.toLowerCase();
    return words.every((word) => hay.includes(word));
  };
  const hits = out.messages.filter(hit);
  const messages = hits.slice(0, limit);
  // With a query, the backend page boundary can sit below matches that were filtered
  // out of this slice. Continue from the last returned match instead so nothing is skipped.
  const moreMatches = hits.length > messages.length;
  const lastReturned = messages[messages.length - 1];
  const nextBefore = moreMatches && lastReturned
    ? lastReturned.id
    : out.has_more === true ? out.next_before_uid ?? null : null;
  return {
    account: mail.address,
    count: messages.length,
    messages: messages.map((message) => {
      const local = mailLocalDate(message.date, userTimeZone());
      return local ? { ...message, date_local: local.iso, date_label: local.label } : message;
    }),
    cursor: out.cursor,
    next_before_uid: nextBefore,
    has_more: moreMatches || out.has_more === true,
    next: messages.length
      ? "要看正文和链接就 mail(action=read, id)；邀约邮件按公司 search 岗位，save 推进 status 并存 event（带 url）。时间用 date_local / date_label，不要自己换算时区或推断星期"
      : "这段时间没有符合条件的邮件",
  };
}

function bodyPolicy(value: unknown): MailBodyPolicy {
  return value === "full" || value === "compact" ? value : "smart";
}

async function read(deps: ToolDeps, args: Record<string, unknown>): Promise<Json> {
  const id = str(args.id);
  if (!id) throw new CoreError("read 要给邮件 id（list 返回的 id）");
  const message = await client(deps).read(id);
  const policy = bodyPolicy(args.body_policy);
  const extraction = extractMailBody({
    text: message.text,
    html: message.html,
    policy,
    include_quoted: args.include_quoted === true,
    attachments: message.attachment_meta,
    calendar_ics: message.calendar_ics,
  });
  const local = mailLocalDate(message.date, userTimeZone());
  return {
    id: message.id,
    from: message.from,
    to: message.to,
    cc: message.cc,
    subject: message.subject,
    date: message.date,
    message_id: message.message_id,
    in_reply_to: message.in_reply_to,
    references: message.references,
    ...(local ? { date_local: local.iso, date_label: local.label } : {}),
    text: extraction.payload,
    latest_message: extraction.latest_message,
    quoted_preview: extraction.quoted_preview,
    body_policy: policy,
    body_coverage: extraction.body_coverage,
    truncated: extraction.body_coverage === "sectioned",
    can_escalate: extraction.can_escalate,
    links: extraction.links,
    calendar_invite: extraction.calendar_invite,
    attachments: message.attachments,
    attachment_meta: message.attachment_meta,
  };
}

/** Draft: an existing email doc (draft_email's), or a new one composed from to / subject / body. */
async function draft(deps: ToolDeps, args: Record<string, unknown>): Promise<Json> {
  const mail = client(deps);
  let existing: StoredRecord | null = null;
  const patch: Json = {};
  if (args.doc_id !== undefined && args.doc_id !== null) {
    existing = await emailDoc(deps, args.doc_id);
    if (existing.sent_at) throw new CoreError("这封邮件已经发过了；要再写请先重新起草（draft_email），不要用草稿接口改回未发送。", "conflict");
    for (const key of ["to", "subject", "body"] as const) if (typeof args[key] === "string") patch[key] = args[key];
    if (args.cc !== undefined && args.cc !== null) patch.cc = addresses(args.cc);
    if (args.bcc !== undefined && args.bcc !== null) patch.bcc = addresses(args.bcc);
  } else {
    const jobId = typeof args.job_id === "number" ? args.job_id : null;
    const job = jobId ? await deps.store.get("job", jobId) : null;
    if (jobId && !job) throw new CoreError(`岗位 #${jobId} 不存在`, "not_found");
    Object.assign(patch, {
      kind: "email", job_id: jobId, title: job ? `投递邮件 · ${label(job)}` : `邮件 · ${str(args.subject) || "未命名"}`,
      to: str(args.to), cc: addresses(args.cc), bcc: addresses(args.bcc), subject: str(args.subject), body: String(args.body ?? ""),
    });
  }
  if (typeof args.resume_id === "number") {
    const resume = await deps.store.get("doc", args.resume_id);
    if (!resume || resume.kind !== "resume") throw new CoreError(`简历 #${args.resume_id} 不存在`, "not_found");
    if (!deps.exportResumePdf) throw new CoreError("这个运行环境不能导出简历 PDF", "unsupported");
    patch.attachment = (await deps.exportResumePdf(resume.id, "")).path;
    patch.resume_id = resume.id;
  }
  if (Array.isArray(args.files)) patch.files = args.files.map(String).filter(Boolean);
  const message = outgoingOf({ ...existing, ...patch });
  const ref = await mail.saveDraft(message, existing ? draftRef(existing) : null);
  const saved = await saveRecord(deps.store, {
    type: "doc",
    id: existing?.id,
    data: { ...patch, draft: ref, drafted_at: deps.ctx.now, sent_at: null, cancelled_at: null },
  }, deps.ctx);
  return {
    doc_id: saved.record.id,
    change_id: saved.change_id,
    job_id: saved.record.job_id ?? null,
    account: mail.address,
    draft: ref,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    attachments: message.attachments.map((item) => fileName(item.path)),
    next: "草稿已存进邮箱草稿箱，没有发出。要发：请用户在岗位详情「投递邮件」卡片上核对后点「确认发送」（或调 mail(action=send, doc_id)，它会等用户确认）",
  };
}

/** In-process single flight per email doc: a double click never sends twice. */
const sendingDocIds = new Set<number>();

/** The latest editable fields the confirmation card sent with 「确认发送」, validated before the SMTP window. */
function sendPatch(args: Record<string, unknown>): Json {
  const patch: Json = {};
  if (args.to !== undefined && args.to !== null) patch.to = addresses(args.to).join(", ");
  if (args.cc !== undefined && args.cc !== null) patch.cc = addresses(args.cc);
  if (args.bcc !== undefined && args.bcc !== null) patch.bcc = addresses(args.bcc);
  if (typeof args.subject === "string") patch.subject = args.subject;
  if (typeof args.body === "string") patch.body = args.body;
  return patch;
}

/** The send gate: only the user sends. Anyone else gets needs_confirmation and nothing is sent or written. */
async function send(deps: ToolDeps, args: Record<string, unknown>): Promise<Json> {
  const mail = client(deps);
  const patch = sendPatch(args);
  let doc = await emailDoc(deps, args.doc_id);
  if (Object.keys(patch).length) doc = { ...doc, ...patch };
  const preview = outgoingOf(doc);
  const summaryOf = (message: OutgoingMail, source: Json) => ({
    doc_id: source.id,
    job_id: source.job_id ?? null,
    account: mail.address,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    attachments: message.attachments.map((item) => fileName(item.path)),
  });
  if (deps.ctx.actor !== USER_ACTOR) return { status: "needs_confirmation", sent: false, ...summaryOf(preview, doc), message: MAIL_CONFIRM };
  if (sendingDocIds.has(doc.id)) throw new CoreError("这封邮件正在发送中，不要重复点。", "conflict");
  sendingDocIds.add(doc.id);
  try {
    // Re-read under the single-flight lock so a cancel / edit that landed meanwhile is honoured.
    const current = await emailDoc(deps, args.doc_id);
    if (current.sent_at) throw new CoreError(`这封邮件 ${String(current.sent_at).slice(0, 16).replace("T", " ")} 已经发过了；要再发先重写草稿`, "conflict");
    if (current.cancelled_at) throw new CoreError("这封草稿已取消，不能再发送；要发请重新起草。", "conflict");
    const finalDoc = Object.keys(patch).length ? { ...current, ...patch } : current;
    const message = outgoingOf(finalDoc);
    if (Object.keys(patch).length) {
      await saveRecord(deps.store, { type: "doc", id: current.id, data: patch }, deps.ctx);
    }
    const result = await mail.send(message, draftRef(current));
    const saved = await saveRecord(deps.store, {
      type: "doc", id: current.id, data: { sent_at: deps.ctx.now, message_id: result.message_id, draft: null },
    }, deps.ctx);
    // 发出去了：还在「想投」的岗位推进到「已投递」（投递日自动记今天），一条改动可撤销。
    const job = typeof current.job_id === "number" ? await deps.store.get("job", current.job_id) : null;
    const moved = job && job.status === "saved"
      ? await saveRecord(deps.store, { type: "job", id: job.id, data: { status: "applied" } }, deps.ctx)
      : null;
    return {
      status: "sent",
      sent: true,
      ...summaryOf(message, current),
      message_id: result.message_id,
      accepted: result.accepted,
      rejected: result.rejected,
      draft_removed: result.draft_removed,
      change_ids: [saved.change_id, moved?.change_id].filter((item) => item != null),
      job_status: moved ? "applied" : job?.status ?? null,
    };
  } finally {
    sendingDocIds.delete(doc.id);
  }
}

export async function mailTool(args: Record<string, unknown>, deps: ToolDeps): Promise<Json> {
  switch (args.action) {
    case "list": return list(deps, args);
    case "read": return read(deps, args);
    case "draft": return draft(deps, args);
    case "send": return send(deps, args);
    default: throw new CoreError("action 只能是 list / read / draft / send");
  }
}
