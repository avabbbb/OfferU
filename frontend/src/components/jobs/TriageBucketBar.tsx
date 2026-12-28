"use client";

import { RefreshCw, SlidersHorizontal } from "lucide-react";

import { Button, Pill, type Tone } from "@/components/ui";
import type { DailyTriageReportView, TriagedJobItemView } from "@/lib/api";
import type { Job } from "@/lib/core";

export type TriageBucketKey = "focus_today" | "worth_eval" | "uncertain" | "low_priority";

export const TRIAGE_BUCKETS: Array<{ key: TriageBucketKey; label: string; hint: string }> = [
  { key: "focus_today", label: "今日精修", hint: "今天最值得先精修简历并投递的岗位" },
  { key: "worth_eval", label: "待深评", hint: "匹配度不错，可以排队做深度评估" },
  { key: "uncertain", label: "待确认", hint: "信息不足或规则存疑，留给你人工确认，不静默淘汰" },
  { key: "low_priority", label: "低优先", hint: "已失效、重复或触发硬性排除条件" },
];

export const BUCKET_LABEL: Record<TriageBucketKey, string> = Object.fromEntries(
  TRIAGE_BUCKETS.map((bucket) => [bucket.key, bucket.label]),
) as Record<TriageBucketKey, string>;

export const BUCKET_TONE: Record<TriageBucketKey, Tone> = {
  focus_today: "green",
  worth_eval: "blue",
  uncertain: "yellow",
  low_priority: "red",
};

export function triageBucketItems(report: DailyTriageReportView | null | undefined, bucket: TriageBucketKey): TriagedJobItemView[] {
  if (!report) return [];
  const list = report[bucket];
  return Array.isArray(list) ? list : [];
}

export function triageBucketIds(report: DailyTriageReportView | null | undefined, bucket: TriageBucketKey | null): Set<number> | null {
  if (!bucket || !report) return null;
  return new Set(triageBucketItems(report, bucket).map((item) => item.job_id));
}

/** 救回（rescue）只对可救回的低优先岗位开放：重复、已过截止日、手动标记失效都不行。 */
export function triageRescueBlockReason(item: TriagedJobItemView | null | undefined): string | null {
  if (!item) return "暂无分桶结果";
  if (item.duplicate_of_job_id != null) return "重复岗位";
  if (item.expiry_kind === "date") return "截止日期已过";
  if (item.expiry_kind === "manual") return "已手动标记失效";
  if (item.bucket !== "low_priority") return "无需救回";
  return null;
}

export function isTriageRescuable(item: TriagedJobItemView | null | undefined): boolean {
  return Boolean(item && item.bucket === "low_priority" && triageRescueBlockReason(item) === null);
}

/** 列表 / 表格共用的紧凑线索与分桶徽标。 */
export function JobBadges({ job, triage, compact = false }: {
  job: Job;
  triage?: TriagedJobItemView;
  compact?: boolean;
}) {
  const badges = [];
  const bucketBadge = triage ? <Pill key="bucket" tone={BUCKET_TONE[triage.bucket]}>{BUCKET_LABEL[triage.bucket]}</Pill> : null;
  if (compact && bucketBadge) badges.push(bucketBadge);
  if (job.demo) badges.push(<Pill key="demo" tone="pink">演示</Pill>);
  if (job.verification === "official") badges.push(<Pill key="verification" tone="green">官网已核验</Pill>);
  if (job.lead_status === "stale") badges.push(<Pill key="lead" tone="red">可能已失效</Pill>);
  else if (job.lead_status === "needs_review") badges.push(<Pill key="lead" tone="yellow">待复核</Pill>);
  if ((job.also_seen_on?.length ?? 0) > 0) badges.push(<Pill key="multi" tone="gray">多源</Pill>);
  if (!compact && bucketBadge) badges.push(bucketBadge);
  if (!badges.length) return null;
  return <span className={"jb-badges" + (compact ? " jb-badges-compact" : "")} data-testid="job-badges">{badges}</span>;
}

export function TriageBucketBar({ report, active, onToggle, onRefresh, onOpenRules, truncated = false, loading = false, error = null, onRetry }: {
  report: DailyTriageReportView | null;
  active: TriageBucketKey | null;
  onToggle: (bucket: TriageBucketKey) => void;
  onRefresh: () => void;
  onOpenRules: () => void;
  /** 工作区超过 500 个岗位时说明：分桶统计覆盖全部岗位，列表只加载了前 500 个。 */
  truncated?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  const limit = report?.daily_focus_limit ?? 3;
  const counts = Object.fromEntries(
    TRIAGE_BUCKETS.map((bucket) => [bucket.key, triageBucketItems(report, bucket.key).length]),
  ) as Record<TriageBucketKey, number>;

  return (
    <section className="jb-triage" data-testid="triage-bucket-bar" aria-label="想投分桶">
      <div className="jb-triage-head">
        <span className="jb-triage-title">想投分桶：</span>
        <div className="jb-triage-chips" role="group" aria-label="想投分桶">
          {TRIAGE_BUCKETS.map((bucket) => {
            const on = active === bucket.key;
            return (
              <button key={bucket.key} type="button" className="jb-triage-chip" aria-pressed={on}
                disabled={!report}
                data-testid={`triage-bucket-${bucket.key}`} title={report ? bucket.hint : error ? "分桶加载失败" : "正在加载分桶"}
                onClick={() => onToggle(bucket.key)}>
                <span className="jb-triage-chip-label">
                  {bucket.key === "focus_today" ? `${bucket.label} · 上限 ${limit}` : bucket.label}
                </span>
                <span className="jb-triage-count">{counts[bucket.key]}</span>
              </button>
            );
          })}
        </div>
        <div className="jb-triage-actions">
          {report?.signal_level === "none" && <Pill tone="yellow">建档后更准</Pill>}
          <Button variant="ghost" size="sm" data-testid="triage-refresh" onClick={onRefresh} aria-label="刷新分桶">
            <RefreshCw size={14} aria-hidden="true" />刷新
          </Button>
          <Button variant="secondary" size="sm" data-testid="triage-rules-open" onClick={onOpenRules}>
            <SlidersHorizontal size={14} aria-hidden="true" />筛选条件与试算
          </Button>
        </div>
      </div>
      {!report ? (
        <div className="jb-triage-hint" data-testid="triage-bucket-status">
          <span role={error ? "alert" : "status"}>{error ? `分桶加载失败：${error}` : loading ? "正在加载分桶…" : "分桶数据暂不可用"}</span>
          {error && onRetry && <Button variant="ghost" size="sm" onClick={onRetry}>重试</Button>}
        </div>
      ) : error ? (
        <div className="jb-triage-hint" data-testid="triage-bucket-refresh-error">
          <span role="alert">分桶刷新失败：{error}（当前显示上次结果）</span>
          {onRetry && <Button variant="ghost" size="sm" onClick={onRetry}>重试</Button>}
        </div>
      ) : null}
      {report?.signal_level === "none" && (
        <p className="jb-triage-hint">尚未填写职业目标或确认经历：当前只保留岗位，建档后可开启精准方向分桶，不会误删岗位。</p>
      )}
      {report && active && (
        <p className="jb-triage-hint">
          正在看「{BUCKET_LABEL[active]}」分桶；点击其它阶段会清除分桶。再点一次当前分桶可取消。
        </p>
      )}
      {truncated && <p className="jb-triage-hint">工作区超过 500 个岗位：分桶数量按全部岗位统计，但列表只加载了前 500 个；分桶数与列表可见数可能不同，可刷新或减少岗位后再查看。</p>}
    </section>
  );
}
