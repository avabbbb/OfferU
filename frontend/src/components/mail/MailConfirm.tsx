"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Send } from "lucide-react";

import { Button, Pill } from "@/components/ui";
import { type Doc, refreshAll, write } from "@/lib/core";

import "@/styles/mail.css";

/** 岗位下的 email 文档；聊天里的确认卡也复用同一份文档和同一条发送路径。 */
export type EmailDoc = Doc & {
  to?: string;
  cc?: string[];
  subject?: string;
  attachment?: string | null;
  resume_id?: number | null;
  files?: string[];
  draft?: { folder: string; message_id: string } | null;
  sent_at?: string | null;
  updated_at?: string;
};

const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * One confirmation card for a mailbox draft. The only action that actually sends is
 * the user's click here; `write("mail", { action: "send" })` runs as the user actor.
 * Used by 岗位详情 and by the inline Agent-chat card.
 */
export function MailConfirm({
  doc,
  from,
  missing = [],
  onRewrite,
  busy = false,
  compact = false,
  autoScroll = false,
  onSent,
}: {
  doc: EmailDoc;
  from: string;
  missing?: string[];
  onRewrite?: () => void;
  busy?: boolean;
  compact?: boolean;
  autoScroll?: boolean;
  onSent?: () => void;
}) {
  const uid = useId();
  const [subject, setSubject] = useState(doc.subject ?? "");
  const [body, setBody] = useState(doc.body ?? "");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(Boolean(doc.sent_at));
  const [err, setErr] = useState("");
  const cardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    setSubject(doc.subject ?? "");
    setBody(doc.body ?? "");
    setSent(Boolean(doc.sent_at));
  }, [doc.id, doc.updated_at, doc.sent_at]);
  useEffect(() => {
    if (autoScroll && !sent) cardRef.current?.scrollIntoView({ block: "nearest" });
  }, [autoScroll, sent]);
  const keep = (field: "subject" | "body", value: string) => {
    if (value !== (doc[field] ?? "")) void write("save", { type: "doc", id: doc.id, data: { [field]: value } });
  };
  const attachments = [doc.attachment, ...(doc.files ?? [])].filter((item): item is string => Boolean(item));
  const to = [doc.to, ...(doc.cc ?? [])].filter(Boolean).join("，");
  const hasDraft = Boolean(doc.draft);
  const send = async () => {
    setSending(true);
    setErr("");
    try {
      if (subject !== (doc.subject ?? "") || body !== (doc.body ?? "")) {
        await write("save", { type: "doc", id: doc.id, data: { subject, body } });
      }
      await write("mail", { action: "send", doc_id: doc.id });
      setSent(true);
      await refreshAll();
      onSent?.();
    } catch (cause) {
      setErr(cause instanceof Error ? cause.message : "没发出去，再试一次");
    } finally {
      setSending(false);
    }
  };

  if (sent) {
    return (
      <section className="ou-mail-confirm" aria-label="邮件已发送" data-testid="mail-confirm-sent" data-compact={compact ? "" : undefined}>
        <div className="ou-mail-head">
          <Pill tone="green">已发送</Pill>
          <span>发给 {to || "收件人"}</span>
        </div>
        <p className="text-[length:var(--ou-type-sm)] text-[var(--ou-text-secondary)]">
          {subject || "（无标题）"}
          {attachments.length ? ` · 附件 ${attachments.map(fileName).join("，")}` : ""}
        </p>
      </section>
    );
  }

  return (
    <section ref={cardRef} className="ou-mail-confirm" aria-label="确认发送投递邮件" data-testid="mail-confirm" data-compact={compact ? "" : undefined}>
      <div className="ou-mail-head">
        <Pill tone="yellow">待你确认</Pill>
        <span>{hasDraft ? "已存进邮箱的草稿箱，点「确认发送」才会发出" : "核对后点「确认发送」才会发出"}</span>
      </div>
      <dl className="ou-mail-kv">
        <div><dt>发件人</dt><dd>{from || "已连接邮箱"}</dd></div>
        <div><dt>收件人</dt><dd>{to || "（未填）"}</dd></div>
        <div><dt>附件</dt><dd>{attachments.length ? attachments.map(fileName).join("，") : "没有附件"}</dd></div>
      </dl>
      <label className="ou-mail-label" htmlFor={`${uid}-subject`}>标题</label>
      <input id={`${uid}-subject`} className="ou-input" value={subject} onChange={(e) => setSubject(e.target.value)} onBlur={() => keep("subject", subject)} />
      <label className="ou-mail-label" htmlFor={`${uid}-body`}>正文</label>
      <textarea id={`${uid}-body`} className="ou-input" rows={compact ? 3 : 8} value={body} onChange={(e) => setBody(e.target.value)} onBlur={() => keep("body", body)} />
      {missing.length > 0 && <ul className="ou-mail-list">{missing.map((item) => <li key={item}>{item}</li>)}</ul>}
      <p className="ou-mail-hint">{compact ? (hasDraft ? "发送后草稿会删除，岗位改为「已投递」。" : "发送后如果挂了岗位，会改成「已投递」。") : "这里改的标题和正文会照这里发出；发出后草稿箱里那份会删掉，岗位改成「已投递」。"}</p>
      <div className="ou-mail-actions">
        {onRewrite && <button type="button" className="ou-button ou-button-ghost ou-button-sm" disabled={busy || sending} onClick={onRewrite}>重写草稿</button>}
        <Button variant="primary" disabled={sending || busy || !subject.trim()} onClick={() => void send()} data-testid="mail-send">
          <Send size={14} aria-hidden="true" />{sending ? "正在发送…" : "确认发送"}
        </Button>
      </div>
      {err && <p role="alert" className="ou-mail-error">{err}</p>}
    </section>
  );
}
