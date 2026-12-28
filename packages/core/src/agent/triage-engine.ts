// Shared deterministic 0-Token triage engine (C01-C08).
// Single source of truth for triage.ts (batch) and ag-ui.ts (instant):
// scoring, hard screening rules, role-family guard, dedupe helpers and bucket assignment.
// Pure TypeScript — zero node:*, zero DOM, zero React, zero ICU-dependent Intl.Segmenter.

import { isJobExpiredText } from "../lead-policy";
import type { StoredRecord } from "../types";
import {
  GO_IDIOM_RE,
  KNOWN_CITIES,
  RANK_UNCERTAIN_RE,
  canonicalJobUrlKey,
  cityMatchesPreferred,
  classifyRoleFamily,
  degreeMeetsRequirement,
  extractExcludedTerms,
  extractLabeledSalaryText,
  extractPreferredCities,
  hasWordSafeMatch,
  isExecutiveTitle,
  isJuniorCandidateProfile,
  isLowInformationJd,
  isOfficialCareerUrl,
  isSeniorMismatch,
  isUnrelatedRoleFamily,
  matchRoleSignals,
  matchesExcludedTermNonNegated,
  normalizeCandidateDegree,
  normalizeCity,
  normalizeScreeningRules,
  normalizedJobSignature,
  parseCompanyMaxSize,
  parseInternDaysPerWeek,
  parseRequiredDegree,
  parseSalaryMonthlyRange,
  parseWorkSchedule,
  stripCityMentions,
  tokenizeBilingual,
  type ParsedSalary,
  type ParsedSchedule,
  type TriageReviewReason,
  type TriageScreeningRules,
  type TriageSignalLevel,
} from "./triage-rules";

export { normalizeScreeningRules };
export type { TriageScreeningRules, TriageSignalLevel };

export type TriageBucket = "focus_today" | "worth_eval" | "uncertain" | "low_priority";
export type TriageConfidence = "high" | "medium" | "low";
export type TriageExpiryKind = "date" | "text" | "manual" | null;

/** Unified `worth_eval` floor across batch triage and instant triage (spec: >= 58). */
export const WORTH_EVAL_MIN_SCORE = 58;

export const TECH_OR_PM_TITLE_RE = /(?:产品经理|产品助理|产品实习|产品策划|product\s+manager|\bpm\b|工程师|开发|研发|架构师|测试|运维|算法|数据|engineer|developer|architect|管培)/i;
export const OUTSOURCE_TERMS = ["外包", "驻场", "劳务派遣", "OD外包"] as const;

export const SKILL_PATTERNS: Array<[RegExp, string]> = [
  [/\bgo(?:lang)?\b/i, "Go"],
  [/\bpython\b/i, "Python"],
  [/\bjava\b/i, "Java"],
  [/\btypescript\b|\bts\b/i, "TypeScript"],
  [/\breact\b/i, "React"],
  [/\bc\+\+\b|\bcpp\b/i, "C++"],
  [/\brust\b/i, "Rust"],
  [/agent|智能体/i, "AI Agent"],
  [/llm|大模型/i, "LLM"],
  [/rag|检索增强/i, "RAG"],
  [/mcp|tool\s*call|工具链/i, "工具链/MCP"],
  [/高并发|分布式|微服务/i, "高并发/分布式"],
  [/评测|eval|benchmark/i, "评测体系"],
  [/sql|mysql|postgres|redis|消息队列|kafka/i, "存储与中间件"],
  [/产品经理|需求分析|增长|商业化/i, "产品设计"],
  [/算法|pytorch|rlhf|微调|推理优化|kv\s*cache/i, "算法/推理优化"],
];

export function extractSkillSignals(text: string): string[] {
  const cleaned = String(text ?? "").replace(GO_IDIOM_RE, " ");
  return SKILL_PATTERNS.filter(([re]) => re.test(cleaned)).map(([, name]) => name);
}

// ---------------------------------------------------------------------------
// Shared context construction (signal level, terms, rules) — used by both engines
// ---------------------------------------------------------------------------

export interface TriageGoalLike {
  title?: unknown;
  spec?: {
    target_roles?: readonly string[];
    priority_focus?: readonly string[];
  } | null;
}

export interface BuildTriageContextInput {
  goal?: TriageGoalLike | null;
  profile?: StoredRecord | null;
  memories: readonly StoredRecord[];
  rules: Required<TriageScreeningRules>;
  today: string;
  /** Present only when caller explicitly overrides profile.target (preview dry-run / target_roles patch). */
  overrideTargetRoles?: readonly string[];
  /** Present only for read-only preview: simulated profile.city. */
  overrideProfileCity?: string | null;
}

export interface TriageEngineContext {
  today: string;
  rules: Required<TriageScreeningRules>;
  signalLevel: TriageSignalLevel;
  candidateIsJunior: boolean;
  roleTerms: string[];
  focusTerms: string[];
  memoryTerms: string[];
  preferredCities: string[];
  excludedTerms: string[];
  profileDegree: unknown;
  profileHaystack: string;
}

export function buildTriageContext(input: BuildTriageContextInput): TriageEngineContext {
  const { goal, profile, memories, rules, today } = input;
  const confirmedNonPref = memories.filter((memory) => memory.confirmed !== false && memory.kind !== "preference");
  const goalRoles = (goal?.spec?.target_roles ?? []).map((role) => String(role ?? "").trim()).filter(Boolean);
  const priorityFocus = (goal?.spec?.priority_focus ?? []).map((term) => String(term ?? "").trim()).filter(Boolean);

  const hasGoal = Boolean(goal && (goalRoles.length > 0 || priorityFocus.length > 0));
  const hasOverrideRoles = input.overrideTargetRoles !== undefined;
  const overrideRoles = hasOverrideRoles
    ? (input.overrideTargetRoles ?? []).map((role) => String(role ?? "").trim()).filter(Boolean)
    : undefined;
  const hasTarget = hasOverrideRoles
    ? overrideRoles!.length > 0
    : Boolean(String(profile?.target ?? "").trim());
  const hasMemories = confirmedNonPref.length > 0;
  const hasPreferenceMemory = memories.some((memory) => memory.confirmed !== false && memory.kind === "preference");
  const effectiveProfileCity = input.overrideProfileCity !== undefined
    ? String(input.overrideProfileCity ?? "")
    : String(profile?.city ?? "");
  const hasCity = Boolean(effectiveProfileCity.trim() || rules.preferred_cities.length > 0);
  const hasProfileDetails = [profile?.name, profile?.degree, profile?.school, profile?.major, profile?.about, profile?.stage, profile?.grad_year]
    .some((value) => String(value ?? "").trim().length > 0);
  const hasRules = Boolean(
    rules.min_monthly_salary !== null
    || rules.max_monthly_salary !== null
    || rules.min_daily_intern_salary !== null
    || rules.work_schedule !== "any"
    || (rules.candidate_degree !== null && rules.candidate_degree !== "none")
    || rules.max_intern_days_per_week !== null
    || rules.min_company_size !== null
    || rules.excluded_terms.length > 0,
  );
  const signalLevel: TriageSignalLevel = (hasGoal || hasTarget) && hasMemories
    ? "full"
    : hasGoal || hasTarget || hasMemories || hasPreferenceMemory || hasCity || hasRules || hasProfileDetails
      ? "partial"
      : "none";

  const effectiveProfileTarget = hasOverrideRoles
    ? overrideRoles!.join(" ")
    : String(profile?.target ?? "");
  const candidateIsJunior = isJuniorCandidateProfile({
    target: effectiveProfileTarget,
    targetRoles: goalRoles,
    degree: profile?.degree,
    stage: profile?.stage,
    gradYear: profile?.grad_year,
    goalTitle: goal?.title,
    today,
  });

  const roleTerms = [
    ...goalRoles,
    ...(hasOverrideRoles ? overrideRoles! : (profile?.target ? [String(profile.target)] : [])),
  ].map(stripCityMentions).filter(Boolean);
  const isCityTerm = (term: string): boolean => KNOWN_CITIES.includes(normalizeCity(term));
  const focusTerms = tokenizeBilingual(priorityFocus.map(stripCityMentions)).filter((term) => !isCityTerm(term));
  const memoryTerms = tokenizeBilingual(
    confirmedNonPref.flatMap((memory) => [
      String(memory.title ?? ""),
      ...(Array.isArray(memory.tags) ? memory.tags.map(String) : []),
    ]).map(stripCityMentions),
  ).filter((term) => !isCityTerm(term)).slice(0, 40);
  const preferredCities = rules.preferred_cities.length > 0
    ? [...rules.preferred_cities]
    : extractPreferredCities(effectiveProfileCity);
  const excludedTerms = extractExcludedTerms(memories, rules);
  const profileHaystack = [
    profile?.target,
    profile?.city,
    profile?.about,
    profile?.major,
    goal?.title,
    ...confirmedNonPref.map((memory) => `${String(memory.title ?? "")} ${String(memory.body ?? "")} ${Array.isArray(memory.tags) ? memory.tags.map(String).join(" ") : ""}`),
  ].filter(Boolean).join(" ").toLowerCase();

  return {
    today,
    rules,
    signalLevel,
    candidateIsJunior,
    roleTerms,
    focusTerms,
    memoryTerms,
    preferredCities,
    excludedTerms,
    profileDegree: profile?.degree,
    profileHaystack,
  };
}

// ---------------------------------------------------------------------------
// Shared dedupe helpers (URL hash routes + city/recruit-batch aware signatures)
// ---------------------------------------------------------------------------

export interface DedupeCandidate {
  id?: number;
  url?: unknown;
  company?: unknown;
  title?: unknown;
  city?: unknown;
  posting?: unknown;
  recruit_batch?: unknown;
}

export interface DedupeKeys {
  urlKey: string;
  signature: string;
  signatureWithoutCity: string;
}

export function dedupeJobKeys(job: DedupeCandidate): DedupeKeys {
  return {
    urlKey: canonicalJobUrlKey(job.url),
    signature: normalizedJobSignature(job),
    signatureWithoutCity: normalizedJobSignature({
      company: job.company,
      title: job.title,
      city: "",
      posting: job.posting,
      recruit_batch: job.recruit_batch,
    }),
  };
}

/** Primary dedupe group key: canonical URL (hash-route safe) or normalized company+title+city+batch signature. */
export function dedupeJobGroupKey(job: DedupeCandidate): string {
  const keys = dedupeJobKeys(job);
  if (keys.urlKey) return `url:${keys.urlKey}`;
  if (keys.signature) return `sig:${keys.signature}`;
  return typeof job.id === "number" ? `id:${job.id}` : "";
}

/** Given jobs already ranked by preference (non-expired > official > preferred city > longer JD > lower id), map duplicate id → primary id. */
export function buildDuplicateMap<T extends DedupeCandidate & { id: number }>(
  rankedJobs: readonly T[],
): Map<number, number> {
  const seenUrlOwner = new Map<string, number>();
  const seenSigOwner = new Map<string, number>();
  const duplicateOf = new Map<number, number>();
  for (const job of rankedJobs) {
    const keys = dedupeJobKeys(job);
    if (keys.urlKey && seenUrlOwner.has(keys.urlKey)) {
      duplicateOf.set(job.id, seenUrlOwner.get(keys.urlKey)!);
      continue;
    }
    if (keys.signature && seenSigOwner.has(keys.signature)) {
      duplicateOf.set(job.id, seenSigOwner.get(keys.signature)!);
      continue;
    }
    if (keys.urlKey) seenUrlOwner.set(keys.urlKey, job.id);
    if (keys.signature) seenSigOwner.set(keys.signature, job.id);
  }
  return duplicateOf;
}

/** Find an existing job matching a candidate (instant triage). Falls back to cityless signature when candidate city is unknown. */
export function findDuplicateJobId(
  candidate: DedupeCandidate,
  existingJobs: readonly (DedupeCandidate & { id: number })[],
): number | null {
  const input = dedupeJobKeys(candidate);
  const inputHasCity = normalizeCity(candidate.city) !== "";
  const citylessTarget = !inputHasCity ? input.signatureWithoutCity : "";
  for (const job of existingJobs) {
    const keys = dedupeJobKeys(job);
    if (input.urlKey && keys.urlKey && keys.urlKey === input.urlKey) return job.id;
    if (input.signature && keys.signature && keys.signature === input.signature) return job.id;
    if (citylessTarget && keys.signatureWithoutCity && keys.signatureWithoutCity === citylessTarget) return job.id;
  }
  return null;
}

export function isJobExpiredForDedupe(
  job: DedupeCandidate & { title?: unknown; jd?: unknown; lead_status?: unknown; closed?: unknown; deadline?: unknown },
  todayStr: string,
  expiredEventDeadlineByJob?: ReadonlyMap<number, string>,
): boolean {
  const dl = typeof job.deadline === "string" ? job.deadline.slice(0, 10) : "";
  if (dl && /^\d{4}-\d{2}-\d{2}$/.test(dl) && dl < todayStr) return true;
  if (typeof job.id === "number" && expiredEventDeadlineByJob?.has(job.id)) return true;
  if (job.lead_status === "stale") return true;
  if (job.closed === true) return true;
  return isJobExpiredText(`${String(job.title ?? "")}\n${String(job.jd ?? "")}`).expired;
}

// ---------------------------------------------------------------------------
// Shared per-job scoring, hard screening rules, role-family guard & bucketing
// ---------------------------------------------------------------------------

export interface TriageJobCandidate {
  company?: unknown;
  title?: unknown;
  city?: unknown;
  jd?: unknown;
  tags?: unknown;
  url?: unknown;
  posting?: unknown;
  lead_status?: unknown;
  lead_evidence?: unknown;
  closed?: unknown;
  /** Legacy job.deadline (YYYY-MM-DD...) if present. */
  deadline?: unknown;
  /** True when caller already determined a deadline event / date is passed. */
  deadline_passed?: boolean;
  /** Deadline label for risk evidence when `deadline_passed` is true. */
  deadline_label?: string;
  event_deadline_label?: string;
  triage_override?: unknown;
  duplicate_of_job_id?: number | null;
  llm_score?: number | null;
  /**
   * Instant-only cold-start branch preserved from ag-ui-recap.test.ts:
   * empty workspace + official source + >=3 concrete skill signals scores >= 80.
   * Warm workspaces and batch triage leave this false/undefined and share identical scoring.
   */
  rich_cold_start?: boolean;
}

export interface TriageEvaluation {
  score: number;
  bucket: TriageBucket;
  confidence: TriageConfidence;
  matched_signals: string[];
  risk_flags: string[];
  review_reasons: TriageReviewReason[];
  hard_rejected: boolean;
  rescued: boolean;
  expired: boolean;
  expiry_kind: TriageExpiryKind;
  expiry_evidence: string | null;
  duplicate_of_job_id: number | null;
  is_official_source: boolean;
  salary_parsed: ParsedSalary | null;
  salary_summary: string | null;
  schedule_signal: ParsedSchedule;
  uncertain_signal: boolean;
}

export function scoreAndBucketJob(candidate: TriageJobCandidate, context: TriageEngineContext): TriageEvaluation {
  const companyStr = String(candidate.company ?? "");
  const titleStr = String(candidate.title ?? "");
  const cityStr = String(candidate.city ?? "");
  const jdText = String(candidate.jd ?? "");
  const tags = Array.isArray(candidate.tags) ? candidate.tags.map(String) : [];
  const tagsText = tags.join(" ");
  const titleCompanyTags = `${companyStr} ${titleStr} ${tagsText}`;
  const fullHay = `${companyStr} ${titleStr} ${jdText} ${tagsText}`;
  const posting = candidate.posting && typeof candidate.posting === "object" && !Array.isArray(candidate.posting)
    ? candidate.posting as Record<string, unknown>
    : {};
  const rules = context.rules;
  const signalLevel = context.signalLevel;
  const richColdStart = candidate.rich_cold_start === true;
  const rescueRequested = candidate.triage_override === "rescue";
  const official = isOfficialCareerUrl(candidate.url);
  const dupId = typeof candidate.duplicate_of_job_id === "number" ? candidate.duplicate_of_job_id : null;

  let score = richColdStart ? 62 : 40;
  const matchedSignals: string[] = [];
  const riskFlags: string[] = [];
  const reviewReasons: TriageReviewReason[] = [];
  let hardRejected = false;
  let uncertainSignal = false;
  let rescued = false;
  let softHardBlocked = false;
  let excludedHardHit = false;

  if (dupId !== null) {
    hardRejected = true;
    riskFlags.push(`与岗位 #${dupId} 重复`);
  }

  // C01: Canonical expiry check with expiry_kind (date/manual cannot be rescued; text can be rescued)
  const leadStatus = candidate.lead_status === "stale" || candidate.lead_status === "needs_review" ? candidate.lead_status : null;
  const leadEvidence = Array.isArray(candidate.lead_evidence) ? candidate.lead_evidence.map(String).filter(Boolean) : [];
  const deadlineStr = typeof candidate.deadline === "string" ? candidate.deadline.slice(0, 10) : "";
  const jobDeadlinePassed = Boolean(deadlineStr && /^\d{4}-\d{2}-\d{2}$/.test(deadlineStr) && deadlineStr < context.today);
  const eventDeadlineStr = String(candidate.event_deadline_label ?? "");
  const deadlinePassed = candidate.deadline_passed === true || jobDeadlinePassed || Boolean(eventDeadlineStr);
  const deadlineLabel = candidate.deadline_label || (jobDeadlinePassed ? deadlineStr : eventDeadlineStr);
  const jdExpiry = isJobExpiredText(`${titleStr}\n${jdText}`);
  const expired = leadStatus === "stale" || candidate.closed === true || jdExpiry.expired || deadlinePassed;
  const expiryKind: TriageExpiryKind = deadlinePassed
    ? "date"
    : jdExpiry.expired
      ? "text"
      : leadStatus === "stale" || candidate.closed === true
        ? "manual"
        : null;
  if (expired) {
    if (expiryKind === "text" && rescueRequested && dupId === null) {
      rescued = true;
      softHardBlocked = true;
      reviewReasons.push("rescued_override");
      riskFlags.push(jdExpiry.evidence
        ? `原 JD 含疑似失效文案（已人工捞回）：${jdExpiry.evidence.slice(0, 80)}`
        : "原 JD 含疑似失效文案（已人工捞回）");
    } else {
      hardRejected = true;
      if (deadlinePassed) {
        riskFlags.push(`投递已截止（${deadlineLabel}）`);
      } else if (leadStatus === "stale" && leadEvidence.length) {
        riskFlags.push(`线索已失效：${leadEvidence[0].slice(0, 48)}`);
      } else if (candidate.closed === true) {
        riskFlags.push("岗位已关闭");
      } else {
        riskFlags.push("岗位已下线/已招满/停止招聘");
      }
    }
  }

  if (official) {
    score += 5;
    matchedSignals.push("官方招聘来源");
  }

  const roleFamily = classifyRoleFamily(titleStr);
  const titleTechHead = titleStr.replace(/[（(][^（）()]*[）)]/g, " ").split(/[-—–|]/)[0]?.trim() || titleStr;
  const roleFamilyIsUnrelated = roleFamily === "sales" || roleFamily === "customer_service" || roleFamily === "hospitality" || roleFamily === "labor";
  const hasTechOrPmTitle = roleFamily === "pm" || roleFamily === "engineering" || roleFamily === "data_algo" || roleFamily === "design" || roleFamily === "broad"
    || (!roleFamilyIsUnrelated && TECH_OR_PM_TITLE_RE.test(titleTechHead));

  const roleMatch = matchRoleSignals(context.roleTerms, titleStr, `${jdText} ${tagsText}`);
  const primaryRoleHits = [...new Set([...roleMatch.titleHits, ...roleMatch.clusterHits])];
  if (primaryRoleHits.length) {
    score += Math.min(26, 14 + Math.max(0, primaryRoleHits.length - 1) * 6);
    matchedSignals.push(`方向命中：${primaryRoleHits.slice(0, 3).join("/")}`);
  } else if (roleMatch.jdSupportHits.length) {
    score += Math.min(12, roleMatch.jdSupportHits.length * 6);
    matchedSignals.push(`正文方向词命中：${roleMatch.jdSupportHits.slice(0, 3).join("/")}`);
  }

  const focusHits = context.focusTerms.filter((term) => hasWordSafeMatch(fullHay, term));
  if (focusHits.length) {
    score += Math.min(20, focusHits.length * 10);
    matchedSignals.push(`重点能力命中：${focusHits.slice(0, 3).join("/")}`);
  }

  const memHits = context.memoryTerms.filter((term) => hasWordSafeMatch(fullHay, term));
  if (memHits.length) {
    score += Math.min(15, memHits.length * 4);
    matchedSignals.push(`已有 ${memHits.length} 项经历关键词对应`);
  }

  if (context.preferredCities.length && cityMatchesPreferred(cityStr, context.preferredCities)) {
    score += 8;
    matchedSignals.push(`意向城市：${cityStr}`);
  }

  // Instant-only cold-start branch (ag-ui-recap.test.ts): rich official JD with concrete tech skills.
  if (richColdStart) {
    const coldSkills = extractSkillSignals(`${companyStr} ${titleStr} ${jdText} ${String(candidate.url ?? "")}`);
    if (coldSkills.length) {
      score += Math.min(18, coldSkills.length * 5);
      matchedSignals.push(`核心技术栈：${coldSkills.slice(0, 3).join(" / ")}`);
    }
    if (cityStr && cityStr !== "城市待确认") {
      score += 4;
      matchedSignals.push(`工作地点：${cityStr}`);
    }
    if (/实习|校招|应届|202[5-8]届|\bintern(?:ship)?\b|\bnew\s+grad\b|\bcampus\b/i.test(`${titleStr} ${jdText} ${String(candidate.url ?? "")}`)) {
      score += 7;
      matchedSignals.push("校招 / 实习通道明确");
    }
  }

  const llmScore = typeof candidate.llm_score === "number" && Number.isFinite(candidate.llm_score) ? candidate.llm_score : null;
  if (llmScore !== null) {
    score = Math.round(score * 0.45 + llmScore * 0.55);
    matchedSignals.push(`已深评 ${llmScore} 分`);
  }

  const applyRescuableReject = (flag: string): boolean => {
    if (rescueRequested && dupId === null && expiryKind !== "date" && expiryKind !== "manual") {
      rescued = true;
      softHardBlocked = true;
      reviewReasons.push("rescued_override");
      riskFlags.push(`${flag}（已人工捞回）`);
      return false;
    }
    hardRejected = true;
    riskFlags.push(flag);
    return true;
  };

  // Negation-aware excluded terms: title/company/tags hard reject; JD body only -> soft review.
  for (const bad of context.excludedTerms) {
    if (matchesExcludedTermNonNegated(titleCompanyTags, bad)) {
      if (applyRescuableReject(`命中排除偏好「${bad}」`)) excludedHardHit = true;
    } else if (matchesExcludedTermNonNegated(jdText, bad)) {
      reviewReasons.push("excluded_body_mention");
      uncertainSignal = true;
      riskFlags.push(`正文提及排除偏好「${bad}」（待复核）`);
    }
  }

  // Default outsource/staffing warning (soft, capped) — shared by batch & instant.
  const defaultOutsource = OUTSOURCE_TERMS.some((term) =>
    matchesExcludedTermNonNegated(`${titleCompanyTags} ${jdText}`, term),
  );
  if (defaultOutsource) riskFlags.push("疑似外包/驻场岗位（默认标红提示）");

  // Seniority mismatch (junior gate + executive risk warning for non-junior / cold-start)
  const coldStart = signalLevel === "none";
  const seniorMismatch = !coldStart && isSeniorMismatch(titleStr, jdText, context.candidateIsJunior);
  const coldSeniorMismatch = coldStart && isSeniorMismatch(titleStr, jdText, true);
  const executiveRisk = !context.candidateIsJunior && isExecutiveTitle(titleStr);
  const coldSenior = coldStart && (coldSeniorMismatch || executiveRisk);
  if (seniorMismatch) {
    applyRescuableReject("资历门槛明显高于当前校招/实习目标");
  } else if (executiveRisk || coldSeniorMismatch) {
    reviewReasons.push("seniority_risk");
    riskFlags.push(executiveRisk ? "高管/总监级岗位，请确认职级匹配" : "资历门槛明显高于当前校招/实习目标");
  }

  // Pure unrelated role-family head-noun guard (preserves PM/Eng titles like "AI 销售赋能产品经理")
  const pureSalesOrUnrelated = isUnrelatedRoleFamily(titleStr, context.roleTerms) && !hasTechOrPmTitle;
  const coldUnrelated = pureSalesOrUnrelated && signalLevel === "none";
  if (pureSalesOrUnrelated && signalLevel !== "none") {
    applyRescuableReject("岗位职能与当前技术/产品目标明显不符");
  }

  // CN recruitment rules (C08)
  const salaryLabeled = extractLabeledSalaryText(posting.salary, jdText);
  const salaryInfo = parseSalaryMonthlyRange(salaryLabeled);
  const salarySummary = salaryInfo.raw ? salaryInfo.raw.slice(0, 24) : null;
  const hasMonthlyBound = rules.min_monthly_salary !== null || rules.max_monthly_salary !== null;
  const hasDailyBound = rules.min_daily_intern_salary !== null;
  if (hasDailyBound && salaryInfo.unit === "daily" && salaryInfo.minDaily !== null) {
    if (salaryInfo.maxDaily !== null && salaryInfo.maxDaily < rules.min_daily_intern_salary!) {
      applyRescuableReject(`日薪上限 ${salaryInfo.maxDaily} 低于底线 ${rules.min_daily_intern_salary}`);
    } else if (salaryInfo.minDaily < rules.min_daily_intern_salary!) {
      reviewReasons.push("salary_ambiguous");
      uncertainSignal = true;
      riskFlags.push(salaryInfo.maxDaily === null
        ? `日薪起步 ${salaryInfo.minDaily} 低于底线 ${rules.min_daily_intern_salary}，无明确上限，保留待确认`
        : `日薪区间跨过底线 ${rules.min_daily_intern_salary}，保留待确认`);
    }
  } else if (hasMonthlyBound) {
    if (salaryInfo.ambiguous || salaryInfo.unit === "annual" || (salaryInfo.unit === "daily" && salaryInfo.currency === "CNY")) {
      reviewReasons.push("salary_ambiguous");
      uncertainSignal = true;
      riskFlags.push(
        salaryInfo.unit === "daily"
          ? "日薪制未折算月薪，保留待确认"
          : salaryInfo.unit === "annual"
            ? "年薪制未按月薪折算，保留待确认"
            : "外币/面议表述需人工换算，保留待确认",
      );
    } else if (salaryInfo.currency === "CNY" && salaryInfo.minMonthly !== null) {
      if (salaryInfo.maxMonthly !== null && rules.min_monthly_salary !== null && salaryInfo.maxMonthly < rules.min_monthly_salary) {
        applyRescuableReject(`月薪上限 ${salaryInfo.maxMonthly} 低于底线 ${rules.min_monthly_salary}`);
      } else if (rules.min_monthly_salary !== null && salaryInfo.minMonthly < rules.min_monthly_salary) {
        reviewReasons.push("salary_ambiguous");
        uncertainSignal = true;
        riskFlags.push(salaryInfo.maxMonthly === null
          ? `月薪起步 ${salaryInfo.minMonthly} 低于底线 ${rules.min_monthly_salary}，无明确上限，保留待确认`
          : `月薪区间跨过底线 ${rules.min_monthly_salary}，保留待确认`);
      }
      if (rules.max_monthly_salary !== null && salaryInfo.minMonthly > rules.max_monthly_salary) {
        applyRescuableReject(`月薪下限 ${salaryInfo.minMonthly} 高于上限 ${rules.max_monthly_salary}`);
      }
    }
  } else if (hasDailyBound) {
    // Only a daily floor configured: monthly/annual/negotiable/foreign/unknown all need soft review.
    reviewReasons.push("salary_ambiguous");
    uncertainSignal = true;
    riskFlags.push(
      salaryInfo.ambiguous || (salaryInfo.currency !== "CNY" && salaryInfo.currency !== "UNKNOWN")
        ? "外币/面议表述需人工换算，保留待确认"
        : salaryInfo.unit === "monthly" || salaryInfo.unit === "annual"
          ? "月薪/年薪制未按日薪折算，保留待确认"
          : "薪资信息未明确日薪口径，保留待确认",
    );
  }

  const sched = parseWorkSchedule(jdText);
  if (sched.conflict) {
    reviewReasons.push("schedule_ambiguous");
    uncertainSignal = true;
    riskFlags.push(`作息表述冲突（${sched.evidence ?? "待核实"}），保留待确认`);
  } else if (rules.work_schedule !== "any") {
    if (rules.work_schedule === "prefer_double_rest") {
      if (sched.status === "double_rest") {
        score += 4;
        matchedSignals.push("双休保障");
      } else if (sched.status === "single_rest" || sched.status === "alternate_rest") {
        score -= 6;
        riskFlags.push(`作息提示：${sched.evidence ?? "非双休"}`);
      }
    } else if (sched.status === "shift_uncertain") {
      reviewReasons.push("schedule_ambiguous");
      uncertainSignal = true;
      riskFlags.push(`作息表述冲突或轮班（${sched.evidence ?? "待核实"}），保留待确认`);
    } else if (sched.status === "single_rest" && (rules.work_schedule === "require_double_rest" || rules.work_schedule === "no_single_rest")) {
      applyRescuableReject(`作息不符：${sched.evidence ?? "单休"}`);
    } else if (sched.status === "alternate_rest" && (rules.work_schedule === "require_double_rest" || rules.work_schedule === "no_alternate_rest")) {
      applyRescuableReject(`作息不符：${sched.evidence ?? "大小周"}`);
    } else if (sched.status === "unknown" && rules.work_schedule === "require_double_rest") {
      reviewReasons.push("schedule_ambiguous");
      uncertainSignal = true;
      riskFlags.push("作息表述不明确，保留待确认");
    }
  }

  const effectiveCandidateDegree = rules.candidate_degree ?? normalizeCandidateDegree(context.profileDegree);
  const degText = [String(posting.education ?? posting.degree ?? ""), jdText].filter(Boolean).join("\n");
  const deg = parseRequiredDegree(degText);
  if (effectiveCandidateDegree && effectiveCandidateDegree !== "none") {
    if (deg.required !== "none" && !degreeMeetsRequirement(effectiveCandidateDegree, deg.required)) {
      applyRescuableReject(`学历硬要求（${deg.required}）高于当前设定`);
    } else if (deg.preferred && !degreeMeetsRequirement(effectiveCandidateDegree, deg.preferred)) {
      riskFlags.push(`提示：${deg.preferred}优先（非硬要求）`);
    }
  }

  if (rules.max_intern_days_per_week !== null) {
    const days = parseInternDaysPerWeek(jdText);
    if (days !== null && days > rules.max_intern_days_per_week) {
      applyRescuableReject(`要求每周到岗 ${days} 天，超过上限 ${rules.max_intern_days_per_week} 天`);
    }
  }

  if (rules.min_company_size !== null) {
    const postingSize = String(posting.company_size ?? posting.size ?? "").trim();
    const maxSize = parseCompanyMaxSize(postingSize) ?? parseCompanyMaxSize(jdText, { allowBare: false });
    if (maxSize !== null && maxSize < rules.min_company_size) {
      applyRescuableReject(`公司规模上限 ${maxSize} 人，低于下限 ${rules.min_company_size} 人`);
    }
  }

  // Cold-start protection: never dump unknown active JDs into low_priority.
  if (signalLevel === "none" && !richColdStart && !expired && dupId === null && !excludedHardHit) {
    reviewReasons.push("cold_start");
    uncertainSignal = true;
    if (!riskFlags.length) riskFlags.push("尚未填写职业目标或经历，暂按待确认保留（不会误删）");
  }

  let jdInfoText = jdText;
  if (companyStr && companyStr !== "待确认公司") jdInfoText = jdInfoText.split(companyStr).join(" ");
  if (titleStr && titleStr !== "校招 / 实习目标岗位") jdInfoText = jdInfoText.split(titleStr).join(" ");
  if (!jdText.trim()) {
    reviewReasons.push("missing_jd");
    uncertainSignal = true;
    riskFlags.push("缺少完整 JD 正文，建议补全后再决策");
  } else if (isLowInformationJd(jdInfoText)) {
    reviewReasons.push("short_jd");
    uncertainSignal = true;
    riskFlags.push("JD 较短，信息不足以判断，建议补全正文");
  }
  if (RANK_UNCERTAIN_RE.test(titleStr) || RANK_UNCERTAIN_RE.test(jdText) || /方向待定|职级面议|level\s+tbd|open\s+level/i.test(jdText)) {
    reviewReasons.push("ambiguous_title");
    uncertainSignal = true;
    riskFlags.push("职级/方向表述宽泛，需人工或深度评估确认");
  }

  const anyDomainSignal = primaryRoleHits.length > 0 || roleMatch.jdSupportHits.length > 0 || focusHits.length > 0 || memHits.length > 0;
  const directionUnknown = !hardRejected
    && !softHardBlocked
    && signalLevel !== "none"
    && jdText.trim().length >= 35
    && !anyDomainSignal
    && !reviewReasons.includes("ambiguous_title")
    && !hasTechOrPmTitle;
  if (directionUnknown) {
    reviewReasons.push("direction_unknown");
    uncertainSignal = true;
    riskFlags.push("方向未识别：未命中当前目标或经历关键词，暂归入待确认");
  }

  const partialWithoutSignal = signalLevel === "partial" && !context.profileHaystack.trim();
  const noDomainMatch = signalLevel !== "none" && !anyDomainSignal;

  if (dupId !== null) {
    score = Math.min(score, 10);
  } else if (expired && !rescued) {
    score = Math.min(score, 15);
  } else if (hardRejected) {
    score = Math.min(score - (excludedHardHit ? 25 : 0), 35);
  } else if (defaultOutsource) {
    score = Math.min(score, 35);
  } else if (coldSenior || coldUnrelated) {
    score = Math.min(score, 35);
  }
  if (partialWithoutSignal) score = Math.min(score, 50);
  if (noDomainMatch) score = Math.min(score, 50);
  score = Math.max(0, Math.min(100, Math.round(score)));

  const allowedCats = new Set(rules.allow_review_categories);
  const blockingReasons = reviewReasons.filter((reason) => {
    if (reason === "rescued_override") return false;
    if (reason === "cold_start") return true;
    return !allowedCats.has(reason);
  });

  let bucket: TriageBucket;
  if (hardRejected) {
    bucket = "low_priority";
  } else if (blockingReasons.length > 0) {
    bucket = "uncertain";
  } else if (score >= WORTH_EVAL_MIN_SCORE) {
    bucket = "worth_eval";
  } else {
    bucket = "uncertain";
  }

  const confidence: TriageConfidence = hardRejected
    ? "high"
    : bucket === "uncertain" || uncertainSignal
      ? "low"
      : score >= 68
        ? "high"
        : "medium";

  return {
    score,
    bucket,
    confidence,
    matched_signals: matchedSignals,
    risk_flags: [...new Set(riskFlags)],
    review_reasons: [...new Set(reviewReasons)],
    hard_rejected: hardRejected,
    rescued,
    expired,
    expiry_kind: expiryKind,
    expiry_evidence: jdExpiry.evidence,
    duplicate_of_job_id: dupId,
    is_official_source: official,
    salary_parsed: salaryInfo.raw || salaryInfo.currency !== "UNKNOWN" ? salaryInfo : null,
    salary_summary: salarySummary,
    schedule_signal: sched,
    uncertain_signal: uncertainSignal,
  };
}

/**
 * Shared daily-focus promotion rule: a `worth_eval` job can move into `focus_today`
 * only when it meets the unified floor and has no salary ambiguity.
 */
export function applyFocusTodayBucket(item: {
  bucket: TriageBucket;
  triage_score: number;
  review_reasons: readonly string[];
  confidence?: TriageConfidence;
}): boolean {
  if (item.bucket !== "worth_eval") return false;
  if (item.triage_score < WORTH_EVAL_MIN_SCORE) return false;
  if (item.review_reasons.includes("salary_ambiguous")) return false;
  item.bucket = "focus_today";
  if (item.confidence !== undefined) item.confidence = item.triage_score >= 68 ? "high" : "medium";
  return true;
}
