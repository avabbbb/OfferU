"use client";

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, LayoutGroup, motion } from "framer-motion";
import { ChevronRight, Search, X } from "lucide-react";

import { Pill } from "@/components/ui";
import { useRouter, useSearchParams } from "next/navigation";
import { JOB_STATUS, type Job, write } from "@/lib/core";
import { searchHit, sortJobs, type Sort } from "@/lib/jobView";
import { SHOWCASE } from "@/lib/showcase";
import type { TriagedJobItemView } from "@/lib/api";

import { JobDetail } from "./JobDetail";
import { ENDED, STAGE_FILTERS, STAGE_TONE, type StageFilter } from "./stage";
import { BUCKET_LABEL, isTriageRescuable, JobBadges, type TriageBucketKey } from "./TriageBucketBar";
import { JobsBulkBar } from "./JobsBulkBar";
import "@/styles/jobs.css";

// 岗位列表（Apple Mail / 系统设置式）：搜索 + 阶段 chip + 排序分段，下面一张白卡里是岗位行（公司首字、岗位、阶段、匹配分）。
// 中间只放一个板块：先是列表，点行在原地推入详情（?job=ID，push 一条历史，左上「← 岗位」/ 返回键回到列表）。宽窄屏一样。
// /jobs/:id 的深链仍是整页详情。筛选和排序记在本机浏览器。分桶筛选由页面的 TriageBucketBar 传入独立 bucketIds，不预切片 jobs。

type SortKey = "score" | "recent" | "stage";
const SORTS: Array<{ value: SortKey; label: string; sort: Sort[] }> = [
  { value: "score", label: "匹配度", sort: [{ field: "score", desc: true }, { field: "created_at", desc: true }] },
  { value: "recent", label: "最近", sort: [{ field: "created_at", desc: true }] },
  { value: "stage", label: "阶段", sort: [{ field: "status", desc: false }, { field: "score", desc: true }] },
];
const PREFS_KEY = "offeru.jobs.list.v1";
const SELECT_SPRING = { type: "spring", stiffness: 520, damping: 42, mass: 0.9 } as const;
const pushVariants = {
  enter: (direction: number) => ({ x: direction > 0 ? "18%" : "-10%", opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: (direction: number) => ({ x: direction > 0 ? "-10%" : "18%", opacity: 0 }),
};
const pushTransition = { x: { type: "spring", stiffness: 380, damping: 38, mass: 0.9 }, opacity: { duration: 0.2 } } as const;

function loadPrefs(): { stage: StageFilter; sort: SortKey } {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null") as { stage?: string; sort?: string } | null;
    return {
      stage: STAGE_FILTERS.some((f) => f.value === raw?.stage) ? (raw!.stage as StageFilter) : "all",
      sort: SORTS.some((s) => s.value === raw?.sort) ? (raw!.sort as SortKey) : "score",
    };
  } catch {
    return { stage: "all", sort: "score" };
  }
}

/** 一条轨道上的滑动白胶囊（分段）。 */
export function ModeTrack<T extends string>({ label, value, options, onChange, testId }: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
  testId?: string;
}) {
  return (
    <LayoutGroup id={"jb-" + label}>
      <div className="jb-mode-track" role="radiogroup" aria-label={label} data-testid={testId}>
        {options.map((o) => {
          const active = o.value === value;
          return (
            <button key={o.value} type="button" role="radio" aria-checked={active} className="jb-mode-item" onClick={() => onChange(o.value)}>
              {active && <motion.span layoutId="pill" className="jb-pill-bg" transition={SELECT_SPRING} aria-hidden="true" />}
              <span>{o.label}</span>
            </button>
          );
        })}
      </div>
    </LayoutGroup>
  );
}

function JobRow({ job, onOpen, selected, onToggleSelect, triage, onRescue, onOpenOriginal }: {
  job: Job;
  onOpen: () => void;
  selected: boolean;
  onToggleSelect: () => void;
  triage?: TriagedJobItemView;
  onRescue: () => void;
  onOpenOriginal: (id: number) => void;
}) {
  const company = job.company || "未填公司";
  const low = triage?.bucket === "low_priority";
  const rescuable = isTriageRescuable(triage);
  const duplicateId = low ? triage?.duplicate_of_job_id ?? null : null;
  const expiredByDate = low && triage?.expiry_kind === "date";
  return (
    <div className="jb-row-wrap" data-selected={selected || undefined}>
      {!SHOWCASE && (
        <label className="jb-row-check-hit">
          <input type="checkbox" className="jb-row-check" aria-label={"选中 " + company + " " + (job.title ?? "")}
            checked={selected} onChange={onToggleSelect} />
        </label>
      )}
      <button type="button" className="jb-row" onClick={onOpen} data-testid="jobs-list-row"
        data-dim={ENDED.includes(job.status) ? "" : undefined}>
        <span className="jb-mono" aria-hidden="true">{Array.from(company)[0]}</span>
        <span className="jb-row-text">
          <span className="jb-row-title" title={job.title}>{job.title || "未填岗位"}</span>
          <span className="jb-row-sub">{company}{job.city ? " · " + job.city : ""}<span data-stage> · {JOB_STATUS[job.status]}</span></span>
          <JobBadges job={job} triage={triage} compact />
        </span>
        <span className="jb-row-end">
          <Pill tone={STAGE_TONE[job.status]}>{JOB_STATUS[job.status]}</Pill>
          {job.score != null
            ? <span className="jb-score" aria-label={`匹配 ${job.score} 分`}>{job.score}<small>分</small></span>
            : <span className="jb-score" data-empty="" aria-label="还没评估">—</span>}
          <ChevronRight size={16} className="jb-row-chevron" aria-hidden="true" />
        </span>
      </button>
      {rescuable && <button type="button" className="jb-row-action jb-text" data-size="sm" data-testid="job-row-rescue" onClick={onRescue}>移回待评估</button>}
      {duplicateId != null && <button type="button" className="jb-row-action jb-text" data-size="sm" data-testid="job-row-duplicate" onClick={() => onOpenOriginal(duplicateId)}>查看原岗位</button>}
      {expiredByDate && <span className="jb-row-action-hint">更新截止日</span>}
    </div>
  );
}

export function JobsList({ jobs, loaded, search, setSearch, header, bucketIds = null, activeBucket = null, onClearBucket, onStageChange, triageByJobId, triageReady = true, onRefresh, truncated = false }: {
  /** 页头（标题、视图分段、添加岗位）：窄屏推入详情时让位给返回栏；双栏时右侧详情有墨黑的下一步，「添加岗位」退成白胶囊。 */
  header: (opts: { inkAdd: boolean }) => ReactNode;
  jobs: Job[];
  loaded: boolean;
  search: string;
  setSearch: (q: string) => void;
  /** 当前分桶的 job_id 集合；null = 未选分桶。独立传入，不预切片 jobs。 */
  bucketIds?: Set<number> | null;
  activeBucket?: TriageBucketKey | null;
  onClearBucket?: () => void;
  onStageChange?: (stage: StageFilter) => void;
  triageByJobId?: Map<number, TriagedJobItemView>;
  triageReady?: boolean;
  onRefresh?: () => void | Promise<void>;
  truncated?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const params = useSearchParams();
  const [prefs, setPrefs] = useState(loadPrefs);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [rowError, setRowError] = useState("");
  useEffect(() => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* 隐私模式存不进去就算了 */ } }, [prefs]);
  // 点分桶时自动把阶段切到「想投」；手动切到别的阶段由父级清空 activeBucket。
  useEffect(() => {
    if (activeBucket) setPrefs((p) => (p.stage === "saved" ? p : { ...p, stage: "saved" }));
  }, [activeBucket]);

  const searched = useMemo(() => jobs.filter((j) => searchHit(j, search)), [jobs, search]);
  const counts = useMemo(() => Object.fromEntries(STAGE_FILTERS.map((f) => [f.value, f.statuses ? searched.filter((j) => f.statuses!.includes(j.status)).length : searched.length])), [searched]);
  const stage = STAGE_FILTERS.find((f) => f.value === (activeBucket ? "saved" : prefs.stage)) ?? STAGE_FILTERS[0];
  const stageJobs = useMemo(() => (stage.statuses ? searched.filter((j) => stage.statuses!.includes(j.status)) : searched), [searched, stage]);
  const shown = useMemo(() => sortJobs(
    bucketIds ? stageJobs.filter((job) => bucketIds.has(job.id)) : stageJobs,
    SORTS.find((s) => s.value === prefs.sort)!.sort,
  ), [stageJobs, bucketIds, prefs.sort]);

  const bucketRowsLoaded = useMemo(() => (
    bucketIds
      ? jobs.filter((job) => bucketIds.has(job.id) && (!stage.statuses || stage.statuses.includes(job.status)))
      : []
  ), [jobs, bucketIds, stage]);
  const bucketHiddenBySearch = Boolean(activeBucket && !shown.length && search.trim() && bucketRowsLoaded.length > 0);
  // 批量操作只能作用于当前筛选后可见的岗位，避免改到被阶段 / 分桶 / 搜索隐藏的记录。
  const jobIds = useMemo(() => new Set(shown.map((job) => job.id)), [shown]);
  const chosenIds = useMemo(() => [...selected].filter((id) => jobIds.has(id)), [selected, jobIds]);
  useEffect(() => {
    setSelected((current) => {
      let changed = false;
      const next = new Set<number>();
      for (const id of current) {
        if (jobIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [jobIds]);
  const allOn = shown.length > 0 && shown.every((job) => selected.has(job.id));
  const toggleSelect = (id: number) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleAll = () => setSelected((current) => {
    if (allOn) {
      const next = new Set(current);
      for (const job of shown) next.delete(job.id);
      return next;
    }
    return new Set([...current, ...shown.map((job) => job.id)]);
  });

  const requested = Number(params.get("job")) || null;
  const active = requested;
  const pushed = useRef(false);
  const keep = (id: number | null) => {
    const next = new URLSearchParams(params);
    if (id == null) next.delete("job"); else next.set("job", String(id));
    const q = next.toString();
    return "/jobs" + (q ? "?" + q : "");
  };
  const open = (id: number) => {
    pushed.current = true; router.push(keep(id));
  };
  const close = () => {
    if (pushed.current) { pushed.current = false; router.back(); } else router.replace(keep(null));
  };
  useEffect(() => {
    rootRef.current?.closest("main")?.scrollTo({ top: 0 });
  }, [active]);

  const clear = () => { setSearch(""); setPrefs((p) => ({ ...p, stage: "all" })); onClearBucket?.(); onStageChange?.("all"); };
  const rescue = async (job: Job) => {
    setRowError("");
    try {
      await write("save", { type: "job", id: job.id, data: { triage_override: "rescue" } });
      await onRefresh?.();
    } catch (cause) {
      setRowError(cause instanceof Error ? cause.message : "移回待评估失败");
    }
  };

  const tools = (
    <div className="jb-tools">
      <label className="jb-search">
        <Search size={16} aria-hidden="true" />
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索公司、岗位、城市、标签" aria-label="搜索岗位"
          onKeyDown={(e) => { if (e.key === "Escape") setSearch(""); }} />
        {search && <button type="button" className="jb-icon" style={{ width: "2rem", height: "2rem" }} aria-label="清除搜索" onClick={() => setSearch("")}><X size={15} aria-hidden="true" /></button>}
      </label>
      <div className="jb-tools-row">
        <LayoutGroup id="jb-stage">
          <div className="jb-chips" role="group" aria-label="按阶段筛选" data-testid="jobs-stage-filter">
            {STAGE_FILTERS.map((f) => {
              const on = f.value === (activeBucket ? "saved" : prefs.stage);
              return (
                <button key={f.value} type="button" className="jb-chip" aria-pressed={on} title="分桶仅针对“想投”岗位" onClick={() => {
                  setPrefs((p) => ({ ...p, stage: f.value }));
                  if (f.value !== "saved") onClearBucket?.();
                  onStageChange?.(f.value);
                }}>
                  {on && <motion.span layoutId="pill" className="jb-pill-bg" transition={SELECT_SPRING} aria-hidden="true" />}
                  <span>{f.label}</span>
                  <span className="jb-chip-count">{counts[f.value]}</span>
                </button>
              );
            })}
          </div>
        </LayoutGroup>
        <div className="jb-sort">
          <span>排序</span>
          <ModeTrack label="排序" value={prefs.sort} options={SORTS} onChange={(sort) => setPrefs((p) => ({ ...p, sort }))} testId="jobs-sort" />
        </div>
        {!SHOWCASE && (
          <label className="jb-select-all">
            <input type="checkbox" aria-label="全选当前列表" checked={allOn}
              ref={(el) => { if (el) el.indeterminate = chosenIds.length > 0 && !allOn; }} onChange={toggleAll} />全选
          </label>
        )}
      </div>
      {rowError && <p role="alert" className="jb-error">{rowError}</p>}
    </div>
  );

  const empty = !loaded ? (
    <div className="jb-card" aria-hidden="true">
      {Array.from({ length: 4 }, (_, i) => <div key={i} className="jb-row"><span className="jb-mono" /><span className="ou-skeleton h-4" style={{ width: `${80 - i * 12}%` }} /><span /></div>)}
    </div>
  ) : !jobs.length ? (
    <div className="jb-card"><div className="jb-empty" data-testid="jobs-empty">
      <p className="jb-empty-title">还没有岗位</p>
      <p className="jb-empty-body">点右上角「添加岗位」，贴一个链接或整段 JD，OfferU 会拆好字段并评估匹配度。</p>
    </div></div>
  ) : activeBucket && !shown.length && !bucketHiddenBySearch ? (
    truncated && bucketIds && bucketIds.size > 0 && bucketRowsLoaded.length === 0 ? (
      <div className="jb-card"><div className="jb-empty" data-testid="jobs-bucket-empty">
        <p className="jb-empty-title">当前分桶岗位未出现在已加载列表</p>
        <p className="jb-empty-body">「{BUCKET_LABEL[activeBucket]}」按全部岗位统计，但列表只加载了前 500 个岗位；可刷新、清除搜索或减少岗位后再查看。</p>
        <button type="button" className="jb-text" onClick={clear}>清除筛选</button>
      </div></div>
    ) : (
      <div className="jb-card"><div className="jb-empty" data-testid="jobs-bucket-empty">
        <p className="jb-empty-title">当前分桶暂无岗位</p>
        <p className="jb-empty-body">「{BUCKET_LABEL[activeBucket]}」里暂时没有岗位。可以切回其它分桶，或清除筛选查看全部想投岗位。</p>
        <button type="button" className="jb-text" onClick={clear}>清除筛选</button>
      </div></div>
    )
  ) : !shown.length ? (
    <div className="jb-card"><div className="jb-empty" data-testid="jobs-filter-empty">
      <p className="jb-empty-title">没有符合条件的岗位</p>
      <p className="jb-empty-body">{search ? `「${search}」` : ""}{search && prefs.stage !== "all" ? "，" : ""}{prefs.stage !== "all" ? `阶段「${stage.label}」` : ""}里没有岗位。</p>
      <button type="button" className="jb-text" onClick={clear}>清除筛选</button>
    </div></div>
  ) : null;

  const list = empty ?? (
    <div className="jb-card">
      <LayoutGroup id="jobs-rows">
        <ul aria-label="岗位列表">
          <AnimatePresence initial={false}>
            {shown.map((job) => (
              <motion.li key={job.id} layout={shown.length <= 60 ? "position" : false} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
                <JobRow job={job} onOpen={() => open(job.id)} onToggleSelect={() => toggleSelect(job.id)}
                  selected={selected.has(job.id)} triage={triageByJobId?.get(job.id)}
                  onRescue={() => void rescue(job)} onOpenOriginal={(id) => open(id)} />
              </motion.li>
            ))}
          </AnimatePresence>
        </ul>
      </LayoutGroup>
      <p className="jb-count">{shown.length === jobs.length ? `共 ${jobs.length} 个岗位` : `${shown.length} / ${jobs.length} 个岗位`}</p>
    </div>
  );

  return (
    <div ref={rootRef} className="jb">
      <div className="jb-stage">
          <AnimatePresence mode="popLayout" initial={false} custom={active ? 1 : -1}>
            {active != null ? (
              <motion.div key={`detail-${active}`} custom={1} variants={pushVariants} initial="enter" animate="center" exit="exit" transition={pushTransition}>
                <JobDetail id={active} mode="push" onBack={close} />
              </motion.div>
            ) : (
              <motion.div key="index" custom={-1} variants={pushVariants} initial="enter" animate="center" exit="exit" transition={pushTransition} className="flex flex-col gap-4">
                {header({ inkAdd: true })}
                {tools}
                {list}
              </motion.div>
            )}
          </AnimatePresence>
      </div>
      {active == null && (
        <JobsBulkBar jobs={shown} selectedIds={chosenIds} triageByJobId={triageByJobId} triageReady={triageReady}
          onClear={() => setSelected(new Set())} onDone={onRefresh} />
      )}
    </div>
  );
}
