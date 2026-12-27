"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import useSWR, { mutate as globalMutate } from "swr";
import { ArrowRight, Calendar, ExternalLink, Inbox, Mail, RefreshCw, RotateCcw } from "lucide-react";

import { Button, Dialog, Field, Input, Pill, Select, Switch } from "@/components/ui";
import { careerOsApi, type InboxAutomationItemView, type InboxFeedResponse } from "@/lib/api";
import { JOB_STATUS, refreshAll, write, type JobStatus } from "@/lib/core";
import { getExtensionMail, stableEmailFingerprint, useExtensionMail, type ReminderStatus } from "@/lib/local/extensionMail";

const INTENT_META: Record<InboxAutomationItemView["intent"], { label: string; tone: "orange" | "blue" | "green" | "red" | "gray" }> = {
  interview_invite: { label: "面试邀约", tone: "orange" },
  test_invite: { label: "笔试 / 测评", tone: "orange" },
  reschedule: { label: "时间改期", tone: "orange" },
  cancellation: { label: "日程取消", tone: "red" },
  deadline: { label: "截止提醒", tone: "orange" },
  offer: { label: "录用通知", tone: "green" },
  application_receipt: { label: "投递回执", tone: "blue" },
  rejection: { label: "流程结束", tone: "red" },
  recruiter_followup: { label: "HR 跟进", tone: "blue" },
  interview_feedback: { label: "面试反馈", tone: "gray" },
  irrelevant: { label: "其他", tone: "gray" },
};

const PENDING_KIND: Record<string, string> = {
  multi_job_ambiguous: "多岗歧义",
  terminal_recent: "疑似新周期",
  new_job: "新岗位",
  terminal_status: "终态待确认",
  agent_supplied: "助手提供",
  timezone_unresolved: "时区待定",
};

/**
 * P0 Perceptible Automation Banner (MASTER GOAL V2 — Golden 3s / 1min):
 * Makes Agent background & mailbox automation immediately visible on TodayPage:
 * shows every auto-updated job status, extracted interview/test link, original email quote,
 * and 1-click Undo — supporting both connected IMAP sync and instant pasted email ingestion.
 */
export function PerceptibleInboxCard({ compactAuto = false }: { compactAuto?: boolean } = {}) {
  const { data, mutate } = useSWR<InboxFeedResponse>(
    "career-os-inbox-feed",
    () => careerOsApi.inboxFeed(),
    { refreshInterval: 10000, revalidateOnFocus: true },
  );

  const [pasteOpen, setPasteOpen] = useState(false);
  const [fromText, setFromText] = useState("");
  const [subjectText, setSubjectText] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [error, setError] = useState("");
  const [undoneIds, setUndoneIds] = useState<Record<string, boolean>>({});
  // 新建岗位先填好（或改好）公司和岗位名再确认：卡片上猜出来的岗位名可能是脏的。
  const [draftJob, setDraftJob] = useState<{ key: string; company: string; role: string } | null>(null);
  const [extMailState] = useExtensionMail(!data?.connected);
  const extReady = extMailState.status === "ready";
  const [autoStatus, setAutoStatus] = useState<ReminderStatus | null>(null);
  // 默认只读收件箱列表摘要（不点开邮件）；勾选后才显式深度读取正文。
  const [deepScan, setDeepScan] = useState(false);

  useEffect(() => {
    if (!extReady || !extMailState.caps.reminders) return;
    const ext = getExtensionMail();
    if (!ext) return;
    let cancelled = false;
    void ext.remindersStatus().then((st) => {
      if (!cancelled && st) setAutoStatus(st);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [extReady, extMailState]);

  const toggleAutoInboxSync = async () => {
    const ext = getExtensionMail();
    if (!ext) return;
    const nextEnabled = !(autoStatus?.auto_sync_enabled ?? false);
    setBusy(true);
    try {
      const updated = await ext.syncReminders({ events: [], auto_sync_enabled: nextEnabled });
      if (updated) setAutoStatus(updated);
      setStatusMsg(nextEnabled
        ? "已开启插件后台自动同步（浏览器开启时每 15 分钟自动增量扫描已打开的授权邮箱并静默更新看板）。"
        : "已暂停插件后台自动同步，你仍可随时手动点击「扫描已打开邮箱」。");
    } finally {
      setBusy(false);
    }
  };

  const items = data?.items ?? [];
  const allPending = data?.pending_confirmations ?? items.filter((item) => item.needs_confirmation);
  const pendingCount = allPending.length;
  const pendingItems = allPending.slice(0, 20);
  const trackedItems = items.filter((item) => !item.needs_confirmation && !item.ignored);

  const scanOpenWebmail = async () => {
    const ext = getExtensionMail();
    if (!ext) return;
    setBusy(true);
    setError("");
    setStatusMsg(deepScan
      ? "正在扫描已打开的 Gmail / QQ / 163 / Outlook 邮箱，并读取求职邮件正文与链接…"
      : "正在扫描已打开的 Gmail / QQ / 163 / Outlook 邮箱（只读当前列表摘要，不点开邮件）…");
    try {
      const scan = await ext.scanInbox({
        limit: 25,
        openIfNone: true,
        fetchFullBody: deepScan,
        openProvider: extMailState.status === "ready" ? (extMailState.caps.provider ?? undefined) : undefined,
      });
      if (!scan.ok) {
        setStatusMsg("");
        setError(scan.error || "未能扫描邮箱标签页");
        return;
      }
      if (scan.opened) {
        setStatusMsg(scan.error || "已为你打开邮箱标签页，加载出收件箱后再点一次即可同步。");
        return;
      }
      if (!scan.messages.length) {
        setStatusMsg(`已扫描 ${scan.scanned_tabs} 个邮箱标签页，当前可见收件箱列表暂无可识别邮件。`);
        return;
      }
      const emails = scan.messages.map((m) => ({
        id: stableEmailFingerprint(m),
        from: m.from || `${m.provider} <hr@company.com>`,
        subject: m.subject || "求职进度通知",
        date: m.date || undefined,
        text: `${m.text}${m.links.length ? `\n${m.links.join("\n")}` : ""}`.trim(),
        ...(m.messageId ? { message_id: m.messageId } : {}),
        account: `ext:${m.provider}`,
      }));
      const providers = [...new Set(scan.messages.map((m) => m.provider))];
      const res = await careerOsApi.syncInbox({
        ...(providers.length === 1 ? { account: `ext:${providers[0]}` } : {}),
        emails,
      });
      const deepNote = scan.stage2_fetched ? `（深度提取 ${scan.stage2_fetched} 封正文）` : "";
      setStatusMsg(`插件扫描 ${scan.scanned_tabs} 个邮箱页（${scan.messages.length} 封邮件${deepNote}）→ ${res.summary}`);
      await mutate();
      await globalMutate("agent-proactive");
      void refreshAll();
    } catch (cause) {
      setStatusMsg("");
      setError(cause instanceof Error ? cause.message : "插件扫描邮箱失败");
    } finally {
      setBusy(false);
    }
  };

  const syncMailbox = async () => {
    setBusy(true);
    setError("");
    setStatusMsg("正在增量扫描求职邮件…");
    try {
      const res = await careerOsApi.syncInbox({});
      setStatusMsg(`${res.summary}（耗时 ${(res.duration_ms / 1000).toFixed(1)}s）`);
      await mutate();
      await globalMutate("agent-proactive");
    } catch (cause) {
      setStatusMsg("");
      setError(cause instanceof Error ? cause.message : "邮箱扫描失败");
    } finally {
      setBusy(false);
    }
  };

  const ingestPastedEmail = async () => {
    if (!subjectText.trim() && !bodyText.trim()) return;
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      const res = await careerOsApi.syncInbox({
        emails: [{
          from: fromText.trim() || "招聘团队 <hr@company.com>",
          subject: subjectText.trim() || "求职进度通知",
          text: bodyText.trim(),
        }],
      });
      setPasteOpen(false);
      setFromText("");
      setSubjectText("");
      setBodyText("");
      // 已更新与待确认分开数（M-4）：待确认的邮件还没进看板，不能说「已归档」。
      const pendingNow = (res.items ?? []).filter((item) => item.needs_confirmation).length;
      const updatedNow = res.updated_count ?? (res.items?.length ?? 0) - pendingNow;
      setStatusMsg(
        res.items?.length
          ? [updatedNow ? `已更新 ${updatedNow} 条求职进度，随时可撤销` : "", pendingNow ? `${pendingNow} 封待你确认，确认前不会改动看板` : ""].filter(Boolean).join("；") + "。"
          : res.summary,
      );
      await mutate();
      await globalMutate("agent-proactive");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "解析邮件失败");
    } finally {
      setBusy(false);
    }
  };

  const undoItem = async (item: InboxAutomationItemView) => {
    if (!item.change_ids.length && !item.email_key) return;
    setBusy(true);
    setError("");
    try {
      if (item.email_key) {
        await careerOsApi.undoInboxItem(item.email_key);
      } else {
        for (const chgId of [...item.change_ids].reverse()) {
          await write("undo", { change_id: chgId });
        }
      }
      setUndoneIds((prev) => ({ ...prev, [item.email_id]: true }));
      setStatusMsg(`已撤销对「${item.job_label}」的自动更新。`);
      await mutate();
      await globalMutate("agent-proactive");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "撤销失败");
    } finally {
      setBusy(false);
    }
  };

  const resolveItem = async (item: InboxAutomationItemView, action: "attach_job" | "create_job" | "ignore", jobId?: number) => {
    if (!item.email_key) return;
    setBusy(true);
    setError("");
    try {
      await careerOsApi.confirmInboxItem({
        email_key: item.email_key,
        action,
        ...(jobId ? { job_id: jobId } : {}),
        ...(action === "create_job" ? {
          company: draftJob?.company.trim() || undefined,
          role_title: draftJob?.role.trim() || undefined,
          application_cycle: item.application_cycle ?? undefined,
        } : {}),
      });
      setDraftJob(null);
      setStatusMsg(action === "ignore" ? "已忽略这封待确认邮件。" : "已按你的选择归档，可随时撤销。");
      await mutate();
      await globalMutate("agent-proactive");
      // 同时刷新岗位与「等你决定」缓存，避免同一封终态确认邮件在两处重复出现。
      void refreshAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "确认失败");
    } finally {
      setBusy(false);
    }
  };

  if (compactAuto && items.length === 0 && !pasteOpen && !statusMsg && !error) {
    return null;
  }

  return (
    <section className="ou-sheet space-y-3 p-4" aria-label="可感知邮箱自动化" data-testid="perceptible-inbox-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Inbox size={15} aria-hidden className="text-[var(--ou-color-purple)]" />
          <h2 className="text-sm font-semibold text-[var(--ou-text-primary)]">
            {trackedItems.length > 0 ? `OfferU 已自动更新 ${trackedItems.length} 项求职进度` : "自动追踪邮箱里的笔试与面试"}
          </h2>
          {data?.connected ? (
            <Pill tone="green">已连接 · {data.account}</Pill>
          ) : extReady ? (
            <Pill tone="purple">
              {extMailState.caps.reminders ? "插件已就绪 · 自动同步与提醒" : "插件已就绪 · 网页邮箱同步"}
            </Pill>
          ) : (
            <Pill tone="gray">Gmail · QQ · 163 · Outlook</Pill>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => setPasteOpen(true)}>
            <Mail size={13} aria-hidden />
            粘贴邀约自动归档
          </Button>
          {data?.connected ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void syncMailbox()}>
              <RefreshCw size={13} aria-hidden />
              {busy ? "同步中…" : data?.has_more ? "继续回填更早邮件" : "立即同步"}
            </Button>
          ) : extReady ? (
            <>
              {extMailState.caps.autoInboxSync && (
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void toggleAutoInboxSync()}>
                  {(autoStatus?.auto_sync_enabled ?? false) ? "后台自动同步：开" : "后台自动同步：关"}
                </Button>
              )}
              {extMailState.caps.scanInbox && (
                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ou-text-secondary)]">
                  <Switch
                    checked={deepScan}
                    onCheckedChange={setDeepScan}
                    disabled={busy}
                    aria-label="深度读取邮件正文"
                  />
                  读正文
                </label>
              )}
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void scanOpenWebmail()}>
                <RefreshCw size={13} aria-hidden />
                {busy ? "同步中…" : "立即扫描邮箱"}
              </Button>
            </>
          ) : (
            <Link href="/settings?section=accounts" className="ou-button ou-button-ghost ou-button-sm">
              连接邮箱
            </Link>
          )}
        </div>
      </div>

      {statusMsg && <p role="status" className="text-xs text-[var(--ou-tone-green-text)]">{statusMsg}</p>}
      {error && <p role="alert" className="text-xs text-[var(--ou-tone-red-text)]">{error}</p>}
      {data?.has_more && !busy && (
        <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
          已回填最近一批邮件；更早的邀约还没检查完，点「继续回填更早邮件」接着筛。
        </p>
      )}

      {pendingItems.length > 0 && (
        <div className="space-y-2" data-testid="inbox-pending">
          <div className="flex items-center gap-2">
            <Pill tone="orange">待你确认 · {pendingCount}</Pill>
            <span className="text-xs text-[var(--ou-text-secondary)]">确认前不会改动看板。</span>
          </div>
          <ul className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
            {pendingItems.map((item) => {
              const terminal = item.confirmation_kind === "terminal_status";
              const terminalTarget = item.proposed_status
                ? (JOB_STATUS[item.proposed_status as JobStatus] ?? item.proposed_status)
                : "该状态";
              const terminalJobId = item.candidate_jobs?.[0]?.id ?? item.candidate_job_ids?.[0] ?? item.job_id ?? null;
              return (
                <li key={item.email_key ?? item.email_id} className="space-y-2 rounded-[var(--ou-radius-card)] bg-[var(--ou-bg-field)] p-3" data-testid={`inbox-pending-${item.email_id}`}>
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <Pill tone="orange">{PENDING_KIND[item.confirmation_kind ?? ""] ?? "待确认"}</Pill>
                      <Pill tone={(INTENT_META[item.intent] ?? INTENT_META.irrelevant).tone}>{(INTENT_META[item.intent] ?? INTENT_META.irrelevant).label}</Pill>
                      {item.proposed_status ? (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--ou-text-primary)]" data-testid={`inbox-pending-target-${item.email_id}`}>
                          <ArrowRight size={11} aria-hidden />
                          {JOB_STATUS[item.proposed_status as JobStatus] ?? item.proposed_status}
                        </span>
                      ) : null}
                    </span>
                    <span className="text-xs text-[var(--ou-text-secondary)]">{item.evidence?.date_label ?? item.date?.slice(0, 16).replace("T", " ")}</span>
                  </div>
                  <p className="truncate text-xs font-semibold text-[var(--ou-text-primary)]">{item.subject}</p>
                  <p className="truncate text-xs text-[var(--ou-text-secondary)]">{item.from}</p>
                  {item.proposed_change ? (
                    <p className="text-xs font-medium text-[var(--ou-text-primary)]" data-testid={`inbox-proposal-${item.email_id}`}>{item.proposed_change}</p>
                  ) : null}
                  <p className="line-clamp-2 text-xs text-[var(--ou-text-secondary)]">依据：{item.evidence?.quote || item.source_quote || item.ambiguity_reason}</p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {terminal ? (
                      terminalJobId ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={busy}
                          onClick={() => void resolveItem(item, "attach_job", terminalJobId)}
                          data-testid={`inbox-confirm-terminal-${item.email_id}`}
                        >
                          确认改为「{terminalTarget}」
                        </Button>
                      ) : null
                    ) : (
                      <>
                        {(item.candidate_jobs ?? []).slice(0, 2).map((candidate) => (
                          <Button key={candidate.id} variant="secondary" size="sm" disabled={busy} onClick={() => void resolveItem(item, "attach_job", candidate.id)}>
                            归属 {candidate.label}
                          </Button>
                        ))}
                        {(item.candidate_jobs?.length ?? 0) > 2 ? (
                          <Select
                            size="sm"
                            value=""
                            disabled={busy}
                            aria-label="归属到其他岗位"
                            placeholder={`其他岗位 · ${(item.candidate_jobs?.length ?? 0) - 2}`}
                            options={(item.candidate_jobs ?? []).slice(2).map((candidate) => ({ value: String(candidate.id), label: candidate.label }))}
                            onValueChange={(value) => void resolveItem(item, "attach_job", Number(value))}
                          />
                        ) : null}
                        {draftJob?.key !== item.email_key ? (
                          <Button variant="secondary" size="sm" disabled={busy} onClick={() => setDraftJob({ key: item.email_key ?? "", company: item.company, role: item.role_title })}>
                            新建岗位
                          </Button>
                        ) : null}
                      </>
                    )}
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void resolveItem(item, "ignore")}>
                      忽略
                    </Button>
                  </div>
                  {!terminal && draftJob && draftJob.key === item.email_key ? (
                    <div className="flex flex-wrap items-end gap-1.5" data-testid={`inbox-create-${item.email_id}`}>
                      <Input aria-label="公司" value={draftJob.company} onChange={(e) => setDraftJob({ ...draftJob, company: e.target.value })} placeholder="公司" />
                      <Input aria-label="岗位名" value={draftJob.role} onChange={(e) => setDraftJob({ ...draftJob, role: e.target.value })} placeholder="岗位名" />
                      <Button variant="primary" size="sm" disabled={busy || !draftJob.company.trim() || !draftJob.role.trim()} onClick={() => void resolveItem(item, "create_job")}>
                        确认新建
                      </Button>
                      <Button variant="ghost" size="sm" disabled={busy} onClick={() => setDraftJob(null)}>取消</Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {trackedItems.length === 0 && pendingItems.length === 0 ? (
        <p className="text-xs leading-relaxed text-[var(--ou-text-secondary)]">
          连上常用邮箱或直接贴入一封邀约邮件，OfferU 会自动匹配岗位、推进进度并提取时间与会议链接，每笔改动都可一键撤销。
        </p>
      ) : (
        <ul
          className={
            items.length === 1
              ? "grid grid-cols-1 gap-2.5"
              : items.length === 2
                ? "grid grid-cols-1 gap-2.5 lg:grid-cols-2"
                : "grid grid-cols-1 gap-2.5 xl:grid-cols-3"
          }
        >
          {trackedItems.slice(0, 6).map((item) => {
            const meta = INTENT_META[item.intent] ?? { label: "进度更新", tone: "blue" as const };
            const beforeLabel = item.before_status ? (JOB_STATUS[item.before_status as JobStatus] ?? item.before_status) : "新建";
            const afterLabel = item.after_status ? (JOB_STATUS[item.after_status as JobStatus] ?? item.after_status) : "待确认";
            const undone = Boolean(item.undone || undoneIds[item.email_id]);
            const cleanQuote = (item.evidence?.quote || item.source_quote || "").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
            const cleanTime = item.event_at ? item.event_at.replace("T", " ").slice(0, 16) : "";
            return (
              <li
                key={item.email_id}
                className="flex flex-col justify-between gap-2 rounded-[var(--ou-radius-card)] bg-[var(--ou-bg-field)] p-3"
                data-testid={`inbox-item-${item.email_id}`}
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <Pill tone={item.needs_confirmation ? "orange" : meta.tone}>
                      {item.needs_confirmation ? "歧义待确认" : meta.label}
                    </Pill>
                    {!item.needs_confirmation && (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--ou-text-primary)]">
                        <span>{beforeLabel}</span>
                        <ArrowRight size={11} aria-hidden />
                        <span>{afterLabel}</span>
                      </span>
                    )}
                  </div>
                  {item.job_id ? (
                    <Link href={`/jobs/${item.job_id}`} className="block truncate text-xs font-semibold text-[var(--ou-text-primary)] hover:underline">
                      {item.job_label}
                    </Link>
                  ) : (
                    <p className="truncate text-xs font-semibold text-[var(--ou-text-primary)]">{item.job_label}</p>
                  )}
                  <p className="line-clamp-2 text-xs text-[var(--ou-text-secondary)]">
                    {`依据：${cleanQuote || item.subject}`}
                  </p>
                  {item.evidence?.date_label && (
                    <p className="text-xs text-[var(--ou-text-secondary)]">{item.evidence.date_label}</p>
                  )}
                  {cleanTime && (
                    <p className="inline-flex items-center gap-1 text-xs text-[var(--ou-text-secondary)]">
                      <Calendar size={12} aria-hidden />
                      <span>{cleanTime}</span>
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
                  {item.event_url && /^https?:\/\//i.test(item.event_url) ? (
                    <a href={item.event_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-[var(--ou-text-secondary)] underline">
                      <ExternalLink size={11} aria-hidden />
                      会议/测评链接
                    </a>
                  ) : item.job_id ? (
                    <Link href={`/jobs/${item.job_id}`} className="text-xs text-[var(--ou-text-secondary)] underline">查看岗位</Link>
                  ) : (
                    <Link href="/jobs" className="text-xs text-[var(--ou-text-secondary)] underline">去岗位页确认</Link>
                  )}
                  {undone ? (
                    <Pill tone="gray">已撤销</Pill>
                  ) : item.change_ids.length > 0 ? (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void undoItem(item)}>
                      <RotateCcw size={12} aria-hidden />
                      撤销
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog
        open={pasteOpen}
        onOpenChange={setPasteOpen}
        title="粘贴求职邮件 · 极速自动归档"
        description="粘贴投递回执、笔试或面试邀约邮件，Agent 会自动识别公司、推进岗位状态、提取时间和会议链接，并在今天页给出可撤销回执。"
      >
        <div className="space-y-3">
          <Field label="邮件主题">
            {(id) => <Input id={id} value={subjectText} onChange={(e) => setSubjectText(e.target.value)} placeholder="例：【米哈游】AI Agent 产品经理 一面视频面试邀请" />}
          </Field>
          <Field label="发件人（可选）">
            {(id) => <Input id={id} value={fromText} onChange={(e) => setFromText(e.target.value)} placeholder="例：米哈游校招 <hr@mihoyo.com>" />}
          </Field>
          <Field label="邮件正文">
            {(id) => (
              <textarea
                id={id}
                rows={5}
                value={bodyText}
                onChange={(e) => setBodyText(e.target.value)}
                className="ou-input w-full py-2 text-xs"
                placeholder="粘贴邮件内容（含时间与腾讯会议/飞书会议/牛客笔试链接）"
              />
            )}
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setPasteOpen(false)}>取消</Button>
            <Button variant="primary" size="sm" disabled={busy || (!subjectText.trim() && !bodyText.trim())} onClick={() => void ingestPastedEmail()}>
              {busy ? "归档中…" : "立即识别并更新看板"}
            </Button>
          </div>
        </div>
      </Dialog>
    </section>
  );
}
