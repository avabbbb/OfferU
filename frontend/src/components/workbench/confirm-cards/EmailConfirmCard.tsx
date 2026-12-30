"use client";

// 邮件投递 / 回复 HR 的手账确认卡。同一张卡同时用在对话流与岗位详情（embedded）。
// 状态永远从 doc 记录派生：draft / sent / cancelled / deleted；编辑先落草稿，发送由用户点。

import Link from "next/link";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, ChevronDown, Copy, FileText, Mail, Paperclip, Pencil, Redo2, Undo2 } from "lucide-react";

import { Button, Menu, type MenuItem, Select } from "@/components/ui";
import { copyToClipboard } from "@/components/workbench/AgentMessageActions";
import { isComposingEvent } from "@/lib/useListboxKeyboard";
import { exportResume } from "@/lib/resumeExport";
import { type Doc, refreshAll, useTool, when, write } from "@/lib/core";
import { useDraftHistory } from "@/lib/draftHistory";
import {
  fileToAttachment,
  getExtensionMail,
  MAX_ATTACHMENT_BYTES,
  useExtensionMail,
  WEBMAIL_LABEL,
  WEBMAIL_OPTIONS,
  type WebmailId,
} from "@/lib/local/extensionMail";
import { isMailUnsupported, mailApi, rewriteMailDraft, type EmailDoc, type MailRewritePreset } from "@/lib/mailClient";

import { ConfirmCardPrimaryButton, ConfirmCardStatusLine, NotebookConfirmCard } from "./NotebookConfirmCard";

type Fields = { to: string; cc: string; bcc: string; subject: string; body: string };
const EMPTY: Fields = { to: "", cc: "", bcc: "", subject: "", body: "" };
const PRESETS: Array<{ preset: MailRewritePreset; label: string }> = [
  { preset: "concise", label: "更简短" },
  { preset: "formal", label: "更正式" },
  { preset: "highlight_fit", label: "突出匹配" },
  { preset: "followup", label: "礼貌跟进" },
];

const splitAddresses = (value: string): string[] => value.split(/[,，;；\n]+/).map((item) => item.trim()).filter(Boolean);
const joinAddresses = (value?: string | string[] | null): string => (Array.isArray(value) ? value.join(", ") : value ?? "");
const fileName = (path: string): string => path.split(/[\\/]/).pop() || path;
const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : "操作没完成，再试一次");
const isNotFound = (cause: unknown): boolean => {
  const error = cause as { status?: number; code?: string; message?: string } | null;
  return error?.status === 404 || error?.code === "not_found" || /不存在/.test(String(error?.message ?? ""));
};

type MailMode = { kind: "checking" } | { kind: "desktop"; address: string } | { kind: "disconnected" } | { kind: "web" };

function useMailMode(): MailMode {
  const [mode, setMode] = useState<MailMode>({ kind: "checking" });
  useEffect(() => {
    let alive = true;
    mailApi.status()
      .then((status) => { if (alive) setMode(status.account ? { kind: "desktop", address: status.account.address } : { kind: "disconnected" }); })
      .catch((cause) => { if (alive) setMode(isMailUnsupported(cause) ? { kind: "web" } : { kind: "disconnected" }); });
    return () => { alive = false; };
  }, []);
  return mode;
}

export function EmailConfirmCard({
  docId,
  jobId,
  embedded = false,
  isPrimaryActive = true,
  terminalKey,
  onTerminalChange,
}: {
  docId: number;
  jobId?: number | null;
  embedded?: boolean;
  isPrimaryActive?: boolean;
  /** Inline-card identity for the thread's single-primary logic. */
  terminalKey?: string;
  onTerminalChange?: (key: string, terminal: boolean) => void;
}) {
  const { data, error } = useTool<{ record: EmailDoc }>("get", { type: "doc", id: docId });
  const doc = data?.record;
  const mode = useMailMode();
  const [ext, chooseWebmail] = useExtensionMail(mode.kind === "web");
  const resumes = useTool<{ items: Doc[] }>("list", { type: "doc" });
  const history = useDraftHistory<Fields>(EMPTY, { debounceMs: 500 });
  const { value, setValue, replace, undo, redo, canUndo, canRedo, reset } = history;
  const initialized = useRef<string | null>(null);
  const [busy, setBusy] = useState<"" | "send" | "open" | "rewrite" | "save" | "attachment" | "cancel" | "reopen" | "delete" | "mark">("");
  const [errorTextState, setErrorTextState] = useState("");
  const [notice, setNotice] = useState("");
  const [ccOpen, setCcOpen] = useState(false);
  const [rewriteOpen, setRewriteOpen] = useState(false);
  const [rewriteText, setRewriteText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [opened, setOpened] = useState(false);
  const [copied, setCopied] = useState(false);
  const [deletedLocal, setDeletedLocal] = useState(false);
  const dirtyRef = useRef(false);
  const picker = useRef<HTMLInputElement | null>(null);
  const attachmentRef = useRef<HTMLDivElement | null>(null);

  // A card may be re-pointed at another draft (JobDetail "重新起草"): every local flag is per doc.
  useEffect(() => {
    setDeletedLocal(false);
    setFile(null);
    setOpened(false);
    setCopied(false);
    setNotice("");
    setErrorTextState("");
    dirtyRef.current = false;
    initialized.current = null;
  }, [docId]);

  useEffect(() => {
    if (!doc) return;
    const stamp = `${doc.id}:${doc.updated_at ?? ""}`;
    if (initialized.current === stamp) return;
    const sameDoc = initialized.current?.startsWith(`${doc.id}:`) ?? false;
    // Local typing wins until it is auto-saved; an external re-draft / Agent edit resets the form.
    if (sameDoc && dirtyRef.current) return;
    const next = { to: doc.to ?? "", cc: joinAddresses(doc.cc), bcc: joinAddresses(doc.bcc), subject: doc.subject ?? "", body: doc.body ?? "" };
    const alreadyCurrent = next.to === value.to.trim()
      && next.cc === splitAddresses(value.cc).join(", ")
      && next.bcc === splitAddresses(value.bcc).join(", ")
      && next.subject === value.subject
      && next.body === value.body;
    initialized.current = stamp;
    if (alreadyCurrent) return; // our own auto-save: keep the undo stack intact
    reset(next);
    dirtyRef.current = false;
    if (Array.isArray(doc.cc) ? doc.cc.length > 0 : Boolean(doc.cc)) setCcOpen(true);
    if (Array.isArray(doc.bcc) ? doc.bcc.length > 0 : Boolean(doc.bcc)) setCcOpen(true);
  }, [doc?.id, doc?.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const fieldPatch = () => ({
    to: value.to.trim(),
    cc: splitAddresses(value.cc),
    bcc: splitAddresses(value.bcc),
    subject: value.subject.trim(),
    body: value.body,
  });
  // The mail tool schema takes Cc/Bcc as comma strings; doc storage keeps arrays.
  const mailFields = () => ({
    to: value.to.trim(),
    cc: splitAddresses(value.cc).join(", "),
    bcc: splitAddresses(value.bcc).join(", "),
    subject: value.subject.trim(),
    body: value.body,
  });
  const saveFields = async (data: Record<string, unknown> = fieldPatch()) => {
    await write("save", { type: "doc", id: docId, data });
    await refreshAll();
  };
  const run = async (kind: typeof busy, action: () => Promise<void>) => {
    setBusy(kind);
    setErrorTextState("");
    try {
      await action();
    } catch (cause) {
      setErrorTextState(errorText(cause));
    } finally {
      setBusy("");
    }
  };

  // Persist typing that has not hit the 900ms debounce yet, before an action reads the doc.
  const flushDraft = async (force = false) => {
    if (!dirtyRef.current && !force) return;
    dirtyRef.current = false;
    try {
      await saveFields();
    } catch (cause) {
      dirtyRef.current = true;
      throw cause;
    }
  };

  const send = () => run("send", async () => {
    if (!value.to.trim() || !value.subject.trim()) throw new Error("收件人或主题还没填，补上后再发送。");
    await flushDraft();
    await write("mail", { action: "send", doc_id: docId, ...mailFields() });
    setNotice(typeof doc?.job_id === "number" ? "已发送，岗位已推进至已投递" : "已发送");
    await refreshAll();
  });
  const openWebmail = (provider: WebmailId) => run("open", async () => {
    const extMail = getExtensionMail();
    if (!extMail) throw new Error("没检测到浏览器插件：先装 OfferU 插件，或改用邮件客户端。");
    if (!value.to.trim() || !value.subject.trim()) throw new Error("收件人或主题还没填，补上后再打开。");
    await flushDraft(true);
    const addresses = splitAddresses(value.to);
    await extMail.compose({
      provider,
      to: addresses[0],
      cc: [...addresses.slice(1), ...splitAddresses(value.cc)],
      bcc: splitAddresses(value.bcc),
      subject: value.subject.trim(),
      body: value.body,
      attachment: file ? await fileToAttachment(file) : null,
    });
    setOpened(true);
    setNotice(`已在 ${WEBMAIL_LABEL[provider]} 打开写信页，发送后回来标为已投递`);
  });
  const saveToDraft = () => run("save", async () => {
    await flushDraft();
    await write("mail", { action: "draft", doc_id: docId, ...mailFields() });
    setNotice("已存回邮箱草稿箱");
    await refreshAll();
  });
  const replaceResume = (resumeId: string) => run("attachment", async () => {
    await flushDraft();
    await write("mail", { action: "draft", doc_id: docId, resume_id: Number(resumeId) });
    setNotice("已切换简历附件");
    await refreshAll();
  });
  const rewrite = (preset: MailRewritePreset | null, instruction = rewriteText) => run("rewrite", async () => {
    if (!preset && !instruction.trim()) throw new Error("先告诉 Agent 怎么改，例如「更简短」。");
    const out = await rewriteMailDraft({
      doc_id: docId,
      job_id: jobId ?? doc?.job_id ?? null,
      subject: value.subject,
      body: value.body,
      instruction,
      preset,
    });
    dirtyRef.current = true;
    replace({ ...value, subject: out.subject, body: out.body });
    setRewriteOpen(false);
    setRewriteText("");
    setNotice("已按你的要求改写，可撤销");
  });
  const cancelDraft = () => run("cancel", async () => {
    await flushDraft();
    await write("save", { type: "doc", id: docId, data: { cancelled_at: new Date().toISOString() } });
    setNotice("草稿已取消");
    await refreshAll();
  });
  const reopen = () => run("reopen", async () => {
    await write("save", { type: "doc", id: docId, data: { cancelled_at: null } });
    setNotice("草稿已恢复编辑");
    await refreshAll();
  });
  const deleteDraft = () => run("delete", async () => {
    await write("delete", { type: "doc", id: docId });
    setDeletedLocal(true);
    setNotice("草稿已删除");
    await refreshAll();
  });
  const markApplied = () => run("mark", async () => {
    if (typeof doc?.job_id !== "number") throw new Error("这封邮件没有关联岗位。");
    await write("save", { type: "job", id: doc.job_id, data: { status: "applied" } });
    setNotice("已标为已投递");
    await refreshAll();
  });
  const markDirty = () => { dirtyRef.current = true; };
  const pickAttachment = (input: HTMLInputElement) => {
    const next = input.files?.[0] ?? null;
    if (next && next.size > MAX_ATTACHMENT_BYTES) {
      setErrorTextState("PDF 超过 5 MB，请在邮箱里手动添加附件");
      setFile(null);
      input.value = "";
      return;
    }
    setErrorTextState("");
    setFile(next);
    setNotice(next ? `已选附件：${next.name}` : "已移除附件");
  };
  const focusAttachment = () => {
    if (mode.kind === "web") {
      picker.current?.click();
      return;
    }
    const row = attachmentRef.current;
    if (!row) return;
    if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
    row.querySelector<HTMLElement>(".ou-select-trigger, button, [tabindex]")?.focus({ preventScroll: true });
  };
  const copy = async () => {
    const lines = [
      `收件人：${value.to}`,
      ...(value.cc.trim() ? [`抄送：${value.cc.trim()}`] : []),
      ...(value.bcc.trim() ? [`密送：${value.bcc.trim()}`] : []),
      `主题：${value.subject}`,
      "",
      value.body,
    ];
    if (!await copyToClipboard(lines.join("\n"))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const copyButton = (
    <button type="button" className="ou-icon-button" aria-label={copied ? "已复制" : "复制邮件"} title={copied ? "已复制" : "复制邮件"} onClick={() => void copy()}>
      {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
    </button>
  );
  const attachment = file?.name ?? (doc?.attachment ? fileName(doc.attachment) : doc?.files?.[0] ? fileName(doc.files[0]) : "");
  const resumeOptions = (resumes.data?.items ?? []).filter((item) => item.kind === "resume").map((item) => ({ value: String(item.id), label: item.title || `简历 #${item.id}` }));
  const sent = Boolean(doc?.sent_at);
  const cancelled = Boolean(doc?.cancelled_at);
  const terminal = sent || cancelled || deletedLocal || isNotFound(error);
  const webReady = mode.kind === "web" && ext.status === "ready";
  const provider: WebmailId = ext.status === "ready" ? ext.caps.provider ?? "gmail" : "gmail";
  const missing = !value.to.trim()
    ? "还缺收件人：补上邮箱后再发送。"
    : !value.subject.trim()
      ? "还缺主题：补上后再发送。"
      : !attachment
        ? "还没有简历附件；需要的话在附件区选择。"
        : "";
  const statusText = errorTextState || (busy === "send" ? "正在发送…" : busy === "rewrite" ? "正在改写…" : busy ? "正在保存…"
    : notice || (opened ? `已在 ${WEBMAIL_LABEL[provider]} 打开写信页` : typeof doc?.job_id === "number" ? "草稿已自动保存 · 发送后推进至已投递" : "草稿已自动保存"));
  const paperclipDisabled = Boolean(busy) || (mode.kind === "web" ? !webReady : mode.kind !== "desktop" || resumeOptions.length === 0);
  const paperclipTitle = busy
    ? "正在保存…"
    : mode.kind === "web"
      ? (webReady ? "附件" : "浏览器插件未就绪，暂时不能添加附件")
      : mode.kind === "desktop"
        ? (resumeOptions.length ? "定位到简历附件" : "还没有可用简历，先在简历页创建")
        : "先连接邮箱或安装浏览器插件";
  useEffect(() => {
    if (!doc || !dirtyRef.current || sent || cancelled || deletedLocal || busy) return;
    const timer = window.setTimeout(() => {
      dirtyRef.current = false;
      void write("save", {
        type: "doc", id: docId,
        data: { to: value.to.trim(), cc: splitAddresses(value.cc), bcc: splitAddresses(value.bcc), subject: value.subject, body: value.body },
      }).catch(() => { dirtyRef.current = true; });
    }, 900);
    return () => window.clearTimeout(timer);
  }, [value, doc?.id, sent, cancelled, deletedLocal, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  // Tell the thread which card is still actionable; terminal cards never own the single primary.
  useEffect(() => {
    if (!terminalKey) return;
    onTerminalChange?.(terminalKey, terminal);
  }, [terminalKey, onTerminalChange, terminal]);

  if (deletedLocal || isNotFound(error)) {
    return (
      <NotebookConfirmCard icon={Mail} title="邮件草稿" hideIcon status={{ tone: "gray", label: "已删除" }} statusPlacement="before-title" terminal embedded={embedded} isPrimaryActive={false}>
        <p className="ou-confirm-email-stamp">这封邮件草稿已被删除。</p>
      </NotebookConfirmCard>
    );
  }
  if (error && !doc) {
    return (
      <NotebookConfirmCard icon={Mail} title="邮件草稿" embedded={embedded} isPrimaryActive={false} statusLine={<ConfirmCardStatusLine state="error">{errorText(error)}</ConfirmCardStatusLine>}>
        <p className="ou-confirm-email-stamp">邮件草稿没读出来，刷新后再试。</p>
      </NotebookConfirmCard>
    );
  }
  if (!doc) {
    return (
      <NotebookConfirmCard icon={Mail} title="邮件草稿" embedded={embedded} isPrimaryActive={false} statusLine={<ConfirmCardStatusLine state="busy">正在读取邮件草稿…</ConfirmCardStatusLine>}>
        <p className="ou-confirm-email-stamp">正在读取…</p>
      </NotebookConfirmCard>
    );
  }

  if (sent) {
    return (
      <NotebookConfirmCard
        icon={Mail}
        title="邮件草稿"
        hideIcon
        status={{ tone: "green", label: "已发送" }}
        statusPlacement="before-title"
        terminal
        terminalTools={copyButton}
        embedded={embedded}
        isPrimaryActive={false}
        data-testid="email-card-sent"
      >
        <div className="ou-confirm-email-summary">
          <p><span>发给</span>{doc.to || "（无）"}</p>
          <p><span>主题</span>{doc.subject || "（无标题）"}</p>
          {attachment && <p><span>附件</span>{attachment}</p>}
        </div>
        <p className="ou-confirm-email-stamp" data-tone="green"><Check size={13} aria-hidden /> {doc.sent_at ? when(doc.sent_at) : "已发送"} · 已通过邮箱发出{typeof doc.job_id === "number" ? " · 岗位已推进至已投递" : ""}</p>
        {typeof doc.job_id === "number" && (
          <div className="ou-confirm-email-terminal-link">
            <Link className="ou-button ou-button-secondary ou-button-sm" href={`/jobs/${doc.job_id}`}>查看岗位</Link>
          </div>
        )}
      </NotebookConfirmCard>
    );
  }

  if (cancelled) {
    return (
      <NotebookConfirmCard
        icon={Mail}
        title="邮件草稿"
        hideIcon
        status={{ tone: "gray", label: "已取消" }}
        statusPlacement="before-title"
        terminal
        embedded={embedded}
        isPrimaryActive={false}
        data-testid="email-card-cancelled"
      >
        <div className="ou-confirm-email-summary">
          <p><span>发给</span>{doc.to || "（无）"}</p>
          <p><span>主题</span>{doc.subject || "（无标题）"}</p>
        </div>
        <p className="ou-confirm-email-stamp">这封草稿已取消，不会再发送。</p>
        <div className="ou-confirm-email-terminal-actions">
          <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={() => void reopen()}>重新编辑</Button>
          <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void deleteDraft()}>删除草稿</Button>
        </div>
      </NotebookConfirmCard>
    );
  }

  const webmailItems: MenuItem[] = WEBMAIL_OPTIONS.map((option) => ({
    label: option.label,
    checked: option.value === provider,
    onSelect: () => void chooseWebmail(option.value as WebmailId),
  }));
  const webmailLabel = WEBMAIL_LABEL[provider] ?? "邮箱";
  const mailTo = splitAddresses(value.to);
  const mailCc = [...mailTo.slice(1), ...splitAddresses(value.cc)];
  const mailto = `mailto:${mailTo[0] ?? ""}?subject=${encodeURIComponent(value.subject)}&body=${encodeURIComponent(value.body)}${mailCc.length ? `&cc=${encodeURIComponent(mailCc.join(","))}` : ""}${value.bcc.trim() ? `&bcc=${encodeURIComponent(splitAddresses(value.bcc).join(","))}` : ""}`;

  return (
    <NotebookConfirmCard
      icon={Mail}
      title="邮件草稿"
      embedded={embedded}
      isPrimaryActive={isPrimaryActive}
      data-testid="email-card"
      tools={(
        <>
          <button type="button" className="ou-icon-button" aria-label="撤销" title="撤销" disabled={!canUndo || Boolean(busy)} onClick={() => { markDirty(); undo(); }}><Undo2 size={15} aria-hidden /></button>
          <button type="button" className="ou-icon-button" aria-label="重做" title="重做" disabled={!canRedo || Boolean(busy)} onClick={() => { markDirty(); redo(); }}><Redo2 size={15} aria-hidden /></button>
          <button
            type="button"
            className="ou-icon-button"
            aria-label="附件"
            title={paperclipTitle}
            disabled={paperclipDisabled}
            onClick={focusAttachment}
          >
            <Paperclip size={15} aria-hidden />
          </button>
          <input ref={picker} type="file" accept="application/pdf,.pdf" hidden onChange={(event) => pickAttachment(event.target)} />
        </>
      )}
      footer={(
        <div className="ou-confirm-email-actions">
          <div className="ou-confirm-email-left">
            <button type="button" className="ou-confirm-magic" disabled={Boolean(busy)} onClick={() => setRewriteOpen((open) => !open)}>
              <Pencil size={13} aria-hidden />帮我写
            </button>
            {embedded && (mode.kind === "disconnected" || (mode.kind === "web" && !webReady)) ? (
              <button type="button" className="ou-confirm-email-link" data-testid="mailto-copy" onClick={() => void copy()}>
                {copied ? "已复制正文与收件人" : "复制正文与收件人"}
              </button>
            ) : copyButton}
          </div>
          <div className="ou-confirm-email-right">
            {mode.kind === "desktop" ? (
              <ConfirmCardPrimaryButton disabled={Boolean(busy) || !value.to.trim() || !value.subject.trim()} onClick={() => void send()} data-testid="email-send">
                {busy === "send" ? "正在发送…" : "确认发送"}
              </ConfirmCardPrimaryButton>
            ) : webReady ? (
              <div className="ou-confirm-email-split">
                <button type="button" className={`ou-button ${isPrimaryActive ? "ou-button-primary" : "ou-button-secondary"} ou-button-sm ou-confirm-email-split-main`} disabled={Boolean(busy) || !value.to.trim() || !value.subject.trim()} onClick={() => void openWebmail(provider)}>
                  {busy === "open" ? "正在打开…" : `在 ${webmailLabel} 中打开草稿`}
                </button>
                <Menu
                  trigger={<button type="button" className={`ou-button ${isPrimaryActive ? "ou-button-primary" : "ou-button-secondary"} ou-button-sm ou-confirm-email-split-chevron`} aria-label="选择邮箱" disabled={Boolean(busy)}><ChevronDown size={14} aria-hidden /></button>}
                  items={webmailItems}
                  label="选择邮箱"
                />
              </div>
            ) : (
              <a className="ou-button ou-button-secondary ou-button-sm" href={mailto}>用邮件客户端打开</a>
            )}
            {mode.kind === "web" && typeof doc.job_id === "number" && (
              <Button variant="secondary" size="sm" disabled={Boolean(busy)} onClick={() => void markApplied()}>标为已投递</Button>
            )}
            {mode.kind === "disconnected" && <Link className="ou-button ou-button-secondary ou-button-sm" href="/settings?section=mail">连邮箱后直接发送</Link>}
          </div>
        </div>
      )}
      statusLine={(
        <div className="ou-confirm-email-statusline">
          <ConfirmCardStatusLine state={errorTextState ? "error" : busy ? "busy" : "done"}>{statusText}</ConfirmCardStatusLine>
          <div className="ou-confirm-email-status-links">
            {mode.kind === "desktop" && <button type="button" className="ou-confirm-email-link" disabled={Boolean(busy)} onClick={() => void saveToDraft()}>存回草稿箱</button>}
            <button type="button" className="ou-confirm-email-link" disabled={Boolean(busy)} onClick={() => void cancelDraft()}>取消草稿</button>
          </div>
        </div>
      )}
    >
      <div className="ou-confirm-email-field">
        <label htmlFor={`email-to-${docId}`}>收件人</label>
        <input id={`email-to-${docId}`} value={value.to} placeholder="hr@company.com" disabled={Boolean(busy)} onChange={(event) => { markDirty(); setValue({ ...value, to: event.target.value }); }} />
        {!ccOpen && <button type="button" className="ou-confirm-email-cc" onClick={() => setCcOpen(true)}>+ 抄送 / 密送</button>}
      </div>
      {ccOpen && (
        <>
          <div className="ou-confirm-email-field"><label htmlFor={`email-cc-${docId}`}>抄送</label><input id={`email-cc-${docId}`} value={value.cc} placeholder="多个用逗号分开" disabled={Boolean(busy)} onChange={(event) => { markDirty(); setValue({ ...value, cc: event.target.value }); }} /></div>
          <div className="ou-confirm-email-field"><label htmlFor={`email-bcc-${docId}`}>密送</label><input id={`email-bcc-${docId}`} value={value.bcc} placeholder="多个用逗号分开" disabled={Boolean(busy)} onChange={(event) => { markDirty(); setValue({ ...value, bcc: event.target.value }); }} /></div>
        </>
      )}
      <div className="ou-confirm-email-field">
        <label htmlFor={`email-subject-${docId}`}>主题</label>
        <input id={`email-subject-${docId}`} value={value.subject} disabled={Boolean(busy)} onChange={(event) => { markDirty(); setValue({ ...value, subject: event.target.value }); }} />
      </div>
      <div ref={attachmentRef} className="ou-confirm-email-attachment" tabIndex={-1}>
        <FileText size={14} aria-hidden />
        <span className="ou-confirm-email-file">{attachment || "未添加简历附件"}</span>
        {mode.kind === "desktop" && resumeOptions.length > 0 && (
          <Select size="sm" aria-label="替换简历附件" value={doc.resume_id ? String(doc.resume_id) : undefined} placeholder="替换" options={resumeOptions} disabled={Boolean(busy)} onValueChange={(next) => void replaceResume(next)} />
        )}
        {mode.kind === "web" && (
          <button
            type="button"
            className="ou-confirm-email-link"
            disabled={Boolean(busy) || !webReady}
            title={webReady ? (attachment ? "替换 PDF" : "选择 PDF") : "浏览器插件未就绪，暂时不能添加附件"}
            onClick={() => picker.current?.click()}
          >
            {attachment ? "替换" : "选择 PDF"}
          </button>
        )}
        {(mode.kind === "web" || mode.kind === "disconnected") && doc.resume_id && <button type="button" data-testid="mailto-download-resume" className="ou-confirm-email-link" disabled={Boolean(busy)} onClick={() => exportResume(doc.resume_id!, "pdf").catch((cause) => setErrorTextState(errorText(cause)))}>{embedded && !webReady ? "一键下载绑定简历 PDF（规范命名）" : "导出 PDF"}</button>}
      </div>
      <textarea
        className="ou-confirm-email-body"
        aria-label="邮件正文"
        rows={6}
        value={value.body}
        disabled={Boolean(busy)}
        onChange={(event) => { markDirty(); setValue({ ...value, body: event.target.value }); }}
      />
      {missing && <p className="ou-confirm-email-hint">{missing}</p>}
      {rewriteOpen && (
        <div className="ou-confirm-email-rewrite">
          <div className="ou-confirm-email-chips" role="group" aria-label="快捷改写">
            {PRESETS.map((item) => (
              <button key={item.preset} type="button" className="ou-confirm-email-chip" disabled={Boolean(busy)} onClick={() => void rewrite(item.preset)}>{item.label}</button>
            ))}
          </div>
          <div className="ou-confirm-email-rewrite-row">
            <input
              value={rewriteText}
              aria-label="改写指令"
              placeholder="也可以直接说怎么改…"
              disabled={Boolean(busy)}
              onChange={(event) => setRewriteText(event.target.value)}
              onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
                if (event.key !== "Enter" || isComposingEvent(event)) return;
                event.preventDefault();
                void rewrite(null);
              }}
            />
            <Button variant="secondary" size="sm" disabled={busy === "rewrite"} onClick={() => void rewrite(null)}>{busy === "rewrite" ? "改写中…" : "改写"}</Button>
          </div>
        </div>
      )}
    </NotebookConfirmCard>
  );
}
