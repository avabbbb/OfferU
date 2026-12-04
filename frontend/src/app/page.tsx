"use client";

import "@/styles/today.css";

import { useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { ArrowUp, Briefcase, FileText, CalendarCheck } from "lucide-react";

import { PageError, PageLoading } from "@/components/layout/PageState";
import { RecentChanges } from "@/components/core/RecentChanges";
import { AgentDoneList } from "@/components/today/AgentDoneList";
import { BackgroundTasks, DreamingBlock } from "@/components/today/AgentBackground";
import { AgentHead } from "@/components/today/AgentPresence";
import { DecisionCard } from "@/components/today/DecisionCard";
import { TodayTasks } from "@/components/today/TodayTasks";
import { WeekAgenda, WeekProgress } from "@/components/today/WeekBlocks";
import { CareerGoalCard } from "@/components/workbench/CareerGoalCard";
import { DynamicPanelsSection } from "@/components/workbench/DynamicPanelsSection";
import { PerceptibleInboxCard } from "@/components/workbench/PerceptibleInboxCard";
import { careerOsApi, type CareerGoalView } from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { useAgentStatus } from "@/lib/agentStatus";
import { type Overview, refreshAll, useTool } from "@/lib/core";

// 今天页（方向 B：手账 + 专业密度）。打开就三件事：等你决定的、今天要做的、Agent 已经做了的。
// 右栏（Agent 卡、这一周、本周进展）是独立区块：主区不依赖它，右栏放不下时 Agent 卡变成顶部状态条 + 抽屉，其余两块排到主区下面。

const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"] as const;

function greeting(): string {
  const h = new Date().getHours();
  if (h < 11) return "早上好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

function TodayDate({ today }: { today: string }) {
  const m = today.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return (
    <p className="ou-today-date">
      <span className="ou-today-date-n">{Number(m[2])}</span>月<span className="ou-today-date-n">{Number(m[3])}</span>日
      <small>周{WEEKDAY[d.getDay()]}</small>
      <svg className="ou-today-date-ul" viewBox="0 0 200 8" preserveAspectRatio="none" aria-hidden>
        <path d="M2 5.5C60 2.2 140 2.2 198 4.8" />
      </svg>
    </p>
  );
}

function Composer({ placeholder, autoFocus = false, initial = "" }: { placeholder: string; autoFocus?: boolean; initial?: string }) {
  const status = useAgentStatus();
  const [text, setText] = useState(initial);
  const send = (value = text) => {
    const clean = value.trim();
    if (!clean) return;
    setText("");
    composeToAgent({ message: clean });
  };
  return (
    <form className="ou-composer" data-testid="home-agent-composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <AgentHead state={status.state} size={28} />
      <input
        className="ou-composer-input"
        value={text}
        autoFocus={autoFocus}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        aria-label="告诉 Agent 要做什么"
      />
      <button type="submit" className="ou-composer-send" disabled={!text.trim()} aria-label="发送给 Agent" data-testid="home-agent-send">
        <ArrowUp size={18} strokeWidth={2} aria-hidden />
      </button>
    </form>
  );
}

/** 新用户：一句话 + 一个输入框 + 两个建议；下面三张活页卡说清楚接下来 Agent 会替你做什么，最后可以先看样板间。 */
const EMPTY_STEPS = [
  { icon: Briefcase, tape: "第一步", title: "存一个岗位", body: "贴链接或描述，Agent 先看合不合适、差在哪里。", href: "/jobs", cta: "去存岗位" },
  { icon: FileText, tape: "第二步", title: "放一份简历", body: "导入旧简历，按每个岗位改出一份专属版本。", href: "/resume", cta: "导入简历" },
  { icon: CalendarCheck, tape: "第三步", title: "排好这一周", body: "笔试、面试、截止日自动进日程，到点提醒你。", href: "/interview", cta: "看看面试" },
] as const;

function TodayEmpty({ onSeeded }: { onSeeded: () => Promise<unknown> }) {
  const [seeding, setSeeding] = useState(false);
  const start = (message: string) => {
    composeToAgent({ message });
  };
  const seed = async () => {
    setSeeding(true);
    try {
      await careerOsApi.seedSampleWorkspace();
      await refreshAll();
      await onSeeded();
    } finally {
      setSeeding(false);
    }
  };
  return (
    <div className="ou-today-empty" data-testid="today-empty">
      <h1 className="ou-today-h1">{greeting()}，先从一个岗位开始</h1>
      <p className="ou-today-sub">把心仪岗位的链接或描述贴给 Agent，它先帮你看合不合适、差在哪里。</p>
      <Composer placeholder="贴一个岗位链接，或者说说你想找什么工作" autoFocus />
      <div className="ou-today-sugg">
        <button type="button" className="ou-sugg" onClick={() => start("我想找一份实习，先问我几个问题帮我理清方向")}>帮我理清想找什么工作</button>
        <Link className="ou-sugg" href="/resume">先上传一份旧简历</Link>
      </div>
      <ol className="ou-empty-steps" aria-label="接下来会发生什么">
        {EMPTY_STEPS.map(({ icon: Icon, tape, title, body, href, cta }) => (
          <li key={title} className="ou-empty-step ou-spiral-card">
            <div className="ou-spiral-rings" aria-hidden><span className="ou-spiral-ring" /><span className="ou-spiral-ring" /><span className="ou-spiral-ring" /></div>
            <span className="ou-nb-tape ou-nb-tape-butter">{tape}</span>
            <p className="ou-empty-step-t"><Icon size={18} aria-hidden />{title}</p>
            <p className="ou-empty-step-b">{body}</p>
            <Link className="ou-today-link ou-empty-step-cta" href={href}>{cta} →</Link>
          </li>
        ))}
      </ol>
      <p className="ou-empty-sample">
        还没想好？<button type="button" className="ou-today-link" disabled={seeding} onClick={() => void seed()} data-testid="today-load-sample">{seeding ? "正在装入样板间…" : "先看一个填好的样板间"}</button>
      </p>
    </div>
  );
}

type MoreView = null | "inbox" | "panels" | "goal" | "changes";
const MORE: Array<[Exclude<MoreView, null>, string]> = [["inbox", "邮箱追踪"], ["panels", "数据面板"], ["goal", "目标与学习计划"], ["changes", "全部改动"]];

/** 页尾一行「更多」：不常用的工具收在这里，默认不展开。 */
function TodayMore({ overview }: { overview: Overview }) {
  const [view, setView] = useState<MoreView>(null);
  return (
    <section className="ou-today-more" aria-label="更多">
      <div className="ou-today-more-row">
        <span>更多</span>
        {MORE.map(([key, label]) => (
          <button key={key} type="button" className="ou-today-link" aria-expanded={view === key} onClick={() => setView((v) => (v === key ? null : key))}>{label}</button>
        ))}
      </div>
      {view === "inbox" && <PerceptibleInboxCard />}
      {view === "panels" && <DynamicPanelsSection />}
      {view === "goal" && <CareerGoalCard />}
      {view === "changes" && <div className="ou-sheet ou-today-sheet"><RecentChanges items={overview.recent_changes} /></div>}
    </section>
  );
}

function AgentCardBody() {
  return (
    <>
      <DreamingBlock />
      <BackgroundTasks />
    </>
  );
}

export default function TodayPage() {
  const { data, error, mutate } = useTool<Overview>("overview", {}, 5000);
  const { data: profile } = useTool<{ items?: Array<{ name?: string }> }>("list", { type: "profile" });
  const { data: goals } = useSWR<{ active: CareerGoalView | null }>("career-os-goals", () => careerOsApi.goals(), { revalidateOnFocus: false });

  if (error && !data) return <PageError title="今天的安排没能读出来" error={error} onRetry={() => void mutate()} />;
  if (!data) return <PageLoading label="正在整理今天…" />;

  const name = profile?.items?.[0]?.name?.trim() || "";
  const jobCount = Object.values(data.jobs || {}).reduce((sum, n) => sum + Number(n || 0), 0);
  if (data.stage === "not_started" && jobCount === 0 && !name) {
    return <div className="ou-page ou-today-page"><TodayEmpty onSeeded={() => mutate()} /></div>;
  }

  // 三个字的中文名按习惯只叫名（林知夏 → 知夏），其余原样。
  const shortName = /^[\u4e00-\u9fa5]{3}$/.test(name) ? name.slice(1) : name;
  const goal = goals?.active?.title;
  const active = jobCount - Number(data.jobs.rejected || 0) - Number(data.jobs.closed || 0);
  const sub = goal ? `离「${goal}」又近一点。` : active > 0 ? `${active} 个岗位在路上。` : "先存几个想投的岗位，Agent 才好帮你排。";

  return (
    <div className="ou-page ou-today-page" data-testid="hark-home-workspace">
      <div className="ou-today">
        <div className="ou-today-main">
          <header className="ou-today-head">
            <TodayDate today={data.today} />
            <h1 className="ou-today-h1">{greeting()}{shortName ? `，${shortName}` : ""}</h1>
            <p className="ou-today-sub">{sub}</p>
          </header>
          <DecisionCard />
          <TodayTasks overview={data} />
          <AgentDoneList />
        </div>
        <aside className="ou-today-rail" aria-label="这一周与 Agent">
          <section className="ou-agent-card ou-agent-bg" aria-label="Agent 后台"><AgentCardBody /></section>
          <WeekAgenda overview={data} />
          <WeekProgress today={data.today} />
        </aside>
        <TodayMore overview={data} />
      </div>
    </div>
  );
}
