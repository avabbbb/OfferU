"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import useSWR from "swr";
import type { ReactNode } from "react";

import { Button, LabelPicker, Switch, toneOf } from "@/components/ui";
import type { TriagedJobItemView } from "@/lib/api";
import { getBridgeState, subscribeBridge } from "@/lib/bridge";
import { configApi } from "@/lib/configApi";
import { JOB_STATUS, type Job, type JobStatus, refreshAll, write } from "@/lib/core";
import { evaluateJobs } from "@/lib/evaluate";
import { LOCAL_WEB } from "@/lib/local/mode";
import { SHOWCASE } from "@/lib/showcase";
import { TERMINAL_MOVES, moveJobStatus } from "@/lib/jobStatusMove";
import { saveJobTags, StatusPicker } from "./JobPickers";
import { triageRescueBlockReason } from "./TriageBucketBar";

type BusyKind = "eval" | "enrich" | "status" | "tag" | "rescue" | "stale" | "clear" | "delete" | null;
type Summary = { tone: "ok" | "warn" | "error"; text: string; failed?: string[] };

function todayLabel(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function errorText(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

function isEnded(job: Job): boolean {
  return job.status === "rejected" || job.status === "closed";
}

function shortJd(job: Job): boolean {
  return String(job.jd ?? "").trim().length < 80;
}

export function JobsBulkBar({ jobs, selectedIds, onClear, onDone, triageByJobId, triageReady = true, llmConfigured }: {
  jobs: Job[];
  selectedIds: number[];
  onClear: () => void;
  onDone?: () => void | Promise<void>;
  triageByJobId?: Map<number, TriagedJobItemView>;
  /** 分桶报告是否已加载；未加载时不能保证自动跳过低优先岗位，批量评估先禁用。 */
  triageReady?: boolean;
  /** 测试 / 上层可以显式传模型是否已配置；不传时自己读 /api/config/。 */
  llmConfigured?: boolean;
}) {
  const selected = useMemo(() => {
    const ids = new Set(selectedIds);
    return jobs.filter((job) => ids.has(job.id));
  }, [jobs, selectedIds]);
  const { data: config, error: configError, mutate: mutateConfig } = useSWR<{ active_llm_summary?: { model?: string } }>(
    llmConfigured === undefined && selectedIds.length > 0 ? "/api/config/" : null,
    () => configApi.get(),
    { revalidateOnFocus: false },
  );
  const bridgeConnected = useSyncExternalStore(subscribeBridge, () => getBridgeState().active, () => false);
  const companionAvailable = !LOCAL_WEB || bridgeConnected;
  const configFailed = llmConfigured === undefined && Boolean(configError);
  const configured = llmConfigured ?? Boolean(config?.active_llm_summary?.model);
  const configChecked = llmConfigured !== undefined || config !== undefined || configFailed;

  const [busy, setBusy] = useState<BusyKind>(null);
  const [phase, setPhase] = useState("");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState("");
  const [confirmEval, setConfirmEval] = useState(false);
  const [includeSkipped, setIncludeSkipped] = useState(false);
  const [lastTag, setLastTag] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const cancelRef = useRef(false);
  const busyRef = useRef<BusyKind>(null);
  const batchSelectionRef = useRef<Set<number> | null>(null);
  const tagOptions = useMemo(() => [...new Set(jobs.flatMap((job) => job.tags ?? []))].sort((a, b) => a.localeCompare(b, "zh")), [jobs]);
  const selectedKey = [...selectedIds].sort((a, b) => a - b).join(",");

  useEffect(() => () => {
    cancelRef.current = true;
    abortRef.current?.abort();
  }, []);
  useEffect(() => {
    const currentIds = selectedKey ? selectedKey.split(",").map(Number) : [];
    const keepSummary = Boolean(batchSelectionRef.current && currentIds.every((id) => batchSelectionRef.current!.has(id)));
    if (!keepSummary) {
      batchSelectionRef.current = null;
      setLastTag("");
      setSummary(null);
      setError("");
    }
    setConfirmEval(false);
    setIncludeSkipped(false);
  }, [selectedKey]);

  const hasSelection = selected.length > 0;
  if (SHOWCASE || (!hasSelection && !summary)) return null;

  const skipReason = (job: Job): string | null => {
    if (isEnded(job)) return "已结束";
    if (job.lead_status === "stale") return "已失效";
    if (!String(job.jd ?? "").trim()) return "缺少 JD";
    const triage = triageByJobId?.get(job.id);
    const bucket = triage?.bucket ?? job.triage_bucket;
    if (!includeSkipped && bucket === "low_priority") return "低优先";
    if (!includeSkipped && job.score != null) return "已评估";
    return null;
  };
  const skipped = selected.filter((job) => skipReason(job) !== null);
  const eligible = selected.filter((job) => skipReason(job) === null);
  const skippedCount = skipped.length;

  const refresh = async () => {
    await refreshAll();
    await onDone?.();
  };
  const refreshKeepingSummary = async () => {
    try {
      await refresh();
    } catch {
      // 写入已经完成；列表刷新失败不覆盖本次结果摘要。
    }
  };

  const runSimpleBatch = async (kind: BusyKind, fn: (job: Job) => Promise<unknown>, successText: (ok: number, failed: number, skipped: number) => string, clearAfter = false) => {
    if (busyRef.current !== null) return;
    busyRef.current = kind;
    setBusy(kind);
    setError("");
    batchSelectionRef.current = null;
    setSummary(null);
    setPhase("");
    cancelRef.current = false;
    let ok = 0;
    let failed = 0;
    let skipped = 0;
    const failures: string[] = [];
    try {
      for (let index = 0; index < selected.length; index += 1) {
        if (cancelRef.current) { skipped += selected.length - index; break; }
        const job = selected[index];
        setPhase(`正在处理 ${index + 1}/${selected.length}：${job.company ?? "未填公司"} ${job.title ?? ""}`.trim());
        try {
          const result = await fn(job) as { skipped?: boolean } | null | undefined;
          if (result && result.skipped) skipped += 1;
          else ok += 1;
        } catch (cause) {
          failed += 1;
          failures.push(`${job.company ?? "未填公司"} ${job.title ?? ""}：${errorText(cause, "处理失败")}`);
        }
      }
      batchSelectionRef.current = new Set(selectedIds);
      setSummary({ tone: failed ? "warn" : "ok", text: successText(ok, failed, skipped), ...(failures.length ? { failed: failures } : {}) });
      await refreshKeepingSummary();
      if (clearAfter && failed === 0) onClear();
    } catch (cause) {
      setError(errorText(cause, "批量处理失败"));
    } finally {
      busyRef.current = null;
      setBusy(null);
      setPhase("");
      abortRef.current = null;
    }
  };

  const runEvaluate = async () => {
    if (!configured || !eligible.length || busyRef.current !== null) return;
    busyRef.current = "eval";
    setConfirmEval(false);
    setIncludeSkipped(false);
    setBusy("eval");
    setError("");
    batchSelectionRef.current = null;
    setSummary(null);
    cancelRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;
    const ids = eligible.map((job) => job.id);
    let failed: string[] = [];
    let completed = 0;
    let successCount = 0;
    let doneCount: number | null = null;
    setPhase(`正在评估 0/${ids.length}`);
    try {
      await evaluateJobs(ids, controller.signal, (event) => {
        if (event.type === "start") setPhase(`正在评估 0/${event.total}`);
        else if (event.type === "job_start") setPhase(`正在评估 ${event.index}/${event.total}：${event.label}`);
        else if (event.type === "job") {
          completed = Number(event.index) || completed + 1;
          successCount += 1;
          setPhase(`正在评估 ${event.index}/${event.total}：${event.label}（${event.score} 分）`);
        } else if (event.type === "done") {
          failed = event.failed ?? [];
          doneCount = typeof event.count === "number" ? event.count : null;
          setPhase(`评估完成：成功 ${event.count} 个`);
        }
      });
      const evaluated = doneCount ?? successCount;
      batchSelectionRef.current = new Set(selectedIds);
      setSummary({
        tone: failed.length ? "warn" : "ok",
        text: `已评估 ${evaluated} 个，跳过 ${skippedCount} 个${failed.length ? `，失败 ${failed.length} 个` : ""}`,
        ...(failed.length ? { failed } : {}),
      });
      await refreshKeepingSummary();
    } catch (cause) {
      if (controller.signal.aborted || (cause instanceof DOMException && cause.name === "AbortError")) {
        batchSelectionRef.current = new Set(selectedIds);
        setSummary({ tone: "warn", text: `已取消评估，已完成的 ${successCount} 个岗位结果会保留；跳过 ${skippedCount} 个` });
        await refreshKeepingSummary();
      } else {
        setError(errorText(cause, "批量评估失败，请检查模型配置后重试"));
        batchSelectionRef.current = new Set(selectedIds);
        setSummary({ tone: "warn", text: `批量评估中断：已评估 ${successCount} 个，跳过 ${skippedCount} 个` });
        await refreshKeepingSummary();
      }
    } finally {
      busyRef.current = null;
      setBusy(null);
      setPhase("");
      abortRef.current = null;
    }
  };

  const runEnrich = async () => {
    if (busyRef.current !== null) return;
    busyRef.current = "enrich";
    setBusy("enrich");
    setError("");
    batchSelectionRef.current = null;
    setSummary(null);
    cancelRef.current = false;
    let fetched = 0;
    let skipped = 0;
    let failed = 0;
    let canceled = 0;
    const failures: string[] = [];
    try {
      for (let index = 0; index < selected.length; index += 1) {
        if (cancelRef.current) { canceled = selected.length - index; break; }
        const job = selected[index];
        if (!job.url || !shortJd(job)) { skipped += 1; continue; }
        setPhase(`正在补 JD ${index + 1}/${selected.length}：${job.company ?? "未填公司"} ${job.title ?? ""}`.trim());
        try {
          const beforeJd = String(job.jd ?? "").trim();
          const indexed = await write<{ existed?: boolean; record?: { id?: number; jd?: string }; change_ids?: number[] }>("add_job", { text: job.url!, skip_llm: true });
          if (!indexed?.record || indexed.record.id !== job.id) {
            const wrongId = indexed?.record?.id;
            const rollbackChangeId = Array.isArray(indexed?.change_ids) && typeof indexed.change_ids[0] === "number"
              ? indexed.change_ids[0]
              : null;
            let rolledBack = false;
            if (wrongId != null && rollbackChangeId !== null) {
              try {
                await write("undo", { change_id: rollbackChangeId });
                rolledBack = true;
              } catch {
                // 撤销额外新建记录失败时仍在失败原因里提示用户核对，避免静默留下脏数据。
              }
            }
            failed += 1;
            failures.push(`${job.company ?? "未填公司"} ${job.title ?? ""}：链接对应到另一个岗位${wrongId ? ` #${wrongId}` : ""}，未改当前岗位${rolledBack ? "；已撤销新建的重复记录" : wrongId != null && rollbackChangeId !== null ? "；撤销新建记录失败，请手动核对" : ""}`);
            continue;
          }
          const afterJd = String(indexed.record.jd ?? "").trim();
          if (afterJd && afterJd !== beforeJd && (afterJd.length > beforeJd.length || beforeJd.length < 80)) fetched += 1;
          else skipped += 1;
        } catch (cause) {
          failed += 1;
          failures.push(`${job.company ?? "未填公司"} ${job.title ?? ""}：${errorText(cause, "无法直抓，需手动贴入")}`);
        }
      }
      batchSelectionRef.current = new Set(selectedIds);
      setSummary({
        tone: failed ? "warn" : "ok",
        text: `补 JD 完成：补齐 ${fetched} 个，跳过已有正文/无链接 ${skipped} 个，无法直抓 ${failed} 个${canceled ? `，取消 ${canceled} 个（当前任务完成后停止）` : ""}${failed ? "（需手动贴入）" : ""}`,
        ...(failures.length ? { failed: failures } : {}),
      });
      await refreshKeepingSummary();
    } catch (cause) {
      setError(errorText(cause, "批量补 JD 失败"));
    } finally {
      busyRef.current = null;
      setBusy(null);
      setPhase("");
      abortRef.current = null;
      cancelRef.current = false;
    }
  };

  const cancelEnrich = () => { cancelRef.current = true; abortRef.current?.abort(); };
  const addTag = async (tag: string) => {
    if (busyRef.current !== null) return;
    const clean = tag.trim();
    if (!clean) return;
    setLastTag(clean);
    await runSimpleBatch(
      "tag",
      (job) => {
        const existing = job.tags ?? [];
        if (existing.includes(clean) || existing.length >= 12) return Promise.resolve({ skipped: true });
        return saveJobTags(job, [...existing, clean]);
      },
      (ok, failed, skipped) => `批量打标完成：${ok} 个岗位已加「${clean}」${skipped ? `，跳过 ${skipped} 个（已有标签或标签已满 12 个）` : ""}${failed ? `，失败 ${failed} 个` : ""}`,
    );
  };
  const staleDate = todayLabel();

  const actionButton = (label: ReactNode, onClick: () => void, opts: { disabled?: boolean; title?: string; testId?: string; variant?: "secondary" | "ghost"; danger?: boolean; whileBusy?: boolean } = {}) => (
    <Button variant={opts.variant ?? "secondary"} size="sm" disabled={opts.disabled || (busy !== null && !opts.whileBusy)}
      title={opts.title} data-testid={opts.testId} data-danger={opts.danger || undefined} onClick={onClick}>
      {label}
    </Button>
  );

  return (
    <div role={hasSelection ? "toolbar" : undefined} aria-label={hasSelection ? "批量操作" : undefined} data-testid="jobs-bulk-bar" data-busy={busy || undefined} className="jb-bulk">
      {hasSelection && <div className="jb-bulk-main">
        <span className="jb-bulk-count">已选 {selected.length} 个</span>
        {actionButton("批量评估（AI）", () => { setIncludeSkipped(false); setConfirmEval(true); }, {
          disabled: !configured || !configChecked || configFailed || !triageReady || busy !== null,
          testId: "bulk-evaluate",
          title: !triageReady ? "分桶结果尚未加载，加载后才能批量评估（自动跳过低优先/已评估/失效）" : configFailed ? "读取模型配置失败，请重试" : !configChecked ? "正在读取模型配置…" : configured ? "评估选中的未评估岗位（自动跳过低优先/已评估/失效）" : "需先配置 AI 模型，当前可用 0-Token 分桶",
        })}
        {actionButton(busy === "enrich" ? "补 JD 中…" : "批量补 JD", () => void runEnrich(), {
          disabled: !companionAvailable || busy !== null,
          testId: "bulk-enrich",
          title: companionAvailable ? "对选中且缺少正文的岗位依次抓取链接" : "批量补 JD 只在桌面伴侣版可用（未连接的网页版无法抓取外部页面）",
        })}
        <LabelPicker label="批量打标" placeholder="搜索或创建标签…" value={lastTag ? [lastTag] : []} onChange={(picked) => { const tag = picked[picked.length - 1]; if (tag && tag !== lastTag) void addTag(tag); }}
          onCreate={(name) => addTag(name)} options={tagOptions.map((tag) => ({ value: tag, label: tag, tone: toneOf(tag) }))}
          trigger={actionButton("批量打标", () => undefined, { disabled: busy !== null, testId: "bulk-tag", variant: "secondary" })} />
        {selected[0] && (
          <StatusPicker job={selected[0]} onPick={(next) => void changeStatus(next)} trigger={
            actionButton("批量改阶段", () => undefined, { disabled: busy !== null, testId: "bulk-status", variant: "secondary" })
          } />
        )}
        {actionButton("批量移回待评估（救回）", () => void rescueSelected(), { disabled: busy !== null || !triageReady, testId: "bulk-rescue", title: !triageReady ? "分桶结果尚未加载，加载后才能批量救回" : undefined })}
        {actionButton("批量标为可能已失效", () => void markStale(), { disabled: busy !== null, testId: "bulk-stale" })}
        {actionButton("批量解除失效", () => void clearStale(), { disabled: busy !== null, testId: "bulk-clear-stale" })}
        {actionButton("批量删除", () => void deleteSelected(), { disabled: busy !== null, testId: "bulk-delete", variant: "ghost", danger: true })}
        {busy === "eval" && actionButton("中止评估", cancelEvaluation, { testId: "bulk-eval-cancel", danger: true, whileBusy: true })}
        {busy === "enrich" && actionButton("中止补 JD", cancelEnrich, { testId: "bulk-enrich-cancel", danger: true, whileBusy: true, title: "停止后续补 JD（当前抓取完成后停止）" })}
        <button type="button" className="jb-text" disabled={busy !== null} onClick={onClear}>取消选择</button>
      </div>}

      {hasSelection && configFailed ? (
        <div className="jb-bulk-hint" data-testid="bulk-config-error">
          <span role="alert">读取模型配置失败，请重试；当前无法开始批量评估。</span>
          <Button variant="ghost" size="sm" onClick={() => void mutateConfig()}>重试读取配置</Button>
        </div>
      ) : hasSelection && !configured && configChecked && (
        <p className="jb-bulk-hint" data-testid="bulk-llm-hint">需先配置 AI 模型，当前可用 0-Token 分桶。到「设置 › 模型服务」配置后即可批量评估；已选岗位不会被改动。</p>
      )}
      {hasSelection && !triageReady && (
        <p className="jb-bulk-hint" data-testid="bulk-triage-hint">分桶结果尚未加载，暂不能批量评估或救回，避免误评估低优先岗位；加载完成后即可使用。</p>
      )}
      {hasSelection && !companionAvailable && (
        <p className="jb-bulk-hint" data-testid="bulk-companion-hint">批量补 JD 只在桌面伴侣版可用：网页版无法代你抓取外部链接，请手动贴入 JD 或连接本机 OfferU。</p>
      )}

      {hasSelection && confirmEval && (
        <div className="jb-bulk-confirm" role="region" aria-label="确认批量评估" data-testid="bulk-eval-confirm">
          <p className="jb-bulk-confirm-text">
            {includeSkipped
              ? `已选择同时评估低优先/已评估岗位：将调用 AI 评估 ${eligible.length} 个（已自动跳过 ${skippedCount} 个已结束/失效/缺 JD 岗位）`
              : `将调用 AI 评估 ${eligible.length} 个未评估岗位（已自动跳过 ${skippedCount} 个低优先/已评估/已结束/失效/缺 JD 岗位）`}
          </p>
          <label className="jb-bulk-check">
            <Switch checked={includeSkipped} onCheckedChange={setIncludeSkipped} aria-label="同时评估低优先和已评估岗位" />
            <span>同时评估低优先/已评估岗位（不推荐）</span>
          </label>
          <div className="jb-bulk-confirm-actions">
            <Button variant="primary" size="sm" disabled={!eligible.length || busy !== null} onClick={() => void runEvaluate()} data-testid="bulk-eval-start">
              {eligible.length ? `开始评估 ${eligible.length} 个` : "没有可评估岗位"}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => { setIncludeSkipped(false); setConfirmEval(false); }}>取消</Button>
          </div>
        </div>
      )}

      {(busy || phase) && <p role="status" className="jb-bulk-status" data-testid="bulk-progress">{phase || (busy === "eval" ? "正在评估…" : busy === "enrich" ? "正在补 JD…" : "正在处理…")}</p>}
      {error && <p role="alert" className="jb-bulk-error">{error}</p>}
      {summary && (
        <div className="jb-bulk-summary" data-tone={summary.tone} data-testid="bulk-summary">
          <p role="status">{summary.text}</p>
          {summary.failed?.length ? (
            <ul className="jb-bulk-failures">
              {summary.failed.slice(0, 8).map((line, index) => <li key={index}>{line}</li>)}
              {summary.failed.length > 8 && <li>另有 {summary.failed.length - 8} 个失败</li>}
            </ul>
          ) : null}
          {!hasSelection && (
            <div><button type="button" className="jb-text" onClick={() => { batchSelectionRef.current = null; setSummary(null); }}>知道了</button></div>
          )}
        </div>
      )}
    </div>
  );

  async function changeStatus(next: JobStatus) {
    if (TERMINAL_MOVES.includes(next)) {
      const label = JOB_STATUS[next];
      if (!window.confirm(`把选中的 ${selected.length} 个岗位改成「${label}」？终态改动后相关未完成事项会隐藏，整批可以逐条撤销。`)) return;
    }
    await runSimpleBatch("status", (job) => moveJobStatus(job, next, () => true).then((res) => (res ? res : { skipped: true })), (ok, failed, skipped) => `批量改阶段完成：${ok} 个已改，跳过 ${skipped} 个${failed ? `，失败 ${failed} 个` : ""}`);
  }
  async function rescueSelected() {
    const skipCounts = new Map<string, number>();
    const rescuableIds = new Set<number>();
    for (const job of selected) {
      const reason = triageRescueBlockReason(triageByJobId?.get(job.id));
      if (reason) skipCounts.set(reason, (skipCounts.get(reason) ?? 0) + 1);
      else rescuableIds.add(job.id);
    }
    const skipText = [...skipCounts.entries()].map(([reason, count]) => `${reason} ${count}`).join("、");
    await runSimpleBatch(
      "rescue",
      (job) => (rescuableIds.has(job.id)
        ? write("save", { type: "job", id: job.id, data: { triage_override: "rescue" } })
        : Promise.resolve({ skipped: true })),
      (ok, failed, skipped) => `已移回待评估（救回）${ok} 个${skipped ? `，跳过 ${skipped} 个${skipText ? `（${skipText}）` : ""}` : ""}${failed ? `，失败 ${failed} 个` : ""}`,
    );
  }
  async function markStale() {
    await runSimpleBatch("stale", (job) => write("save", { type: "job", id: job.id, data: { lead_status: "stale", lead_evidence: [`用户手动标记失效 ${staleDate}`] } }), (ok, failed) => `已标为可能已失效 ${ok} 个${failed ? `，失败 ${failed} 个` : ""}`);
  }
  async function clearStale() {
    await runSimpleBatch("clear", (job) => write("save", { type: "job", id: job.id, data: { lead_status: null, lead_evidence: null } }), (ok, failed) => `已解除失效标记 ${ok} 个${failed ? `，失败 ${failed} 个` : ""}`);
  }
  async function deleteSelected() {
    if (!window.confirm(`删除选中的 ${selected.length} 个岗位？删除会连同岗位下的事项一起移除，整批可以在「最近改动」里一次撤销。`)) return;
    const batch = `bulk-delete:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await runSimpleBatch("delete", (job) => write("delete", { type: "job", id: job.id, batch }), (ok, failed) => `已删除 ${ok} 个岗位${failed ? `，失败 ${failed} 个` : ""}`, true);
  }
  function cancelEvaluation() {
    cancelRef.current = true;
    abortRef.current?.abort();
  }
}
