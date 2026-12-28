"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import {
  CalendarClock, ChevronDown, ChevronLeft, ChevronRight, ClipboardList, ExternalLink, FileText, Gauge, Maximize2, MessageSquareText,
  Link2, ListChecks, NotebookPen, ScrollText, Send, ShieldCheck, Target, Telescope,
} from "lucide-react";

import { AddEvent, EventRow } from "@/components/core/EventList";
import { ResearchCard } from "@/components/core/ResearchCard";
import { PageError, PageLoading } from "@/components/layout/PageState";
import { DisclosurePanel } from "@/components/settings/SettingsLayout";
import { Button, Pill, Select, type Tone } from "@/components/ui";
import { boardFollowupApi, type FollowupDraftKind, type FollowupDraftView } from "@/lib/api";
import { MailConfirm, type EmailDoc } from "@/components/mail/MailConfirm";
import { type Doc, type Event, JOB_STATUS, type Job, refreshAll, tool, useTool, when, write } from "@/lib/core";
import { describeSkillsUsed, type SkillUsage } from "@/lib/userSkills";
import { evaluateJobs } from "@/lib/evaluate";
import { fileToAttachment, useExtensionMail, WEBMAIL_LABEL, WEBMAIL_OPTIONS, type ExtensionMailCapabilities, type WebmailId, getExtensionMail } from "@/lib/local/extensionMail";
import { jobSourceLabel } from "@/lib/jobSources";
import { isMailUnsupported, mailApi } from "@/lib/mailClient";
import { exportResume } from "@/lib/resumeExport";

import { JobEvidenceSignature, hasEvidenceSignature } from "./JobEvidenceCard";
import { JobTag, StatusPicker } from "./JobPickers";
import { RoleIntelligencePanel, splitResearchDocs } from "./RoleIntelligencePanel";
import { GroundedResume, InterviewPrep, LeadBadges, LeadSource, PendingConfirm, discoveredLabel, groundedResumeOf, interviewNoteOf, mergeGroundedRows } from "./LeadPanels";
import { ResumeJobCheck } from "./ResumeJobCheck";
import { STAGE_TONE } from "./stage";
import "@/styles/jobs.css";

// 岗位详情（Apple HIG）：页头说清「哪家、什么岗、到哪一步」；焦点卡是分数圆环 + 证据细线（JobEvidenceCard）、一句本质和一个墨黑的下一步；
// 评估、要求、JD、事项、材料、投递助手、备注都收进分组卡片里的披露行，点开再看。
// 同一个组件给 /jobs/:id 整页、宽屏列表右侧详情、窄屏推入详情用。

type SectionKey = "lead" | "evaluation" | "posting" | "jd" | "role-intel" | "grounded" | "interview" | "events" | "docs" | "assist" | "notes" | "research";
type Detail = { record: Job; events: Event[]; docs: Doc[] };

const SPRING = { type: "spring", stiffness: 420, damping: 40 } as const;

function Section({ id, icon, title, summary, open, onToggle, children, testId }: {
  id: SectionKey;
  icon: ReactNode;
  title: string;
  summary?: ReactNode;
  open: boolean;
  onToggle: (id: SectionKey) => void;
  children: ReactNode;
  testId?: string;
}) {
  const panel = useId();
  return (
    <div className="jb-section" data-open={open ? "" : undefined} data-testid={testId}>
      <button type="button" className="jb-section-toggle" aria-expanded={open} aria-controls={panel} onClick={() => onToggle(id)}>
        <span className="ou-tile" aria-hidden="true">{icon}</span>
        <span className="jb-section-title">{title}</span>
        <span className="jb-section-summary">{summary}</span>
        <ChevronRight size={16} className="jb-section-chevron" aria-hidden="true" />
      </button>
      <DisclosurePanel open={open} id={panel}>
        <div className="jb-section-body">{children}</div>
      </DisclosurePanel>
    </div>
  );
}

function LongText({ job, field, label, placeholder, textareaRef }: { job: Job; field: "jd" | "notes"; label: string; placeholder: string; textareaRef?: React.Ref<HTMLTextAreaElement> }) {
  const [value, setValue] = useState(job[field] ?? "");
  useEffect(() => setValue(job[field] ?? ""), [job, field]);
  return (
    <textarea ref={textareaRef} value={value} onChange={(e) => setValue(e.target.value)} placeholder={placeholder} aria-label={label}
      rows={field === "jd" ? 10 : 4} data-doc={field === "jd" ? "" : undefined}
      onBlur={() => { if (value !== (job[field] ?? "")) void write("save", { type: "job", id: job.id, data: { [field]: value || null } }); }}
      className="jb-textarea" />
  );
}

type ApplyCheck = { kind: string; detail: string };
type ApplyChecks = { block: ApplyCheck[]; warn: ApplyCheck[] };

/** 网申回答的核对结果：档案里找不到出处的数字和拔高说法，粘贴前看得到。只提醒，不改回答。 */
export function ApplyFlags({ checks }: { checks: ApplyChecks }) {
  return (
    <ul className="jb-flags" aria-label="网申回答核对">
      <li className="jb-flags-lead">程序对着你已确认的档案和定制简历查了一遍，这几处找不到出处，粘贴前请改掉或补进档案：</li>
      {checks.block.map((check, i) => <li key={"b" + i} data-tone="block">{check.detail}</li>)}
      {checks.warn.map((check, i) => <li key={"w" + i} data-tone="warn">留意：{check.detail}</li>)}
    </ul>
  );
}

function ApplyChat({ job }: { job: Job }) {
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  const [checks, setChecks] = useState<ApplyChecks | null>(null);
  const [err, setErr] = useState("");
  const hasJd = Boolean(job.jd?.trim());
  return (
    <div className="jb-block">
      <h4 className="jb-subhead">官网网申问答</h4>
      <p>贴官网上的问题，按 JD 和这个岗位的定制简历回答；问答存在材料里的「官网投递对话」，可撤销。</p>
      <textarea value={question} onChange={(e) => setQuestion(e.target.value)} rows={3} aria-label="官网问题"
        placeholder={hasJd ? "比如：请描述一个你主导的项目（500 字以内）" : "先在下面贴 JD"} className="jb-textarea" />
      <div className="jb-actions">
        <button type="button" disabled={busy || !hasJd || !question.trim()} className="jb-text"
          onClick={async () => {
            setBusy(true); setErr(""); setChecks(null);
            try {
              const out = await write<{ answer: string; checks?: ApplyChecks }>("apply_answer", { job_id: job.id, question });
              setAnswer(out.answer); setChecks(out.checks ?? null); setQuestion("");
            } catch (e) {
              setErr(e instanceof Error ? e.message : "没答出来，再试一次");
            } finally {
              setBusy(false);
            }
          }}>{busy ? "正在写…" : "回答"}</button>
        {err && <span role="alert" className="jb-error">{err}</span>}
      </div>
      {answer && <div className="jb-paper">{answer}</div>}
      {answer && checks && (checks.block.length > 0 || checks.warn.length > 0) && <ApplyFlags checks={checks} />}
    </div>
  );
}

type Draft = { doc_id: number; to: string; cc: string[]; subject: string; body: string; attachment?: string | null; attach_error?: string | null; rules: string[]; missing: string[]; resume_id?: number | null };
type MailState = "unsupported" | "disconnected" | { address: string } | null;

/**
 * 投递时要带上的绑定简历：applied_resume_id → 本岗位最新定制版 → 最新主简历 → 任意简历。
 * get(job) 只返回挂在本岗位下的文档（job_id === job.id），主简历（job_id: null）不在其中，
 * 所以 applied_resume_id 或主简历兜底必须回查完整简历 / 单份文档，不能只看 data.docs。
 */
async function resolveBoundResumeOf(job: Job, docs: Doc[]): Promise<Doc | null> {
  const newest = (list: Doc[]) => [...list].sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")) || b.id - a.id);
  const resumes = docs.filter((doc) => doc.kind === "resume");
  if (typeof job.applied_resume_id === "number") {
    const inDocs = resumes.find((doc) => doc.id === job.applied_resume_id);
    if (inDocs) return inDocs;
    try {
      const fetched = await tool<{ record?: Doc }>("get", { type: "doc", id: job.applied_resume_id });
      if (fetched?.record && fetched.record.kind === "resume") return fetched.record;
    } catch {
      // 查不到再走岗位定制版 / 主简历兜底
    }
  }
  const jobBound = newest(resumes.filter((doc) => doc.job_id === job.id));
  if (jobBound.length) return jobBound[0];
  try {
    const listed = await tool<{ items?: Doc[] }>("list", { type: "doc", kind: "resume", full: true, limit: 200 });
    const all = newest((listed?.items ?? []).filter((doc) => doc && doc.kind === "resume"));
    if (typeof job.applied_resume_id === "number") {
      const applied = all.find((doc) => doc.id === job.applied_resume_id);
      if (applied) return applied;
    }
    const bound = all.filter((doc) => doc.job_id === job.id);
    if (bound.length) return bound[0];
    const master = all.filter((doc) => !doc.job_id);
    return master[0] ?? all[0] ?? null;
  } catch {
    return resumes[0] ?? null;
  }
}

function openJobUrl(url: string) {
  if (typeof window === "undefined" || !url) return;
  window.open(url, "_blank", "noopener,noreferrer");
}

const BOARD_PLATFORM_LABEL: Record<string, string> = {
  boss: "BOSS 直聘",
  zhilian: "智联招聘",
  job51: "前程无忧",
  liepin: "猎聘",
};

const BOARD_STATUS_META: Record<string, { label: string; tone: Tone }> = {
  greeted: { label: "待跟进", tone: "gray" },
  delivered: { label: "待跟进", tone: "gray" },
  viewed: { label: "HR 已读", tone: "blue" },
  replied: { label: "待跟进", tone: "yellow" },
  interview: { label: "已约面", tone: "green" },
  rejected: { label: "流程已结束", tone: "red" },
};

/** 国内招聘站同步来的站内进度 + 一键生成只读跟进话术（复制后由用户手动发送）。 */
function BoardProgress({ job }: { job: Job }) {
  const sync = job.board_sync;
  const [draft, setDraft] = useState<FollowupDraftView | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState("");
  if (!sync?.board_status) return null;
  const meta = BOARD_STATUS_META[sync.board_status] ?? { label: "待跟进", tone: "gray" as Tone };
  const platformLabel = BOARD_PLATFORM_LABEL[String(sync.platform ?? "")] ?? "招聘站";
  const rejected = sync.board_status === "rejected";
  const generate = async () => {
    if (rejected) return;
    setBusy(true); setErr(""); setCopied(false);
    try {
      const kind: FollowupDraftKind = sync.board_status === "interview"
        ? "interview_confirm"
        : sync.board_status === "greeted"
          ? "greet"
          : "followup";
      const api = boardFollowupApi as typeof boardFollowupApi | undefined;
      if (!api || typeof api.draft !== "function") throw new Error("当前环境暂不支持生成跟进话术");
      setDraft(await api.draft(job.id, kind));
    } catch (cause) {
      setErr(cause instanceof Error ? cause.message : "生成跟进话术失败，请稍后再试");
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    if (!draft) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("浏览器不允许复制，请手动选中正文复制");
      await navigator.clipboard.writeText(draft.body);
      setCopied(true);
    } catch (cause) {
      setErr(cause instanceof Error ? cause.message : "复制失败，请手动选中正文复制");
    }
  };
  return (
    <section className="jb-board" aria-label="招聘站站内进度" data-testid="job-board-progress">
      <div className="jb-board-head">
        <Pill tone={meta.tone} data-testid="job-board-pill">{meta.label}</Pill>
        <span className="jb-board-platform">{platformLabel}</span>
        {sync.hr_name && <span className="jb-board-meta">HR：{sync.hr_name}</span>}
        {sync.synced_at && <span className="jb-board-meta">同步于 {String(sync.synced_at).replace("T", " ").slice(0, 16)}</span>}
      </div>
      {sync.last_message && <p className="jb-board-msg">对方最新消息：{sync.last_message}</p>}
      {sync.interview_at && <p className="jb-board-msg">面试时间：{String(sync.interview_at).replace("T", " ").slice(0, 16)}</p>}
      {rejected ? (
        <p className="jb-hero-hint">流程已结束，不再生成跟进话术。</p>
      ) : (
        <div className="jb-actions">
          <button type="button" className="jb-text" data-testid="job-board-followup-generate" disabled={busy} onClick={() => void generate()}>
            {busy ? "正在生成…" : "生成跟进话术（复制后手动发送）"}
          </button>
        </div>
      )}
      {err && <p className="jb-error" role="alert">{err}</p>}
      {draft && (
        <div className="jb-board-draft" data-testid="job-board-followup-draft">
          <p className="jb-subhead">主题</p>
          <p className="jb-paper">{draft.subject}</p>
          <p className="jb-subhead">正文</p>
          <p className="jb-paper">{draft.body}</p>
          <div className="jb-actions">
            <button type="button" className="jb-text" data-testid="job-board-followup-copy" onClick={() => void copy()}>
              {copied ? "已复制话术" : "复制话术"}
            </button>
            <span className="jb-hero-hint">复制后到招聘 App / 网页里手动发送，OfferU 不会替你发消息。</span>
          </div>
        </div>
      )}
    </section>
  );
}

/** 桌面版连了邮箱吗：网页版回 501 → unsupported。 */
function useMailState(): MailState {
  const [state, setState] = useState<MailState>(null);
  useEffect(() => {
    let cancelled = false;
    mailApi.status()
      .then((status) => { if (!cancelled) setState(status.account ? { address: status.account.address } : "disconnected"); })
      .catch((cause) => { if (!cancelled) setState(isMailUnsupported(cause) ? "unsupported" : "disconnected"); });
    return () => { cancelled = true; };
  }, []);
  return state;
}

/**
 * 网页版 + 浏览器插件：插件在你已登录的邮箱网页里打开写信页，填好收件人、标题、正文并附上你选的简历 PDF。
 * 墨黑「在 Gmail 中打开草稿」是唯一主操作；发送永远由你在邮箱里点，OfferU 不知道你发没发，所以给一个「已发出？标为已投递」。
 */
function ExtensionCompose({ job, doc, caps, onChoose, missing, onRewrite, mailto, busy }: {
  job: Job;
  doc: EmailDoc;
  caps: ExtensionMailCapabilities;
  onChoose: (provider: WebmailId) => Promise<void>;
  missing: string[];
  onRewrite: () => void;
  mailto: string;
  busy: boolean;
}) {
  const [subject, setSubject] = useState(doc.subject ?? "");
  const [body, setBody] = useState(doc.body ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [opening, setOpening] = useState(false);
  const [opened, setOpened] = useState(false);
  const [marked, setMarked] = useState(false);
  const [err, setErr] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => { setSubject(doc.subject ?? ""); setBody(doc.body ?? ""); }, [doc.id, doc.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps
  const keep = (field: "subject" | "body", value: string) => {
    if (value !== (doc[field] ?? "")) void write("save", { type: "doc", id: doc.id, data: { [field]: value } });
  };
  const provider = caps.provider;
  const label = provider ? WEBMAIL_LABEL[provider] : "邮箱";
  // 网页版导不出 PDF 文件（只能打印另存为），附件缺项由下面的「选择简历 PDF」接手，这里不重复列。
  const todo = missing.filter((item) => !item.startsWith("附件："));
  const open = async () => {
    if (!provider || !doc.to) return;
    setOpening(true); setErr("");
    try {
      keep("subject", subject); keep("body", body);
      await getExtensionMail()!.compose({
        provider, to: doc.to, cc: doc.cc ?? [], subject: subject.trim(), body,
        attachment: file ? await fileToAttachment(file) : null,
      });
      setOpened(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "插件没打开邮箱，再试一次");
    } finally {
      setOpening(false);
    }
  };
  const markApplied = async () => {
    try {
      await write("save", { type: "job", id: job.id, data: { status: "applied" } });
      setMarked(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "没改成已投递");
    }
  };
  const exportPdf = () => {
    if (doc.resume_id) exportResume(doc.resume_id, "pdf").catch((e) => setErr(e instanceof Error ? e.message : "导出失败"));
  };
  return (
    <section className="jb-mail-confirm" aria-label={`在${label}中打开投递邮件草稿`} data-testid="mail-ext-confirm">
      <div className="jb-mail-confirm-head">
        <Pill tone="yellow">待你发送</Pill>
        <span>OfferU 用浏览器插件在{label}网页里填好草稿，你检查后自己点发送</span>
      </div>
      <dl className="jb-kv jb-kv-rows">
        <div>
          <dt>邮箱</dt>
          <dd className="jb-mail-provider">
            <Select size="sm" aria-label="用哪个邮箱打开" value={provider ?? undefined} placeholder="选邮箱" onValueChange={(value) => void onChoose(value as WebmailId)} options={WEBMAIL_OPTIONS} />
          </dd>
        </div>
        <div><dt>收件人</dt><dd>{[doc.to, ...(doc.cc ?? [])].filter(Boolean).join("，")}</dd></div>
        <div>
          <dt>附件</dt>
          <dd className="jb-mail-attach">
            <span>{file ? file.name : "还没选简历 PDF"}</span>
            <button type="button" className="jb-text" onClick={() => picker.current?.click()}>{file ? "换一个" : "选择简历 PDF"}</button>
            <input ref={picker} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => { setFile(e.target.files?.[0] ?? null); setErr(""); }} />
          </dd>
        </div>
      </dl>
      {!file && (
        <p className="jb-hero-hint">
          网页版不能直接生成 PDF 文件：先{doc.resume_id ? <button type="button" className="jb-text jb-inline" onClick={exportPdf}>导出简历 PDF</button> : "导出简历 PDF"}（打印时选「另存为 PDF」），再选它；不选也行，到邮箱里自己加附件。
        </p>
      )}
      <label className="jb-subhead" htmlFor={`mail-subject-${doc.id}`}>标题</label>
      <input id={`mail-subject-${doc.id}`} className="jb-field" value={subject} onChange={(e) => setSubject(e.target.value)} onBlur={() => keep("subject", subject)} />
      <label className="jb-subhead" htmlFor={`mail-body-${doc.id}`}>正文</label>
      <textarea id={`mail-body-${doc.id}`} className="jb-textarea" rows={8} value={body} onChange={(e) => setBody(e.target.value)} onBlur={() => keep("body", body)} />
      {todo.length > 0 && <ul className="jb-list">{todo.map((item) => <li key={item}>{item}</li>)}</ul>}
      {opened ? (
        <p className="jb-mail-sent" role="status">
          <Pill tone="blue">已打开</Pill>
          草稿在{label}的新标签页里。检查收件人和附件后，在{label}里点发送。
          {(job.status === "saved" || job.status === "ready") && !marked && <button type="button" className="jb-text" onClick={() => void markApplied()}>已发出？标为已投递</button>}
          {marked && <span>已标为已投递</span>}
        </p>
      ) : (
        <p className="jb-hero-hint">插件只填写、不发送；邮箱网页改版填不上时，会在邮箱页给你复制内容。</p>
      )}
      <div className="jb-actions jb-mail-confirm-actions">
        <button type="button" className="jb-text" disabled={busy || opening} onClick={onRewrite}>重写草稿</button>
        <a href={mailto} className="jb-text">改用邮件客户端</a>
        <Button variant="primary" disabled={opening || busy || !provider || !subject.trim() || !doc.to} onClick={() => void open()} data-testid="mail-ext-open">
          <ExternalLink size={14} aria-hidden="true" />{opening ? "正在打开…" : opened ? `再次在 ${label} 中打开` : `在 ${label} 中打开草稿`}
        </Button>
      </div>
      {err && <p role="alert" className="jb-error">{err}</p>}
    </section>
  );
}

function EmailDraft({ job, doc: brief, autoStart }: { job: Job; doc?: EmailDoc; autoStart?: number }) {
  const mail = useMailState();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [doc, setDoc] = useState<EmailDoc | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [copiedMailto, setCopiedMailto] = useState(false);
  const connected = typeof mail === "object" && mail !== null;
  // 网页版（没有桌面邮箱）：装了插件就走「在邮箱网页里打开草稿」。
  const [ext, chooseWebmail] = useExtensionMail(mail === "unsupported");
  const viaExtension = mail === "unsupported" && ext.status === "ready";
  const docId = draft?.doc_id ?? brief?.id;
  // 列表里的文档是摘要（正文截断）：确认卡要全文，文档一变就重读。
  useEffect(() => {
    if (!docId || !(connected || viaExtension)) { setDoc(null); return; }
    let cancelled = false;
    tool<{ record: EmailDoc }>("get", { type: "doc", id: docId }).then(({ record }) => { if (!cancelled) setDoc(record); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [docId, brief?.updated_at, draft, connected, viaExtension]);
  const source = draft ?? (doc ? { to: doc.to ?? "", cc: doc.cc ?? [], subject: doc.subject ?? "", body: doc.body ?? "" } : null);
  const mailto = source
    ? "mailto:" + source.to + "?subject=" + encodeURIComponent(source.subject) + "&body=" + encodeURIComponent(source.body)
      + (source.cc.length ? "&cc=" + encodeURIComponent(source.cc.join(",")) : "")
    : "";
  const run = async () => {
    setBusy(true); setErr("");
    try {
      const out = await write<Draft>("draft_email", { job_id: job.id });
      setDraft(out);
      // 连了邮箱：顺手存进邮箱草稿箱，下面出确认卡；没发出去之前什么都不会离开这台电脑以外的草稿箱。
      if (connected) await write("mail", { action: "draft", doc_id: out.doc_id });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "草稿没写出来");
    } finally {
      setBusy(false);
    }
  };
  // 焦点卡的「写投递邮件」：打开这一节并直接开写。
  useEffect(() => { if (autoStart && mail !== null) void run(); }, [autoStart, mail === null]); // eslint-disable-line react-hooks/exhaustive-deps
  const pending = connected && doc && doc.draft && !doc.sent_at ? doc : null;
  const extDoc = viaExtension && doc && !doc.sent_at && doc.to ? doc : null;
  const sent = brief?.sent_at ? brief : null;
  const downloadBoundResume = async () => {
    const resumeId = draft?.resume_id ?? doc?.resume_id ?? brief?.resume_id ?? job.applied_resume_id ?? null;
    if (!resumeId) { setErr("还没有绑定简历，先定制或选一份简历"); return; }
    setErr("");
    try {
      await exportResume(resumeId, "pdf");
    } catch (cause) {
      setErr(cause instanceof Error ? cause.message : "导出简历 PDF 失败");
    }
  };
  const copyMailto = async () => {
    if (!draft) return;
    const text = [
      `收件人：${[draft.to, ...draft.cc].filter(Boolean).join("，")}`,
      `标题：${draft.subject}`,
      "",
      draft.body,
    ].join("\n");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("浏览器不允许复制，请手动选中内容复制");
      await navigator.clipboard.writeText(text);
      setCopiedMailto(true);
    } catch (cause) {
      setErr(cause instanceof Error ? cause.message : "复制失败，请手动选中内容复制");
    }
  };
  return (
    <div className="jb-block">
      <h4 className="jb-subhead">邮件投递</h4>
      {sent && <p className="jb-mail-sent" role="status"><Pill tone="green">已发送</Pill>{when(sent.sent_at!)} 发给 {sent.to}</p>}
      {pending ? (
        <MailConfirm doc={pending} from={(mail as { address: string }).address} missing={draft?.doc_id === pending.id ? draft.missing : []} onRewrite={() => void run()} busy={busy} />
      ) : extDoc && ext.status === "ready" ? (
        <ExtensionCompose
          job={job}
          doc={extDoc}
          caps={ext.caps}
          onChoose={chooseWebmail}
          missing={draft?.doc_id === extDoc.id ? draft.missing : []}
          onRewrite={() => void run()}
          mailto={mailto}
          busy={busy}
        />
      ) : (
        <>
          <div className="jb-actions">
            <button type="button" disabled={busy || mail === null} className="jb-text" onClick={() => void run()}>{busy ? "正在写…" : draft || sent ? "重写草稿" : "写投递邮件"}</button>
            {mail === "disconnected" && <Link href="/settings?section=mail" className="jb-text">连上邮箱后可直接存草稿、确认后发出</Link>}
          </div>
          {draft && !connected && !viaExtension && (
            <div className="jb-block">
              <dl className="jb-kv">
                <div><dt>收件人</dt><dd>{[draft.to, ...draft.cc].join("，")}</dd></div>
                <div><dt>标题</dt><dd>{draft.subject}</dd></div>
              </dl>
              {draft.rules.length > 0 && (
                <ul className="jb-list">{draft.rules.map((rule) => <li key={rule}>JD 要求：{rule}</li>)}</ul>
              )}
              <div className="jb-paper">{draft.body}</div>
              <p>{draft.attachment ? "附件：" + draft.attachment : draft.attach_error ?? "还没有简历，附件要自己加"}</p>
              <div className="jb-actions">
                <button type="button" className="jb-text" data-testid="mailto-download-resume" onClick={() => void downloadBoundResume()}>
                  一键下载绑定简历 PDF（规范命名）
                </button>
                <button type="button" className="jb-text" data-testid="mailto-copy" onClick={() => void copyMailto()}>
                  {copiedMailto ? "已复制正文与收件人" : "复制正文与收件人"}
                </button>
              </div>
              <div className="jb-actions">
                <a href={mailto} className="jb-text"><Send size={14} aria-hidden="true" />在邮件客户端打开（附件要自己拖进去，确认后再发）</a>
              </div>
            </div>
          )}
        </>
      )}
      {err && <span role="alert" className="jb-error">{err}</span>}
    </div>
  );
}

// 岗位要求：收集时从 JD 拆出来的结构化信息。本质放在焦点卡里，这里是招聘类型等、关键词、拆条的要求。
const POSTING_META = [["hire_type", "招聘类型"], ["team", "部门"], ["years", "年限"], ["education", "学历"], ["salary", "薪资"], ["job_code", "编号"], ["posted_at", "发布日"]] as const;
const POSTING_LISTS = [["hard_reqs", "硬性要求"], ["responsibilities", "职责"], ["soft_reqs", "加分项"]] as const;

function postingParts(job: Job) {
  const p = job.posting;
  if (!p) return null;
  const meta = POSTING_META.filter(([key]) => p[key]).map(([key, name]) => ({ key, name, value: String(p[key]) }));
  const lists = POSTING_LISTS.map(([key, name]) => ({ key, name, items: p[key] ?? [] })).filter((l) => l.items.length);
  const keywords = p.keywords ?? [];
  const collaborators = p.collaborators ?? [];
  if (!meta.length && !lists.length && !keywords.length && !collaborators.length) return null;
  return { meta, lists, keywords, collaborators, needs: new Map((p.evidence ?? []).map((e) => [e.req, e.need])) };
}

function PostingBody({ parts }: { parts: NonNullable<ReturnType<typeof postingParts>> }) {
  const { meta, lists, keywords, collaborators, needs } = parts;
  return (
    <>
      {meta.length > 0 && (
        <dl className="jb-kv">{meta.map((m) => <div key={m.key}><dt>{m.name}</dt><dd>{m.value}</dd></div>)}</dl>
      )}
      {keywords.length > 0 && <div className="jb-keywords">{keywords.map((k) => <span key={k} className="jb-keyword">{k}</span>)}</div>}
      {collaborators.length > 0 && (
        <p><span className="jb-subhead">协作对象 </span>{collaborators.join("、")}<span className="jb-infer" title="由 JD 推断，不是原文">推断</span></p>
      )}
      {lists.map((l) => (
        <div key={l.key} className="jb-block">
          <h4 className="jb-subhead">{l.name} · {l.items.length} 条</h4>
          <ol className="jb-list">{l.items.map((t, i) => {
            const need = l.key === "hard_reqs" ? needs.get(t) : undefined;
            return (
              <li key={i}>{t}
                {need && <span className="jb-list-note">准备：{need}<span className="jb-infer" title="由 JD 推断，不是原文">推断</span></span>}
              </li>
            );
          })}</ol>
        </div>
      ))}
    </>
  );
}

/** 评估：给焦点卡和评估一节共用一份进度。 */
function useEvaluate(job: Job) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [err, setErr] = useState("");
  const run = async () => {
    setBusy(true); setErr(""); setProgress("");
    try {
      await evaluateJobs([job.id], new AbortController().signal, (event) => {
        if (event.type === "job_start") setProgress(event.total > 1 ? `${event.index}/${event.total}` : "");
        if (event.type === "done") void refreshAll();
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false); setProgress("");
    }
  };
  return { busy, err, run, label: busy ? (progress ? `正在评估 ${progress}…` : "正在评估，要几十秒…") : "" };
}

/** 定制简历：复制主简历（没挂岗位的那份），挂到这个岗位下面，再按 JD 改写。复制和改写各是一条改动，都能撤销。 */
function useTailor(job: Job) {
  const router = useRouter();
  const [state, setState] = useState("");
  const run = async () => {
    const { items } = await tool<{ items: Doc[] }>("list", { type: "doc", kind: "resume", full: true, limit: 200 });
    const base = items.filter((d) => !d.job_id).sort((a, b) => a.id - b.id)[0];
    if (!base) { router.push("/resume"); return; }
    const { record } = await write<{ record: Doc }>("save", { type: "doc", data: { kind: "resume", job_id: job.id, title: "简历 · " + (job.company ?? job.title), resume: base.resume, style: base.style, template: base.template } });
    if (!job.jd?.trim()) { router.push(`/resume/${record.id}`); return; }
    setState("正在按 JD 定制，要一两分钟…");
    try {
      await write("tailor_resume", { id: record.id, job_id: job.id });
      router.push(`/resume/${record.id}`);
    } catch {
      setState("定制失败，再试一次");
    }
  };
  const busy = Boolean(state) && state !== "定制失败，再试一次";
  return { state, busy, run };
}

type NextStep = { key: string; label: string; hint?: string; href?: string; run?: () => void; disabled?: boolean; quiet?: boolean };

function JobDetailBody({ data, mode, onBack }: { data: Detail; mode: "page" | "pane" | "push"; onBack?: () => void }) {
  const router = useRouter();
  const job = data.record;
  // 投递用的简历（applied_resume_id）：只列主简历 / 本岗位定制版 / 当前已记的那份。
  const { data: resumesData } = useTool<{ items: Doc[] }>("list", { type: "doc", kind: "resume", full: true, limit: 200 });
  const appliedResumeOptions = (Array.isArray(resumesData?.items) ? resumesData.items : [])
    .filter((d) => d.job_id === null || d.job_id === job.id || d.id === job.applied_resume_id)
    .map((d) => ({
      value: String(d.id),
      label: (d.title ?? "").trim() || "未命名简历",
      description: d.job_id === job.id ? "本岗位定制版" : d.job_id === null ? "主简历" : "已投此版",
    }));
  const [appliedBusy, setAppliedBusy] = useState(false);
  const [appliedErr, setAppliedErr] = useState("");
  const changeAppliedResume = async (value: string) => {
    const next = Number(value);
    if (!Number.isFinite(next)) return;
    setAppliedBusy(true);
    setAppliedErr("");
    try {
      await write("save", { type: "job", id: job.id, data: { applied_resume_id: next } });
    } catch (error) {
      setAppliedErr(error instanceof Error ? error.message : "没改成投递用的简历");
    } finally {
      setAppliedBusy(false);
    }
  };
  const evaluation = data.docs.find((d) => d.kind === "evaluation");
  // Research docs partition: Role Intelligence docs live ONLY in 岗位三维标尺; plain research stays in 公司调研.
  const { riDocs, companyResearch } = splitResearchDocs(data.docs);
  const latestRiSpec = riDocs.slice().sort((a, b) => b.id - a.id)[0]?.role_intelligence;
  const riSummary = latestRiSpec
    ? latestRiSpec.senior_benchmark_mode === "inferred_without_samples"
      ? `无实证高阶样本 · 置信度 ${latestRiSpec.confidence}`
      : `置信度 ${latestRiSpec.confidence} · 完整 JD ${latestRiSpec.sample_quality?.valid_full_jd_count ?? 0} 份`
    : "还没生成";
  const resumes = data.docs.filter((d) => d.kind === "resume");
  const emailDoc = data.docs.find((d) => d.kind === "email") as EmailDoc | undefined;
  const mailPending = Boolean(emailDoc?.draft && !emailDoc.sent_at);
  const hasJd = Boolean(job.jd?.trim());
  const posting = postingParts(job);
  const evaluate = useEvaluate(job);
  const tailor = useTailor(job);
  const grounded = groundedResumeOf(data.docs);
  const interviewNote = interviewNoteOf(data.docs);
  // 演示闭环（M2）：演示种子或已经带证据定制过的岗位，按 评估 → 带证据定制 → 3 道面试题 → 存为待投 走。
  const evidencePath = Boolean(job.demo || grounded);
  const [readyErr, setReadyErr] = useState("");
  const markReady = async () => {
    setReadyErr("");
    try {
      await write("save", { type: "job", id: job.id, data: { status: "ready" } });
    } catch (e) {
      setReadyErr(e instanceof Error ? e.message : String(e));
    }
  };
  const [open, setOpen] = useState<SectionKey[]>([]);
  const [copied, setCopied] = useState(false);
  const [mailKick, setMailKick] = useState(0);
  const [extMailState] = useExtensionMail(true);
  const [applying, setApplying] = useState(false);
  const jdRef = useRef<HTMLTextAreaElement>(null);
  const sectionRefs = useRef<Partial<Record<SectionKey, HTMLDivElement | null>>>({});

  const openApply = async () => {
    if (!job.url || applying) return;
    const ext = getExtensionMail();
    // 没插件时直接打开官网（不阻塞、不查简历）；有插件时把岗位和绑定简历交给插件，失败再兜底直开。
    if (!ext || extMailState.status === "missing") {
      openJobUrl(job.url);
      return;
    }
    setApplying(true);
    try {
      const boundResume = await resolveBoundResumeOf(job, data.docs);
      const handoff = {
        job_id: job.id,
        company: job.company ?? "",
        title: job.title ?? "",
        url: job.url,
        resume_id: boundResume?.id ?? null,
        resume_title: boundResume?.title ?? null,
        resume_pdf_url: boundResume ? `/api/resume/${boundResume.id}/pdf` : null,
      };
      const accepted = await ext.handoffApply(handoff);
      if (accepted === false) openJobUrl(job.url);
    } catch {
      openJobUrl(job.url);
    } finally {
      setApplying(false);
    }
  };

  useEffect(() => { setOpen([]); setCopied(false); setAppliedErr(""); }, [job.id]);
  const toggle = (key: SectionKey) => setOpen((list) => (list.includes(key) ? list.filter((k) => k !== key) : [...list, key]));
  const reveal = (key: SectionKey, then?: () => void) => {
    setOpen((list) => (list.includes(key) ? list : [...list, key]));
    window.setTimeout(() => { sectionRefs.current[key]?.scrollIntoView({ block: "nearest", behavior: "smooth" }); then?.(); }, 260);
  };

  const upcoming = data.events.filter((e) => !e.done).sort((a, b) => (a.at ?? "~").localeCompare(b.at ?? "~"))[0];
  const tailorLabel = tailor.state || (hasJd ? "按 JD 定制一份简历" : "复制一份简历（贴了 JD 才能定制）");

  // 唯一的下一步：先有 JD → 评估 → 定制简历 → 投递 → 跟进事项。
  const next: NextStep | null = !hasJd
    ? { key: "jd", label: "贴岗位描述", hint: "有了 JD 才能评估、定制简历和写网申", run: () => reveal("jd", () => jdRef.current?.focus()) }
    : !evaluation && job.score == null
      ? { key: "evaluate", label: evaluate.label || "评估这个岗位", hint: "看匹配度、风险和要补的证据", run: () => void evaluate.run(), disabled: evaluate.busy }
      : evidencePath && !grounded
        ? { key: "grounded", label: "带证据定制简历", hint: "每条要点都对到你档案里已确认的经历", run: () => reveal("grounded") }
      : !resumes.length
        ? { key: "tailor", label: tailor.state || "按 JD 定制简历", hint: "复制主简历，按这份 JD 改写", run: () => void tailor.run(), disabled: tailor.busy }
      : evidencePath && !interviewNote
        ? { key: "interview", label: "出 3 道面试题", hint: "每道题写明对应的 JD 原文和你能讲的经历", run: () => reveal("interview") }
      : evidencePath && job.status === "saved"
        ? { key: "ready", label: "存为待投", hint: "材料齐了：存成「待投」，投递还是你本人去投", run: () => void markReady() }
        : (job.status === "saved" || job.status === "ready") && mailPending
          // 确认卡里的「确认发送」是这一屏唯一的墨黑按钮，这里只带路。
          ? { key: "mail-send", label: "核对投递邮件", hint: "草稿在邮箱草稿箱里，你点「确认发送」才会发出", run: () => reveal("assist"), quiet: true }
          : job.status === "saved" || job.status === "ready"
          ? job.url
            ? { key: "apply", label: "去官网投递", hint: "投完把阶段改成「已投递」", run: () => void openApply(), disabled: applying }
            : { key: "mail", label: "写投递邮件", hint: "发送前会先给你看草稿", run: () => reveal("assist", () => setMailKick((n) => n + 1)) }
          : job.status === "applied" || job.status === "test" || job.status === "interview"
            ? { key: "event", label: "记一条进展", hint: upcoming ? `下一项：${upcoming.title}${upcoming.at ? " · " + when(upcoming.at) : ""}` : "笔试、面试时间记下来会出现在今天页", run: () => reveal("events") }
            : null;

  const scoreLabel = job.score != null ? `${job.score} 分` : evaluation ? "已评估" : "还没评估";
  const company = job.company || "未填公司";
  const initial = Array.from(company)[0] ?? "?";
  // 焦点卡：有分数或有证据时换成「分数圆环 + 证据细线」构图，唯一的主操作放进中间竖卡最下方。
  const sig = hasEvidenceSignature(job, data.docs);
  const actions = (
    <>
      {next && (next.href
        ? <a href={next.href} target="_blank" rel="noreferrer" className="jb-primary" data-testid="job-next-step">{next.label}<ExternalLink size={15} aria-hidden="true" /></a>
        : <button type="button" className={next.quiet ? "jb-text" : "jb-primary"} onClick={next.run} disabled={next.disabled} data-testid="job-next-step" data-action={next.key}>{next.label}</button>)}
      {next?.hint && <span className="jb-hero-hint">{next.hint}</span>}
      {evaluate.err && <span role="alert" className="jb-error">{evaluate.err}</span>}
      {readyErr && <span role="alert" className="jb-error">{readyErr}</span>}
    </>
  );
  const sectionRef = (key: SectionKey) => (el: HTMLDivElement | null) => { sectionRefs.current[key] = el; };

  return (
    <div className="jb-detail" data-testid="job-detail">
      {mode === "push" && (
        <div className="jb-topbar">
          <button type="button" className="jb-back" onClick={onBack} data-testid="jobs-back"><ChevronLeft size={20} aria-hidden="true" />岗位</button>
          <Link href={"/jobs/" + job.id} className="jb-icon" aria-label="在单独页面打开" title="在单独页面打开"><Maximize2 size={16} aria-hidden="true" /></Link>
        </div>
      )}
      {mode === "page" && (
        <div className="jb-topbar">
          <Link href="/jobs" className="jb-back"><ChevronLeft size={20} aria-hidden="true" />岗位</Link>
        </div>
      )}

      <header className="jb-dhead">
        <div className="jb-dhead-top">
          <span className="jb-mono" data-size="lg" aria-hidden="true">{initial}</span>
          <span className="jb-company">{company}{job.city && <small> · {job.city}</small>}</span>
          {mode === "pane" && (
            <Link href={"/jobs/" + job.id} className="jb-icon ml-auto" aria-label="展开到岗位详情页" title="展开到详情页"><Maximize2 size={16} aria-hidden="true" /></Link>
          )}
        </div>
        <h1 className="jb-role">{job.title || "未填岗位"}</h1>
        <div className="jb-dmeta">
          <StatusPicker job={job} tones={STAGE_TONE} align="start" trigger={
            <button type="button" aria-label={"投递状态：" + JOB_STATUS[job.status]} className="jb-stage-btn" data-testid="job-stage">
              <Pill tone={STAGE_TONE[job.status]}>{JOB_STATUS[job.status]}</Pill>
              <ChevronDown size={13} strokeWidth={1.75} aria-hidden />
            </button>
          } />
          <LeadBadges job={job} />
          {job.source && <Pill tone="gray">{jobSourceLabel(job.source)}</Pill>}
          {(job.tags ?? []).slice(0, 4).map((t) => <JobTag key={t} text={t} />)}
          {(job.also_seen_on ?? []).length > 0 && (
            <span className="jb-text" title="同一岗位也出现在这些来源">
              也出现在其他来源（记录 {(job.also_seen_on ?? []).map((id) => `#${id}`).join("、")}）
            </span>
          )}
          {job.url && (
            <a href={job.url} target="_blank" rel="noreferrer" className="jb-text" title={job.url}><ExternalLink size={14} aria-hidden="true" />岗位原文</a>
          )}
          {appliedResumeOptions.length > 0 && (
            <span className="inline-flex items-center gap-1.5" data-testid="job-applied-resume">
              <span className="text-[var(--ou-type-xs)] text-[var(--ou-text-tertiary)]">投递简历</span>
              <Select size="sm" aria-label="投递用的简历" disabled={appliedBusy}
                value={job.applied_resume_id != null ? String(job.applied_resume_id) : undefined}
                placeholder="还没选投递用的简历"
                onValueChange={(value) => void changeAppliedResume(value)}
                options={appliedResumeOptions} />
            </span>
          )}
          {appliedErr && <span role="alert" className="text-[var(--ou-type-xs)] text-[var(--ou-tone-red-text)]">{appliedErr}</span>}
        </div>
      </header>

      <PendingConfirm job={job} />
      <BoardProgress job={job} />

      <motion.section className={sig ? "jb-hero" : "jb-hero ou-spiral-card"} data-sig={sig ? "" : undefined} aria-label="匹配和下一步" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={SPRING} key={job.id}>
        {!sig && (
          <div className="ou-spiral-rings" aria-hidden>
            <span className="ou-spiral-ring" />
            <span className="ou-spiral-ring" />
            <span className="ou-spiral-ring" />
            <span className="ou-spiral-ring" />
          </div>
        )}
        {sig && <JobEvidenceSignature job={job} docs={data.docs} action={(next || evaluate.err || readyErr) ? actions : undefined} />}
        {/* 有证据卡时，没拆出要点的占位句不再重复；真的拆出了要点（推断）才在卡下面留一行 */}
        {(!sig || job.posting?.essence) && (
          <div className="jb-hero-body">
            <p className="jb-hero-essence">
              {job.posting?.essence || (hasJd ? "还没拆出岗位要点" : "还没有岗位描述")}
              {job.posting?.essence && <span className="jb-infer" title="由 JD 概括，不是原文">推断</span>}
            </p>
          </div>
        )}
        {!sig && (next || evaluate.err || readyErr) && <div className="jb-hero-actions">{actions}</div>}
      </motion.section>

      <div className="jb-block">
        <h3 className="jb-card-label">了解岗位</h3>
        <div className="jb-card">
          <Section id="lead" icon={<Link2 size={16} />} title="线索来源"
            summary={[job.demo ? "演示种子" : "", discoveredLabel(job.discovered_at) ? `发现于 ${discoveredLabel(job.discovered_at)}` : "", job.url ? "有链接" : "没记链接"].filter(Boolean).join(" · ")}
            open={open.includes("lead")} onToggle={toggle} testId="job-section-lead">
            <LeadSource job={job} />
          </Section>
          <div ref={sectionRef("evaluation")}>
            <Section id="evaluation" icon={<Gauge size={16} />} title="匹配评估" summary={scoreLabel} open={open.includes("evaluation")} onToggle={toggle} testId="job-section-evaluation">
              {evaluation ? <ResearchCard docId={evaluation.id} /> : <p>{hasJd ? "还没评估。评估会给出匹配度、最大风险和要补的证据。" : "先贴岗位描述，才能评估。"}</p>}
              {evaluation && describeSkillsUsed((evaluation as { skills_used?: SkillUsage[] }).skills_used) && (
                <p className="jb-skills-used" data-testid="evaluation-skills-used">{describeSkillsUsed((evaluation as { skills_used?: SkillUsage[] }).skills_used)}</p>
              )}
              {!!job.reasons?.length && <ul className="jb-list">{job.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>}
              <ResumeJobCheck job={job} docs={data.docs} />
              {job.greeting && (
                <div className="jb-block">
                  <h4 className="jb-subhead">打招呼语</h4>
                  <div className="jb-paper">{job.greeting}</div>
                </div>
              )}
              <div className="jb-actions">
                {(evaluation || next?.key !== "evaluate") && (
                  <button type="button" className="jb-text" disabled={evaluate.busy || !hasJd} onClick={() => void evaluate.run()}>
                    {evaluate.label || (evaluation ? "重新评估" : hasJd ? "评估这个岗位" : "贴了 JD 才能评估")}
                  </button>
                )}
                {job.greeting && (
                  <button type="button" className="jb-text" onClick={() => void navigator.clipboard.writeText(job.greeting ?? "").then(() => setCopied(true))}>{copied ? "已复制" : "复制打招呼语"}</button>
                )}
              </div>
            </Section>
          </div>
          {posting && (
            <Section id="posting" icon={<ClipboardList size={16} />} title="岗位要求"
              summary={posting.lists.map((l) => `${l.name} ${l.items.length}`).join(" · ") || posting.keywords.slice(0, 3).join(" · ")}
              open={open.includes("posting")} onToggle={toggle} testId="job-section-posting">
              <PostingBody parts={posting} />
            </Section>
          )}
          <div ref={sectionRef("jd")}>
            <Section id="jd" icon={<ScrollText size={16} />} title="岗位描述" summary={hasJd ? `${job.jd!.trim().length} 字` : "还没贴"} open={open.includes("jd")} onToggle={toggle} testId="job-section-jd">
              <LongText job={job} field="jd" label="岗位描述" placeholder="贴岗位 JD，Agent 改简历、写网申都会用到" textareaRef={jdRef} />
            </Section>
          </div>
          <div ref={sectionRef("role-intel")}>
            <Section id="role-intel" icon={<Target size={16} />} title="岗位三维标尺" summary={riSummary} open={open.includes("role-intel")} onToggle={toggle} testId="job-section-role-intel">
              <RoleIntelligencePanel job={job} docs={riDocs} />
            </Section>
          </div>
          {companyResearch.length > 0 && (
            <Section id="research" icon={<Telescope size={16} />} title="公司调研" summary={`${companyResearch.length} 份`} open={open.includes("research")} onToggle={toggle}>
              {companyResearch.map((d) => <ResearchCard key={d.id} docId={d.id} />)}
            </Section>
          )}
        </div>
      </div>

      <div className="jb-block">
        <h3 className="jb-card-label">准备</h3>
        <div className="jb-card">
          <div ref={sectionRef("grounded")}>
            <Section id="grounded" icon={<ShieldCheck size={16} />} title="带证据定制简历"
              summary={grounded ? `${mergeGroundedRows((grounded as { grounded_evidence?: Parameters<typeof mergeGroundedRows>[0] }).grounded_evidence ?? []).length} 条有出处` : "还没生成"}
              open={open.includes("grounded")} onToggle={toggle} testId="job-section-grounded">
              <GroundedResume job={job} docs={data.docs} />
            </Section>
          </div>
          <div ref={sectionRef("interview")}>
            <Section id="interview" icon={<ListChecks size={16} />} title="面试题"
              summary={interviewNote ? interviewNote.title ?? "已出题" : "还没出题"}
              open={open.includes("interview")} onToggle={toggle} testId="job-section-interview">
              <InterviewPrep job={job} docs={data.docs} />
            </Section>
          </div>
        </div>
      </div>

      <div className="jb-block">
        <h3 className="jb-card-label">推进</h3>
        <div className="jb-card">
          <div ref={sectionRef("events")}>
            <Section id="events" icon={<CalendarClock size={16} />} title="事项"
              summary={data.events.length ? (upcoming ? `${upcoming.title}${upcoming.at ? " · " + when(upcoming.at) : ""}` : `${data.events.length} 项，都完成了`) : "还没有"}
              open={open.includes("events")} onToggle={toggle} testId="job-section-events">
              {data.events.length > 0 && <ul className="jb-events">{data.events.map((event) => <EventRow key={event.id} event={event} showJob={false} />)}</ul>}
              <div className="jb-events-add"><AddEvent jobId={job.id} /></div>
            </Section>
          </div>
          <Section id="docs" icon={<FileText size={16} />} title="材料" summary={data.docs.length ? `${data.docs.length} 份` : "还没有"} open={open.includes("docs")} onToggle={toggle} testId="job-section-docs">
            {data.docs.length ? (
              <ul className="jb-docs">
                {data.docs.map((doc) => (
                  <li key={doc.id}>
                    <Link href={doc.kind === "resume" ? `/resume/${doc.id}` : `/jobs/${job.id}`} className="jb-doc"><FileText size={15} aria-hidden="true" className="text-[var(--ou-text-tertiary)]" />{doc.label ?? doc.title}</Link>
                  </li>
                ))}
              </ul>
            ) : <p>还没有。定制简历、网申回答、面试复盘都会放在这里。</p>}
            <div className="jb-actions">
              <button type="button" className="jb-text" disabled={tailor.busy} onClick={() => void tailor.run()}>{tailorLabel}</button>
            </div>
          </Section>
          <div ref={sectionRef("assist")}>
            <Section id="assist" icon={<MessageSquareText size={16} />} title="投递助手" summary="网申问答 · 投递邮件" open={open.includes("assist")} onToggle={toggle} testId="job-section-assist">
              <ApplyChat job={job} />
              <EmailDraft job={job} doc={emailDoc} autoStart={mailKick} />
            </Section>
          </div>
          <Section id="notes" icon={<NotebookPen size={16} />} title="备注" summary={job.notes?.trim() ? job.notes.trim().split("\n")[0] : "内推人、薪资…"} open={open.includes("notes")} onToggle={toggle} testId="job-section-notes">
            <LongText job={job} field="notes" label="备注" placeholder="内推人、薪资、面试官说了什么……" />
          </Section>
        </div>
      </div>

      <div className="jb-foot">
        <button type="button" className="jb-text" data-tone="danger"
          onClick={async () => { await write("delete", { type: "job", id: job.id }); router.push("/jobs"); }}>
          删除这个岗位（可在今天页撤销）
        </button>
      </div>
    </div>
  );
}

/** 读一个岗位并渲染详情；加载 / 失败 / 不存在都走 PageState。 */
export function JobDetail({ id, mode = "page", onBack }: { id: number; mode?: "page" | "pane" | "push"; onBack?: () => void }) {
  const { data, error, mutate } = useTool<Detail>("get", { type: "job", id }, 5000);
  if (error && !data) {
    const missing = (error as { status?: number; code?: string }).status === 404 || (error as { code?: string }).code === "not_found";
    if (missing) {
      return (
        <div className="jb-empty">
          <p className="jb-empty-title">这个岗位不存在了</p>
          {mode === "push" ? <button type="button" className="jb-text" onClick={onBack}>回到岗位</button> : <Link href="/jobs" className="jb-text">回到岗位</Link>}
        </div>
      );
    }
    return <PageError title="岗位没能读出来" error={error} onRetry={() => void mutate()} />;
  }
  if (!data) return <PageLoading label="正在打开岗位…" rows={5} />;
  return <JobDetailBody data={data} mode={mode} onBack={onBack} />;
}
