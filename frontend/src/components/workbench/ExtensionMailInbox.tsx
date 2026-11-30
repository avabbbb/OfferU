"use client";

import { useEffect } from "react";
import { mutate as globalMutate } from "swr";

import { careerOsApi } from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { refreshAll, write } from "@/lib/core";
import { getExtensionMail, handoffPrompt, type HandoffMessage } from "@/lib/local/extensionMail";

function handoffToRawEmail(msg: HandoffMessage, index: number) {
  const linkTail = msg.links.length ? `\n\n邮件链接：\n${msg.links.join("\n")}` : "";
  const idSeed = `${msg.provider}_${msg.from}_${msg.subject}_${msg.date}`.replace(/\s+/g, "_").slice(0, 80);
  return {
    id: `ext_${idSeed}_${index}`,
    from: msg.from || `${msg.provider} <hr@company.com>`,
    subject: msg.subject || "求职进度通知",
    date: msg.date || undefined,
    text: `${msg.text}${linkTail}`.trim(),
  };
}

/**
 * 线上网页版 ⇄ 浏览器插件的双向收件箱（无需本地 EXE）：
 * 1. 用户在 Gmail / QQ / 163 网页点「交给 OfferU」的邮件：优先走 0-Token 确定性 /api/agent/inbox/sync
 *    自动更新岗位状态、建面试/笔试日程、提会议链接并在今天页展示可撤销卡片；非求职类邮件再退回内置 Agent 聊天。
 * 2. 用户在任意招聘页点插件「存为岗位」（未连本地伴侣时）：直接保存进线上 OfferU IndexedDB 并刷新看板。
 * 没有插件时什么都不做，不渲染任何东西。
 */
export function ExtensionMailInbox() {
  useEffect(() => {
    const ext = getExtensionMail();
    if (!ext) return undefined;
    let mailBusy = false;
    let jobBusy = false;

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
            emails: messages.map((m, idx) => handoffToRawEmail(m, idx)),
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
      } finally {
        mailBusy = false;
      }
    };

    const takeJobs = async () => {
      if (jobBusy) return;
      jobBusy = true;
      try {
        if (!(await ext.detect())) return;
        const queued = await ext.takeJobInbox();
        if (!queued.length) return;
        for (const item of queued) {
          if (!item?.data || typeof item.data !== "object") continue;
          const saved = await write<{ record?: { id?: number; title?: string }; existed?: boolean }>("save", {
            type: "job",
            data: item.data,
          }).catch(() => null);
          if (item.deadline && saved?.record?.id && !saved.existed) {
            await write("save", {
              type: "event",
              data: {
                title: `截止：${saved.record.title || "投递"}`,
                kind: "deadline",
                at: String(item.deadline).slice(0, 10),
                job_id: saved.record.id,
              },
            }).catch(() => undefined);
          }
        }
        await Promise.all([
          globalMutate("agent-proactive"),
          globalMutate((key) => Array.isArray(key) && (key[0] === "career-os-triage" || key[0] === "career-os-panels")),
        ]);
        void refreshAll();
      } finally {
        jobBusy = false;
      }
    };

    void takeMail();
    void takeJobs();
    const offMail = ext.onIncoming(() => void takeMail());
    const offJob = ext.onJobIncoming(() => void takeJobs());
    return () => {
      offMail();
      offJob();
    };
  }, []);
  return null;
}
