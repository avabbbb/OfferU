"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "@/styles/jobs.css";

import { JobsCalendar } from "@/components/jobs/JobsCalendar";
import { JobsGantt } from "@/components/jobs/JobsGantt";
import { JobsTable } from "@/components/jobs/JobsTable";
import { RecordDrawer } from "@/components/jobs/RecordDrawer";
import { JobsList, ModeTrack } from "@/components/jobs/JobsList";
import { ViewBar } from "@/components/jobs/ViewBar";
import { DisclosurePanel } from "@/components/settings/SettingsLayout";
import { JobBoard, createJob } from "@/components/today/JobBoard";
import { Plus, Radar } from "lucide-react";
import { liveJobEvents, sourceLabel } from "@offeru/core";
import { type Event, type Job, refreshAll, useTool, write } from "@/lib/core";
import { AddJob } from "@/components/jobs/AddJob";
import { AcquisitionLaunchDrawer } from "@/components/jobs/AcquisitionLaunchDrawer";
import { careerOsApi, type JobAcquisitionTaskView } from "@/lib/api";
import { Pill } from "@/components/ui";
import { evaluateJobs } from "@/lib/evaluate";
import { boardColumns, boardGroupField, groupPatch, hiddenCardFields } from "@/lib/jobBoard";
import { JOBS_MODES, type JobsMode, applyView, resolveJobsMode, defaultState, defaultView, loadViews, saveViews, type ViewConfig, type ViewKind, type ViewState } from "@/lib/jobView";

type Mode = JobsMode;
const MODE_KEY = "offeru.jobs.mode.v1";
const MODES = JOBS_MODES;

type AcquisitionTaskCounters = JobAcquisitionTaskView & {
  skipped_missing_jd?: number;
  skipped_closed?: number;
  result?: { skipped_missing_jd?: number; skipped_closed?: number } | null;
};

function acquisitionSourceNames(task: JobAcquisitionTaskView): string {
  const ids = Array.isArray(task.source_ids) ? task.source_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : [];
  if (!ids.length) return "多来源";
  return ids.map((id) => sourceLabel(id)).join("、");
}

function acquisitionTaskWarnings(task: JobAcquisitionTaskView): string[] {
  const warnings = Array.isArray(task.warnings)
    ? task.warnings.filter((warning): warning is string => typeof warning === "string" && warning.trim().length > 0)
    : [];
  const counters = task as AcquisitionTaskCounters;
  const skippedMissingJd = counters.skipped_missing_jd ?? counters.result?.skipped_missing_jd;
  if (
    typeof skippedMissingJd === "number"
    && skippedMissingJd > 0
    && !warnings.some((warning) => /skipped_missing_jd|缺少完整\s*JD|缺少 JD/i.test(warning))
  ) {
    warnings.push(`skipped_missing_jd：已跳过 ${skippedMissingJd} 条缺少完整 JD 的岗位`);
  }
  const skippedClosed = counters.skipped_closed ?? counters.result?.skipped_closed;
  if (
    typeof skippedClosed === "number"
    && skippedClosed > 0
    && !warnings.some((warning) => /skipped_closed|已关闭岗位/i.test(warning))
  ) {
    warnings.push(`已跳过 ${skippedClosed} 条已关闭岗位`);
  }
  return warnings;
}

// 岗位：默认是「列表」（搜索 + 阶段 chip + 排序，宽屏列表 + 详情双栏，窄屏推入详情）；
// 表格 / 看板 / 甘特 / 日历是多维表视图，各自记住筛选、分组、排序、字段（存在本机浏览器），收在同一条视图分段里。
export default function JobsPage() {
  const { data } = useTool<{ total: number; items: Job[] }>("list", { type: "job", limit: 500 }, 5000);
  const jobs = useMemo(() => data?.items ?? [], [data]);
  // 甘特 / 日历的节点：所有带日期的事项，含已完成（画淡）；岗位已结束或已删的不画，和今天页、插件提醒同一个谓词（liveJobEvents）。
  const { data: eventData } = useTool<{ items: Event[] }>("list", { type: "event", limit: 500 }, 5000);
  const events = useMemo(
    () => liveJobEvents(eventData?.items ?? [], jobs, Boolean(data) && (data?.total ?? 0) <= jobs.length),
    [eventData, jobs, data],
  );
  const [state, setState] = useState<ViewState>(defaultState);
  const [mode, setMode] = useState<Mode>("list");
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [ranking, setRanking] = useState(false);
  const [rankProgress, setRankProgress] = useState("");
  const [error, setError] = useState("");
  const [acquisitionTasks, setAcquisitionTasks] = useState<JobAcquisitionTaskView[]>([]);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [launchNotice, setLaunchNotice] = useState("");
  const activeAcquisitionRef = useRef<Set<string>>(new Set());

  const pollAcquisitionTasks = useCallback(async () => {
    try {
      const result = await careerOsApi.backgroundTasks({ kind: "job_acquisition", limit: 20 });
      const tasks = Array.isArray(result?.tasks) ? result.tasks : [];
      const active = tasks.filter((task) => task.status === "queued" || task.status === "running");
      setAcquisitionTasks(active);
      const next = new Set(active.map((task) => task.task_id));
      const had = activeAcquisitionRef.current.size > 0;
      activeAcquisitionRef.current = next;
      if (had && next.size === 0) void refreshAll();
    } catch {
      // Jobs remain usable if the companion is offline.
    }
  }, []);

  useEffect(() => {
    void pollAcquisitionTasks();
    const timer = window.setInterval(() => { void pollAcquisitionTasks(); }, 3000);
    return () => window.clearInterval(timer);
  }, [pollAcquisitionTasks]);

  useEffect(() => {
    const saved = loadViews();
    // #/jobs?view=calendar（以及旧的 #/calendar）直接打开对应视图；否则回到上次停的视图；没记过、记的是列表、
    // 或记的是已下线的画廊（gallery），都是列表。判断在 resolveJobsMode 里（lib/jobView.ts，有单测）。
    const want = new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("view");
    let savedMode: string | null = null;
    try { savedMode = localStorage.getItem(MODE_KEY); } catch { /* 忽略 */ }
    const initial = resolveJobsMode(want, savedMode);
    setState(initial === "list" ? saved : { ...saved, active: initial });
    setMode(initial);
    setLoaded(true);
  }, []);
  useEffect(() => { if (loaded) saveViews(state); }, [state, loaded]);
  useEffect(() => { if (loaded) { try { localStorage.setItem(MODE_KEY, mode); } catch { /* 忽略 */ } } }, [mode, loaded]);

  const view = state.views[state.active];
  const patch = useCallback((p: Partial<ViewConfig>) => {
    setState((s) => ({ ...s, views: { ...s.views, [s.active]: { ...s.views[s.active], ...p } } }));
  }, []);
  const setActive = (active: ViewKind) => setState((s) => ({ ...s, active }));
  const switchMode = (next: Mode) => {
    setMode(next);
    setOpenId(null);
    if (next !== "list") setActive(next);
  };
  const reset = () => setState((s) => ({ ...s, views: { ...s.views, [s.active]: defaultView(s.active) } }));

  const shown = useMemo(() => applyView(jobs, view, search), [jobs, view, search]);
  const tagOptions = useMemo(() => [...new Set(jobs.flatMap((j) => j.tags ?? []))].sort((a, b) => a.localeCompare(b, "zh")), [jobs]);
  const unscored = jobs.filter((job) => job.score == null && job.status !== "rejected" && job.status !== "closed").length;
  // 看板里 ↑↓ 按列从左到右、列内从上到下走（跳过折叠的列）；其他视图按当前表格顺序。
  const board = state.active === "board";
  const ordered = useMemo(() => (board
    ? boardColumns(shown, boardGroupField(view)).filter((c) => !view.collapsed.includes(c.key)).flatMap((c) => c.jobs)
    : shown), [board, shown, view]);
  const index = openId == null ? -1 : ordered.findIndex((j) => j.id === openId);
  const open = openId == null ? undefined : index >= 0 ? ordered[index] : jobs.find((j) => j.id === openId);
  const drawerHidden = board ? hiddenCardFields(view) : state.active === "table" ? view.hidden : [];
  // 看板「⊕ 添加记录」：在第一列（按状态分组就是「想投」）新建一条空记录，直接在右侧面板里填。
  const addRecord = async () => {
    setError("");
    try {
      const field = boardGroupField(view);
      const first = boardColumns(shown, field)[0];
      const record = await createJob(first ? groupPatch(field, first.value) ?? {} : {});
      setOpenId(record.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "没能新建记录");
    }
  };
  const close = useCallback(() => setOpenId(null), []);

  // 给没评过的岗位逐个出评估报告（存在岗位下），分数写回岗位。
  const rank = async () => {
    setRanking(true); setError(""); setRankProgress("");
    try {
      await evaluateJobs(null, new AbortController().signal, (event) => {
        if (event.type === "start") setRankProgress(`0/${event.total}`);
        if (event.type === "job_start") setRankProgress(`${event.index}/${event.total}`);
        if (event.type === "done") void refreshAll();
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRanking(false); setRankProgress("");
    }
  };

  const active = jobs.filter((j) => j.status === "applied" || j.status === "test" || j.status === "interview").length;
  const header = ({ inkAdd }: { inkAdd: boolean }) => (
    <div className="flex flex-col gap-4">
      <header className="jb-head">
        <div className="min-w-0">
          <h1 className="jb-title">岗位</h1>
          <div className="jb-sub">
            <span>{data ? (jobs.length ? `${jobs.length} 个岗位 · ${active} 个进行中` : "还没有岗位") : "正在读取…"}</span>
            {unscored > 0 && (
              <button type="button" onClick={() => void rank()} disabled={ranking} className="jb-text" data-size="sm" data-testid="jobs-rank">
                {ranking ? (rankProgress ? `正在评估 ${rankProgress}…` : "正在评估…") : `评估 ${unscored} 个未评估的`}
              </button>
            )}
            {error && <span role="alert" className="jb-error">{error}</span>}
          </div>
        </div>
        <div className="jb-head-actions">
          {adding
            ? <button type="button" onClick={() => setAdding(false)} className="jb-text" data-testid="jobs-add-toggle">收起</button>
            : null}
          <button type="button" className="jb-secondary" data-testid="jobs-acquisition-launch" onClick={() => setLaunchOpen(true)}>
            <Radar size={16} aria-hidden="true" />批量采集
          </button>
          {adding
            ? null
            : <button type="button" onClick={() => setAdding(true)} className={inkAdd ? "jb-primary" : "jb-secondary"} data-testid="jobs-add-toggle"><Plus size={16} aria-hidden="true" />添加岗位</button>}
        </div>
      </header>
      <DisclosurePanel open={adding}><AddJob /></DisclosurePanel>
      {launchNotice && (
        <p
          role="status"
          data-testid="jobs-acquisition-launch-notice"
          className="rounded-[var(--ou-radius-card)] bg-[var(--ou-tone-green-bg)] px-3 py-2 text-[length:var(--ou-type-xs)] text-[var(--ou-tone-green-text)]"
        >
          {launchNotice}
        </p>
      )}
      {acquisitionTasks.length > 0 && (() => {
        const activeTask = acquisitionTasks[0];
        const warnings = [...new Set(acquisitionTasks.flatMap((task) => acquisitionTaskWarnings(task)))];
        return (
          <div
            role="status"
            data-testid="jobs-acquisition-banner"
            className="flex flex-col gap-1 rounded-[var(--ou-radius-card)] bg-[var(--ou-bg-control)] px-3 py-2 text-[length:var(--ou-type-xs)] text-[var(--ou-text-secondary)]"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Pill tone={activeTask.status === "queued" ? "yellow" : "blue"}>
                {activeTask.status === "queued" ? "排队中" : "采集中"}
              </Pill>
              <span>
                正在采集：{acquisitionSourceNames(activeTask)}：
                {activeTask.keywords?.length ? `关键词 ${activeTask.keywords.join("、")}` : "岗位"}
                {activeTask.location ? ` · ${activeTask.location}` : ""}
                {acquisitionTasks.length > 1 ? ` · 共 ${acquisitionTasks.length} 个任务，当前显示第 1 个` : ""}
              </span>
            </div>
            {warnings.length > 0 && (
              <ul className="flex flex-col gap-0.5 text-[var(--ou-tone-yellow-text)]">
                {warnings.slice(0, 4).map((warning) => (
                  <li key={warning}>· {warning}</li>
                ))}
              </ul>
            )}
          </div>
        );
      })()}
      <AcquisitionLaunchDrawer
        open={launchOpen}
        onOpenChange={setLaunchOpen}
        onLaunched={(message) => {
          setLaunchNotice(message);
          void pollAcquisitionTasks();
        }}
      />
      <div className="jb-bar">
        <div className="jb-modes"><ModeTrack label="视图" value={mode} options={MODES} onChange={switchMode} testId="jobs-mode" /></div>
      </div>
    </div>
  );

  if (mode === "list") {
    return (
      <div className="ou-page ou-page-wide">
        <JobsList header={header} jobs={jobs} loaded={Boolean(data)} search={search} setSearch={setSearch} />
      </div>
    );
  }

  return (
    <div className="ou-page ou-page-wide jb space-y-4">
      {header({ inkAdd: true })}

      <ViewBar state={state} jobs={jobs} search={search} adding={adding} setActive={setActive} setSearch={setSearch}
        patch={patch} reset={reset} onAdd={() => setAdding((a) => !a)} onAddRecord={() => void addRecord()} tabs={null} showAdd={false} />

      {state.active === "table" && (
        data && !jobs.length
          ? <p className="text-[length:var(--ou-type-body)] text-[var(--ou-text-secondary)]">还没有岗位。点右上角「添加岗位」贴一个链接或 JD。</p>
          : <JobsTable jobs={shown} view={view} patch={patch} openId={openId} onOpen={setOpenId} onAdd={() => setAdding(true)} />
      )}
      {state.active === "board" && data && <JobBoard embedded jobs={shown} view={view} patch={patch} openId={openId} onOpen={setOpenId} events={events} />}
      {state.active === "calendar" && <JobsCalendar events={events} />}
      {state.active === "gantt" && <JobsGantt jobs={shown} events={events} view={view} openId={openId} onOpen={setOpenId} />}

      {open && (
        <RecordDrawer job={open} index={index} total={ordered.length} tagOptions={tagOptions} hidden={drawerHidden} events={events} onClose={close}
          onPrev={() => { if (index > 0) setOpenId(ordered[index - 1].id); }}
          onNext={() => { if (index >= 0 && index < ordered.length - 1) setOpenId(ordered[index + 1].id); }} />
      )}
    </div>
  );
}
