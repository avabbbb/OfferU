"use client";

// 「等你决定」：只在真有待你点头的事时出现——Agent 写下但你还没确认的经历、排队等确认的操作、Run 里等你回答的问题、
// 浏览器插件请求的写操作（插件自己批不了，只能你在这里点）、Agent / 邮箱 / 插件想改的岗位终态（offer、未通过、不投了要你点头）、
// 被模型失败熔断暂停的后台任务。
import { useState } from "react";
import Link from "next/link";
import useSWR from "swr";

import { isConfirmableFactMemory } from "@offeru/core";
import { Button, Pill } from "@/components/ui";
import { useAgentStatus } from "@/lib/agentStatus";
import { openAgentRail } from "@/lib/agentCompose";
import { JOB_STATUS, MEMORY_KIND, useTool, write, type Job, type Memory } from "@/lib/core";
import { careerOsApi, extensionApprovalsApi, type ExtensionApproval, type JobAcquisitionTaskList } from "@/lib/api";

export function DecisionCard() {
  const { pending, asking } = useAgentStatus();
  const { data } = useTool<{ items: Memory[] }>("list", { type: "memory", full: true, limit: 500 });
  const [busy, setBusy] = useState(false);
  const unconfirmed = (data?.items ?? []).filter((m) => m.confirmed === false).filter((m) => isConfirmableFactMemory(m));
  const memory = unconfirmed[0];
  const { data: jobData } = useTool<{ items: Job[] }>("list", { type: "job", limit: 500 }, 5000);
  const proposals = (jobData?.items ?? []).filter((j) => j.pending_confirmation && j.pending_confirmation.to !== "applied");
  const proposal = proposals[0];
  const [jobError, setJobError] = useState<string | null>(null);
  const ext = useSWR<{ items: ExtensionApproval[] }>("extension-approvals", () => extensionApprovalsApi.list(), { refreshInterval: 5000, shouldRetryOnError: false, revalidateOnFocus: true });
  const requests = ext.error ? [] : (ext.data?.items ?? []);
  const [extError, setExtError] = useState<string | null>(null);
  // 熔断暂停的后台任务（状态 paused 且带原因）；你自己手动暂停的不带原因，不来打扰。
  const bg = useSWR<JobAcquisitionTaskList>("background-tasks-paused", () => careerOsApi.backgroundTasks({ limit: 40 }), { refreshInterval: 30000, shouldRetryOnError: false });
  const halted = bg.error ? [] : (bg.data?.tasks ?? []).filter((task) => task.status === "paused" && task.error);
  const total = unconfirmed.length + (pending.length ? 1 : 0) + (asking ? 1 : 0) + requests.length + proposals.length + (halted.length ? 1 : 0);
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
      await write("save", { type: "job", id: job.id, data: yes ? { status: job.pending_confirmation!.to } : { pending_confirmation: null } });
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
            <p className="ou-decide-why">插件自己批不了，只有你在这里点了才会执行；改动可以在「最近改动」里撤销。5 分钟内不处理会自动作废。</p>
            <div className="ou-decide-actions">
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void decideRequest(item, true)}>允许这一次</Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void decideRequest(item, false)}>拒绝</Button>
            </div>
          </div>
        ))}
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
