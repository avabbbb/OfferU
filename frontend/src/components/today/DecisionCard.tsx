"use client";

// 「等你决定」：只在真有待你点头的事时出现——Agent 写下但你还没确认的经历、排队等确认的操作、Run 里等你回答的问题、
// 浏览器插件请求的写操作（插件自己批不了，只能你在这里点；过期/失败的还能重试执行或清除）、
// Agent / 邮箱 / 插件想改的岗位终态（offer、未通过、不投了要你点头）、被模型失败熔断暂停的后台任务、
// 以及国内招聘站同步来的待跟进岗位（HR 回复 / 投递久未进展 / 面试将至）。
import { useState } from "react";
import Link from "next/link";
import useSWR, { mutate as globalMutate } from "swr";

import { isConfirmableFactMemory } from "@offeru/core";
import { Button, Pill } from "@/components/ui";
import { useAgentStatus } from "@/lib/agentStatus";
import { openAgentRail } from "@/lib/agentCompose";
import { JOB_STATUS, MEMORY_KIND, useTool, write, type Job, type Memory } from "@/lib/core";
import {
  boardFollowupApi,
  careerOsApi,
  extensionApprovalsApi,
  type BoardFollowupListResponse,
  type ExtensionApproval,
  type ExtensionApprovalList,
  type JobAcquisitionTaskList,
} from "@/lib/api";

const FOLLOWUP_KIND_LABEL: Record<string, string> = {
  hr_replied: "HR 已回复",
  stale_applied: "投递久未进展",
  upcoming_interview: "面试将至",
};

export function DecisionCard() {
  const { pending, asking } = useAgentStatus();
  const { data } = useTool<{ items: Memory[] }>("list", { type: "memory", full: true, limit: 500 });
  const [busy, setBusy] = useState(false);
  const unconfirmed = (data?.items ?? []).filter((m) => m.confirmed === false).filter((m) => isConfirmableFactMemory(m));
  const memory = unconfirmed[0];
  const { data: jobData, mutate: mutateJobs } = useTool<{ items: Job[] }>("list", { type: "job", limit: 500 }, 5000);
  const proposals = (jobData?.items ?? []).filter((j) => j.pending_confirmation && j.pending_confirmation.to !== "applied");
  const proposal = proposals[0];
  const [jobError, setJobError] = useState<string | null>(null);
  const ext = useSWR<ExtensionApprovalList>("extension-approvals", () => extensionApprovalsApi.list({ includeExpired: true }), { refreshInterval: 5000, shouldRetryOnError: false, revalidateOnFocus: true });
  const requests = ext.error ? [] : (ext.data?.items ?? []);
  const expiredRequests = ext.error
    ? []
    : (ext.data?.expired ?? []).filter((item) => item.status === "expired" || item.status === "failed");
  const [extError, setExtError] = useState<string | null>(null);
  // 熔断暂停的后台任务（状态 paused 且带原因）；你自己手动暂停的不带原因，不来打扰。
  const bg = useSWR<JobAcquisitionTaskList>("background-tasks-paused", () => careerOsApi.backgroundTasks({ limit: 40 }), { refreshInterval: 30000, shouldRetryOnError: false });
  const halted = bg.error ? [] : (bg.data?.tasks ?? []).filter((task) => task.status === "paused" && task.error);
  // 国内 4 站站内进度跟进提醒；网页版 / 展示版没有这个接口时静默不显示（防御性保护旧 mock 与不支持的后端）。
  const followupsSwr = useSWR<BoardFollowupListResponse | null>(
    "board-followups",
    () => {
      const api = boardFollowupApi as typeof boardFollowupApi | undefined;
      if (!api || typeof api.list !== "function") return Promise.resolve(null);
      try {
        return Promise.resolve(api.list()).catch(() => null);
      } catch {
        return Promise.resolve(null);
      }
    },
    { refreshInterval: 60000, shouldRetryOnError: false, revalidateOnFocus: true },
  );
  const followups = Array.isArray(followupsSwr.data?.items) ? followupsSwr.data.items : [];
  const total = unconfirmed.length
    + (pending.length ? 1 : 0)
    + (asking ? 1 : 0)
    + requests.length
    + expiredRequests.length
    + proposals.length
    + (halted.length ? 1 : 0)
    + (followups.length ? 1 : 0);
  if (!total) return null;

  const decide = async (keep: boolean) => {
    if (!memory) return;
    setBusy(true);
    try {
      if (keep) await careerOsApi.confirmMemory(memory.id);
      else await write("delete", { type: "memory", id: memory.id });
    } finally {
      setBusy(false);
    }
  };

  const decideJob = async (job: Job, yes: boolean) => {
    setBusy(true);
    setJobError(null);
    try {
      let handledByMailbox = false;
      // 若这个终态提案来自邮箱确认，走邮箱确认接口一并清掉待确认邮件，两边不重复提醒。
      try {
        const feed = await careerOsApi.inboxFeed();
        const pendingItems = [
          ...(feed.pending_confirmations ?? []),
          ...(feed.items ?? []).filter((item) => item.needs_confirmation),
        ];
        const match = pendingItems.find((item) =>
          item.confirmation_kind === "terminal_status"
          && Boolean(item.email_key)
          && (item.job_id === job.id
            || (item.candidate_job_ids ?? []).includes(job.id)
            || (item.candidate_jobs ?? []).some((candidate) => candidate.id === job.id)));
        if (match?.email_key) {
          await careerOsApi.confirmInboxItem(yes
            ? { email_key: match.email_key, action: "attach_job", job_id: job.id }
            : { email_key: match.email_key, action: "ignore" });
          handledByMailbox = true;
        }
      } catch {
        // 没有邮箱待确认项（或接口不可用）时退回直接改岗位。
      }
      if (!handledByMailbox) {
        await write("save", { type: "job", id: job.id, data: yes ? { status: job.pending_confirmation!.to } : { pending_confirmation: null } });
      }
      await Promise.all([
        globalMutate("career-os-inbox-feed"),
        globalMutate((key) => Array.isArray(key) && key[0] === "tool"),
        globalMutate("agent-proactive"),
      ]);
      void mutateJobs?.();
    } catch (error) {
      setJobError(error instanceof Error ? error.message : "没处理成功");
    } finally {
      setBusy(false);
    }
  };

  const decideRequest = async (item: ExtensionApproval, yes: boolean) => {
    setBusy(true);
    setExtError(null);
    try {
      if (yes) await extensionApprovalsApi.approve(item.id);
      else await extensionApprovalsApi.reject(item.id);
    } catch (error) {
      setExtError(error instanceof Error ? error.message : "没处理成功");
    } finally {
      setBusy(false);
      void ext.mutate();
    }
  };

  const retryRequest = async (item: ExtensionApproval) => {
    setBusy(true);
    setExtError(null);
    try {
      await extensionApprovalsApi.retry(item.id);
      await Promise.all([
        ext.mutate(),
        globalMutate((key) => Array.isArray(key) && key[0] === "tool"),
        globalMutate("career-os-inbox-feed"),
      ]);
    } catch (error) {
      setExtError(error instanceof Error ? error.message : "重试失败");
    } finally {
      setBusy(false);
      void ext.mutate();
    }
  };

  const dismissRequest = async (item: ExtensionApproval) => {
    setBusy(true);
    setExtError(null);
    try {
      await extensionApprovalsApi.dismiss(item.id);
      await ext.mutate();
    } catch (error) {
      setExtError(error instanceof Error ? error.message : "清除失败");
    } finally {
      setBusy(false);
      void ext.mutate();
    }
  };

  const resumeHalted = async () => {
    setBusy(true);
    setExtError(null);
    try {
      for (const task of halted) await careerOsApi.controlBackgroundTask(task.task_id, "resume");
    } catch (error) {
      setExtError(error instanceof Error ? error.message : "没恢复成功");
    } finally {
      setBusy(false);
      void bg.mutate();
    }
  };

  return (
    <section className="ou-today-sec" aria-labelledby="decide-title" data-testid="decision-card">
      <div className="ou-today-sec-head">
        <h2 id="decide-title" className="ou-today-h2">等你决定 <small>{total} 件</small></h2>
      </div>
      <div className="ou-decide">
        {memory && (
          <div className="ou-decide-item">
            <p className="ou-decide-q"><Pill tone="yellow">{MEMORY_KIND[memory.kind] ?? "经历"}</Pill><b>把这段经历写进档案？</b></p>
            <p className="ou-decide-quote">「{memory.body || memory.title}」</p>
            <p className="ou-decide-why">Agent 从你的记录里整理出来的。写进档案后，改简历和准备面试会用到它；随时可以撤回。</p>
            <div className="ou-decide-actions">
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void decide(true)}>写进档案</Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void decide(false)}>先不要</Button>
              {unconfirmed.length > 1 && <Link className="ou-today-link" href="/profile">还有 {unconfirmed.length - 1} 条</Link>}
            </div>
          </div>
        )}
        {pending.length > 0 && (
          <div className="ou-decide-item">
            <p className="ou-decide-q"><b>{pending.length} 个操作等你确认</b></p>
            <p className="ou-decide-why">{pending.slice(0, 2).map((item) => item.summary || item.operation).join("；")}</p>
            <div className="ou-decide-actions">
              <Button variant={memory ? "secondary" : "primary"} size="sm" onClick={() => window.dispatchEvent(new Event("offeru-open-agent-actions"))}>去确认</Button>
            </div>
          </div>
        )}
        {proposal?.pending_confirmation && (
          <div className="ou-decide-item" data-testid="job-status-proposal">
            <p className="ou-decide-q">
              <Pill tone="yellow">{proposal.pending_confirmation.requested_by}</Pill>
              <b>把「{[proposal.company, proposal.title].filter(Boolean).join(" · ")}」改成「{JOB_STATUS[proposal.pending_confirmation.to]}」？</b>
            </p>
            <p className="ou-decide-why">
              现在是「{proposal.pending_confirmation.from ? JOB_STATUS[proposal.pending_confirmation.from] : JOB_STATUS[proposal.status]}」。{proposal.pending_confirmation.reason ? `理由：${proposal.pending_confirmation.reason}。` : ""}
              终态要你本人确认；确认后它的事项会从今天和日历里隐藏，可以撤销。
            </p>
            <div className="ou-decide-actions">
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void decideJob(proposal, true)}>确认</Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void decideJob(proposal, false)}>不改</Button>
              {proposals.length > 1 && <Link className="ou-today-link" href="/jobs">还有 {proposals.length - 1} 个</Link>}
            </div>
            {jobError && <p className="ou-decide-why" role="alert">{jobError}</p>}
          </div>
        )}
        {requests.map((item) => (
          <div className="ou-decide-item" key={item.id} data-testid="extension-approval">
            <p className="ou-decide-q"><Pill tone="yellow">浏览器插件</Pill><b>{item.action_label.replace(/^浏览器插件想要：/, "")}</b></p>
            {item.preview_lines.slice(0, 4).map((line, i) => <p className="ou-decide-why" key={i}>{line}</p>)}
            <p className="ou-decide-why">插件自己批不了，只有你在这里点了才会执行；改动可以在「最近改动」里撤销。24 小时内有效，过期后可在此重试。</p>
            <div className="ou-decide-actions">
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void decideRequest(item, true)}>允许这一次</Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void decideRequest(item, false)}>拒绝</Button>
            </div>
          </div>
        ))}
        {expiredRequests.map((item) => (
          <div className="ou-decide-item" key={item.id} data-testid="extension-approval-expired">
            <p className="ou-decide-q">
              <Pill tone={item.status === "failed" ? "red" : "gray"}>{item.status === "failed" ? "执行失败" : "已过期"}</Pill>
              <b>{item.action_label.replace(/^浏览器插件想要：/, "")}</b>
            </p>
            {item.preview_lines.slice(0, 4).map((line, i) => <p className="ou-decide-why" key={i}>{line}</p>)}
            {item.error && <p className="ou-decide-why">{item.error}</p>}
            <p className="ou-decide-why">24 小时内有效，过期后可在此重试；也可以清除这条请求。</p>
            <div className="ou-decide-actions">
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void retryRequest(item)}>重试执行</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void dismissRequest(item)}>清除</Button>
            </div>
          </div>
        ))}
        {followups.length > 0 && (
          <div className="ou-decide-item" data-testid="board-followups">
            <p className="ou-decide-q"><Pill tone="yellow">站内进度</Pill><b>{followups.length} 个岗位可以跟进了</b></p>
            {followups.slice(0, 3).map((item) => (
              <p className="ou-decide-why" key={item.id}>
                <Link className="ou-today-link" href={`/jobs/${item.job_id}`}>
                  {[item.company, item.title].filter(Boolean).join(" · ") || "查看岗位"}
                </Link>
                ：{FOLLOWUP_KIND_LABEL[item.kind] ?? "待跟进"} · {item.reason}
              </p>
            ))}
            {followups.length > 3 && <Link className="ou-today-link" href="/jobs">还有 {followups.length - 3} 个</Link>}
            <div className="ou-decide-actions">
              <Link className="ou-button ou-button-secondary ou-button-sm" href={`/jobs/${followups[0].job_id}`}>去生成跟进话术</Link>
            </div>
          </div>
        )}
        {halted.length > 0 && (
          <div className="ou-decide-item" data-testid="halted-background">
            <p className="ou-decide-q"><Pill tone="yellow">后台任务</Pill><b>{halted.length} 个后台任务因模型出错已暂停</b></p>
            <p className="ou-decide-why">{halted[0].error}</p>
            <div className="ou-decide-actions">
              <Link className="ou-button ou-button-primary ou-button-sm" href="/settings">去设置</Link>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void resumeHalted()}>已修好，恢复</Button>
            </div>
          </div>
        )}
        {extError && <p className="ou-decide-why" role="alert">{extError}</p>}
        {asking && (
          <div className="ou-decide-item">
            <p className="ou-decide-q"><b>Agent 有个问题等你回答</b></p>
            <div className="ou-decide-actions">
              <button type="button" className="ou-button ou-button-secondary ou-button-sm" onClick={openAgentRail}>去回答</button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
