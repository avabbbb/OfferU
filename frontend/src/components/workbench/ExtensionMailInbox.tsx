"use client";

import { useEffect, useRef, useState } from "react";
import { mutate as globalMutate } from "swr";

import {
  boardFollowupApi,
  careerOsApi,
  request,
  type BoardSyncStatusItem,
} from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { refreshAll, tool, write, type Event, type Overview } from "@/lib/core";
import {
  getExtensionMail,
  handoffPrompt,
  localWebBridgeAckTypes,
  localWebBridgeKind,
  stableEmailFingerprint,
  type HandoffMessage,
  type QueuedWebJob,
  type ReminderEventItem,
} from "@/lib/local/extensionMail";
import { drainWebJobs, type WebJobFailure } from "@/lib/local/webJobQueue";

function toReminderEvents(overview: Overview | null | undefined): ReminderEventItem[] {
  if (!overview?.todos) return [];
  const buckets: Event[] = [
    ...(overview.todos.today ?? []),
    ...(overview.todos.week ?? []),
    ...(overview.todos.later ?? []),
  ];
  const out: ReminderEventItem[] = [];
  for (const ev of buckets) {
    if (!ev || ev.done || !ev.id || !ev.title || !ev.at) continue;
    const kind = ev.kind === "interview" || ev.kind === "test" || ev.kind === "deadline" ? ev.kind : "todo";
    out.push({
      id: ev.id,
      title: ev.title,
      kind,
      at: ev.at,
      ...(ev.job_label ? { job_label: ev.job_label } : {}),
      url: ev.url ?? null,
    });
  }
  return out.slice(0, 50);
}

function handoffToRawEmail(msg: HandoffMessage) {
  const linkTail = msg.links.length ? `\n\n邮件链接：\n${msg.links.join("\n")}` : "";
  return {
    id: stableEmailFingerprint(msg),
    from: msg.from || `${msg.provider} <hr@company.com>`,
    subject: msg.subject || "求职进度通知",
    date: msg.date || undefined,
    text: `${msg.text}${linkTail}`.trim(),
    ...(msg.messageId ? { message_id: msg.messageId } : {}),
    account: `ext:${msg.provider}`,
  };
}

const CONSENT_GATED_SOURCES = new Set(["boss", "xhs", "xiaohongshu"]);

const isConsentGated = (data: Record<string, unknown>): boolean => {
  const source = typeof data.source === "string" ? data.source.trim().toLowerCase() : "";
  return CONSENT_GATED_SOURCES.has(source);
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** 插件经内容脚本发到页面的 local-web 离线兜底消息（source = "offeru-ext"）。 */
function stripBridgeEnvelope(raw: Record<string, unknown>): Record<string, unknown> {
  const { source: _source, type: _type, id: _id, requestId: _requestId, payload: _payload, ...rest } = raw;
  return rest;
}

/**
 * 线上网页版 ⇄ 浏览器插件的双向收件箱（无需本地 EXE）：
 * 1. 用户在 Gmail / QQ / 163 / Outlook 网页点「交给 OfferU」的邮件：优先走 0-Token 确定性 /api/agent/inbox/sync
 *    自动更新岗位状态、建面试/笔试日程、提会议链接并在今天页展示可撤销卡片；非求职类邮件再退回内置 Agent 聊天。
 * 2. 用户在任意招聘页点插件「存为岗位」（未连本地伴侣时）：先落进页面的待存队列，存成功才出队；没存上的留着并在页面上提示、可重试。
 *    本地网页版会先核对登录态采集同意，未同意时不会保存 BOSS / 小红书这类受限来源的岗位。
 * 3. 网页版（local-web）里插件还能把档案读取、提交回执、站内进度同步经桥转给页面，由页面内 IndexedDB 后端处理并回 ack。
 * 没有插件、也没有没存上的岗位时不渲染任何东西。
 */
export function ExtensionMailInbox() {
  const [failures, setFailures] = useState<Array<WebJobFailure & { queued: boolean }>>([]);
  const retryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const ext = getExtensionMail();
    if (!ext) return undefined;
    let mailBusy = false;
    let jobBusy = false;
    let reminderBusy = false;
    let lastReminderPush = 0;

    const pushReminders = async (force = false) => {
      if (reminderBusy) return;
      const now = Date.now();
      if (!force && now - lastReminderPush < 10_000) return;
      reminderBusy = true;
      try {
        const caps = await ext.detect();
        if (!caps?.reminders) return;
        const ov = await tool<Overview>("overview").catch(() => null);
        if (!ov) return;
        await ext.syncReminders({ events: toReminderEvents(ov) });
        lastReminderPush = Date.now();
      } catch {
        // 离线提醒同步失败不影响主页面
      } finally {
        reminderBusy = false;
      }
    };

    const takeMail = async () => {
      if (mailBusy) return;
      mailBusy = true;
      try {
        if (!(await ext.detect())) return;
        const messages = await ext.takeInbox();
        if (!messages.length) return;
        const fallbackForAgent: HandoffMessage[] = [];
        try {
          const synced = await careerOsApi.syncInbox({
            emails: messages.map((m) => handoffToRawEmail(m)),
          });
          await Promise.all([
            globalMutate("career-os-inbox-feed"),
            globalMutate("agent-proactive"),
            globalMutate((key) => Array.isArray(key) && (key[0] === "career-os-triage" || key[0] === "career-os-panels")),
          ]);
          void refreshAll();
          if (synced.job_related_count === 0) {
            fallbackForAgent.push(...messages);
          }
        } catch {
          fallbackForAgent.push(...messages);
        }
        for (const message of fallbackForAgent) composeToAgent({ message: handoffPrompt(message) });
        void pushReminders(true);
      } finally {
        mailBusy = false;
      }
    };

    let deadlineFailures: WebJobFailure[] = [];
    let jobAgain = false;
    // 登录态采集同意只在真要保存受限来源（BOSS / 小红书）时读取一次；没开启同意就拒绝保存。
    let consentAgreed: boolean | null = null;
    const hasPlatformConsent = async (): Promise<boolean> => {
      if (consentAgreed !== null) return consentAgreed;
      try {
        const status = await request<{ agreed?: boolean }>("/api/consent/platform-collect");
        consentAgreed = status?.agreed === true;
      } catch {
        consentAgreed = false;
      }
      return consentAgreed;
    };
    // 一条一条存：岗位存上才算出队；截止日没存上也要说出来（岗位已在，重试不会重复建）。
    const saveJob = async (item: QueuedWebJob) => {
      if (isConsentGated(item.data) && !(await hasPlatformConsent())) {
        throw new Error("未保存：先在「设置 › 登录态采集」读完风险说明并同意后再保存这类岗位");
      }
      const saved = await write<{ record?: { id?: number; title?: string }; existed?: boolean }>("save", {
        type: "job",
        data: item.data,
      });
      if (item.deadline && saved?.record?.id && !saved.existed) {
        await write("save", {
          type: "event",
          data: {
            title: `截止：${saved.record.title || "投递"}`,
            kind: "deadline",
            at: String(item.deadline).slice(0, 10),
            job_id: saved.record.id,
          },
        }).catch((error: unknown) => {
          deadlineFailures.push({ title: saved.record?.title || "一个岗位", error: "岗位已存上，截止日没存上：" + (error instanceof Error ? error.message : "保存失败") });
        });
      }
    };

    const takeJobs = async () => {
      // 正在存时又来了新的：记下来，这一轮存完马上再取一次（不再直接丢掉这次通知）。
      if (jobBusy) { jobAgain = true; return; }
      jobBusy = true;
      try {
        consentAgreed = null;
        // 插件没响应时这次什么也没取到（插件那边的队列还在），只把页面待存队列里的再存一遍。
        const queued = (await ext.detect().catch(() => null)) ? await ext.takeJobInbox().catch(() => []) : [];
        deadlineFailures = [];
        const { saved, failed } = await drainWebJobs(queued, saveJob);
        setFailures([...failed.map((f) => ({ ...f, queued: true })), ...deadlineFailures.map((f) => ({ ...f, queued: false }))]);
        if (!saved) return;
        await Promise.all([
          globalMutate("agent-proactive"),
          globalMutate((key) => Array.isArray(key) && (key[0] === "career-os-triage" || key[0] === "career-os-panels")),
        ]);
        void refreshAll();
        void pushReminders(true);
      } finally {
        jobBusy = false;
        if (jobAgain) { jobAgain = false; void takeJobs(); }
      }
    };
    retryRef.current = () => void takeJobs();

    void takeMail();
    void takeJobs();
    void pushReminders(true);
    const offMail = ext.onIncoming(() => void takeMail());
    const offJob = ext.onJobIncoming(() => void takeJobs());
    const onVisible = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void pushReminders(false);
      }
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      retryRef.current = null;
      offMail();
      offJob();
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // local-web：页面内的 IndexedDB 后端只在这个页面里，插件经内容脚本转交的请求由页面处理并回 ack。
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window && event.source !== null) return;
      if (event.origin && event.origin !== window.location.origin) return;
      const data = asRecord(event.data);
      if (!data || data.source !== "offeru-ext") return;
      const kind = localWebBridgeKind(data.type);
      if (!kind) return;
      const id = typeof data.id === "string" ? data.id : typeof data.requestId === "string" ? data.requestId : undefined;
      const reply = (payload: Record<string, unknown>) => {
        for (const ack of localWebBridgeAckTypes(kind)) {
          window.postMessage({
            source: "offeru-page",
            type: ack,
            ...(id ? { id } : {}),
            ...(id ? { requestId: id } : {}),
            ...payload,
          }, window.location.origin);
        }
      };
      const nested = asRecord(data.payload);
      if (kind === "smartfill_profile") {
        const rawResumeId = Number(data.resume_id ?? nested?.resume_id ?? data.resumeId ?? nested?.resumeId);
        const profilePath = Number.isInteger(rawResumeId) && rawResumeId > 0
          ? `/api/profile?resume_id=${rawResumeId}`
          : "/api/profile";
        void request<Record<string, unknown>>(profilePath)
          .then((profile) => reply({ ok: true, profile }))
          .catch((cause) => reply({ ok: false, error: cause instanceof Error ? cause.message : "读取档案失败" }));
        return;
      }
      if (kind === "submit_receipt") {
        const raw = asRecord(data.receipt) ?? asRecord(nested?.receipt) ?? nested ?? stripBridgeEnvelope(data);
        const receipt = stripBridgeEnvelope(raw ?? {});
        void request<Record<string, unknown>>("/api/companion/submit/receipt", {
          method: "POST",
          body: JSON.stringify(receipt),
        })
          .then((result) => {
            reply({ ok: true, result, ...(asRecord(result) ?? {}) });
            void refreshAll();
          })
          .catch((cause) => reply({ ok: false, error: cause instanceof Error ? cause.message : "记录回执失败" }));
        return;
      }
      const itemsRaw = Array.isArray(data.items)
        ? data.items
        : Array.isArray(nested?.items)
          ? nested.items
          : Array.isArray(data.records)
            ? data.records
            : Array.isArray(nested?.records)
              ? nested.records
              : null;
      if (!itemsRaw) {
        reply({ ok: false, error: "缺少站内进度条目" });
        return;
      }
      const syncStatus = boardFollowupApi?.syncStatus;
      const syncPromise = typeof syncStatus === "function"
        ? syncStatus(itemsRaw as BoardSyncStatusItem[])
        : request<Record<string, unknown>>("/api/boards/sync-status", {
          method: "POST",
          body: JSON.stringify({ items: itemsRaw }),
        });
      void Promise.resolve(syncPromise)
        .then((result) => {
          reply({ ok: true, result, ...(asRecord(result) ?? {}) });
          void refreshAll();
        })
        .catch((cause) => reply({ ok: false, error: cause instanceof Error ? cause.message : "同步站内进度失败" }));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  if (!failures.length) return null;
  return (
    <div role="alert" className="agent-notice agent-notice-warn fixed bottom-4 right-4 z-[var(--ou-layer-toast)] max-w-sm space-y-2 px-3 py-3 text-[length:var(--ou-type-xs)]">
      <p className="font-semibold text-[var(--foreground)]">插件送来的岗位有 {failures.length} 处没存上</p>
      <ul className="space-y-1">
        {failures.slice(0, 3).map((f, i) => <li key={i} className="break-words">「{f.title}」{f.error}</li>)}
      </ul>
      {failures.some((f) => f.queued) ? (
        <>
          <p className="text-[var(--foreground-muted)]">没存上的岗位还留在待存队列里，不会丢；点重试，或下次打开 OfferU 会自动再存。</p>
          <button type="button" className="ou-button ou-button-primary ou-button-sm" onClick={() => retryRef.current?.()}>重试</button>
        </>
      ) : (
        <button type="button" className="ou-button ou-button-secondary ou-button-sm" onClick={() => setFailures([])}>知道了</button>
      )}
    </div>
  );
}
