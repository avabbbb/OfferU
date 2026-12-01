"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowUpRight, Briefcase, Sparkles } from "lucide-react";

import { AgentPanel } from "@/components/workbench/AgentPanel";
import { Button, Pill } from "@/components/ui";
import { composeToAgent } from "@/lib/agentCompose";
import { JOB_STATUS, useTool, type Job, type JobStatus } from "@/lib/core";

/**
 * Top-level Personal Agent Workspace (`/chat`):
 * Single compact Project context bar + full-workspace continuous Personal Agent (zero triple-repeated headers).
 */
export default function ChatPage() {
  const searchParams = useSearchParams();
  const initialJobParam = Number(searchParams.get("job") || 0);
  const [selectedJobId, setSelectedJobId] = useState<number | null>(
    Number.isInteger(initialJobParam) && initialJobParam > 0 ? initialJobParam : null,
  );
  const { data: jobsData } = useTool<{ items?: Job[] }>("list", { type: "job" });
  const activeJobs = (jobsData?.items ?? [])
    .filter((j) => j.status !== "rejected" && j.status !== "closed")
    .slice(0, 8);
  const selectedJob = activeJobs.find((j) => j.id === selectedJobId) ?? null;

  useEffect(() => {
    if (Number.isInteger(initialJobParam) && initialJobParam > 0) {
      setSelectedJobId(initialJobParam);
    }
  }, [initialJobParam]);

  const enterJobProject = (job: Job) => {
    setSelectedJobId(job.id);
    composeToAgent({
      jobId: job.id,
      message: `请基于「${job.company} · ${job.title}」的岗位描述、我的简历与历史复盘，先总结当前进展和最值得做的 1 步。`,
    });
  };

  return (
    <div className="ou-page ou-page-wide flex h-[calc(100dvh-5.5rem)] min-h-[540px] flex-col gap-3 md:h-[calc(100dvh-3.5rem)]" data-testid="personal-agent-chat-page">
      {/* Compact single-row Context & Project Switcher */}
      <header className="ou-sheet flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="岗位项目上下文切换">
          <Button
            variant={selectedJobId === null ? "secondary" : "ghost"}
            size="sm"
            onClick={() => setSelectedJobId(null)}
            data-testid="chat-context-global"
          >
            <Sparkles size={13} aria-hidden className="text-[var(--ou-color-purple)]" />
            全局助手
          </Button>
          {activeJobs.slice(0, 4).map((job) => (
            <Button
              key={job.id}
              variant={selectedJobId === job.id ? "secondary" : "ghost"}
              size="sm"
              onClick={() => enterJobProject(job)}
              data-testid={`chat-project-job-${job.id}`}
            >
              <Briefcase size={12} aria-hidden />
              <span className="max-w-[110px] truncate">{job.company}</span>
              <Pill tone="gray">{JOB_STATUS[job.status as JobStatus] ?? job.status}</Pill>
            </Button>
          ))}
        </div>

        <div className="flex items-center gap-2 text-xs text-[var(--ou-text-secondary)]">
          <span className="hidden lg:inline">
            {selectedJob
              ? "已自动带入该岗位的描述、定制简历、邮件记录与面试复盘"
              : "切换岗位即可自动带入上下文，无需重复贴材料"}
          </span>
          <Link
            href="/canvas"
            className="ou-button ou-button-secondary ou-button-sm shrink-0 no-underline"
            data-testid="chat-open-canvas"
          >
            <span>100 并发画布</span>
            <ArrowUpRight size={12} aria-hidden />
          </Link>
          {selectedJob && (
            <Link
              href={`/jobs/${selectedJob.id}`}
              className="ou-button ou-button-secondary ou-button-sm shrink-0 no-underline"
            >
              <span>岗位详情</span>
              <ArrowUpRight size={12} aria-hidden />
            </Link>
          )}
        </div>
      </header>

      {/* Primary Full-Workspace Personal Agent */}
      <div className="ou-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
        <AgentPanel />
      </div>
    </div>
  );
}
