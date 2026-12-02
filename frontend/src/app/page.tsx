"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import useSWR, { mutate as globalMutate } from "swr";
import { ArrowUp, Calendar, ChevronDown, ChevronUp, History, Kanban, Layers, Mail, RotateCcw, Sparkles, Target } from "lucide-react";

import { PageError, PageLoading } from "@/components/layout/PageState";
import { AddEvent, EventRow } from "@/components/core/EventList";
import { RecentChanges } from "@/components/core/RecentChanges";
import { JobBoard } from "@/components/today/JobBoard";
import { Button, Input, Pill } from "@/components/ui";
import { CareerGoalCard } from "@/components/workbench/CareerGoalCard";
import { DynamicPanelsSection } from "@/components/workbench/DynamicPanelsSection";
import { GoldenThreeSecondsHero } from "@/components/workbench/GoldenThreeSecondsHero";
import { HomeActionDeck } from "@/components/workbench/HomeActionDeck";
import { PerceptibleInboxCard } from "@/components/workbench/PerceptibleInboxCard";
import { careerOsApi, type CareerGoalView, type InfraTelemetryView } from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { refreshAll, type Overview, useTool } from "@/lib/core";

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

type DrawerView = null | "board" | "todos" | "inbox" | "panels" | "goal" | "changes";

function timeGreeting(): string {
  const h = new Date().getHours();
  if (h < 11) return "早上好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

const WEEKDAY_ZH = ["日", "一", "二", "三", "四", "五", "六"] as const;

interface WeekStripDay {
  iso: string;
  weekday: string;
  dayNum: number;
  isToday: boolean;
  dots: Array<{ key: string; kind: string }>;
}

function buildWeekStrip(todayIso: string, todos: Overview["todos"]): WeekStripDay[] {
  const parsed = todayIso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const base = parsed
    ? new Date(Number(parsed[1]), Number(parsed[2]) - 1, Number(parsed[3]))
    : new Date();
  const offsetFromMon = (base.getDay() + 6) % 7;
  const monday = new Date(base);
  monday.setDate(base.getDate() - offsetFromMon);

  const byDate = new Map<string, Array<{ key: string; kind: string }>>();
  const allEvents = [
    ...todos.overdue,
    ...todos.today,
    ...todos.week,
    ...todos.later,
  ];
  for (const ev of allEvents) {
    const m = String(ev.at ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
    if (!m) continue;
    const list = byDate.get(m[1]) ?? [];
    if (list.length < 3) {
      list.push({ key: `${ev.id}`, kind: ev.done ? "done" : String(ev.kind || "other") });
    }
    byDate.set(m[1], list);
  }

  return Array.from({ length: 7 }, (_, idx) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + idx);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return {
      iso,
      weekday: WEEKDAY_ZH[d.getDay()],
      dayNum: d.getDate(),
      isToday: iso === todayIso,
      dots: byDate.get(iso) ?? [],
    };
  });
}

function formatDateTape(todayIso: string): string {
  const m = todayIso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return todayIso;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return `${Number(m[2])}月${Number(m[3])}日 · 周${WEEKDAY_ZH[d.getDay()]}`;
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
  const { data: profileData, mutate: mutateProfile } = useTool<{ items?: Array<{ name?: string }> }>("list", { type: "profile" });
  const { data: goalData, mutate: mutateGoal } = useSWR<{ active: CareerGoalView | null }>("career-os-goals", () => careerOsApi.goals(), { revalidateOnFocus: false });
  const { data: telemetry, mutate: mutateTelemetry } = useSWR<InfraTelemetryView>(
    "career-os-infra-telemetry",
    () => careerOsApi.infraTelemetry(),
    { refreshInterval: 15000, revalidateOnFocus: false },
  );

  const [agentInput, setAgentInput] = useState("");
  const [drawer, setDrawer] = useState<DrawerView>(null);
  const [clearingSample, setClearingSample] = useState(false);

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

  const refreshWorkspace = async () => {
    await refreshAll();
    await Promise.all([
      mutate(),
      mutateProfile(),
      mutateGoal(),
      mutateTelemetry(),
      globalMutate("career-os-inbox-feed"),
      globalMutate("agent-proactive"),
      globalMutate(["career-os-triage", 1]),
      globalMutate((key) => Array.isArray(key) && key[0] === "career-os-panels"),
    ]);
  };

  const handleClearSample = async () => {
    setClearingSample(true);
    try {
      await careerOsApi.clearSampleWorkspace();
      await refreshWorkspace();
    } finally {
      setClearingSample(false);
    }
  };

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
  const weekDays = buildWeekStrip(data.today, data.todos);
  const heroSubtitle = `${todoCount > 0 ? `近期有 ${todoCount} 项安排待推进，` : ""}OfferU 已把最值得先做的事排在下面。`;

  return (
    <div className="ou-page ou-page-wide space-y-7" data-testid="hark-home-workspace">
      {isBrandNew ? (
        <GoldenThreeSecondsHero
          telemetry={telemetry ?? null}
          onWorkspaceActivated={refreshWorkspace}
        />
      ) : (
        <>
          {/* Sample Workspace Banner (1-click return to spotless personal workspace) */}
          {telemetry?.is_sample_workspace && (
            <div className="ou-g3s-sample-banner" data-testid="sample-workspace-banner">
              <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
                <Sparkles size={14} aria-hidden className="shrink-0 text-[var(--ou-nb-butter-text)]" />
                <span className="font-semibold text-[var(--ou-text-primary)]">
                  正在体验「林沐 · 校招实战样板间」— 邮箱回执、一键撤销、动态面板与奶蛙档案巡检均真实可操作。
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                disabled={clearingSample}
                onClick={() => void handleClearSample()}
                data-testid="clear-sample-workspace-btn"
              >
                <RotateCcw size={12} aria-hidden />
                {clearingSample ? "正在清空…" : "清空样板，开始我的真实求职"}
              </Button>
            </div>
          )}

          {/* Notebook Companion Header: Mascot Badge + Date Tape + Live 7-Day Mini Calendar + Apple Control HUD */}
          <header className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex min-w-0 flex-1 items-center gap-3.5">
                <div className="ou-mascot-badge" aria-hidden>
                  <img src="/mascot/naiwa-thinking.webp" alt="" width={42} height={42} className="h-10 w-10 object-contain" />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--ou-text-secondary)]">
                    <span className="ou-nb-tape ou-nb-tape-butter">{formatDateTape(data.today)}</span>
                    <span>
                      {STAGE[data.stage] ?? data.stage}
                      {activeJobCount > 0 ? ` · ${activeJobCount} 个岗位跟进中` : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => toggleDrawer("goal")}
                      data-testid="home-goal-chip"
                      className="inline-flex items-center gap-1 rounded-[var(--ou-radius-1)] px-1.5 py-0.5 text-xs font-medium text-[var(--ou-text-secondary)] transition-colors hover:bg-[var(--ou-bg-hover)] hover:text-[var(--ou-text-primary)]"
                    >
                      <Target size={12} aria-hidden className="shrink-0" />
                      <span className="max-w-[200px] truncate">
                        {activeGoal ? `目标：${activeGoal.title}` : "设定长期求职目标"}
                      </span>
                    </button>
                  </div>
                  <h1 className="text-[length:var(--ou-type-page)] font-bold leading-tight tracking-[var(--ou-tracking-display)] text-[var(--ou-text-primary)]">
                    {timeGreeting()}{userName ? `，${userName}` : ""}
                  </h1>
                  <p className="text-sm text-[var(--ou-text-secondary)]">{heroSubtitle}</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="ou-week-strip shrink-0" aria-label="本周求职周历">
                  {weekDays.map((day) => (
                    <div key={day.iso} className="ou-week-day" data-today={day.isToday ? "true" : undefined}>
                      <span className="ou-week-day-w">{day.weekday}</span>
                      <span className="ou-week-day-d">{day.dayNum}</span>
                      <span className="ou-week-dots" aria-hidden>
                        {day.dots.map((dot) => (
                          <i key={dot.key} className="ou-week-dot" data-kind={dot.kind} />
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Continuous Personal Agent Main Composer right on Home (Notebook ink-lined bar) */}
            <div
              className="ou-home-composer"
              data-testid="home-agent-composer"
            >
              <Pill tone="gray">问奶蛙</Pill>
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
                variant={agentInput.trim() ? "primary" : "secondary"}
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

          <PerceptibleInboxCard compactAuto />
          <HomeActionDeck overview={data} />

          {/* Zone 3: Pinned Generative Panels 2.0 (only occupies canvas when pinned panels exist) */}
          <DynamicPanelsSection homeMode />
        </>
      )}

      {/* Progressive Disclosure Bar: Full Board, Todos, Inbox, Panels, Goal Editor, Recent Changes on demand */}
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
              variant={drawer === "inbox" ? "secondary" : "ghost"}
              size="sm"
              aria-expanded={drawer === "inbox"}
              onClick={() => toggleDrawer("inbox")}
              data-testid="disclosure-inbox-btn"
            >
              <Mail size={13} aria-hidden />
              邮箱追踪
              {drawer === "inbox" ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
            </Button>
            <Button
              variant={drawer === "panels" ? "secondary" : "ghost"}
              size="sm"
              aria-expanded={drawer === "panels"}
              onClick={() => toggleDrawer("panels")}
              data-testid="disclosure-panels-btn"
            >
              <Layers size={13} aria-hidden />
              数据面板
              {drawer === "panels" ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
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

        {drawer === "inbox" && <PerceptibleInboxCard />}

        {drawer === "panels" && <DynamicPanelsSection />}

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
