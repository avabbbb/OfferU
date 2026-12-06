// P1 Attention Management & Two-Stage Zero-Token Triage (CareerOps pattern + MASTER GOAL V3):
// Stage 1: Pure deterministic, ZERO-TOKEN triage over all saved jobs against the user's
//          active CareerGoal, Profile, confirmed Memories, deadlines, expiry/duplicates,
//          and hard preference exclusions.
//          CRITICAL INVARIANT (V3 §5): Uncertain or borderline jobs (missing JD, unclear rank,
//          non-standard title without hard exclusions) are NEVER silently dropped — they route
//          to `uncertain` for explicit review instead of silent rejection!
// Stage 2: Daily Focus Attention Budget (1 / 2 / 3 jobs per day) — surfaces ONLY the highest-value
//          roles worthy of deep bespoke tailoring today so users never drown in 20+ low-value JDs.

import { label, todayIso } from "../labels";
import { jobUrlKey } from "../operations";
import type { CoreStore, StoredRecord } from "../types";
import { getActiveCareerGoal } from "./goals";

export type TriageBucket = "focus_today" | "worth_eval" | "uncertain" | "low_priority";
export type TriageConfidence = "high" | "medium" | "low";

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
  has_tailored_resume: boolean;
  expired: boolean;
  duplicate_of_job_id: number | null;
  is_official_source: boolean;
}

export interface DailyTriageReport {
  daily_focus_limit: 1 | 2 | 3;
  total_saved_jobs: number;
  focus_today: TriagedJobItem[];
  worth_eval: TriagedJobItem[];
  uncertain: TriagedJobItem[];
  low_priority: TriagedJobItem[];
  estimated_token_savings_pct: number;
  summary: string;
}

const EXPIRED_JD_RE = /岗位已下线|职位已下线|职位已关闭|岗位已关闭|已停止招聘|停止投递|招聘已结束|position\s+(?:is\s+)?(?:closed|filled)|no\s+longer\s+accepting\s+applications|job\s+expired/i;
const SENIOR_ONLY_RE = /(?:[5-9]|1\d)\s*年以上(?:相关)?(?:工作)?经验|至少\s*[5-9]\s*年|(?:5|6|7|8|10)\+\s*years?\s+of\s+experience|(?:技术|研发|产品)?总监|VP\b|Principal\s+(?:Engineer|PM)|Staff\s+Engineer|架构师（P8|P9）/i;
const INTERN_OR_GRAD_RE = /实习|校招|应届|202[5-8]届|intern|new\s+grad|campus/i;
const RANK_UNCERTAIN_RE = /管培|综合岗|专项|方向待定|职级面议|level\s+tbd|open\s+level/i;
const OFFICIAL_CAREER_HOST_RE = /(?:^|\.)(?:jobs\.|careers\.|campus\.|join\.|hire\.|mokahr\.com$|zhiye\.com$|feishu\.cn$|greenhouse\.io$|lever\.co$|ashbyhq\.com$|workday\.com$|myworkdayjobs\.com$|bytedance\.com$|tencent\.com$|mihoyo\.com$|alibaba\.com$|alibabagroup\.com$|meituan\.com$|huawei\.com$|stripe\.com$|linear\.app$|notion\.so$|openai\.com$|anthropic\.com$)/i;

function splitTerms(values: readonly string[]): string[] {
  return [...new Set(
    values
      .flatMap((v) => String(v ?? "").toLowerCase().split(/[\s/+、，,·|()-]+/))
      .map((s) => s.trim())
      .filter((s) => s.length >= 2),
  )];
}

/** Extract negative preference keywords like "不看外包" -> ["外包"] */
function extractExcludedTerms(memories: readonly StoredRecord[]): string[] {
  const out: string[] = [];
  for (const m of memories) {
    if (m.confirmed === false || m.kind !== "preference") continue;
    const text = `${String(m.title ?? "")} ${String(m.body ?? "")}`;
    for (const match of text.matchAll(/(?:不看|不要|避免|拒绝|不投|排除)([\u4e00-\u9fffA-Za-z0-9]{2,10})/g)) {
      out.push(match[1].toLowerCase());
    }
  }
  return [...new Set(out)];
}

function isOfficialUrl(url: unknown): boolean {
  const raw = String(url ?? "").trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return OFFICIAL_CAREER_HOST_RE.test(host);
  } catch {
    return false;
  }
}

const TRACKING_PARAM_RE = /^(?:utm_|ref$|from$|share_id$|source$|spm$|channel$|fbclid$|gclid$)/i;

function canonicalJobUrlKey(url: unknown): string {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const kept = [...parsed.searchParams.entries()]
      .filter(([k]) => !TRACKING_PARAM_RE.test(k))
      .sort(([a], [b]) => a.localeCompare(b));
    parsed.search = "";
    for (const [k, v] of kept) parsed.searchParams.append(k, v);
    // hash 留给 jobUrlKey 判断：#/position/7783 这类 hash 路由是不同岗位，普通锚点它会丢掉（冷启动复测 2026-12-05：
    // 米哈游 7783 / 9912 被当成 9030 的重复，降进低优先）。
    return jobUrlKey(parsed.toString()) || parsed.toString().toLowerCase().replace(/\/+$/, "");
  } catch {
    return jobUrlKey(raw);
  }
}

function normalizedJobSignature(job: StoredRecord): string {
  const c = String(job.company ?? "").toLowerCase().replace(/[\s\-_/·・.,，。()（）【】[\]]+/g, "");
  const t = String(job.title ?? "").toLowerCase().replace(/[\s\-_/·・.,，。()（）【】[\]]+/g, "");
  return c && t ? `${c}::${t}` : "";
}

export async function runZeroTokenJobTriage(
  store: CoreStore,
  options: { dailyFocusLimit?: number; today?: string } = {},
): Promise<DailyTriageReport> {
  const limitRaw = Math.trunc(Number(options.dailyFocusLimit) || 1);
  const dailyFocusLimit = (limitRaw >= 3 ? 3 : limitRaw === 2 ? 2 : 1) as 1 | 2 | 3;
  const todayStr = options.today || todayIso();

  const [goal, profile, jobs, memories, docs, events] = await Promise.all([
    getActiveCareerGoal(store),
    store.first("profile"),
    store.all("job"),
    store.all("memory"),
    store.all("doc"),
    store.all("event"),
  ]);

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
  const confirmedMemories = memories.filter((m) => m.confirmed !== false && m.kind !== "preference");
  const excludedTerms = extractExcludedTerms(memories);

  const candidateIsJunior = INTERN_OR_GRAD_RE.test(
    `${String(profile?.target ?? "")} ${String(goal?.title ?? "")} ${(goal?.spec.target_roles ?? []).join(" ")}`,
  );

  const roleTerms = splitTerms([
    ...(goal?.spec.target_roles ?? []),
    ...(profile?.target ? [String(profile.target)] : []),
  ]);
  const focusTerms = splitTerms(goal?.spec.priority_focus ?? []);
  const memoryTerms = splitTerms(
    confirmedMemories.flatMap((m) => [String(m.title ?? ""), ...(Array.isArray(m.tags) ? m.tags.map(String) : [])]),
  ).slice(0, 40);
  const preferredCities = splitTerms(profile?.city ? [String(profile.city)] : []);

  // Duplicate detection across saved jobs (URL key OR exact company+title)
  const seenUrlOwner = new Map<string, number>();
  const seenSigOwner = new Map<string, number>();
  const orderedForDedup = [...savedJobs].sort((a, b) => a.id - b.id);
  const duplicateOf = new Map<number, number>();
  for (const job of orderedForDedup) {
    const uKey = canonicalJobUrlKey(job.url);
    const sig = normalizedJobSignature(job);
    if (uKey && seenUrlOwner.has(uKey)) {
      duplicateOf.set(job.id, seenUrlOwner.get(uKey)!);
      continue;
    }
    if (sig && seenSigOwner.has(sig)) {
      duplicateOf.set(job.id, seenSigOwner.get(sig)!);
      continue;
    }
    if (uKey) seenUrlOwner.set(uKey, job.id);
    if (sig) seenSigOwner.set(sig, job.id);
  }

  const triaged: TriagedJobItem[] = savedJobs.map((job) => {
    const titleHay = `${String(job.company ?? "")} ${String(job.title ?? "")}`.toLowerCase();
    const jdText = String(job.jd ?? "");
    const fullHay = `${titleHay} ${jdText} ${(Array.isArray(job.tags) ? job.tags.join(" ") : "")}`.toLowerCase();
    const cityHay = String(job.city ?? "").toLowerCase();

    let score = 40;
    const matchedSignals: string[] = [];
    const riskFlags: string[] = [];
    let hardRejected = false;
    let uncertainSignal = false;

    const dupId = duplicateOf.get(job.id) ?? null;
    if (dupId !== null) {
      hardRejected = true;
      score = 10;
      riskFlags.push(`与岗位 #${dupId} 重复`);
    }

    const deadlineStr = typeof job.deadline === "string" ? job.deadline.slice(0, 10) : "";
    const jobDeadlinePassed = Boolean(deadlineStr && /^\d{4}-\d{2}-\d{2}$/.test(deadlineStr) && deadlineStr < todayStr);
    const eventDeadlineStr = expiredEventDeadlineByJob.get(job.id) ?? "";
    const deadlinePassed = jobDeadlinePassed || Boolean(eventDeadlineStr);
    const expired = EXPIRED_JD_RE.test(fullHay) || deadlinePassed;
    if (expired) {
      hardRejected = true;
      score = Math.min(score, 15);
      riskFlags.push(deadlinePassed ? `投递已截止（${jobDeadlinePassed ? deadlineStr : eventDeadlineStr}）` : "岗位已下线/停止招聘");
    }

    // Official source boost
    const official = isOfficialUrl(job.url);
    if (official) {
      score += 5;
      matchedSignals.push("官方招聘来源");
    }

    // 1. Target role title alignment (up to +25)
    const roleHits = roleTerms.filter((t) => titleHay.includes(t));
    if (roleHits.length) {
      score += Math.min(25, roleHits.length * 12);
      matchedSignals.push(`方向命中：${roleHits.slice(0, 3).join("/")}`);
    }

    // 2. Goal priority focus alignment (up to +20)
    const focusHits = focusTerms.filter((t) => fullHay.includes(t));
    if (focusHits.length) {
      score += Math.min(20, focusHits.length * 10);
      matchedSignals.push(`重点能力命中：${focusHits.slice(0, 3).join("/")}`);
    }

    // 3. Confirmed memory overlap (up to +15)
    const memHits = memoryTerms.filter((t) => fullHay.includes(t));
    if (memHits.length) {
      score += Math.min(15, memHits.length * 4);
      matchedSignals.push(`已有 ${memHits.length} 项经历关键词对应`);
    }

    // 4. Preferred city match (+8)
    if (preferredCities.length && preferredCities.some((c) => cityHay.includes(c))) {
      score += 8;
      matchedSignals.push(`意向城市：${String(job.city)}`);
    }

    // 5. Existing LLM evaluation bonus/blend
    const llmScore = typeof job.score === "number" && Number.isFinite(job.score) ? job.score : null;
    if (llmScore !== null) {
      score = Math.round(score * 0.45 + llmScore * 0.55);
      matchedSignals.push(`已深评 ${llmScore} 分`);
    }

    // 6. Hard preference exclusions
    for (const bad of excludedTerms) {
      if (fullHay.includes(bad)) {
        hardRejected = true;
        score -= 35;
        riskFlags.push(`命中排除偏好「${bad}」`);
      }
    }

    // 7. Severe seniority mismatch for intern/new-grad targets
    if (candidateIsJunior && SENIOR_ONLY_RE.test(fullHay) && !INTERN_OR_GRAD_RE.test(fullHay)) {
      hardRejected = true;
      score -= 30;
      riskFlags.push("资历门槛明显高于当前校招/实习目标");
    }

    // 8. Uncertainty detection (NEVER silently reject when info is incomplete or rank/title is unclear!)
    if (!jdText.trim()) {
      uncertainSignal = true;
      riskFlags.push("缺少完整 JD 正文，建议补全后再决策");
    }
    if (RANK_UNCERTAIN_RE.test(fullHay)) {
      uncertainSignal = true;
      riskFlags.push("职级/方向表述宽泛，需人工或深度评估确认");
    }
    if (!hardRejected && score < 55 && (matchedSignals.length > 0 || !jdText.trim() || roleHits.length === 0)) {
      // No hard negative signal, yet weak/partial lexical match -> preserve as uncertain instead of silent drop!
      uncertainSignal = true;
      if (!riskFlags.some((f) => f.includes("缺少完整 JD") || f.includes("职级"))) {
        riskFlags.push("关键词匹配不充分但无硬性冲突，保留待确认以防误杀");
      }
    }

    score = Math.max(0, Math.min(100, Math.round(score)));
    const confidence: TriageConfidence = hardRejected
      ? "high"
      : uncertainSignal
        ? "low"
        : score >= 68
          ? "high"
          : "medium";

    return {
      job_id: job.id,
      label: label(job),
      company: String(job.company ?? ""),
      title: String(job.title ?? ""),
      city: String(job.city ?? ""),
      status: String(job.status ?? "saved"),
      triage_score: score,
      existing_llm_score: llmScore,
      bucket: hardRejected ? "low_priority" : uncertainSignal && score < 58 ? "uncertain" : "worth_eval",
      confidence,
      matched_signals: matchedSignals,
      risk_flags: riskFlags,
      has_tailored_resume: tailoredJobIds.has(job.id),
      expired,
      duplicate_of_job_id: dupId,
      is_official_source: official,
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
    } else if (focusToday.length < dailyFocusLimit && item.triage_score >= 55) {
      item.bucket = "focus_today";
      focusToday.push(item);
    } else {
      item.bucket = "worth_eval";
      worthEval.push(item);
    }
  }

  const savedTokensPct = savedJobs.length > 0
    ? Math.max(0, Math.round(((savedJobs.length - focusToday.length) / savedJobs.length) * 100))
    : 0;

  const summary = savedJobs.length === 0
    ? "当前没有待处理的「想投」岗位。"
    : `零 Token 初筛已评估 ${savedJobs.length} 个待投岗位：今日精修 ${focusToday.length} 个、待深评 ${worthEval.length} 个、不确定待确认 ${uncertain.length} 个（零静默误杀）、明确过滤 ${lowPriority.length} 个（节省约 ${savedTokensPct}% 深度评估 Token）。`;

  return {
    daily_focus_limit: dailyFocusLimit,
    total_saved_jobs: savedJobs.length,
    focus_today: focusToday,
    worth_eval: worthEval,
    uncertain,
    low_priority: lowPriority,
    estimated_token_savings_pct: savedTokensPct,
    summary,
  };
}
