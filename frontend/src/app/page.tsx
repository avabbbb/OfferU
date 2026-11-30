"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { ArrowUp, Calendar, ChevronDown, ChevronUp, History, Kanban, Sparkles, Target } from "lucide-react";

import { PageError, PageLoading } from "@/components/layout/PageState";
import { AddEvent, EventRow } from "@/components/core/EventList";
import { RecentChanges } from "@/components/core/RecentChanges";
import { JobBoard } from "@/components/today/JobBoard";
import { Button, Input, Pill } from "@/components/ui";
import { CareerGoalCard } from "@/components/workbench/CareerGoalCard";
import { DynamicPanelsSection } from "@/components/workbench/DynamicPanelsSection";
import { HomeActionDeck } from "@/components/workbench/HomeActionDeck";
import { PerceptibleInboxCard } from "@/components/workbench/PerceptibleInboxCard";
import { careerOsApi, type CareerGoalView } from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { type Overview, useTool } from "@/lib/core";

const STAGE: Record<string, string> = {
  not_started: "刚起步",
  preparing: "准备材料中",
  applying: "投递推进中",
  testing: "笔试 / 测评阶段",
  interviewing: "面试进行中",
  offer: "收获 Offer 阶段",
  done: "已上岸",
};
const BUCKETS = [["overdue", "逾期"], ["today", "今天"], ["week", "7 天内"], ["later", "以后"], ["undated", "没定时间"]] as const;

type DrawerView = null | "board" | "todos" | "goal" | "changes";

function timeGreeting(): string {
  const h = new Date().getHours();
  if (h < 11) return "早上好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

/**
 * Hark+ Agent-first Home (`/`):
 * Converged from 8 stacked dashboard blocks into 3 calm default zones + persistent Personal Agent input:
 *   Header + Inline Personal Agent Composer (continuous entry into `/chat`)
 *   Zone 1: Agent 已替你完成（Automated inbox updates + 1-click Undo）
 *   Zone 2: 现在最值得做的事（Unified Action-first Deck, max 3 cards, 1 primary CTA, live Handoff）
 *   Zone 3: 长期关注的数据面板（Generative Panels 2.0 with inline Reply, layout & version restore）
 *   Progressive Disclosure Footer: 投递看板 / 全部待办 / 职业目标 / 最近改动 expanded on demand.
 */
export default function TodayPage() {
  const router = useRouter();
  const { data, error, mutate } = useTool<Overview>("overview", {}, 5000);
  const { data: profileData } = useTool<{ items?: Array<{ name?: string }> }>("list", { type: "profile" });
  const { data: goalData } = useSWR<{ active: CareerGoalView | null }>("career-os-goals", () => careerOsApi.goals(), { revalidateOnFocus: false });

  const [agentInput, setAgentInput] = useState("");
  const [drawer, setDrawer] = useState<DrawerView>(null);

  if (error && !data) return <PageError title="今天的工作台没能读出来" error={error} onRetry={() => void mutate()} />;
  if (!data) return <PageLoading label="正在为你整理今天…" />;

  const userName = profileData?.items?.[0]?.name?.trim() || "";
  const activeGoal = goalData?.active ?? null;
  const todoCount = BUCKETS.reduce((sum, [key]) => sum + data.todos[key].length, 0);
  const activeJobCount = Object.entries(data.jobs || {})
    .filter(([status]) => status !== "rejected" && status !== "closed")
    .reduce((sum, [, count]) => sum + Number(count || 0), 0);
  const changeCount = data.recent_changes.length;
  const emptyTodos = todoCount === 0;

  const sendToPersonalAgent = (textOverride?: string) => {
    const clean = (textOverride ?? agentInput).trim();
    if (!clean) return;
    setAgentInput("");
    composeToAgent({ message: clean });
    router.push("/chat");
  };

  const toggleDrawer = (target: Exclude<DrawerView, null>) => {
    setDrawer((prev) => (prev === target ? null : target));
  };

  const isBrandNew = data.stage === "not_started" && activeJobCount === 0 && !userName;
  const heroSubtitle = isBrandNew
    ? "先建一份档案，后续岗位筛选、定制简历和面试准备都会自动复用你的真实经历。"
    : `${todoCount > 0 ? `近期有 ${todoCount} 项安排待推进，` : ""}OfferU 已把最值得先做的事排在下面。`;

  return (
    <div className="ou-page ou-page-wide space-y-6" data-testid="hark-home-workspace">
      {/* Ambient Personalized Header + Persistent Personal Agent Input */}
      <header className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <p className="text-xs text-[var(--ou-text-secondary)]">
              {data.today} · {STAGE[data.stage] ?? data.stage}
              {activeJobCount > 0 ? ` · ${activeJobCount} 个岗位跟进中` : ""}
            </p>
            <h1 className="text-[length:var(--ou-type-page)] font-semibold tracking-tight text-[var(--ou-text-primary)]">
              {timeGreeting()}{userName ? `，${userName}` : ""}
            </h1>
            <p className="text-sm text-[var(--ou-text-secondary)]">{heroSubtitle}</p>
          </div>

          <Button
            variant="secondary"
            size="sm"
            onClick={() => toggleDrawer("goal")}
            data-testid="home-goal-chip"
          >
            <Target size={13} aria-hidden className="shrink-0 text-[var(--ou-color-purple)]" />
            <span className="max-w-[320px] truncate lg:max-w-[460px]">
              {activeGoal ? `目标：${activeGoal.title}` : "设定你的长期求职目标"}
            </span>
          </Button>
        </div>

        {/* Continuous Personal Agent Main Composer right on Home */}
        <div
          className="ou-sheet flex items-center gap-2 p-2 pl-3.5"
          data-testid="home-agent-composer"
        >
          <Sparkles size={15} aria-hidden className="shrink-0 text-[var(--ou-color-purple)]" />
          <Input
            value={agentInput}
            onChange={(e) => setAgentInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) sendToPersonalAgent();
            }}
            placeholder="问 OfferU，或贴入岗位 JD / 面试邀约…"
            aria-label="给 OfferU 发消息"
            className="min-w-0 flex-1"
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={!agentInput.trim()}
            onClick={() => sendToPersonalAgent()}
            aria-label="发送给 OfferU"
            data-testid="home-agent-send"
          >
            <ArrowUp size={14} aria-hidden />
            发送
          </Button>
        </div>
      </header>

      {/* For brand-new users, put the #1 onboarding action above inbox sync so first-run path is unmistakable */}
      {isBrandNew ? (
        <>
          <HomeActionDeck overview={data} />
          <PerceptibleInboxCard />
        </>
      ) : (
        <>
          <PerceptibleInboxCard />
          <HomeActionDeck overview={data} />
        </>
      )}

      {/* Zone 3: Pinned Generative Panels 2.0 with inline Reply & version restore */}
      <DynamicPanelsSection homeMode />

      {/* Progressive Disclosure Bar: Full Board, Todos, Goal Editor, Recent Changes on demand */}
      <section className="space-y-3 border-t border-[var(--ou-line-separator)] pt-4" aria-label="按需展开更多视图" data-testid="home-progressive-disclosure">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={drawer === "board" ? "secondary" : "ghost"}
              size="sm"
              aria-expanded={drawer === "board"}
              onClick={() => toggleDrawer("board")}
              data-testid="disclosure-board-btn"
            >
              <Kanban size={13} aria-hidden />
              投递看板{activeJobCount > 0 ? ` (${activeJobCount})` : ""}
              {drawer === "board" ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
            </Button>
            <Button
              variant={drawer === "todos" ? "secondary" : "ghost"}
              size="sm"
              aria-expanded={drawer === "todos"}
              onClick={() => toggleDrawer("todos")}
              data-testid="disclosure-todos-btn"
            >
              <Calendar size={13} aria-hidden />
              全部待办{todoCount > 0 ? ` (${todoCount})` : ""}
              {drawer === "todos" ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
            </Button>
            <Button
              variant={drawer === "goal" ? "secondary" : "ghost"}
              size="sm"
              aria-expanded={drawer === "goal"}
              onClick={() => toggleDrawer("goal")}
              data-testid="disclosure-goal-btn"
            >
              <Target size={13} aria-hidden />
              目标与学习计划
              {drawer === "goal" ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
            </Button>
            <Button
              variant={drawer === "changes" ? "secondary" : "ghost"}
              size="sm"
              aria-expanded={drawer === "changes"}
              onClick={() => toggleDrawer("changes")}
              data-testid="disclosure-changes-btn"
            >
              <History size={13} aria-hidden />
              最近改动{changeCount > 0 ? ` (${changeCount})` : ""}
              {drawer === "changes" ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
            </Button>
          </div>
          <Link href="/jobs" className="text-xs text-[var(--ou-text-tertiary)] hover:text-[var(--ou-text-primary)] hover:underline">
            前往完整岗位工作台 →
          </Link>
        </div>

        {drawer === "board" && <JobBoard />}

        {drawer === "goal" && <CareerGoalCard />}

        {drawer === "todos" && (
          <section className="ou-reading ou-sheet ou-today-sheet">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-[var(--ou-text-secondary)]">要做的事</h2>
              {todoCount > 0 && <Pill tone="gray">共 {todoCount} 项</Pill>}
            </div>
            {emptyTodos && (
              <p className="mt-2 text-sm text-[var(--ou-text-secondary)]">
                还没有待办。截止、笔试、面试都可以记在这里，也可以直接告诉 OfferU 帮你记。
              </p>
            )}
            {BUCKETS.map(([key, name]) => data.todos[key].length > 0 && (
              <div key={key} className="mt-3">
                <h3 className={`text-xs ${key === "overdue" ? "font-semibold text-[var(--ou-text-primary)]" : "text-[var(--ou-text-secondary)]"}`}>
                  {name}
                </h3>
                <ul className="divide-y divide-[var(--ou-line-separator)]">
                  {data.todos[key].map((event) => <EventRow key={event.id} event={event} />)}
                </ul>
              </div>
            ))}
            <AddEvent />
          </section>
        )}

        {drawer === "changes" && (
          <div className="ou-reading ou-sheet ou-today-sheet">
            <RecentChanges items={data.recent_changes} />
          </div>
        )}
      </section>
    </div>
  );
}
