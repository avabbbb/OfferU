"use client";

import "@/styles/today.css";

import { useEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import Link from "next/link";
import useSWR from "swr";
import { ArrowRight, ArrowUp, Briefcase, FileText, CalendarCheck, X, Zap } from "lucide-react";

import { PageError, PageLoading } from "@/components/layout/PageState";
import { RecentChanges } from "@/components/core/RecentChanges";
import { Button, Pill } from "@/components/ui";
import { AgentDoneList, isInternalSystemChange } from "@/components/today/AgentDoneList";
import { BackgroundTasks, DreamingBlock } from "@/components/today/AgentBackground";
import { AgentHead } from "@/components/today/AgentPresence";
import { DecisionCard } from "@/components/today/DecisionCard";
import { InstantTriageCard, hasUsableLlmConfig } from "@/components/today/InstantTriageCard";
import { classifyColdStartInput } from "@/components/today/coldStartInput";
import { TodayTasks } from "@/components/today/TodayTasks";
import { WeekAgenda, WeekProgress } from "@/components/today/WeekBlocks";
import { CareerGoalCard } from "@/components/workbench/CareerGoalCard";
import { DynamicPanelsSection } from "@/components/workbench/DynamicPanelsSection";
import { PerceptibleInboxCard } from "@/components/workbench/PerceptibleInboxCard";
import { careerOsApi, type CareerGoalView, type InstantTriageView } from "@/lib/api";
import { composeToAgent } from "@/lib/agentCompose";
import { useAgentStatus } from "@/lib/agentStatus";
import { useConfig } from "@/lib/configApi";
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

const COMPOSER_MAX_HEIGHT_PX = 180;

function Composer({
  placeholder,
  autoFocus = false,
  initial = "",
  llmConfigured,
  busy = false,
  inputRef,
  onInstantTriage,
}: {
  placeholder: string;
  autoFocus?: boolean;
  initial?: string;
  llmConfigured: boolean;
  busy?: boolean;
  inputRef?: MutableRefObject<HTMLTextAreaElement | null>;
  onInstantTriage: (text: string) => Promise<boolean>;
}) {
  const status = useAgentStatus();
  const [text, setText] = useState(initial);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const bindTextarea = (el: HTMLTextAreaElement | null) => {
    textareaRef.current = el;
    if (inputRef) inputRef.current = el;
  };

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`;
  }, [text]);

  const send = async (value = text) => {
    const clean = value.trim();
    if (!clean || busy) return;
    if (llmConfigured) {
      setText("");
      composeToAgent({ message: clean });
      return;
    }
    const ok = await onInstantTriage(clean);
    if (ok) setText("");
  };

  const runInstant = async () => {
    const clean = text.trim();
    if (!clean || busy) return;
    const ok = await onInstantTriage(clean);
    if (ok) setText("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    void send();
  };

  return (
    <div className="ou-composer-wrap">
      <form
        className="ou-composer"
        data-testid="home-agent-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <span className="ou-composer-avatar"><AgentHead state={status.state} size={28} /></span>
        <textarea
          ref={bindTextarea}
          className="ou-composer-input"
          rows={1}
          value={text}
          autoFocus={autoFocus}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label="告诉 Agent 要做什么"
        />
        <button
          type="submit"
          className="ou-composer-send"
          disabled={!text.trim() || busy}
          aria-label={llmConfigured ? "发送给 Agent" : "0-Token 秒测初筛"}
          data-testid="home-agent-send"
        >
          <ArrowUp size={18} strokeWidth={2} aria-hidden />
        </button>
      </form>
      <div className="ou-composer-meta">
        <span className="ou-composer-hint">
          {busy
            ? "正在 0-Token 秒测…"
            : llmConfigured
              ? "Enter 发给 Agent · Shift+Enter 换行"
              : "免配置 · Enter 直接 0-Token 秒测 · Shift+Enter 换行"}
        </span>
        {llmConfigured && (
          <button
            type="button"
            className="ou-today-link"
            disabled={!text.trim() || busy}
            onClick={() => void runInstant()}
            data-testid="home-instant-triage"
          >
            <Zap size={13} aria-hidden />
            0-Token 秒测
          </button>
        )}
      </div>
    </div>
  );
}

/** 新用户：一句话 + 一个输入框 + 两个建议；下面三张活页卡说清楚接下来 Agent 会替你做什么，最后可以先看样板间。 */
const EMPTY_STEPS = [
  { icon: Briefcase, tape: "第一步", title: "存一个岗位", body: "贴链接或描述，Agent 先看合不合适、差在哪里。", href: "/jobs", cta: "去存岗位" },
  { icon: FileText, tape: "第二步", title: "放一份简历", body: "导入旧简历，按每个岗位改出一份专属版本。", href: "/resume", cta: "导入简历" },
  { icon: CalendarCheck, tape: "第三步", title: "排好这一周", body: "笔试、面试、截止日自动进日程，到点提醒你。", href: "/interview", cta: "看看面试" },
] as const;

type GuidanceState =
  | { kind: "url"; rawText: string }
  | { kind: "intent"; rawText: string }
  | null;

function TodayEmpty({
  onSeeded,
  onTriageSaveStart,
  onTriageSaveEnd,
  onTriageSaved,
  onEnterToday,
  showEnterToday,
}: {
  onSeeded: () => Promise<unknown>;
  onTriageSaveStart: () => number;
  onTriageSaveEnd: (session: number) => void;
  onTriageSaved: (session: number) => void;
  onEnterToday: () => void;
  showEnterToday: boolean;
}) {
  const { data: config } = useConfig();
  const llmConfigured = hasUsableLlmConfig(config);
  const [seeding, setSeeding] = useState(false);
  const [triaging, setTriaging] = useState(false);
  const [triageError, setTriageError] = useState("");
  const [guidanceState, setGuidanceState] = useState<GuidanceState>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const triageSeqRef = useRef(0);
  const [triageState, setTriageState] = useState<{ id: number; result: InstantTriageView; rawText: string } | null>(null);

  const start = (message: string) => {
    composeToAgent({ message });
  };

  const dismissGuidanceAndFocus = () => {
    setGuidanceState(null);
    composerInputRef.current?.focus();
  };

  const runInstantTriage = async (rawText: string): Promise<boolean> => {
    const kind = classifyColdStartInput(rawText);
    if (kind === "url" || kind === "intent") {
      setTriageError("");
      setTriageState(null);
      setGuidanceState({ kind, rawText });
      return true;
    }

    setTriaging(true);
    setTriageError("");
    setGuidanceState(null);
    try {
      const result = await careerOsApi.instantTriage({ text: rawText });
      triageSeqRef.current += 1;
      setTriageState({ id: triageSeqRef.current, result, rawText });
      return true;
    } catch (cause) {
      setTriageError(cause instanceof Error ? cause.message : "初筛暂时没跑通，请稍后再试。");
      return false;
    } finally {
      setTriaging(false);
    }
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
      <p className="ou-today-sub">
        {llmConfigured
          ? "把心仪岗位的完整 JD 贴进来，可直接交给 Agent 或 0-Token 秒测。"
          : "不用先配 API Key——粘贴多行完整岗位 JD，立刻拿到 0-Token 匹配与风险预览。"}
      </p>
      <Composer
        placeholder="贴一段多行完整岗位 JD 秒测匹配度（贴招聘链接可看录入指引）"
        autoFocus
        llmConfigured={llmConfigured}
        busy={triaging}
        inputRef={composerInputRef}
        onInstantTriage={runInstantTriage}
      />
      {triageError && (
        <p className="ou-triage-error" role="alert">
          {triageError}{" "}
          <Link className="ou-today-link" href="/settings?section=models">去配置 AI 模型</Link>
        </p>
      )}
      {guidanceState?.kind === "url" ? (
        <section
          className="ou-triage-card ou-guidance-card"
          data-testid="coldstart-url-guidance"
          aria-label="招聘链接录入指引"
        >
          <div className="ou-triage-head">
            <div className="ou-triage-title-block">
              <div className="ou-triage-pills">
                <Pill tone="blue">链接暂无法直抓</Pill>
                <Pill tone="gray">浏览器 CORS 限制</Pill>
              </div>
              <h2 className="ou-triage-title">浏览器不能直接抓取招聘网页正文</h2>
            </div>
            <button
              type="button"
              className="ou-icon-button ou-triage-close"
              onClick={() => setGuidanceState(null)}
              aria-label="收起录入指引"
            >
              <X size={15} aria-hidden />
            </button>
          </div>
          <p className="ou-triage-summary">
            受浏览器跨域（CORS）限制，OfferU 无法直接拉取第三方链接内容。请改贴完整岗位 JD，或去岗位页手动录入；也可以用 OfferU 浏览器插件在招聘网页一键存岗。
          </p>
          <p className="ou-guidance-raw">{guidanceState.rawText}</p>
          <div className="ou-triage-actions">
            <Link className="ou-button ou-button-primary ou-button-sm no-underline" href="/jobs">
              去岗位页手动录入/粘贴 JD <ArrowRight size={14} aria-hidden />
            </Link>
            <Button variant="secondary" size="sm" onClick={dismissGuidanceAndFocus}>
              改贴一段岗位 JD
            </Button>
          </div>
        </section>
      ) : guidanceState?.kind === "intent" ? (
        <section
          className="ou-triage-card ou-guidance-card"
          data-testid="coldstart-intent-guidance"
          aria-label="对话引导"
        >
          <div className="ou-triage-head">
            <div className="ou-triage-title-block">
              <div className="ou-triage-pills">
                <Pill tone="gray">需要配置模型</Pill>
                <Pill tone="blue">支持 0-Token 秒测 JD</Pill>
              </div>
              <h2 className="ou-triage-title">这类求职问题需要接入 AI 模型才能聊</h2>
            </div>
            <button
              type="button"
              className="ou-icon-button ou-triage-close"
              onClick={() => setGuidanceState(null)}
              aria-label="收起提示"
            >
              <X size={15} aria-hidden />
            </button>
          </div>
          <p className="ou-triage-summary">
            目前还没有可用的 AI 模型，暂时没法直接回答「{guidanceState.rawText}」。你可以先去配置模型和 Agent 对话，或直接改贴一段完整岗位 JD 免费秒测匹配度。
          </p>
          <div className="ou-triage-actions">
            <Link
              className="ou-button ou-button-primary ou-button-sm no-underline"
              href="/settings?section=models"
            >
              去配置 AI 模型与 Agent 对话 <ArrowRight size={14} aria-hidden />
            </Link>
            <Button variant="secondary" size="sm" onClick={dismissGuidanceAndFocus}>
              改贴一段岗位 JD 秒测匹配度
            </Button>
          </div>
        </section>
      ) : null}
      {triageState ? (
        <InstantTriageCard
          key={triageState.id}
          result={triageState.result}
          rawText={triageState.rawText}
          llmConfigured={llmConfigured}
          showEnterToday={showEnterToday}
          onSaveStart={onTriageSaveStart}
          onSaveEnd={(session) => {
            if (typeof session === "number") onTriageSaveEnd(session);
          }}
          onSaved={(_id, session) => {
            if (typeof session === "number") onTriageSaved(session);
          }}
          onEnterToday={onEnterToday}
          onDeepAnalyze={
            llmConfigured
              ? () => composeToAgent({ message: `请深度分析这个岗位并告诉我简历应该怎么改：\n\n${triageState.rawText}` })
              : undefined
          }
          onClose={() => {
            setTriageState(null);
            if (showEnterToday) onEnterToday();
          }}
        />
      ) : showEnterToday ? (
        <p className="ou-empty-sample">
          <button type="button" className="ou-today-link" onClick={onEnterToday}>进入工作台 →</button>
        </p>
      ) : null}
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
      {view === "changes" && <div className="ou-sheet ou-today-sheet"><RecentChanges items={overview.recent_changes.filter((c) => !isInternalSystemChange(c))} /></div>}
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
  const emptySessionRef = useRef(0);
  const [savingCount, setSavingCount] = useState(0);
  const [hasSavedTriageJob, setHasSavedTriageJob] = useState(false);
  const holdEmpty = hasSavedTriageJob || savingCount > 0;

  if (error && !data) return <PageError title="今天的安排没能读出来" error={error} onRetry={() => void mutate()} />;
  if (!data) return <PageLoading label="正在整理今天…" />;

  const name = profile?.items?.[0]?.name?.trim() || "";
  const jobCount = Object.values(data.jobs || {}).reduce((sum, n) => sum + Number(n || 0), 0);
  if (holdEmpty || (data.stage === "not_started" && jobCount === 0 && !name)) {
    return (
      <div className="ou-page ou-today-page">
        <TodayEmpty
          onSeeded={async () => {
            emptySessionRef.current += 1;
            setSavingCount(0);
            setHasSavedTriageJob(false);
            await mutate();
          }}
          onTriageSaveStart={() => {
            const session = emptySessionRef.current;
            setSavingCount((count) => count + 1);
            return session;
          }}
          onTriageSaveEnd={(session) => {
            if (session !== emptySessionRef.current) return;
            setSavingCount((count) => Math.max(0, count - 1));
          }}
          onTriageSaved={(session) => {
            if (session !== emptySessionRef.current) return;
            setHasSavedTriageJob(true);
          }}
          onEnterToday={() => {
            emptySessionRef.current += 1;
            setSavingCount(0);
            setHasSavedTriageJob(false);
          }}
          showEnterToday={hasSavedTriageJob}
        />
      </div>
    );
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
