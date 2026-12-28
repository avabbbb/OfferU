// P1 Attention Management & Two-Stage Zero-Token Triage (CareerOps pattern + MASTER GOAL V3 + Module C v2):
// Stage 1: Pure deterministic, ZERO-TOKEN triage over all saved jobs against the user's
//          active CareerGoal, Profile, confirmed Memories, screening rules, deadlines,
//          canonical expiry/duplicates, and non-negated preference exclusions.
//          Shared engine: triage-engine.ts + lead-policy.ts + triage-rules.ts.
// Stage 2: Daily Focus Attention Budget (1 / 2 / 3 jobs per day) — surfaces ONLY the highest-value
//          roles worthy of deep bespoke tailoring today.

import { label, todayIso } from "../labels";
import type { CoreStore } from "../types";
import { getActiveCareerGoal } from "./goals";
import { cityMatchesPreferred, isOfficialCareerUrl, normalizeScreeningRules, readScreeningRulesFromProfile } from "./triage-rules";
import {
  applyFocusTodayBucket,
  buildDuplicateMap,
  buildTriageContext,
  isJobExpiredForDedupe,
  scoreAndBucketJob,
  type TriageBucket,
  type TriageConfidence,
  type TriageExpiryKind,
  type TriageScreeningRules,
  type TriageSignalLevel,
} from "./triage-engine";

export type { TriageBucket, TriageConfidence, TriageExpiryKind, TriageScreeningRules, TriageSignalLevel };

export interface TriagedJobItem {
  job_id: number;
  label: string;
  company: string;
  title: string;
  city: string;
  status: string;
  triage_score: number;
  existing_llm_score: number | null;
  bucket: TriageBucket;
  confidence: TriageConfidence;
  matched_signals: string[];
  risk_flags: string[];
  review_reasons: import("./triage-rules").TriageReviewReason[];
  has_tailored_resume: boolean;
  expired: boolean;
  expiry_kind: TriageExpiryKind;
  expiry_evidence?: string | null;
  rescued: boolean;
  lead_status: "stale" | "needs_review" | null;
  lead_evidence: string[];
  verification: string | null;
  duplicate_of_job_id: number | null;
  is_official_source: boolean;
  salary_summary: string | null;
  salary_parsed: import("./triage-rules").ParsedSalary | null;
  schedule_signal: import("./triage-rules").ParsedSchedule;
}

export interface DailyTriageReport {
  daily_focus_limit: 1 | 2 | 3;
  total_saved_jobs: number;
  signal_level: TriageSignalLevel;
  hint?: string | null;
  screening_rules: Required<TriageScreeningRules>;
  review_category_counts: Record<string, number>;
  focus_today: TriagedJobItem[];
  worth_eval: TriagedJobItem[];
  uncertain: TriagedJobItem[];
  low_priority: TriagedJobItem[];
  estimated_token_savings_pct: number;
  summary: string;
}

export interface TriageDiffItem {
  job_id: number;
  label: string;
  from_bucket: TriageBucket;
  to_bucket: TriageBucket;
  from_score: number;
  to_score: number;
  reasons: string[];
}

export interface TriagePreviewDiff {
  counts_before: Record<TriageBucket, number>;
  counts_after: Record<TriageBucket, number>;
  bucket_deltas: Record<TriageBucket, number>;
  moved: TriageDiffItem[];
}

function bucketCounts(report: DailyTriageReport): Record<TriageBucket, number> {
  return {
    focus_today: report.focus_today.length,
    worth_eval: report.worth_eval.length,
    uncertain: report.uncertain.length,
    low_priority: report.low_priority.length,
  };
}

function flattenReport(report: DailyTriageReport): TriagedJobItem[] {
  return [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority];
}

export function computeTriageDiff(before: DailyTriageReport, after: DailyTriageReport): TriagePreviewDiff {
  const beforeMap = new Map(flattenReport(before).map((it) => [it.job_id, it]));
  const moved: TriageDiffItem[] = [];
  for (const next of flattenReport(after)) {
    const prev = beforeMap.get(next.job_id);
    if (!prev) continue;
    if (prev.bucket !== next.bucket) {
      moved.push({
        job_id: next.job_id,
        label: next.label,
        from_bucket: prev.bucket,
        to_bucket: next.bucket,
        from_score: prev.triage_score,
        to_score: next.triage_score,
        reasons: next.risk_flags.length ? next.risk_flags.slice(0, 2) : next.matched_signals.slice(0, 2),
      });
    }
  }
  const counts_before = bucketCounts(before);
  const counts_after = bucketCounts(after);
  return {
    counts_before,
    counts_after,
    bucket_deltas: {
      focus_today: counts_after.focus_today - counts_before.focus_today,
      worth_eval: counts_after.worth_eval - counts_before.worth_eval,
      uncertain: counts_after.uncertain - counts_before.uncertain,
      low_priority: counts_after.low_priority - counts_before.low_priority,
    },
    moved,
  };
}

export interface RunTriageOptions {
  dailyFocusLimit?: number;
  today?: string;
  screeningRules?: TriageScreeningRules;
  overrideTargetRoles?: string[];
  /** 仅用于只读预览：模拟 profile.city 被清空 / 改写后的结果，保证与 PUT 保存后一致。 */
  overrideProfileCity?: string | null;
}

export async function runZeroTokenJobTriage(
  store: CoreStore,
  options: RunTriageOptions = {},
): Promise<DailyTriageReport> {
  const todayStr = options.today || todayIso();

  const [goal, profile, jobs, memories, docs, events] = await Promise.all([
    getActiveCareerGoal(store),
    store.first("profile"),
    store.all("job"),
    store.all("memory"),
    store.all("doc"),
    store.all("event"),
  ]);

  const storedRules = readScreeningRulesFromProfile(profile);
  const effectiveRules = options.screeningRules
    ? normalizeScreeningRules({ ...storedRules, ...options.screeningRules })
    : storedRules;
  const requestedLimit = options.dailyFocusLimit ?? options.screeningRules?.daily_focus_limit ?? effectiveRules.daily_focus_limit;
  const requestedLimitNum = Math.trunc(Number(requestedLimit));
  const dailyFocusLimit = (Number.isFinite(requestedLimitNum) ? Math.min(3, Math.max(1, requestedLimitNum)) : 3) as 1 | 2 | 3;
  effectiveRules.daily_focus_limit = dailyFocusLimit;

  const expiredEventDeadlineByJob = new Map<number, string>();
  for (const ev of events) {
    if (ev.kind !== "deadline" || typeof ev.job_id !== "number" || ev.done === true) continue;
    const atDay = typeof ev.at === "string" ? ev.at.slice(0, 10) : "";
    if (atDay && /^\d{4}-\d{2}-\d{2}$/.test(atDay) && atDay < todayStr) {
      const prev = expiredEventDeadlineByJob.get(ev.job_id);
      if (!prev || atDay > prev) expiredEventDeadlineByJob.set(ev.job_id, atDay);
    }
  }

  const savedJobs = jobs.filter((j) => j.status === "saved");
  const tailoredJobIds = new Set(
    docs.filter((d) => d.kind === "resume" && typeof d.job_id === "number").map((d) => d.job_id!),
  );

  const context = buildTriageContext({
    goal,
    profile,
    memories,
    rules: effectiveRules,
    today: todayStr,
    ...(options.overrideTargetRoles !== undefined ? { overrideTargetRoles: options.overrideTargetRoles } : {}),
    ...(options.overrideProfileCity !== undefined ? { overrideProfileCity: options.overrideProfileCity } : {}),
  });
  const signalLevel = context.signalLevel;

  // Deduplicate across saved jobs: keep higher-signal record (non-expired > official > preferred city > longer JD > lower id).
  const orderedForDedup = [...savedJobs].sort((a, b) => {
    const aExp = Number(isJobExpiredForDedupe(a, todayStr, expiredEventDeadlineByJob));
    const bExp = Number(isJobExpiredForDedupe(b, todayStr, expiredEventDeadlineByJob));
    if (aExp !== bExp) return aExp - bExp;
    const aOff = Number(isOfficialCareerUrl(a.url));
    const bOff = Number(isOfficialCareerUrl(b.url));
    if (aOff !== bOff) return bOff - aOff;
    const aCity = Number(cityMatchesPreferred(a.city, context.preferredCities));
    const bCity = Number(cityMatchesPreferred(b.city, context.preferredCities));
    if (aCity !== bCity) return bCity - aCity;
    const aLen = String(a.jd ?? "").trim().length;
    const bLen = String(b.jd ?? "").trim().length;
    if (aLen !== bLen) return bLen - aLen;
    return a.id - b.id;
  });
  const duplicateOf = buildDuplicateMap(orderedForDedup);

  const triaged: TriagedJobItem[] = savedJobs.map((job) => {
    const companyStr = String(job.company ?? "");
    const titleStr = String(job.title ?? "");
    const jdText = String(job.jd ?? "");
    const posting = job.posting && typeof job.posting === "object" && !Array.isArray(job.posting)
      ? (job.posting as Record<string, unknown>)
      : {};
    const llmScore = typeof job.score === "number" && Number.isFinite(job.score) ? job.score : null;
    const eventDeadlineStr = expiredEventDeadlineByJob.get(job.id) ?? "";
    const evaluation = scoreAndBucketJob({
      company: companyStr,
      title: titleStr,
      city: String(job.city ?? ""),
      jd: jdText,
      tags: Array.isArray(job.tags) ? job.tags : [],
      url: job.url,
      posting,
      lead_status: job.lead_status,
      lead_evidence: Array.isArray(job.lead_evidence) ? job.lead_evidence : [],
      closed: job.closed === true,
      deadline: job.deadline,
      deadline_passed: Boolean(eventDeadlineStr),
      event_deadline_label: eventDeadlineStr || undefined,
      triage_override: job.triage_override,
      duplicate_of_job_id: duplicateOf.get(job.id) ?? null,
      llm_score: llmScore,
    }, context);

    return {
      job_id: job.id,
      label: label(job),
      company: companyStr,
      title: titleStr,
      city: String(job.city ?? ""),
      status: String(job.status ?? "saved"),
      triage_score: evaluation.score,
      existing_llm_score: llmScore,
      bucket: evaluation.bucket,
      confidence: evaluation.confidence,
      matched_signals: evaluation.matched_signals,
      risk_flags: evaluation.risk_flags,
      review_reasons: evaluation.review_reasons,
      has_tailored_resume: tailoredJobIds.has(job.id),
      expired: evaluation.expired,
      expiry_kind: evaluation.expiry_kind,
      expiry_evidence: evaluation.expiry_evidence,
      rescued: evaluation.rescued,
      lead_status: job.lead_status === "stale" || job.lead_status === "needs_review" ? job.lead_status : null,
      lead_evidence: Array.isArray(job.lead_evidence) ? job.lead_evidence.map(String).filter(Boolean) : [],
      verification: typeof job.verification === "string" ? job.verification : null,
      duplicate_of_job_id: evaluation.duplicate_of_job_id,
      is_official_source: evaluation.is_official_source,
      salary_summary: evaluation.salary_summary,
      salary_parsed: evaluation.salary_parsed,
      schedule_signal: evaluation.schedule_signal,
    };
  });

  triaged.sort((a, b) => Number(a.has_tailored_resume) - Number(b.has_tailored_resume) || b.triage_score - a.triage_score || a.job_id - b.job_id);

  const focusToday: TriagedJobItem[] = [];
  const worthEval: TriagedJobItem[] = [];
  const uncertain: TriagedJobItem[] = [];
  const lowPriority: TriagedJobItem[] = [];

  for (const item of triaged) {
    if (item.bucket === "low_priority") {
      lowPriority.push(item);
    } else if (item.bucket === "uncertain") {
      uncertain.push(item);
    } else if (focusToday.length < dailyFocusLimit && applyFocusTodayBucket(item)) {
      focusToday.push(item);
    } else {
      item.bucket = "worth_eval";
      worthEval.push(item);
    }
  }

  // Prioritize official sources and partial hits inside uncertain so highest-value unknowns float up.
  uncertain.sort((a, b) => (
    Number(b.is_official_source) - Number(a.is_official_source)
    || Number(b.matched_signals.length > 0) - Number(a.matched_signals.length > 0)
    || b.triage_score - a.triage_score
    || a.job_id - b.job_id
  ));

  const reviewCategoryCounts: Record<string, number> = {};
  for (const item of uncertain) {
    for (const r of item.review_reasons) {
      reviewCategoryCounts[r] = (reviewCategoryCounts[r] ?? 0) + 1;
    }
  }

  const savedTokensPct = savedJobs.length > 0
    ? Math.max(0, Math.round(((savedJobs.length - focusToday.length) / savedJobs.length) * 100))
    : 0;

  const summary = savedJobs.length === 0
    ? "当前没有待处理的「想投」岗位。"
    : signalLevel === "none"
      ? `冷启动模式：尚未配置职业目标与已确认经历，已保留全部 ${savedJobs.length} 个在招岗位供人工确认（过滤 ${lowPriority.length} 个明显重复/失效岗）。`
      : `零 Token 初筛已评估 ${savedJobs.length} 个待投岗位：今日精修 ${focusToday.length} 个、待深评 ${worthEval.length} 个、不确定待确认 ${uncertain.length} 个、低优先 ${lowPriority.length} 个（节省约 ${savedTokensPct}% 深度评估 Token）。`;

  return {
    daily_focus_limit: dailyFocusLimit,
    total_saved_jobs: savedJobs.length,
    signal_level: signalLevel,
    hint: signalLevel === "none" ? "建档后可开启精准方向分桶" : null,
    screening_rules: effectiveRules,
    review_category_counts: reviewCategoryCounts,
    focus_today: focusToday,
    worth_eval: worthEval,
    uncertain,
    low_priority: lowPriority,
    estimated_token_savings_pct: savedTokensPct,
    summary,
  };
}
