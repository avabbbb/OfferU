// P0 Perceptible Automation: Inbox Zero for Job Search (MASTER GOAL V3):
// Incrementally reads connected mailbox (via existing MailClient + cursor) OR parses pasted
// job emails -> classifies intent (offer / rejection / cancellation / reschedule / interview /
// test / receipt / deadline / followup / irrelevant) -> resolves company+role with strict
// ambiguity protection (0 silent mis-matches), normalizes timezones, deduplicates by email_id
// and content fingerprint, advances job status forward-only, updates/cancels/creates events,
// and returns a human-visible Perceptible Automation Feed with original email evidence quotes
// & 1-click Undo change IDs.

import { JOB_ORDER, JOB_STATUS, label, plain, stable, USER_ACTOR } from "../labels";
import { MAIL_ACTOR, saveRecord, undoChange } from "../operations";
import { companyKey, newBatchId } from "../job-identity";
import type { MailAttachmentMeta, MailClient, MailSummary } from "../mail/account";
import { mailHtmlText, mailLinks } from "../mail/tool";
import { extractMailBody, type MailBodyExtraction, type MailBodyPolicy } from "../mail/body-extractor";
import {
  extractEmailWithAI,
  newMailAiUsage,
  triageEmails,
  type EmailEvidence,
  type EmailExtractionAIOutput,
  type MailAiBudget,
  type MailAiUsage,
  type Stage1Verdict,
} from "../mail/classifier";
import { cleanCompany, cleanRole, hasOfferEvidence, hasRejectionEvidence, isRoleShaped, mailEmailKey, normalizeMessageId, validateExtraction, type MailEvidenceSource } from "../mail/validator";
import { CoreError, type CoreContext, type CoreStore, type JobStatus, type StoredRecord } from "../types";
import { extractJsonPayload, wrapUntrustedExternalContent, type ReasoningEngine } from "./autonomy";

export type JobEmailIntent =
  | "interview_invite"
  | "test_invite"
  | "reschedule"
  | "cancellation"
  | "deadline"
  | "application_receipt"
  | "offer"
  | "rejection"
  | "recruiter_followup"
  | "irrelevant";

const JOB_EMAIL_INTENTS = new Set<JobEmailIntent>([
  "interview_invite", "test_invite", "reschedule", "cancellation", "deadline",
  "application_receipt", "offer", "rejection", "recruiter_followup", "irrelevant",
]);

export interface RawInboxEmail {
  id: string;
  from: string;
  subject: string;
  date: string | null;
  text: string;
  html?: string | null;
  links?: string[];
  message_id?: string | null;
  in_reply_to?: string | null;
  references?: string[];
  attachments?: MailAttachmentMeta[];
  calendar_ics?: string | null;
  uid?: string | null;
  uid_validity?: string | null;
  account?: string | null;
}

export interface InboxAutomationItem {
  email_id: string;
  subject: string;
  from: string;
  date: string | null;
  intent: JobEmailIntent;
  company: string;
  role_title: string;
  job_id: number | null;
  job_label: string;
  before_status: JobStatus | null;
  after_status: JobStatus | null;
  event_id: number | null;
  event_title: string | null;
  event_at: string | null;
  event_timezone: string | null;
  event_url: string | null;
  source_quote: string;
  change_ids: number[];
  created_job: boolean;
  deduplicated: boolean;
  needs_confirmation: boolean;
  ambiguity_reason: string | null;
  candidate_job_ids: number[];
  evidence?: EmailEvidence;
  department?: string | null;
  round?: string | null;
  application_cycle?: string | null;
  confidence?: number;
  confirmation_kind?: string | null;
  candidate_jobs?: Array<{ id: number; label: string; status: string; application_cycle?: string | null }>;
  undone?: boolean;
  ignored?: boolean;
  historical_guard?: boolean;
  email_key?: string;
  /** Pending items: the status a confirmation writes (and from what), shown on the card before the user agrees. */
  proposed_status?: JobStatus | null;
  proposed_from?: JobStatus | null;
  proposed_change?: string | null;
  /** Who decided intent and fields for this mail: the model, or the rules (no engine, use_model=false, bad JSON, budget). */
  decided_by?: "model" | "rules";
}

export type InboxEvidenceItem = InboxAutomationItem;

export type MailboxSyncAccountState = {
  account: string;
  uid_validity: string | null;
  head_uid: number | null;
  backfill_before_uid: number | null;
  backfill_since_days: number;
  backfill_since_iso: string | null;
  backfill_done: boolean;
  processed_keys: Record<string, {
    seen_at: string;
    disposition: "applied" | "pending" | "skipped" | "undone" | "ignored";
    job_id?: number | null;
    /** Normalized RFC Message-ID (or provider id) of this mail, for cross-account dedupe. */
    message_id?: string | null;
    /** (normalizedFrom + normalizedSubject + dateMinute), for cross-account dedupe without Message-ID. */
    fingerprint?: string | null;
  }>;
  recent_feed: InboxAutomationItem[];
  pending_confirmations: InboxAutomationItem[];
  last_synced_at: string | null;
};

export interface InboxSyncReport {
  synced_at: string;
  duration_ms: number;
  scanned_count: number;
  listed_count?: number;
  checked_count?: number;
  body_read_count?: number;
  job_related_count: number;
  updated_count: number;
  created_jobs_count?: number;
  deduplicated_count: number;
  skipped_noise_count?: number;
  ambiguous_count: number;
  new_cursor: string | null;
  has_more?: boolean;
  backfill_done?: boolean;
  next_before_uid?: string | null;
  account?: string | null;
  /** Per-account buckets covered by a mixed-account batch report. */
  accounts?: string[];
  triage_mode?: "ai_two_stage" | "deterministic_fallback";
  needs_confirmation?: InboxAutomationItem[];
  progress?: {
    window_days: number;
    head_uid: number | null;
    backfill_before_uid: number | null;
    ai_calls: number;
    tokens_used: number;
  };
  items: InboxAutomationItem[];
  summary: string;
}

const SYNC_STATE_TITLE = "__offeru_inbox_sync_state__";

// Strong noise/promotional filter: never ingest marketing, OTP, billing, or general newsletters.
const PROMO_OR_NOISE_RE = /验证码|verification\s+code|one-time\s+passcode|otp\b|发票|电子账单|信用卡账单|快递|物流通知|外卖订单|会员续费|限时折扣|双十一|黑五|black\s+friday|special\s+offer|limited[- ]time\s+offer|\b\d+%\s*off\b|discount\s+code|promo\s+code|weekly\s+digest|newsletter\s+#|unsubscribe\s+from\s+marketing|银行流水|登机牌|航班延误/i;
const STRONG_RECRUITING_RE = /面试|笔试|测评|邀约|约面|校招|社招|秋招|春招|招聘|录用通知|意向书|投递成功|收到.*简历|感谢.*投递|复试|终面|一面|二面|三面|改期|取消面试|offer\s+letter|formal\s+offer|interview|online\s+assessment|coding\s+(?:test|challenge)|application\s+received|thank\s+you\s+for\s+applying|recruiting|talent\s+acquisition|hiring\s+team|candidacy/i;

const OFFER_RE = /录用通知|意向书|正式\s*offer|offer\s+letter|pleased\s+to\s+offer|delighted\s+to\s+offer|congratulations.*(?:offer|录用)|恭喜.*(?:录用|通过终面|获得.*offer)|发放.*offer/i;
const REJECT_RE = /很?遗憾|暂不匹配|未能通过|暂未通过|不予录用|暂不推进|未能进入下一|感谢.*(?:投递|参加).*遗憾|unfortunately|regret\s+to\s+inform|not\s+moving\s+forward|decided\s+not\s+to\s+proceed|other\s+candidates|moved\s+forward\s+with\s+other|talent\s+pool|进入人才库/i;
const CANCEL_RE = /(?:面试|笔试|测评|约面).{0,12}(?:取消|已取消|中止)|取消.{0,12}(?:面试|笔试|测评|约面)|interview.{0,20}cancell?ed|cancell?ation\s+of\s+(?:your\s+)?interview|assessment.{0,20}cancell?ed/i;
const RESCHEDULE_RE = /(?:面试|笔试|测评|时间).{0,16}(?:改期|调整至|变更为|变更至|顺延至|改至|改为|重新安排)|改期通知|时间变更|时间调整|reschedul(?:e|ed|ing)|moved\s+(?:your\s+)?interview\s+to|new\s+interview\s+time/i;
const RECEIPT_RE = /收到.{0,10}(?:简历|申请|投递)|已收到.{0,10}(?:简历|申请|投递)|投递成功|感谢(?:您|你)?投递|application\s+received|we(?:'ve|\s+have)?\s+received\s+your\s+application|thank\s+you\s+for\s+applying|successfully\s+submitted\s+your\s+application/i;
const INTERVIEW_ACTION_RE = /(?:诚邀|邀请|邀约|安排|预约|确认|通知).{0,36}(?:面试|一面|二面|三面|终面|复试|视频面|电话面|技术面|HR面)|(?:面试|约面|一面|二面|三面|终面|复试|视频面试|技术面试|HR面试)(?:邀请|邀约|通知|安排|链接|确认)|interview\s+(?:invitation|invite|scheduled|confirmation)|invite\s+you\s+to\s+(?:an?\s+)?(?:technical\s+|final\s+|phone\s+|video\s+)?interview|schedule\s+(?:your|an?)\s+interview/i;
const INTERVIEW_FEEDBACK_RE = /面试(?:评价|反馈|调研|问卷|体验|满意度)|对(?:此次|本次|这次)?面试(?:作出|做|进行)?(?:评价|反馈)|面试评价|面试反馈|interview\s+(?:feedback|survey|review)/i;
const TEST_ACTION_RE = /(?:诚邀|邀请|邀约|安排|通知|参加|完成).{0,36}(?:笔试|测评|在线测试|编程测试|机考|性格测试)|(?:笔试|测评|机考)(?:邀请|邀约|通知|链接|入口)|online\s+assessment|coding\s+(?:test|assessment|challenge)|hackerrank|codility|牛客.*(?:笔试|测评)|赛码/i;
const DEADLINE_RE = /(?:截止|过期|到期|最晚|请于.{0,20}前(?:完成|提交|回复|确认))|(?:deadline|due\s+by|expires?\s+on|submit\s+before|respond\s+by)/i;
const FOLLOWUP_RE = /方便.*时间|空闲时间|期望薪资|作品集|补充材料|availability|time\s+slots|follow(?:ing)?\s+up|recruiter|hrbp|招聘顾问|聊一聊/i;

const MEETING_HOST_RE = /^(?:(?:[^.]+\.)*zoom\.us|meeting\.tencent\.com|vc\.feishu\.cn|meet\.google\.com|teams\.microsoft\.com|exam\.nowcoder\.com|acmcoder\.com|pta\.cn|hackerrank\.com|codility\.com)$/i;
const MEETING_PATH_RE = /\/(?:interview|meeting|meet|exam|assessment|test)(?:\/|$|[?#])/i;
const IMAGE_URL_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp)(?:[?#]|$)/i;

/** Only real meeting / exam URLs become event.url; image pixels and tracking links never do. */
function pickMeetingUrl(links: readonly string[]): string | null {
  for (const link of links) {
    if (IMAGE_URL_RE.test(link)) continue;
    try {
      const url = new URL(link);
      if (MEETING_HOST_RE.test(url.hostname) || MEETING_PATH_RE.test(url.pathname)) return link;
    } catch {
      // ignore malformed links
    }
  }
  return null;
}

const JOB_BOARD_RE = /实习僧|智联招聘|智联|猎聘|前程无忧|51job|BOSS直聘|拉勾|牛客网|牛客|应届生|大街网|脉脉|领英|linkedin|indeed|glassdoor|moka|mokahr|北森|beisen|workday|greenhouse|lever|ashby/i;
const JOB_BOARD_DOMAIN_RE = /^(?:shixiseng|zhaopin|lietou|51job|nowcoder|yingjiesheng|dajie|maimai|linkedin|indeed|glassdoor|mokahr|beisen|workday|greenhouse|lever|ashby)$/i;
const GENERIC_COMPANY_RE = /^(?:系统|平台|通知|中心|招聘|校招|社招|团队|未知|未知公司|system|noreply|admin|hr|招聘小秘书|小秘书|招聘团队|招聘中心|实习僧|智联招聘|智联|猎聘|前程无忧|51job|BOSS直聘|拉勾|牛客网|牛客|应届生|大街网|脉脉|领英|linkedin|indeed|glassdoor|moka|mokahr|北森|beisen|workday|greenhouse|lever|ashby)$/i;
const NON_COMPANY_BRACKET_RE = /^(?:北京|上海|深圳|广州|杭州|成都|武汉|南京|西安|苏州|重庆|天津|长沙|合肥|厦门|青岛|郑州|济南|大连|宁波|无锡|福州|东莞|佛山|珠海|香港|内推|急招|热招|远程|校招|社招|秋招|春招|实习|全职|兼职|面经|笔试|面试)$/i;
const ROLE_WORD_RE = /(?:实习生|工程师|产品经理|设计师|研究员|开发|运营|分析|经理|岗位|职位|Intern|Engineer|Manager|Developer|Scientist)$/i;
const POLITE_RESCHEDULE_RE = /[^。；;\n]*(?:如|若|如果)[^。；;\n]*(?:冲突|不方便|不合适)[^。；;\n]*(?:请|可|需要|需|联系|回复)[^。；;\n]*(?:改期|调整|变更|另约)[^。；;\n]*[。；;]?/gi;

function pickCompanyName(value: string): string {
  const clean = value.replace(/^[\s]+|[\s]+$/g, "").replace(/[，。,；;_:：\-—–·|"'”’》】）).]+$/g, "");
  return clean && clean.length >= 2 && clean.length <= 40
    && !GENERIC_COMPANY_RE.test(clean)
    && !NON_COMPANY_BRACKET_RE.test(clean)
    && !ROLE_WORD_RE.test(clean)
    && !JOB_BOARD_DOMAIN_RE.test(clean)
    ? clean : "";
}


const EN_MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * The wall clock exactly as the mail wrote it, plus the zone the mail named.
 * No named zone → timezone null, which means the user's own zone (profile.timezone,
 * then OFFERU_TZ / TZ / system). A named zone (PST, UTC+8, 北京时间…) is passed on
 * as written; validator.validateEventAt resolves it and converts into the user's
 * zone. Nothing here assumes UTC+8.
 */
function wallClockIso(year: number, month: number, day: number, hour: number | null, minute: number | null, tzRaw: string | null): { iso: string; timezone: string | null } {
  const timezone = tzRaw?.trim() || null;
  if (hour === null || minute === null) {
    return { iso: `${year}-${pad2(month)}-${pad2(day)}`, timezone };
  }
  return { iso: `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}`, timezone };
}

interface ExtractedDateTime {
  iso: string;
  timezone: string | null;
  index: number;
}

function findAllDateTimes(text: string, fallbackYear: string): ExtractedDateTime[] {
  const results: ExtractedDateTime[] = [];

  // 1. ISO / Chinese numeric YYYY-MM-DD / YYYY年MM月DD日 with optional HH:MM and timezone
  const re1 = /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s*(?:周[一二三四五六日天]|星期[一二三四五六日天])?\s*(?:上午|下午|晚上)?\s*[T ]?(\d{1,2})[:：](\d{2})(?::\d{2})?\s*(AM|PM|am|pm)?\s*((?:北京时间|东八区)?\s*[(（]\s*(?:UTC|GMT)[+-]\d{1,2}(?::?\d{2})?\s*[)）]|UTC[+-]\d{1,2}(?::?\d{2})?|GMT[+-]\d{1,2}(?::?\d{2})?|[+-]\d{2}:?\d{2}|PST|PDT|EST|EDT|MST|MDT|UTC|GMT|CST|JST|SGT|CET|CEST|北京时间|东八区)?)?/g;
  for (const m of text.matchAll(re1)) {
    let hh = m[4] !== undefined ? Number(m[4]) : null;
    const mm = m[5] !== undefined ? Number(m[5]) : null;
    const ampm = m[6]?.toUpperCase();
    if (hh !== null && (ampm === "PM" || /下午|晚上/.test(m[0])) && hh < 12) hh += 12;
    if (hh !== null && ampm === "AM" && hh === 12) hh = 0;
    const mo = Number(m[2]);
    const da = Number(m[3]);
    if (mo < 1 || mo > 12 || da < 1 || da > 31 || (hh !== null && (hh < 0 || hh > 23)) || (mm !== null && (mm < 0 || mm > 59))) continue;
    const conv = wallClockIso(Number(m[1]), mo, da, hh, mm, m[7] ?? null);
    results.push({ ...conv, index: m.index ?? 0 });
  }

  // 2. English month date: Dec 5, 2026 3:00 PM PST or 5 Dec 2026 14:00 UTC
  const reEn = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(20\d{2})?(?:(?:\s+at|\s*,)?\s+(\d{1,2}):(\d{2})\s*(AM|PM|am|pm)?\s*((?:北京时间|东八区)?\s*[(（]\s*(?:UTC|GMT)[+-]\d{1,2}(?::?\d{2})?\s*[)）]|UTC[+-]\d{1,2}(?::?\d{2})?|GMT[+-]\d{1,2}(?::?\d{2})?|[+-]\d{2}:?\d{2}|PST|PDT|EST|EDT|MST|MDT|UTC|GMT|CST|JST|SGT|CET|CEST)?)?/gi;
  for (const m of text.matchAll(reEn)) {
    const mon = EN_MONTHS[m[1].toLowerCase()];
    if (!mon) continue;
    const day = Number(m[2]);
    const year = m[3] ? Number(m[3]) : Number(fallbackYear);
    let hh = m[4] !== undefined ? Number(m[4]) : null;
    const mm = m[5] !== undefined ? Number(m[5]) : null;
    const ampm = m[6]?.toUpperCase();
    if (hh !== null && ampm === "PM" && hh < 12) hh += 12;
    if (hh !== null && ampm === "AM" && hh === 12) hh = 0;
    const conv = wallClockIso(year, mon, day, hh, mm, m[7] ?? null);
    results.push({ ...conv, index: m.index ?? 0 });
  }

  // 3. Chinese month-day without year: 12月4日 16:00 (only when not overlapped by YYYY年MM月DD日)
  const reMd = /(?<!\d年)(\d{1,2})月(\d{1,2})日?(?:\s*(?:周[一二三四五六日天]|星期[一二三四五六日天])?\s*(?:上午|下午|晚上)?\s*(\d{1,2})[:：](\d{2})\s*((?:北京时间|东八区)?\s*[(（]\s*(?:UTC|GMT)[+-]\d{1,2}(?::?\d{2})?\s*[)）]|UTC[+-]\d{1,2}|GMT[+-]\d{1,2}|PST|PDT|EST|EDT|UTC|GMT|CST|北京时间)?)?/g;
  for (const m of text.matchAll(reMd)) {
    const idx = m.index ?? 0;
    if (results.some((r) => Math.abs(r.index - idx) <= 6)) continue;
    let hh = m[3] !== undefined ? Number(m[3]) : null;
    const mm = m[4] !== undefined ? Number(m[4]) : null;
    if (hh !== null && /下午|晚上/.test(m[0]) && hh < 12) hh += 12;
    const conv = wallClockIso(Number(fallbackYear), Number(m[1]), Number(m[2]), hh, mm, m[5] ?? null);
    results.push({ ...conv, index: idx });
  }

  results.sort((a, b) => a.index - b.index);
  return results;
}

export function extractDateTimeIso(text: string, fallbackYear: string, preferNewAfterReschedule = false): string | null {
  const details = extractDateTimeDetailed(text, fallbackYear, preferNewAfterReschedule);
  return details.iso;
}

export function extractDateTimeDetailed(text: string, fallbackYear: string, preferNewAfterReschedule = false): { iso: string | null; timezone: string | null } {
  if (preferNewAfterReschedule) {
    const afterClause = /(?:调整至|变更为|变更至|顺延至|改至|改为|新时间[：:\s]*|rescheduled\s+to|moved\s+to|new\s+time[：:\s]*)([\s\S]{0,120})/i.exec(text);
    if (afterClause) {
      const targetDates = findAllDateTimes(afterClause[1], fallbackYear);
      if (targetDates.length > 0) return { iso: targetDates[0].iso, timezone: targetDates[0].timezone };
    }
  }
  const all = findAllDateTimes(text, fallbackYear);
  if (all.length === 0) return { iso: null, timezone: null };
  if (preferNewAfterReschedule && all.length >= 2) {
    const last = all[all.length - 1];
    return { iso: last.iso, timezone: last.timezone };
  }
  // Prefer a match with explicit time over date-only when available
  const withTime = all.find((d) => d.iso.includes("T")) ?? all[0];
  return { iso: withTime.iso, timezone: withTime.timezone };
}

function cleanRoleCandidate(raw: string): string {
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\[[^\]]*\]?/g, " ")
    .replace(/(?:interview\s+on|we\s+sincerely|please|dear|hello|best\s+regards?|this\s+email)[\s\S]*$/i, " ")
    .replace(/^[\s「《【"':：-]+/, "")
    .replace(/[\s」》】"':：\-\]]+$/, "")
    .replace(/(?:的)?(?:一面|二面|三面|终面|复试|技术面|HR面|面试|笔试|测评|邀请|邀约|通知|改期|取消|录用|结果|申请|投递).*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 36 ? "" : cleaned;
}

function extractCompanyAndRole(email: RawInboxEmail, plainBody: string): { company: string; role_title: string } {
  const combined = `${email.subject}\n${plainBody}`;
  const subject = email.subject;

  const bracket = /[【\[]([^】\]]{2,24})[】\]]/.exec(subject);
  const bracketClean = bracket?.[1]?.replace(/校园招聘|社会招聘|招聘|校招|社招|秋招|春招|面试|笔试|通知|HR|团队|Careers|Recruiting/gi, "").trim() ?? "";

  const rawFromName = email.from
    .replace(/<[^>]+>/g, "")
    .replace(/["']/g, "")
    .trim();
  const fromName = rawFromName
    .replace(/校园招聘|社会招聘|招聘系统|招聘平台|招聘|校招|社招|团队|系统|平台|通知|中心|HR|Talent\s+Acquisition|Recruiting|Careers|Hiring\s+Team|No-?Reply|System|Notifications?/gi, "")
    .trim();

  const domainMatch = /@([a-z0-9-]+)\.(?:com|cn|io|ai|org|net|co)/i.exec(email.from);
  const domainPart = domainMatch && !/^(gmail|qq|163|126|outlook|hotmail|icloud|foxmail|sina|sohu|yahoo|mokahr|beisen|feishu|nowcoder)$/i.test(domainMatch[1])
    && !JOB_BOARD_DOMAIN_RE.test(domainMatch[1])
    ? domainMatch[1]
    : "";

  const fromIsJobBoard = JOB_BOARD_RE.test(rawFromName) || JOB_BOARD_RE.test(fromName) || JOB_BOARD_DOMAIN_RE.test(domainMatch?.[1] ?? "");

  // Job boards put the real employer in the subject / body, not in the sender display name.
  const subjectCompany = /^(?:[^：:\n]{0,14}[：:]\s*)?([A-Za-z0-9\u4e00-\u9fa5]{2,24})\s*[-—·|｜]\s*[\u4e00-\u9fa5A-Za-z0-9/+ ]{2,32}(?:实习生|工程师|产品经理|设计师|研究员|开发|算法|运营|分析|经理|Intern|Engineer|Manager|Developer|Scientist)/i.exec(subject)?.[1]?.trim()
    ?? /(?:面试|笔试|测评|投递|申请|录用)通知[：:\s-]+([A-Za-z0-9\u4e00-\u9fa5]{2,24})(?=\s*[-—·|｜]|\s*(?:公司|科技|集团|网络|团队))/i.exec(subject)?.[1]?.trim()
    ?? "";

  const bodyCompany = /(?:公司|企业|雇主|入职公司)[：:\s]+([^\n，。,；;]{2,24})/i.exec(plainBody)?.[1]?.trim()
    ?? /(?:欢迎加入|感谢您投递|感谢你投递|感谢您申请|感谢你申请|感谢您关注)\s*([A-Za-z0-9\u4e00-\u9fa5]{2,24})(?:公司|科技|集团|网络|团队)/i.exec(plainBody)?.[1]?.trim()
    ?? "";

  const pickCompany = pickCompanyName;

  const safeBracket = pickCompany(bracketClean);
  const company = (fromIsJobBoard
    ? (pickCompany(subjectCompany)
      || pickCompany(bodyCompany)
      || safeBracket
      || pickCompany(domainPart))
    : (pickCompany(fromName)
      || safeBracket
      || pickCompany(bodyCompany)
      || pickCompany(domainPart))
    || "未知公司").trim();

  // Role title (I5): the subject's own structure 「【公司】<岗位> <动作>」 first, then labelled fields.
  // A bare 岗位 / 职位 in running text is not a label (「数据分析师岗位在线笔试」→「在线」).
  const subjectRole = /^(?:(?:re|fw|fwd|回复|转发)\s*[:：]\s*)*[【\[][^】\]]{2,24}[】\]]\s*([^\n【\[]{2,40}?)\s*(?:的)?(?:一面|二面|三面|终面|复试|技术面|HR面|视频面试|电话面试|面试|笔试|测评|在线测试|邀请|邀约|通知|录用|offer|改期|取消|结果|提醒)/i.exec(subject)?.[1];
  const rolePatterns = [
    /(?:应聘岗位|申请岗位|目标岗位|应聘职位|申请职位|Role|Position)[：:\s「《【"'-]*([^\n，。,；;】」》"']{2,44})/i,
    /(?:岗位|职位|应聘)\s*[：:]\s*([^\n，。,；;】」》"']{2,44})/,
    /[「《]([^」》]{2,36})[」》]/,
    /(?:for\s+the\s+|for\s+)([A-Z][A-Za-z0-9/+ .-]{2,42}?)\s+(?:role|position|internship|intern|engineer|manager|designer|interview|application)\b/i,
    /(?:[-—|]\s*)([\u4e00-\u9fa5A-Za-z0-9/+ ()（）]{3,40}(?:工程师|实习生|产品经理|设计师|研究员|开发|算法|运营|分析|Engineer|Intern|Manager|Developer|Scientist))/i,
  ];
  let roleTitle = "";
  for (const raw of [subjectRole, ...rolePatterns.map((re) => re.exec(combined)?.[1])]) {
    if (raw) {
      const cleaned = cleanRoleCandidate(raw);
      if (cleaned.length >= 2 && cleaned.toLowerCase() !== company.toLowerCase() && isRoleShaped(cleaned)) {
        roleTitle = cleaned;
        break;
      }
    }
  }
  if (!roleTitle) roleTitle = "招聘岗位";
  return { company, role_title: roleTitle };
}

/**
 * Rule path. Intent, time and link come only from the subject, the latest author text and the
 * .ics (I1): the quoted thread may say 「很遗憾」 about an older round and must not decide anything.
 */
export function classifyEmailDeterministically(email: RawInboxEmail, todayYear: string, prepared?: MailBodyExtraction): {
  intent: JobEmailIntent;
  company: string;
  role_title: string;
  event_at: string | null;
  event_timezone: string | null;
  event_url: string | null;
  quote: string;
} {
  const extraction = prepared ?? extractMailBody({
    text: email.text, html: email.html ?? null, include_quoted: false,
    attachments: email.attachments ?? [], calendar_ics: email.calendar_ics ?? null,
  });
  const plainBody = extraction.latest_message.trim() || (email.text.trim() ? "" : email.html ? mailHtmlText(email.html) : "");
  const combined = `${email.subject}\n${plainBody}`;
  const fullHay = `${email.from}\n${combined}`;

  // Reject clear promotional / OTP / billing / unrelated emails unless strong recruiting language dominates
  if (PROMO_OR_NOISE_RE.test(combined) && !/(?:录用通知|面试邀|面试通知|笔试邀|笔试通知|投递成功|interview\s+invit|application\s+received|offer\s+letter|online\s+assessment)/i.test(combined)) {
    return { intent: "irrelevant", company: "", role_title: "", event_at: null, event_timezone: null, event_url: null, quote: "" };
  }
  if (!STRONG_RECRUITING_RE.test(fullHay)) {
    return { intent: "irrelevant", company: "", role_title: "", event_at: null, event_timezone: null, event_url: null, quote: "" };
  }

  const links = email.links?.length ? email.links : mailLinks(plainBody, email.html ?? null);
  const invite = extraction.calendar_invite;
  const meetingUrl = (invite?.url && /^https?:\/\//i.test(invite.url) ? invite.url : null) ?? pickMeetingUrl(links);
  // "如时间冲突，请回复本邮件改期" is a polite invitation line, not a reschedule.
  const intentText = combined.replace(POLITE_RESCHEDULE_RE, " ");

  // Offer and rejection both need positive evidence (I2), read clause by clause by the same
  // offerIntentSignal the model path uses: 「如未通过背调将不予录用」 is a condition of an offer,
  // and 「很遗憾，本次未能为您发放 offer」 is a rejection. Wording that is neither stays a follow-up.
  let intent: JobEmailIntent = "irrelevant";
  // “很遗憾…面试取消” is a cancellation, not a rejection; cancellation must win
  // over the generic regret/rejection wording.
  if (CANCEL_RE.test(combined)) {
    intent = "cancellation";
  } else if (hasOfferEvidence(combined)) {
    intent = "offer";
  } else if (REJECT_RE.test(combined) && hasRejectionEvidence(combined)) {
    intent = "rejection";
  } else if (RESCHEDULE_RE.test(intentText)) {
    intent = "reschedule";
  } else if (INTERVIEW_FEEDBACK_RE.test(combined)) {
    intent = "recruiter_followup";
  } else if (TEST_ACTION_RE.test(combined) && !RECEIPT_RE.test(email.subject)) {
    intent = "test_invite";
  } else if (INTERVIEW_ACTION_RE.test(combined) && !RECEIPT_RE.test(email.subject)) {
    intent = "interview_invite";
  } else if (RECEIPT_RE.test(combined)) {
    intent = "application_receipt";
  } else if (DEADLINE_RE.test(combined)) {
    intent = "deadline";
  } else if (FOLLOWUP_RE.test(combined) || OFFER_RE.test(combined) || REJECT_RE.test(combined) || /(?:面试|笔试|招聘|hr|recruiter)/i.test(email.from)) {
    // Offer / regret wording without positive evidence is a follow-up, never a status change (I2).
    intent = "recruiter_followup";
  } else {
    return { intent: "irrelevant", company: "", role_title: "", event_at: null, event_timezone: null, event_url: null, quote: "" };
  }

  const { company, role_title } = extractCompanyAndRole(email, plainBody);
  const written = extractDateTimeDetailed(combined, todayYear, intent === "reschedule");
  const dt = invite?.start ? { iso: invite.start, timezone: invite.start_timezone } : written;
  const quoteLine = plainBody
    .split(/\n+/)
    .map((l) => l.trim())
    .find((l) => l.length >= 8 && (STRONG_RECRUITING_RE.test(l) || DEADLINE_RE.test(l) || FOLLOWUP_RE.test(l)))
    || email.subject;

  return {
    intent,
    company,
    role_title,
    event_at: dt.iso,
    event_timezone: dt.timezone,
    event_url: meetingUrl,
    quote: quoteLine.slice(0, 180),
  };
}

function targetStatusForIntent(intent: JobEmailIntent): JobStatus | null {
  if (intent === "offer") return "offer";
  if (intent === "interview_invite" || intent === "reschedule") return "interview";
  if (intent === "test_invite") return "test";
  if (intent === "application_receipt") return "applied";
  if (intent === "rejection") return "rejected";
  return null;
}

function shouldAdvanceStatus(current: JobStatus | undefined, next: JobStatus | null): boolean {
  if (!next || next === current) return false;
  if (current === "offer" || current === "rejected" || current === "closed") return false;
  if (next === "rejected") return true;
  if (!current) return true;
  const curIdx = JOB_ORDER.indexOf(current);
  const nextIdx = JOB_ORDER.indexOf(next);
  return curIdx >= 0 && nextIdx > curIdx;
}

function normalizeTokenText(s: string): string {
  return s.toLowerCase().replace(/[\s\-_/·・.,，。()（）【】[\]]+/g, "");
}

function roleSimilarity(roleA: string, roleB: string): number {
  const a = normalizeTokenText(roleA);
  const b = normalizeTokenText(roleB);
  if (!a || !b || a === "招聘岗位" || b === "招聘岗位") return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.85;
  // Token overlap across ASCII words and 2-char CJK bigrams
  const grams = (text: string): Set<string> => {
    const out = new Set<string>();
    for (const w of text.match(/[a-z0-9]+/g) ?? []) if (w.length >= 2) out.add(w);
    const cjk = text.replace(/[^一-龥]/g, "");
    for (let i = 0; i < cjk.length - 1; i++) out.add(cjk.slice(i, i + 2));
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  return inter / Math.max(ga.size, gb.size);
}

/**
 * Resolve an email to an existing job WITHOUT silent mis-matching.
 * - If 0 company matches -> create a new job (unless company is unknown).
 * - If 1 company match -> match if role is compatible or email has generic role.
 * - If >=2 company matches -> disambiguate by role similarity; if still ambiguous, return needsConfirmation!
 */
export function resolveJobMatch(
  jobs: readonly StoredRecord[],
  company: string,
  roleTitle: string,
): { matched: StoredRecord | null; ambiguous: boolean; reason: string | null; candidates: StoredRecord[] } {
  const companyNorm = normalizeTokenText(company);
  if (!companyNorm || company === "未知公司") {
    return {
      matched: null,
      ambiguous: true,
      reason: "邮件未明确写出公司名称，需人工确认归属岗位。",
      candidates: jobs.slice(0, 5),
    };
  }
  const companyCandidates = jobs.filter((j) => {
    const c = normalizeTokenText(String(j.company ?? ""));
    return c && (c === companyNorm || c.includes(companyNorm) || companyNorm.includes(c));
  });
  if (companyCandidates.length === 0) {
    return { matched: null, ambiguous: false, reason: null, candidates: [] };
  }
  if (companyCandidates.length === 1) {
    const only = companyCandidates[0];
    const sim = roleSimilarity(roleTitle, String(only.title ?? ""));
    // If email explicitly names a clearly different role at the same company (e.g. applied to a 2nd role), create new job instead of overwriting
    if (roleTitle !== "招聘岗位" && sim < 0.45 && normalizeTokenText(String(only.title ?? "")).length >= 3) {
      return { matched: null, ambiguous: false, reason: null, candidates: [] };
    }
    return { matched: only, ambiguous: false, reason: null, candidates: companyCandidates };
  }

  // Multiple jobs at the same company! Must disambiguate strictly by role similarity.
  if (roleTitle === "招聘岗位") {
    return {
      matched: null,
      ambiguous: true,
      reason: `同一公司「${company}」存在 ${companyCandidates.length} 个在投岗位，且邮件未注明具体岗位名，已暂停自动归属以避免错配。`,
      candidates: companyCandidates,
    };
  }

  const scored = companyCandidates
    .map((j) => ({ job: j, score: roleSimilarity(roleTitle, String(j.title ?? "")) }))
    .sort((a, b) => b.score - a.score);

  const top = scored[0];
  const second = scored[1];
  if (top.score >= 0.45 && top.score - second.score >= 0.2) {
    return { matched: top.job, ambiguous: false, reason: null, candidates: companyCandidates };
  }
  return {
    matched: null,
    ambiguous: true,
    reason: `同一公司「${company}」有多个相似岗位（${companyCandidates.map((j) => `#${j.id} ${String(j.title ?? "")}`).join(" / ")}），无法唯一确认「${roleTitle}」归属，已待用户确认。`,
    candidates: companyCandidates,
  };
}

function emailContentFingerprint(email: RawInboxEmail, parsed: { intent: JobEmailIntent; company: string; role_title: string; event_at: string | null }): string {
  return [
    parsed.intent,
    normalizeTokenText(parsed.company),
    normalizeTokenText(parsed.role_title),
    parsed.event_at ?? "",
    normalizeTokenText(email.subject).slice(0, 48),
  ].join("|");
}

async function loadSyncStateDoc(store: CoreStore): Promise<{
  doc: StoredRecord | null;
  account: string | null;
  cursor: string | null;
  backfillBeforeUid: string | null;
  backfillDone: boolean;
  backfillSinceDays: number;
  processedIds: Set<string>;
  processedFingerprints: Set<string>;
  recentFeed: InboxAutomationItem[];
}> {
  const docs = await store.all("doc");
  const found = docs.find((d) => d.kind === "note" && d.title === SYNC_STATE_TITLE) ?? null;
  const meta = (found?.inbox_sync_state && typeof found.inbox_sync_state === "object"
    ? found.inbox_sync_state
    : {}) as {
      account?: string | null;
      cursor?: string | null;
      backfill_before_uid?: string | null;
      backfill_done?: boolean;
      backfill_since_days?: number;
      processed_ids?: string[];
      processed_fingerprints?: string[];
      recent_feed?: InboxAutomationItem[];
    };
  return {
    doc: found,
    account: typeof meta.account === "string" ? meta.account : null,
    cursor: typeof meta.cursor === "string" ? meta.cursor : null,
    backfillBeforeUid: typeof meta.backfill_before_uid === "string" ? meta.backfill_before_uid : null,
    backfillDone: meta.backfill_done === true,
    backfillSinceDays: typeof meta.backfill_since_days === "number" ? meta.backfill_since_days : 90,
    processedIds: new Set(Array.isArray(meta.processed_ids) ? meta.processed_ids.map(String) : []),
    processedFingerprints: new Set(Array.isArray(meta.processed_fingerprints) ? meta.processed_fingerprints.map(String) : []),
    recentFeed: Array.isArray(meta.recent_feed) ? meta.recent_feed : [],
  };
}

async function saveSyncStateDoc(
  store: CoreStore,
  existingId: number | undefined,
  state: {
    account: string | null;
    cursor: string | null;
    backfill_before_uid: string | null;
    backfill_done: boolean;
    backfill_since_days: number;
    processed_ids: string[];
    processed_fingerprints: string[];
    recent_feed: InboxAutomationItem[];
    last_synced_at: string;
  },
  ctx: CoreContext,
): Promise<void> {
  await saveRecord(store, {
    type: "doc",
    ...(existingId ? { id: existingId } : {}),
    data: {
      kind: "note",
      title: SYNC_STATE_TITLE,
      body: `最近邮箱增量同步：${state.last_synced_at}（已处理 ${state.processed_ids.length} 封求职邮件）`,
      inbox_sync_state: {
        account: state.account,
        cursor: state.cursor,
        backfill_before_uid: state.backfill_before_uid,
        backfill_done: state.backfill_done,
        backfill_since_days: state.backfill_since_days,
        processed_ids: state.processed_ids.slice(-500),
        processed_fingerprints: state.processed_fingerprints.slice(-500),
        recent_feed: state.recent_feed.slice(0, 50),
        last_synced_at: state.last_synced_at,
      },
    },
  }, { ...ctx, actor: MAIL_ACTOR });
}

export async function getPerceptibleInboxFeed(
  store: CoreStore,
  account?: string | null,
): Promise<{ cursor: string | null; last_synced_at: string | null; items: InboxAutomationItem[]; backfill_done: boolean; has_more: boolean }> {
  const loaded = await loadSyncStateDoc(store);
  const meta = (loaded.doc?.inbox_sync_state ?? {}) as { last_synced_at?: string | null };
  if (loaded.account && account && loaded.account !== account) {
    return { cursor: null, last_synced_at: null, items: [], backfill_done: false, has_more: false };
  }
  return {
    cursor: loaded.cursor,
    last_synced_at: meta.last_synced_at ?? null,
    items: loaded.recentFeed,
    backfill_done: loaded.backfillDone,
    has_more: Boolean(loaded.cursor) && !loaded.backfillDone,
  };
}

export interface AggregatedInboxFeed {
  account: string | null;
  accounts: string[];
  cursor: string | null;
  last_synced_at: string | null;
  items: InboxAutomationItem[];
  pending_confirmations: InboxAutomationItem[];
  backfill_done: boolean;
  has_more: boolean;
}

/**
 * Feed for the UI: IMAP cursor metadata comes strictly from primaryAccount (single-account cursor
 * isolation), while recent_feed + pending_confirmations merge primaryAccount with every ext:*
 * bucket written by the browser extension (deduped by email_key, newest first), so extension mail
 * and confirmations never vanish when desktop IMAP is disconnected or different.
 */
export async function loadAggregatedInboxFeed(store: CoreStore, primaryAccount?: string | null): Promise<AggregatedInboxFeed> {
  const { doc, state: primary } = await loadMailboxState(store, primaryAccount ?? null);
  const meta = (doc?.inbox_sync_state && typeof doc.inbox_sync_state === "object" ? doc.inbox_sync_state : {}) as Record<string, unknown>;
  const rawAccounts = (meta.accounts && typeof meta.accounts === "object" ? meta.accounts : {}) as Record<string, unknown>;
  const primaryKey = accountKey(primaryAccount);
  const states: Array<{ key: string; state: MailboxSyncAccountState }> = [{ key: primaryKey, state: primary }];
  for (const [rawKey, value] of Object.entries(rawAccounts)) {
    const key = accountKey(rawKey);
    if (key === primaryKey || !key.startsWith("ext:")) continue;
    if (!value || typeof value !== "object") continue;
    states.push({ key, state: { ...emptyAccountState(key), ...structuredClone(value as MailboxSyncAccountState) } });
  }
  const feedByKey = new Map<string, InboxAutomationItem>();
  for (const entry of states) {
    for (const item of entry.state.recent_feed ?? []) {
      if (!item || typeof item !== "object") continue;
      const itemKey = item.email_key || item.email_id || `${item.subject ?? ""}|${item.date ?? ""}|${item.from ?? ""}`;
      if (!feedByKey.has(itemKey)) feedByKey.set(itemKey, item);
    }
  }
  const items = [...feedByKey.values()].sort((a, b) => byMailDateAsc(b, a));
  const pendingByKey = new Map<string, InboxAutomationItem>();
  for (const entry of states) {
    for (const item of entry.state.pending_confirmations ?? []) {
      if (!item || typeof item !== "object" || item.ignored || item.undone) continue;
      const itemKey = item.email_key || item.email_id || `${item.subject ?? ""}|${item.date ?? ""}|${item.from ?? ""}`;
      if (!pendingByKey.has(itemKey)) pendingByKey.set(itemKey, item);
    }
  }
  const pending_confirmations = [...pendingByKey.values()].sort((a, b) => byMailDateAsc(b, a));
  const extSynced = states.slice(1)
    .map((entry) => entry.state.last_synced_at)
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .sort();
  return {
    account: primaryAccount ?? null,
    accounts: states.map((entry) => entry.key),
    cursor: primary.uid_validity && primary.head_uid !== null ? `${primary.uid_validity}:${primary.head_uid}` : null,
    last_synced_at: primary.last_synced_at ?? extSynced.at(-1) ?? null,
    items,
    pending_confirmations,
    backfill_done: primary.backfill_done,
    has_more: primary.head_uid !== null && !primary.backfill_done,
  };
}

function accountKey(account: string | null | undefined): string {
  return String(account || "mail").trim().toLowerCase() || "mail";
}

function cursorParts(cursor: string | null): { validity: string; uid: number } | null {
  const match = /^(\d+):(\d+)$/.exec(cursor ?? "");
  return match ? { validity: match[1], uid: Number(match[2]) } : null;
}

function emptyAccountState(account: string, days = 90): MailboxSyncAccountState {
  const now = new Date();
  return {
    account,
    uid_validity: null,
    head_uid: null,
    backfill_before_uid: null,
    backfill_since_days: days,
    backfill_since_iso: new Date(now.getTime() - days * 86_400_000).toISOString(),
    backfill_done: false,
    processed_keys: {},
    recent_feed: [],
    pending_confirmations: [],
    last_synced_at: null,
  };
}

/** Per-account state with legacy migration from the pre-v2 single-cursor doc. */
export async function loadMailboxState(store: CoreStore, account: string | null | undefined, days = 90): Promise<{
  doc: StoredRecord | null;
  state: MailboxSyncAccountState;
}> {
  const docs = await store.all("doc");
  const doc = docs.find((item) => item.kind === "note" && item.title === SYNC_STATE_TITLE) ?? null;
  const meta = (doc?.inbox_sync_state && typeof doc.inbox_sync_state === "object" ? doc.inbox_sync_state : {}) as Record<string, unknown>;
  const key = accountKey(account);
  const accounts = (meta.accounts && typeof meta.accounts === "object" ? meta.accounts : {}) as Record<string, MailboxSyncAccountState>;
  if (accounts[key]) return { doc, state: { ...emptyAccountState(key, days), ...structuredClone(accounts[key]) } };
  // New accounts always start clean. Only a truly legacy doc (no accounts map)
  // may migrate its single-cursor state.
  if (Object.keys(accounts).length > 0) return { doc, state: emptyAccountState(key, days) };
  // Legacy doc: one account, one cursor, bare UID ids.
  const legacyCursor = typeof meta.cursor === "string" ? meta.cursor : null;
  const parsed = cursorParts(legacyCursor);
  const state = emptyAccountState(key, typeof meta.backfill_since_days === "number" ? meta.backfill_since_days : days);
  state.uid_validity = parsed?.validity ?? null;
  state.head_uid = parsed?.uid ?? null;
  state.backfill_before_uid = typeof meta.backfill_before_uid === "string" && /^\d+$/.test(meta.backfill_before_uid)
    ? Number(meta.backfill_before_uid) : null;
  state.backfill_done = meta.backfill_done === true;
  state.recent_feed = Array.isArray(meta.recent_feed) ? meta.recent_feed as InboxAutomationItem[] : [];
  const oldIds = Array.isArray(meta.processed_ids) ? meta.processed_ids.map(String).slice(-500) : [];
  for (const id of oldIds) {
    state.processed_keys[`${key}|uid:${state.uid_validity ?? "0"}:${id}`] = { seen_at: String(meta.last_synced_at ?? ""), disposition: "applied" };
  }
  return { doc, state };
}

export async function saveMailboxState(store: CoreStore, docId: number | undefined, state: MailboxSyncAccountState, ctx: CoreContext): Promise<void> {
  const docs = await store.all("doc");
  const existing = docId ? docs.find((item) => item.id === docId) : null;
  const meta = (existing?.inbox_sync_state && typeof existing.inbox_sync_state === "object" ? existing.inbox_sync_state : {}) as Record<string, unknown>;
  const accounts = { ...(meta.accounts && typeof meta.accounts === "object" ? meta.accounts as Record<string, unknown> : {}), };
  accounts[accountKey(state.account)] = state;
  await saveRecord(store, {
    type: "doc",
    ...(existing ? { id: existing.id } : {}),
    data: {
      kind: "note",
      title: SYNC_STATE_TITLE,
      body: `最近邮箱增量同步：${state.last_synced_at ?? ""}`,
      inbox_sync_state: {
        accounts,
        // legacy aliases for older readers
        account: state.account,
        cursor: state.uid_validity && state.head_uid !== null ? `${state.uid_validity}:${state.head_uid}` : null,
        backfill_before_uid: state.backfill_before_uid === null ? null : String(state.backfill_before_uid),
        backfill_done: state.backfill_done,
        backfill_since_days: state.backfill_since_days,
        recent_feed: state.recent_feed.slice(0, 100),
        last_synced_at: state.last_synced_at,
      },
    },
  }, { ...ctx, actor: MAIL_ACTOR });
}

// 公司名归一化只有一套：job-identity.companyKey（手动加岗、贴 JD、插件存岗的去重也用它）。
const normalizeCompany = companyKey;

const INDUSTRY_WORD_RE = /(科技|网络|信息技术|技术)(?:股份有限公司|有限责任公司|有限公司|公司|集团|控股)?[\s,.]*$/;

/** 示例科技 vs 示例网络: both name an industry word and they differ, so they are two companies (腾讯科技 = 腾讯 still). */
function industryConflict(a: string, b: string): boolean {
  const word = (value: string) => INDUSTRY_WORD_RE.exec(String(value || "").replace(/[（(][^）)]{0,12}[）)]/g, "").trim())?.[1] ?? null;
  const left = word(a);
  const right = word(b);
  return Boolean(left && right && left !== right);
}

/** Same company only after suffix normalization; 腾讯 ≠ 腾讯音乐, 示例科技 ≠ 示例网络. */
function sameCompanyName(a: string, b: string): boolean {
  const left = normalizeCompany(a);
  const right = normalizeCompany(b);
  return Boolean(left && right && left === right && !industryConflict(a, b));
}

/** One name contains the other but they are not equal: a sibling brand or a parent group, ask the user. */
function relatedCompanyName(a: string, b: string): boolean {
  const left = normalizeCompany(a);
  const right = normalizeCompany(b);
  return Boolean(left && right && left !== right && (left.includes(right) || right.includes(left)));
}

function roleCore(value: string): string {
  return String(value || "").replace(/[\s\-_/·・.,，。()（）【】[\]]+/g, "").toLowerCase();
}

function seriesKey(company: string, role: string): string {
  return `${normalizeCompany(company)}::${roleCore(role)}`;
}

type RoleDirection = "engineering" | "algorithm" | "qa" | "product" | "operations" | "design" | "marketing" | "function";

function roleDirection(role: string): RoleDirection | null {
  const text = String(role || "");
  if (/(?:算法|机器学习|深度学习|大模型|数据挖掘|推荐|搜索|NLP|CV|人工智能)/i.test(text)) return "algorithm";
  if (/(?:测试|QA|质量|测开)/i.test(text)) return "qa";
  if (/(?:产品|product)/i.test(text)) return "product";
  if (/(?:运营|operation|growth)/i.test(text)) return "operations";
  if (/(?:设计|design|UI|UX|视觉|交互)/i.test(text)) return "design";
  if (/(?:市场|营销|品牌|marketing|公关)/i.test(text)) return "marketing";
  if (/(?:人力|HR|财务|法务|行政|职能|招聘)/i.test(text)) return "function";
  if (/(?:开发|工程师|后端|前端|全栈|客户端|服务端|java|golang|python|c\+\+|rust|android|ios|devops|运维)/i.test(text)) return "engineering";
  return null;
}

function directionConflict(a: string, b: string): boolean {
  const left = roleDirection(a);
  const right = roleDirection(b);
  return Boolean(left && right && left !== right);
}

function cycleOf(output: EmailExtractionAIOutput, emailDate: string | null): string {
  if (output.application_cycle) return output.application_cycle;
  // "Sat 2026-12-05 …" / RFC 2822 / ISO: read the instant, not the first 4 characters.
  const at = new Date(mailMs(emailDate) ?? Date.now());
  const year = String(at.getFullYear());
  const month = at.getMonth() + 1;
  return `${year}-H${month <= 6 ? 1 : 2}`;
}

function daysBetween(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const left = Date.parse(a);
  const right = Date.parse(b);
  return Number.isFinite(left) && Number.isFinite(right) ? (left - right) / 86_400_000 : null;
}

const ACTIVE_JOB_STATUSES = new Set(["saved", "applied", "test", "interview"]);
/** Intents whose status change only a person confirms (W1-4): mail never writes offer / rejected on its own. */
const TERMINAL_INTENTS = new Set(["offer", "rejection"]);

function statusText(status: unknown): string {
  return typeof status === "string" && status ? JOB_STATUS[status as JobStatus] ?? status : "未设置";
}

/** 「将把 X 从 A 改为 B」: what confirming a pending mail item writes, in the user's words. */
function proposedChange(company: string | null, role: string | null, job: StoredRecord | null, creating: boolean, to: JobStatus | null): string {
  if (creating) return `将新建岗位「${company || "未知公司"} · ${role || "待填写岗位名"}」，状态设为「${statusText(to ?? "applied")}」`;
  if (!job) return to ? `确认归属后，将把所选岗位改为「${statusText(to)}」` : "确认归属后，岗位状态不变";
  if (to && shouldAdvanceStatus(job.status as JobStatus, to)) return `将把「${label(job)}」从「${statusText(job.status)}」改为「${statusText(to)}」`;
  return `将把这封邮件归到「${label(job)}」，状态保持「${statusText(job.status)}」`;
}
const TERMINAL_JOB_STATUSES = new Set(["rejected", "closed", "offer"]);
const OPENING_INTENTS = new Set(["interview_invite", "test_invite", "offer"]);

type OwnershipResolution = {
  job: StoredRecord | null;
  newCycle: boolean;
  previousJobId: number | null;
  needsConfirmation: boolean;
  confirmationKind: string | null;
  reason: string | null;
  candidates: StoredRecord[];
};

function resolveOwnership(jobs: readonly StoredRecord[], output: EmailExtractionAIOutput, email: RawInboxEmail): OwnershipResolution {
  const none: OwnershipResolution = { job: null, newCycle: false, previousJobId: null, needsConfirmation: false, confirmationKind: null, reason: null, candidates: [] };
  const active = jobs.filter((job) => ACTIVE_JOB_STATUSES.has(String(job.status)));
  // Thread ownership is unambiguous even when the reply has no company/role.
  const threadIds = new Set([email.in_reply_to ?? "", ...(email.references ?? [])].map((id) => normalizeMessageId(id) ?? "").filter(Boolean));
  if (threadIds.size) {
    const threaded = active.find((job) => Array.isArray(job.mail_threads)
      && job.mail_threads.some((id: unknown) => threadIds.has(normalizeMessageId(id) ?? "")));
    if (threaded) return { ...none, job: threaded, candidates: [threaded] };
  }
  if (output.confidence < 0.8) {
    return { ...none, needsConfirmation: true, confirmationKind: "low_confidence", reason: "AI 置信度不足，需确认归属。" };
  }
  if (!output.company) {
    return { ...none, needsConfirmation: true, confirmationKind: "missing_company", reason: "邮件未明确公司，需确认归属。" };
  }
  const role = output.role_title ?? "";
  if (!jobs.some((job) => sameCompanyName(String(job.company ?? ""), output.company ?? ""))) {
    const related = active.filter((job) => relatedCompanyName(String(job.company ?? ""), output.company ?? ""));
    if (related.length) {
      return { ...none, needsConfirmation: true, confirmationKind: "company_ambiguous", reason: "公司名只部分相同（可能是同集团的不同公司），需确认归属。", candidates: related };
    }
  }
  const activeSameCompany = active.filter((job) => sameCompanyName(String(job.company ?? ""), output.company ?? ""));
  const sameCompany = activeSameCompany.filter((job) => !(output.application_cycle
    && typeof job.application_cycle === "string"
    && output.application_cycle !== job.application_cycle));
  // Prefer an active same-cycle application before considering terminal/new-cycle
  // history, otherwise every follow-up email after a 60-day-old rejection would
  // create another job.
  if (sameCompany.length) {
    if (!role) {
      if (sameCompany.length === 1 && !["rejection", "cancellation", "reschedule", "deadline", "recruiter_followup"].includes(output.intent)) {
        return { ...none, job: sameCompany[0], candidates: sameCompany };
      }
      if (sameCompany.length >= 2) {
        return { ...none, needsConfirmation: true, confirmationKind: "multi_job_ambiguous", reason: "同公司有多个在投岗位，且邮件未写岗位名，需确认。", candidates: sameCompany };
      }
    } else {
      const scored = sameCompany.map((job) => ({ job, score: roleSimilarity(role, String(job.title ?? "")) })).sort((a, b) => b.score - a.score);
      // An exact title is unique even next to a sibling (后端开发工程师 vs 前端开发工程师 share 5 of 6 bigrams).
      if (scored[0].score >= 0.7 && (scored.length === 1 || scored[0].score - scored[1].score >= 0.2 || (scored[0].score === 1 && scored[1].score < 1))
        && !directionConflict(role, String(scored[0].job.title ?? ""))) {
        return { ...none, job: scored[0].job, candidates: sameCompany };
      }
    }
  }
  const terminal = jobs.filter((job) => TERMINAL_JOB_STATUSES.has(String(job.status)) && sameCompanyName(String(job.company ?? ""), output.company ?? ""));
  const sameRoleTerminal = terminal.filter((job) => (role ? roleSimilarity(role, String(job.title ?? "")) >= 0.7 : true));
  if (sameRoleTerminal.length && OPENING_INTENTS.has(output.intent)) {
    const latest = [...sameRoleTerminal].sort((a, b) => String(jobLastActivity(b) ?? "").localeCompare(String(jobLastActivity(a) ?? "")))[0];
    const gap = daysBetween(email.date, jobLastActivity(latest));
    const explicitDiff = Boolean(output.application_cycle && latest.application_cycle && output.application_cycle !== latest.application_cycle);
    if (latest.status === "rejected" && output.intent === "offer") {
      return { ...none, needsConfirmation: true, confirmationKind: "offer_after_rejection", reason: "已拒岗位收到 Offer，不自动解锁，需用户确认。", candidates: [latest] };
    }
    if (explicitDiff || (gap !== null && gap >= 60)) {
      return { ...none, newCycle: true, previousJobId: latest.id, candidates: [latest] };
    }
    return { ...none, needsConfirmation: true, confirmationKind: "terminal_recent", reason: "命中终态岗位但距上次不足 60 天，疑似被捞起或误拒，需确认。", candidates: [latest] };
  }
  const cycleMismatch = activeSameCompany.find((job) => output.application_cycle
    && typeof job.application_cycle === "string"
    && output.application_cycle !== job.application_cycle
    && (!role || roleSimilarity(role, String(job.title ?? "")) >= 0.7));
  if (cycleMismatch && OPENING_INTENTS.has(output.intent)) {
    return { ...none, newCycle: true, previousJobId: cycleMismatch.id, candidates: [cycleMismatch] };
  }
  const similarity = (job: StoredRecord) => roleSimilarity(role, String(job.title ?? ""));
  if (sameCompany.length === 1) {
    const only = sameCompany[0];
    if (!role || /^(?:招聘岗位|岗位|职位|其他|未知)$/i.test(role)) {
      if (["rejection", "cancellation", "reschedule", "deadline", "recruiter_followup"].includes(output.intent)) {
        return { ...none, needsConfirmation: true, confirmationKind: "missing_role", reason: "同公司仅一个岗位，但邮件未写岗位且属于非开启类，需确认。", candidates: sameCompany };
      }
      return { ...none, job: only, candidates: sameCompany };
    }
    if (directionConflict(role, String(only.title ?? ""))) {
      if (OPENING_INTENTS.has(output.intent)) return none;
      return { ...none, needsConfirmation: true, confirmationKind: "different_direction", reason: "同公司仅一个岗位，但邮件指向不同方向岗位，需确认。", candidates: sameCompany };
    }
    if (similarity(only) >= 0.7) return { ...none, job: only, candidates: sameCompany };
    if (OPENING_INTENTS.has(output.intent)) return none;
    return { ...none, needsConfirmation: true, confirmationKind: "different_direction", reason: "同公司仅一个岗位，但岗位名不匹配，需确认。", candidates: sameCompany };
  }
  if (sameCompany.length >= 2) {
    if (!role) return { ...none, needsConfirmation: true, confirmationKind: "multi_job_ambiguous", reason: "同公司有多个在投岗位，且邮件未写岗位名，需确认。", candidates: sameCompany };
    const scored = sameCompany.map((job) => ({ job, score: similarity(job) })).sort((a, b) => b.score - a.score);
    if (scored[0].score >= 0.7 && (scored[0].score - scored[1].score >= 0.2 || (scored[0].score === 1 && scored[1].score < 1))
      && !directionConflict(role, String(scored[0].job.title ?? ""))) {
      return { ...none, job: scored[0].job, candidates: sameCompany };
    }
    return { ...none, needsConfirmation: true, confirmationKind: "multi_job_ambiguous", reason: "同公司多个岗位无法唯一区分，需确认。", candidates: sameCompany };
  }
  if (output.company && role && output.confidence >= 0.8 && OPENING_INTENTS.has(output.intent)) return none;
  return { ...none, needsConfirmation: true, confirmationKind: "no_match", reason: "没有匹配到已有岗位；这类邮件不自动新建岗位，请先确认归属。" };
}

/** Mail dates come in many shapes ("Sat 2026-12-05 9:15 AM (UTC+08:00)", RFC 2822, ISO): compare instants, never strings. */
function mailMs(date: unknown): number | null {
  const ms = typeof date === "string" && date ? Date.parse(date) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

function byMailDateAsc(a: { date?: string | null }, b: { date?: string | null }): number {
  return (mailMs(a.date) ?? 0) - (mailMs(b.date) ?? 0);
}

function normalizedMessageId(id: unknown): string {
  return normalizeMessageId(id) ?? "";
}

/**
 * Message-ID candidates for cross-account dedupe: the RFC id as sent, plus the raw id when the
 * extension passes its prefixed stable id ("gmail:msg:<raw>" / "qq:msg:<raw>" …).
 */
function crossAccountMessageIds(id: unknown): string[] {
  const out = new Set<string>();
  const direct = normalizeMessageId(id);
  if (direct) out.add(direct);
  const raw = String(id ?? "").trim();
  const prefixed = /^(?:gmail|qq|163|outlook):msg:(.+)$/i.exec(raw);
  if (prefixed) {
    const inner = normalizeMessageId(prefixed[1]);
    if (inner) out.add(inner);
  }
  return [...out];
}

function normalizeFromForFingerprint(from: unknown): string {
  const raw = typeof from === "string" ? from.trim() : "";
  if (!raw) return "";
  const bracketed = /<([^<>\s]+@[^<>\s]+)>/.exec(raw)?.[1];
  const plainAddr = !bracketed && /^[^<>\s]+@[^<>\s]+$/.test(raw) ? raw : "";
  return (bracketed ?? plainAddr ?? raw).toLowerCase().replace(/\s+/g, " ").trim();
}

function normalizeSubjectForFingerprint(subject: unknown): string {
  return typeof subject === "string"
    ? subject.replace(/^(?:(?:re|fw|fwd|回复|转发)\s*[:：]\s*)+/i, "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 200)
    : "";
}

function dateMinuteKey(date: unknown): string {
  if (typeof date !== "string" || !date.trim()) return "";
  const parsed = Date.parse(date);
  if (Number.isFinite(parsed)) return new Date(Math.floor(parsed / 60_000) * 60_000).toISOString().slice(0, 16);
  return date.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 24);
}

/** Cross-account identity when Message-ID is missing: sender + subject + minute of the mail date. */
function mailFingerprint(from: unknown, subject: unknown, date: unknown): string | null {
  const fromKey = normalizeFromForFingerprint(from);
  const subjectKey = normalizeSubjectForFingerprint(subject);
  const minute = dateMinuteKey(date);
  if (!fromKey || !subjectKey || !minute) return null;
  return `${fromKey}|${subjectKey}|${minute}`;
}

type CrossAccountIndex = {
  messageIds: Map<string, number | null>;
  fingerprints: Map<string, number | null>;
};

function indexEmailIdentity(
  index: CrossAccountIndex,
  input: { from?: unknown; subject?: unknown; date?: unknown; messageId?: unknown; emailKey?: unknown; jobId?: number | null },
): void {
  const jobId = typeof input.jobId === "number" ? input.jobId : null;
  const addMessageId = (candidate: unknown) => {
    for (const id of crossAccountMessageIds(candidate)) {
      if (!index.messageIds.has(id) || (index.messageIds.get(id) === null && jobId !== null)) index.messageIds.set(id, jobId);
    }
  };
  addMessageId(input.messageId);
  if (typeof input.emailKey === "string") {
    const sep = input.emailKey.indexOf("|mid:");
    if (sep >= 0) addMessageId(input.emailKey.slice(sep + 5));
  }
  const fp = mailFingerprint(input.from, input.subject, input.date);
  if (fp && (!index.fingerprints.has(fp) || (index.fingerprints.get(fp) === null && jobId !== null))) {
    index.fingerprints.set(fp, jobId);
  }
}

async function buildCrossAccountIndex(store: CoreStore, currentState: MailboxSyncAccountState): Promise<CrossAccountIndex> {
  const index: CrossAccountIndex = { messageIds: new Map(), fingerprints: new Map() };
  const docs = await store.all("doc");
  const doc = docs.find((item) => item.kind === "note" && item.title === SYNC_STATE_TITLE) ?? null;
  const meta = (doc?.inbox_sync_state && typeof doc.inbox_sync_state === "object" ? doc.inbox_sync_state : {}) as Record<string, unknown>;
  const accounts = (meta.accounts && typeof meta.accounts === "object" ? meta.accounts : {}) as Record<string, MailboxSyncAccountState>;
  const states = new Map<string, MailboxSyncAccountState>();
  for (const [key, value] of Object.entries(accounts)) {
    if (value && typeof value === "object") states.set(accountKey(key), value);
  }
  states.set(accountKey(currentState.account), currentState);
  for (const state of states.values()) {
    const ledger = state.processed_keys && typeof state.processed_keys === "object" ? state.processed_keys : {};
    for (const [ledgerKey, entry] of Object.entries(ledger)) {
      if (!entry || typeof entry !== "object") continue;
      const jobId = typeof entry.job_id === "number" ? entry.job_id : null;
      const sep = ledgerKey.indexOf("|mid:");
      if (sep >= 0) {
        for (const id of crossAccountMessageIds(ledgerKey.slice(sep + 5))) {
          if (!index.messageIds.has(id) || (index.messageIds.get(id) === null && jobId !== null)) index.messageIds.set(id, jobId);
        }
      }
      if (entry.message_id) {
        for (const id of crossAccountMessageIds(entry.message_id)) {
          if (!index.messageIds.has(id) || (index.messageIds.get(id) === null && jobId !== null)) index.messageIds.set(id, jobId);
        }
      }
      if (typeof entry.fingerprint === "string" && entry.fingerprint && !index.fingerprints.has(entry.fingerprint)) {
        index.fingerprints.set(entry.fingerprint, jobId);
      }
    }
    for (const item of [...(Array.isArray(state.recent_feed) ? state.recent_feed : []), ...(Array.isArray(state.pending_confirmations) ? state.pending_confirmations : [])]) {
      if (!item || typeof item !== "object") continue;
      indexEmailIdentity(index, {
        from: item.from,
        subject: item.subject,
        date: item.date,
        messageId: item.evidence?.message_id ?? null,
        emailKey: item.email_key,
        jobId: typeof item.job_id === "number" ? item.job_id : null,
      });
    }
  }
  return index;
}

function matchCrossAccount(index: CrossAccountIndex, messageIds: readonly string[], fingerprint: string | null): { matched: boolean; jobId: number | null } {
  let matched = false;
  let jobId: number | null = null;
  for (const id of messageIds) {
    if (!index.messageIds.has(id)) continue;
    matched = true;
    if (jobId === null && typeof index.messageIds.get(id) === "number") jobId = index.messageIds.get(id)!;
  }
  if (!matched && fingerprint && index.fingerprints.has(fingerprint)) {
    matched = true;
    const found = index.fingerprints.get(fingerprint);
    if (typeof found === "number") jobId = found;
  }
  return { matched, jobId };
}

const PROCESSED_KEYS_MAX = 2000;
const PROCESSED_KEYS_WINDOW_DAYS = 180;

/** Keep the ledger bounded; applied mail stays deduplicated by job.mail_threads (Message-ID). */
function pruneProcessedKeys(ledger: MailboxSyncAccountState["processed_keys"], pending: readonly InboxAutomationItem[], now: string): MailboxSyncAccountState["processed_keys"] {
  const keep = new Set(pending.map((item) => item.email_key).filter(Boolean));
  const nowMs = mailMs(now) ?? Date.now();
  const cutoff = nowMs - PROCESSED_KEYS_WINDOW_DAYS * 86_400_000;
  const entries = Object.entries(ledger)
    .filter(([key, entry]) => keep.has(key) || (mailMs(entry.seen_at) ?? nowMs) >= cutoff)
    .sort(([ka, a], [kb, b]) => Number(keep.has(kb)) - Number(keep.has(ka)) || (mailMs(b.seen_at) ?? nowMs) - (mailMs(a.seen_at) ?? nowMs));
  return Object.fromEntries(entries.slice(0, Math.max(PROCESSED_KEYS_MAX, keep.size)));
}

/**
 * One in-process queue per store for everything that reads-modifies-writes the
 * inbox state doc (ingest, confirm, undo): two syncs racing would otherwise both
 * miss the ledger and create the same job twice.
 */
const inboxLocks = new WeakMap<object, Promise<unknown>>();
function withInboxLock<T>(store: CoreStore, fn: () => Promise<T>): Promise<T> {
  const run = (inboxLocks.get(store) ?? Promise.resolve()).then(fn);
  inboxLocks.set(store, run.catch(() => undefined));
  return run;
}

function jobLastActivity(job: StoredRecord): string | null {
  return (typeof job.latest_mail_at === "string" ? job.latest_mail_at : null)
    || (typeof job.updated_at === "string" ? job.updated_at : null);
}

function mailThreadsOf(job: StoredRecord | null, email: RawInboxEmail): string[] {
  const existing = Array.isArray(job?.mail_threads) ? job!.mail_threads.map(String) : [];
  const incoming = [email.message_id, email.in_reply_to, ...(email.references ?? [])]
    .map((id) => normalizeMessageId(id) ?? "")
    .filter(Boolean);
  return [...new Set([...existing, ...incoming])].slice(-50);
}

/**
 * Ingest a batch of raw job emails (from connected IMAP MailClient OR pasted by user)
 * with per-account state, Message-ID ledger, D1/D2 ownership and undoable feed.
 */
type IngestOptions = {
    engine?: ReasoningEngine | null;
    account?: string | null;
    reset?: boolean;
    listedCount?: number;
    bodyReadCount?: number;
    skippedNoiseCount?: number;
    hasMore?: boolean;
    headUid?: number | null;
    uidValidity?: string | null;
    backfillBeforeUid?: number | null;
    backfillDone?: boolean;
    backfillSinceDays?: number;
    backfillSinceIso?: string | null;
    useModel?: boolean;
    bodyPolicy?: MailBodyPolicy;
    budget?: Partial<MailAiBudget> | null;
    usage?: MailAiUsage;
    /** agent_supplied: emails an Agent wrote into sync_inbox_emails; every write they would cause waits for the user. */
    source?: "agent_supplied" | null;
    prepared?: Map<string, { output: EmailExtractionAIOutput; evidence: EmailEvidence; extraction: MailBodyExtraction }>;
};

export function ingestJobEmails(store: CoreStore, emails: readonly RawInboxEmail[], ctx: CoreContext, options: IngestOptions = {}): Promise<InboxSyncReport> {
  return withInboxLock(store, () => ingestJobEmailsLocked(store, emails, ctx, options));
}

async function ingestJobEmailsLocked(store: CoreStore, emails: readonly RawInboxEmail[], ctx: CoreContext, options: IngestOptions): Promise<InboxSyncReport> {
  const t0 = Date.now();
  const todayYear = ctx.today.slice(0, 4);
  const account = options.account ?? emails[0]?.account ?? null;
  const loaded = await loadMailboxState(store, account, options.backfillSinceDays ?? 90);
  const state = loaded.state;
  if (options.reset) {
    state.processed_keys = {};
    state.recent_feed = [];
    state.pending_confirmations = [];
  }
  const jobs = await store.all("job");
  const events = await store.all("event");
  const crossIndex = await buildCrossAccountIndex(store, state);
  const ledger = state.processed_keys;
  const baseFeed = state.recent_feed;
  const pending = [...state.pending_confirmations];
  const newItems: InboxAutomationItem[] = [];
  const usage = options.usage ?? newMailAiUsage();
  let jobRelatedCount = 0;
  let deduplicatedCount = 0;
  let ambiguousCount = 0;
  let createdJobsCount = 0;
  let modelDecidedCount = 0;
  let skippedNoiseCount = options.skippedNoiseCount ?? 0;

  const targetStatus = (intent: string): JobStatus | null => {
    if (intent === "offer") return "offer";
    if (intent === "interview_invite" || intent === "reschedule") return "interview";
    if (intent === "test_invite") return "test";
    if (intent === "application_receipt") return "applied";
    if (intent === "rejection") return "rejected";
    return null;
  };

  const preparedEmail = async (email: RawInboxEmail, key: string): Promise<{ output: EmailExtractionAIOutput; evidence: EmailEvidence; extraction: MailBodyExtraction; decided_by: "model" | "rules" } | null> => {
    const ready = options.prepared?.get(email.id) ?? options.prepared?.get(key);
    if (ready) return { ...ready, decided_by: "model" };
    const extraction = extractMailBody({
      text: email.text,
      html: email.html ?? null,
      policy: options.bodyPolicy ?? "smart",
      include_quoted: false,
      attachments: email.attachments ?? [],
      calendar_ics: email.calendar_ics ?? null,
    });
    if (!options.prepared && options.engine && options.useModel !== false) {
      const ai = await extractEmailWithAI({
        id: email.id,
        from: email.from,
        subject: email.subject,
        date: email.date,
        text: email.text,
        html: email.html ?? null,
        message_id: email.message_id ?? null,
        attachments: email.attachments ?? [],
        calendar_ics: email.calendar_ics ?? null,
        account,
      }, {
        engine: options.engine,
        usage,
        budget: options.budget,
        bodyPolicy: options.bodyPolicy,
      });
      if (ai.validated) return { output: ai.validated.output, evidence: ai.validated.evidence, extraction: ai.extraction, decided_by: "model" };
    }
    const parsed = classifyEmailDeterministically(email, todayYear, extraction);
    const raw: EmailExtractionAIOutput = {
      intent: parsed.intent as EmailExtractionAIOutput["intent"],
      company: parsed.company || null,
      role_title: parsed.role_title === "招聘岗位" ? null : parsed.role_title || null,
      department: null,
      event_at: parsed.event_at,
      event_timezone: parsed.event_timezone,
      event_url: parsed.event_url,
      round: null,
      application_cycle: null,
      confidence: 0.85,
      rationale: "确定性规则",
      quote: parsed.quote,
      needs_more_context: false,
    };
    const validated = validateExtraction(raw, {
      id: email.id, from: email.from, subject: email.subject, date: email.date,
      text: email.text, html: email.html ?? null, message_id: email.message_id ?? null,
      uid: email.uid ?? null, uid_validity: email.uid_validity ?? null, account,
      attachments: email.attachments ?? [],
    }, extraction);
    return validated ? { output: validated.output, evidence: validated.evidence, extraction, decided_by: "rules" } : null;
  };

  for (const email of emails) {
    const key = mailEmailKey({
      id: email.id, from: email.from, subject: email.subject, date: email.date,
      text: email.text, message_id: email.message_id ?? null, uid: email.uid ?? null,
      uid_validity: email.uid_validity ?? null, account,
    }, account);
    if (ledger[key]) {
      deduplicatedCount += 1;
      continue;
    }
    const messageIds = crossAccountMessageIds(email.message_id);
    const messageId = messageIds[0] ?? "";
    const fingerprint = mailFingerprint(email.from, email.subject, email.date);
    const owner = messageIds.length
      ? jobs.find((job) => Array.isArray(job.mail_threads) && job.mail_threads.some((id: unknown) => messageIds.includes(normalizedMessageId(id))))
      : null;
    if (owner) {
      ledger[key] = { seen_at: ctx.now, disposition: "applied", job_id: owner.id, message_id: messageId || null, fingerprint };
      deduplicatedCount += 1;
      continue;
    }
    if (messageIds.length || fingerprint) {
      const duplicate = matchCrossAccount(crossIndex, messageIds, fingerprint);
      if (duplicate.matched) {
        // Same mail already ingested under another account (IMAP ↔ extension webmail): never create a second job/event.
        ledger[key] = { seen_at: ctx.now, disposition: "applied", job_id: duplicate.jobId, message_id: messageId || null, fingerprint };
        deduplicatedCount += 1;
        continue;
      }
    }
    const ready = await preparedEmail(email, key);
    if (!ready) {
      ledger[key] = { seen_at: ctx.now, disposition: "skipped" };
      continue;
    }
    const output = ready.output;
    if (ready.decided_by === "model") modelDecidedCount += 1;
    if (output.intent === "irrelevant") {
      ledger[key] = { seen_at: ctx.now, disposition: "skipped" };
      skippedNoiseCount += 1;
      continue;
    }
    jobRelatedCount += 1;
    const resolution = resolveOwnership(jobs, output, email);
    const evidence = ready.evidence;
    const cycle = cycleOf(output, email.date);
    const candidateItems = resolution.candidates.map((job) => ({
      id: job.id,
      label: label(job),
      status: String(job.status),
      application_cycle: typeof job.application_cycle === "string" ? job.application_cycle : null,
    }));

    if (output.intent === "interview_feedback" && !resolution.job) {
      ledger[key] = { seen_at: ctx.now, disposition: "skipped" };
      skippedNoiseCount += 1;
      continue;
    }

    const ambiguous = resolution.needsConfirmation || (!resolution.job && ["rejection", "cancellation", "reschedule", "deadline", "recruiter_followup", "application_receipt"].includes(output.intent));
    // Write gate on intent, not only ownership (W1-4): a new job, a terminal status, and anything an
    // Agent-supplied email would write all stop at a card that says what confirming will write.
    const proposedStatus = targetStatus(output.intent);
    const ownJob = ambiguous ? null : resolution.job;
    const opensJob = !ambiguous && (!ownJob || resolution.newCycle);
    const ownLatestMs = ownJob ? mailMs(ownJob.latest_mail_at) : null;
    const ownHistorical = mailMs(email.date) !== null && ownLatestMs !== null && mailMs(email.date)! < ownLatestMs;
    const terminalMove = Boolean(ownJob && !opensJob && TERMINAL_INTENTS.has(output.intent) && !ownHistorical
      && shouldAdvanceStatus(ownJob.status as JobStatus, proposedStatus));
    const agentSupplied = options.source === "agent_supplied";
    const tzUnresolved = output.timezone_unresolved === true;
    if (ambiguous || opensJob || terminalMove || agentSupplied || tzUnresolved) {
      ambiguousCount += 1;
      const single = ambiguous ? (resolution.candidates.length === 1 ? resolution.candidates[0] : null) : ownJob;
      const proposal = proposedChange(output.company, output.role_title, opensJob ? null : single, opensJob, proposedStatus);
      const candidates = ambiguous ? resolution.candidates : ownJob && !opensJob ? [ownJob] : resolution.candidates;
      const viaAgent = agentSupplied ? "这封邮件由助手提供，" : "";
      const tzNote = tzUnresolved ? `邮件时间「${(output.event_at ?? "").replace("T", " ")} ${output.event_timezone ?? ""}」的时区无法确定，已按原文保留；` : "";
      const item: InboxAutomationItem = {
        email_id: email.id,
        subject: email.subject,
        from: email.from,
        date: email.date,
        intent: output.intent as JobEmailIntent,
        company: output.company ?? "",
        role_title: output.role_title ?? "",
        job_id: null,
        job_label: `${output.company ?? "未知公司"} · ${output.role_title ?? "待确认"}`,
        before_status: null,
        after_status: null,
        event_id: null,
        event_title: null,
        event_at: output.event_at,
        event_timezone: output.event_timezone,
        event_url: output.event_url,
        source_quote: evidence.quote,
        change_ids: [],
        created_job: false,
        deduplicated: false,
        needs_confirmation: true,
        ambiguity_reason: ambiguous ? `${viaAgent}${tzNote}${resolution.reason ?? "需要确认归属。"}` : `${viaAgent}${tzNote}${proposal}，需你确认。`,
        candidate_job_ids: candidates.map((job) => job.id),
        evidence,
        department: output.department,
        round: output.round,
        application_cycle: output.application_cycle ?? cycle,
        confidence: output.confidence,
        confirmation_kind: ambiguous ? resolution.confirmationKind ?? "no_match" : agentSupplied ? "agent_supplied" : opensJob ? "new_job" : terminalMove ? "terminal_status" : "timezone_unresolved",
        candidate_jobs: ambiguous ? candidateItems : candidates.map((job) => ({ id: job.id, label: label(job), status: String(job.status), application_cycle: typeof job.application_cycle === "string" ? job.application_cycle : null })),
        email_key: key,
        proposed_status: proposedStatus ?? (opensJob ? "applied" : null),
        proposed_from: single && !opensJob ? (single.status as JobStatus) ?? null : null,
        proposed_change: proposal,
        decided_by: ready.decided_by,
      };
      newItems.push(item);
      pending.push(item);
      ledger[key] = { seen_at: ctx.now, disposition: "pending", message_id: messageId || null, fingerprint };
      indexEmailIdentity(crossIndex, { from: email.from, subject: email.subject, date: email.date, messageId: messageId || null, emailKey: key, jobId: null });
      continue;
    }

    // 这封邮件带来的所有写入（新建岗位、状态、元数据、事项）是一个批次：从「最近改动」撤其中任意一条，整封邮件一起撤。
    const mailCtx = { ...ctx, actor: MAIL_ACTOR, op: newBatchId("mail") };
    let job = resolution.job;
    const beforeStatus: JobStatus | null = job ? (job.status as JobStatus) : null;
    let createdJob = false;
    const changeIds: number[] = [];
    if (!job || resolution.newCycle) {
      const previous = job?.id ?? resolution.previousJobId;
      const created = await saveRecord(store, {
        type: "job",
        data: {
          company: output.company,
          title: output.role_title ?? "招聘岗位",
          status: targetStatus(output.intent) ?? "applied",
          notes: `由邮箱自动识别（${email.subject}）：${evidence.quote}`,
          source: "mail",
          application_cycle: cycle,
          series_key: seriesKey(output.company ?? "", output.role_title ?? ""),
          previous_job_id: previous ?? null,
          latest_mail_at: email.date,
          mail_threads: mailThreadsOf(null, email),
        },
      }, mailCtx);
      job = created.record;
      jobs.push(job);
      createdJob = true;
      createdJobsCount += 1;
      if (created.change_id) changeIds.push(created.change_id);
    }

    const emailMs = mailMs(email.date);
    const latestMs = mailMs(job.latest_mail_at);
    const historical = emailMs !== null && latestMs !== null && emailMs < latestMs;
    const nextStatus = targetStatus(output.intent);
    let afterStatus = job.status as JobStatus;
    let statusPending = false;
    if (!historical && shouldAdvanceStatus(beforeStatus ?? undefined, nextStatus)) {
      const updated = await saveRecord(store, { type: "job", id: job.id, data: { status: nextStatus } }, mailCtx);
      job = updated.record;
      const statusIndex = jobs.findIndex((item) => item.id === job!.id);
      if (statusIndex >= 0) jobs[statusIndex] = job;
      // 终态（offer / 未通过 / 不投了）在 operations 层只挂待确认项、状态没动：读回真实状态，这封计入待确认而不是已更新。
      afterStatus = job.status as JobStatus;
      if (updated.needs_confirmation) {
        statusPending = true;
        ambiguousCount += 1;
      }
      if (updated.change_id) changeIds.push(updated.change_id);
    }
    if (statusPending) {
      // Fallback gate: saveRecord refused a terminal status under the mail actor and attached
      // pending_confirmation on the job instead of moving it. Surface it as a real pending card
      // (never as an applied item) so the user can confirm or ignore it.
      const proposal = proposedChange(output.company, output.role_title, job, false, nextStatus);
      const pendingJob = job;
      const item: InboxAutomationItem = {
        email_id: email.id,
        subject: email.subject,
        from: email.from,
        date: email.date,
        intent: output.intent as JobEmailIntent,
        company: output.company ?? "",
        role_title: output.role_title ?? "",
        job_id: pendingJob.id,
        job_label: label(pendingJob),
        before_status: beforeStatus,
        after_status: afterStatus,
        event_id: null,
        event_title: null,
        event_at: output.event_at,
        event_timezone: output.event_timezone,
        event_url: output.event_url,
        source_quote: evidence.quote,
        change_ids: [...changeIds],
        created_job: createdJob,
        deduplicated: false,
        needs_confirmation: true,
        ambiguity_reason: `${proposal}，需你确认。`,
        candidate_job_ids: [pendingJob.id],
        evidence,
        department: output.department,
        round: output.round,
        application_cycle: output.application_cycle ?? cycle,
        confidence: output.confidence,
        confirmation_kind: "terminal_status",
        candidate_jobs: [{
          id: pendingJob.id,
          label: label(pendingJob),
          status: String(beforeStatus),
          application_cycle: typeof pendingJob.application_cycle === "string" ? pendingJob.application_cycle : null,
        }],
        email_key: key,
        proposed_status: nextStatus,
        proposed_from: beforeStatus,
        proposed_change: proposal,
        decided_by: ready.decided_by,
      };
      newItems.push(item);
      pending.push(item);
      ledger[key] = { seen_at: ctx.now, disposition: "pending", job_id: pendingJob.id, message_id: messageId || null, fingerprint };
      indexEmailIdentity(crossIndex, { from: email.from, subject: email.subject, date: email.date, messageId: messageId || null, emailKey: key, jobId: pendingJob.id });
      continue;
    }
    const latestMailAt = emailMs !== null && (latestMs === null || emailMs > latestMs) ? email.date : job.latest_mail_at ?? email.date;
    const metadata = await saveRecord(store, {
      type: "job",
      id: job.id,
      data: {
        application_cycle: job.application_cycle ?? cycle,
        series_key: job.series_key ?? seriesKey(output.company ?? "", output.role_title ?? ""),
        previous_job_id: job.previous_job_id ?? resolution.previousJobId ?? null,
        mail_threads: mailThreadsOf(job, email),
        latest_mail_at: latestMailAt,
      },
    }, mailCtx);
    job = metadata.record;
    const metadataIndex = jobs.findIndex((item) => item.id === job!.id);
    if (metadataIndex >= 0) jobs[metadataIndex] = job;
    if (metadata.change_id) changeIds.push(metadata.change_id);

    let eventId: number | null = null;
    let eventTitle: string | null = null;
    if (!historical && ["interview_invite", "test_invite", "deadline", "reschedule", "cancellation", "offer"].includes(output.intent)) {
      const cancelKind = /笔试|测评|考试|coding|assessment/i.test(`${email.subject}\n${email.text}`) ? "test" : "interview";
      const kind = output.intent === "cancellation" ? cancelKind
        : output.intent === "test_invite" ? "test"
          : output.intent === "deadline" || output.intent === "offer" ? "deadline" : "interview";
      const open = events.filter((event) => event.job_id === job!.id && event.kind === kind && !event.done);
      if (output.intent === "cancellation") {
        const target = open[open.length - 1];
        if (target) {
          const cancelled = await saveRecord(store, { type: "event", id: target.id, data: { done: true, notes: `[已取消] 源自邮件「${email.subject}」` } }, mailCtx);
          eventId = cancelled.record.id;
          eventTitle = `${String(cancelled.record.title ?? "日程")}（已取消）`;
          if (cancelled.change_id) changeIds.push(cancelled.change_id);
        }
      } else if (output.intent === "reschedule" && (open.length || !output.event_at)) {
        const target = open.at(-1);
        if (target) {
          const updated = await saveRecord(store, { type: "event", id: target.id, data: {
            ...(output.event_at ? { at: output.event_at } : {}),
            ...(output.event_url ? { url: output.event_url } : {}),
            notes: `[已改期] 源自邮件「${email.subject}」：${evidence.quote}`,
          } }, mailCtx);
          eventId = updated.record.id;
          eventTitle = String(updated.record.title ?? "日程");
          if (updated.change_id) changeIds.push(updated.change_id);
        }
      } else {
        const existing = open.find((event) => (event.round ?? null) === (output.round ?? null)
          && Boolean(event.at && output.event_at)
          && Math.abs(Date.parse(String(event.at)) - Date.parse(output.event_at!)) <= 30 * 60_000);
        if (existing) {
          eventId = existing.id;
          eventTitle = String(existing.title ?? "日程");
          if (output.event_url && !existing.url) {
            const updated = await saveRecord(store, { type: "event", id: existing.id, data: { url: output.event_url } }, mailCtx);
            eventId = updated.record.id;
            if (updated.change_id) changeIds.push(updated.change_id);
          }
        } else {
        const title = `${output.company ?? "公司"} ${kind === "interview" ? "面试" : kind === "test" ? "笔试/测评" : "截止提醒"}${output.role_title ? ` · ${output.role_title}` : ""}`;
        const created = await saveRecord(store, { type: "event", data: {
          kind,
          title,
          job_id: job.id,
          ...(output.event_at ? { at: output.event_at } : {}),
          ...(output.event_url ? { url: output.event_url } : {}),
          notes: `源自邮件「${email.subject}」：${evidence.quote}`,
          round: output.round,
          mail_stage: `${kind}:${output.round ?? ""}`,
          source_email_key: key,
        } }, mailCtx);
        eventId = created.record.id;
        eventTitle = title;
        events.push(created.record);
        if (created.change_id) changeIds.push(created.change_id);
      }
    }
    }

    const item: InboxAutomationItem = {
      email_id: email.id,
      subject: email.subject,
      from: email.from,
      date: email.date,
      intent: output.intent as JobEmailIntent,
      company: output.company ?? "",
      role_title: output.role_title ?? "",
      job_id: job.id,
      job_label: label(job),
      before_status: beforeStatus,
      after_status: afterStatus,
      event_id: eventId,
      event_title: eventTitle,
      event_at: output.event_at,
      event_timezone: output.event_timezone,
      event_url: output.event_url,
      source_quote: evidence.quote,
      change_ids: changeIds,
      created_job: createdJob,
      deduplicated: false,
      needs_confirmation: false,
      ambiguity_reason: null,
      candidate_job_ids: [],
      evidence,
      department: output.department,
      round: output.round,
      application_cycle: output.application_cycle ?? cycle,
      confidence: output.confidence,
      candidate_jobs: [],
      historical_guard: historical,
      email_key: key,
      decided_by: ready.decided_by,
    };
    newItems.push(item);
    ledger[key] = { seen_at: ctx.now, disposition: "applied", job_id: job.id, message_id: messageId || null, fingerprint };
    indexEmailIdentity(crossIndex, { from: email.from, subject: email.subject, date: email.date, messageId: messageId || null, emailKey: key, jobId: job.id });
  }

  state.pending_confirmations = pending.slice(-500);
  state.processed_keys = pruneProcessedKeys(ledger, state.pending_confirmations, ctx.now);
  const newestFirst = [...newItems].sort((a, b) => byMailDateAsc(b, a));
  state.recent_feed = [...newestFirst, ...baseFeed].slice(0, 100);
  state.last_synced_at = ctx.now;
  state.uid_validity = options.uidValidity ?? state.uid_validity;
  state.head_uid = options.headUid !== undefined ? options.headUid : state.head_uid;
  state.backfill_before_uid = options.backfillBeforeUid !== undefined ? options.backfillBeforeUid : state.backfill_before_uid;
  state.backfill_done = options.backfillDone !== undefined ? options.backfillDone : state.backfill_done;
  state.backfill_since_days = options.backfillSinceDays ?? state.backfill_since_days;
  state.backfill_since_iso = options.backfillSinceIso ?? state.backfill_since_iso;
  await saveMailboxState(store, loaded.doc?.id, state, ctx);

  // 岗位上挂了终态待确认项的（proposed_status）也不算「已更新」。
  const updatedCount = newItems.filter((item) => !item.needs_confirmation && !item.proposed_status).length;
  const listed = options.listedCount ?? emails.length;
  const summary = (newItems.length
    ? `已识别并更新 ${updatedCount} 项求职进度${ambiguousCount ? `，另有 ${ambiguousCount} 封待你确认（确认前不改看板）` : ""}（检查 ${listed} 封，求职相关 ${jobRelatedCount} 封，去重 ${deduplicatedCount} 封）`
    : `已检查 ${listed} 封邮件，暂无新增求职状态变化（求职相关 ${jobRelatedCount} 封，去重 ${deduplicatedCount} 封）`) + (options.hasMore ? "；还有更早邮件，可继续回填" : "") + "。";

  return {
    synced_at: ctx.now,
    duration_ms: Date.now() - t0,
    scanned_count: emails.length,
    listed_count: listed,
    checked_count: listed,
    body_read_count: options.bodyReadCount ?? 0,
    job_related_count: jobRelatedCount,
    updated_count: updatedCount,
    created_jobs_count: createdJobsCount,
    deduplicated_count: deduplicatedCount,
    skipped_noise_count: skippedNoiseCount,
    ambiguous_count: ambiguousCount,
    new_cursor: state.uid_validity && state.head_uid !== null ? `${state.uid_validity}:${state.head_uid}` : null,
    has_more: options.hasMore === true,
    backfill_done: state.backfill_done,
    next_before_uid: state.backfill_before_uid === null ? null : String(state.backfill_before_uid),
    account: state.account,
    // Honest about who decided: ai_two_stage only when the model actually decided at least one mail.
    triage_mode: modelDecidedCount > 0 ? "ai_two_stage" : "deterministic_fallback",
    needs_confirmation: pending.slice(-500),
    progress: {
      window_days: state.backfill_since_days,
      head_uid: state.head_uid,
      backfill_before_uid: state.backfill_before_uid,
      ai_calls: usage.calls,
      tokens_used: usage.tokens,
    },
    items: newItems,
    summary,
  };
}

/** Incremental sync directly from connected companion MailClient (IMAP). */
export async function syncConnectedMailbox(
  store: CoreStore,
  mail: MailClient | null | undefined,
  ctx: CoreContext,
  options: {
    days?: number;
    limit?: number;
    pageSize?: number;
    maxPages?: number;
    backfill?: boolean;
    useModel?: boolean;
    bodyPolicy?: MailBodyPolicy;
    engine?: ReasoningEngine | null;
    budget?: Partial<MailAiBudget> | null;
  } = {},
): Promise<InboxSyncReport> {
  if (!mail) {
    throw new CoreError("尚未连接邮箱：请在桌面伴侣「设置 → 邮箱」连接 QQ / 163 / Gmail，或直接粘贴邀约邮件体验自动归档。", "not_configured");
  }
  const loaded = await loadMailboxState(store, mail.address, options.days ?? 90);
  const state = loaded.state;
  const days = Math.max(1, Math.min(365, Math.trunc(Number(options.days) || state.backfill_since_days || 90)));
  const pageSize = Math.max(10, Math.min(100, Math.trunc(Number(options.pageSize ?? options.limit) || 50)));
  const maxPages = Math.max(1, Math.min(6, Math.trunc(Number(options.maxPages) || 4)));
  const usage = newMailAiUsage();
  const prepared = new Map<string, { output: EmailExtractionAIOutput; evidence: EmailEvidence; extraction: MailBodyExtraction }>();
  const rawEmails: RawInboxEmail[] = [];
  let listedCount = 0;
  let bodyReadCount = 0;
  let skippedNoise = 0;
  let pages = 0;
  let hasMore = false;
  let headUid = state.head_uid;
  let before = state.backfill_before_uid;
  // A mailbox that was empty on the first sync has no head; keep probing the
  // newest page until we actually see a UID.
  let done = state.head_uid === null ? false : state.backfill_done;
  let validity = state.uid_validity;
  const sinceIso = state.backfill_since_iso ?? new Date(Date.now() - days * 86_400_000).toISOString();

  const consume = async (messages: MailSummary[]) => {
    listedCount += messages.length;
    if (!messages.length) return true;
    const triage = await triageEmails(messages.map((message) => ({
      id: message.id,
      from: message.from,
      subject: message.subject,
      date: message.date,
      preview: message.preview,
      has_attachments: message.has_attachments,
      attachment_names: message.attachment_names,
      message_id: message.message_id,
    })), { engine: options.engine, useModel: options.useModel, usage, budget: options.budget });
    skippedNoise += triage.skipped_noise;
    if (triage.usage.budget_exhausted) return false;
    for (const message of messages) {
      const verdict = triage.verdicts.get(message.id);
      if (!verdict || verdict.relevance === "irrelevant" || verdict.coarse_category === "job_digest_noise") continue;
      const key = mailEmailKey({
        id: message.id, from: message.from, subject: message.subject, date: message.date,
        text: message.preview, message_id: message.message_id ?? null, uid: message.id,
        uid_validity: validity, account: mail.address,
      }, mail.address);
      if (state.processed_keys[key]) continue;
      bodyReadCount += 1;
      try {
        const full = await mail!.read(message.id);
        const email: RawInboxEmail = {
          id: full.id,
          from: full.from,
          subject: full.subject,
          date: full.date,
          text: full.text,
          html: full.html,
          message_id: full.message_id,
          in_reply_to: full.in_reply_to,
          references: full.references,
          attachments: full.attachment_meta,
          calendar_ics: full.calendar_ics,
          uid: full.id,
          uid_validity: validity,
          account: mail!.address,
        };
        rawEmails.push(email);
        if (options.engine && options.useModel !== false) {
          const ai = await extractEmailWithAI({
            ...email,
            text: full.text,
            html: full.html,
          }, { engine: options.engine, usage, budget: options.budget, bodyPolicy: options.bodyPolicy });
          if (ai.usage.budget_exhausted) {
            rawEmails.pop();
            return false;
          }
          if (ai.validated) prepared.set(email.id, { output: ai.validated.output, evidence: ai.validated.evidence, extraction: ai.extraction });
        }
      } catch {
        // Keep the summary as a deterministic fallback candidate.
        rawEmails.push({
          id: message.id, from: message.from, subject: message.subject, date: message.date,
          text: message.preview, html: null, message_id: message.message_id,
          uid: message.id, uid_validity: validity, account: mail!.address,
        });
      }
    }
    return true;
  };

  // Incremental first (head cursor), then backfill toward older mail.
  if (headUid !== null) {
    while (pages < maxPages) {
      const page = await mail.list({ sinceDays: days, cursor: null, afterUid: String(headUid), max: pageSize });
      const pageValidity = page.cursor?.split(":")[0] ?? validity;
      if (state.uid_validity && pageValidity && pageValidity !== state.uid_validity) {
        // UIDVALIDITY rebuild: keep mid:* ledger entries, reset UID cursors.
        headUid = null;
        before = null;
        done = false;
        validity = pageValidity;
        break;
      }
      validity = pageValidity;
      const ok = await consume(page.messages);
      pages += 1;
      if (!ok) { hasMore = true; break; }
      if (page.next_after_uid) headUid = Number(page.next_after_uid);
      hasMore = page.has_more === true;
      if (!hasMore) break;
    }
  } else {
    headUid = null;
  }

  // No head yet (fresh account, or UIDVALIDITY reset): always read the newest
  // page once to set the head, even when the caller asked for no backfill.
  const backfill = options.backfill !== false || headUid === null;
  if (backfill && !done && pages < maxPages) {
    while (pages < maxPages) {
      const page = await mail.list({ sinceDays: days, cursor: null, beforeUid: before === null ? null : String(before), max: pageSize });
      validity = page.cursor?.split(":")[0] ?? validity;
      if (headUid === null) {
        const uids = page.messages.map((message) => Number(message.id)).filter((uid) => Number.isFinite(uid));
        if (uids.length) headUid = Math.max(...uids);
      }
      const ok = await consume(page.messages);
      pages += 1;
      if (!ok) { hasMore = true; break; }
      before = page.next_before_uid ? Number(page.next_before_uid) : before;
      done = !(page.has_more === true);
      hasMore = !done;
      if (done || options.backfill === false) break;
    }
  }

  rawEmails.sort((a, b) => byMailDateAsc(a, b) || (Number(a.uid ?? 0) - Number(b.uid ?? 0)));
  const report = await ingestJobEmails(store, rawEmails, ctx, {
    engine: options.engine,
    account: mail.address,
    useModel: options.useModel,
    bodyPolicy: options.bodyPolicy,
    budget: options.budget,
    usage,
    prepared,
    listedCount,
    bodyReadCount,
    skippedNoiseCount: skippedNoise,
    hasMore,
    headUid,
    uidValidity: validity,
    backfillBeforeUid: before,
    backfillDone: done,
    backfillSinceDays: days,
    backfillSinceIso: sinceIso,
  });
  return {
    ...report,
    triage_mode: report.triage_mode,
    progress: {
      window_days: report.progress?.window_days ?? days,
      head_uid: report.progress?.head_uid ?? headUid,
      backfill_before_uid: report.progress?.backfill_before_uid ?? before,
      ai_calls: usage.calls,
      tokens_used: usage.tokens,
    },
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

async function findStateByEmailKey(store: CoreStore, emailKey: string): Promise<{ doc: StoredRecord | null; state: MailboxSyncAccountState; index: number } | null> {
  const docs = await store.all("doc");
  const doc = docs.find((item) => item.kind === "note" && item.title === SYNC_STATE_TITLE) ?? null;
  const meta = (doc?.inbox_sync_state && typeof doc.inbox_sync_state === "object" ? doc.inbox_sync_state : {}) as Record<string, unknown>;
  const accounts = (meta.accounts && typeof meta.accounts === "object" ? meta.accounts : {}) as Record<string, MailboxSyncAccountState>;
  for (const account of Object.keys(accounts)) {
    // 下面会就地改 state（标忽略、记 processed_keys）：先复制，读到的文档保持原样，改动历史的 before 才是真的「改之前」
    const state = { ...emptyAccountState(account), ...structuredClone(accounts[account]) };
    const index = state.pending_confirmations.findIndex((item) => item.email_key === emailKey);
    if (index >= 0) return { doc, state, index };
    const feedIndex = state.recent_feed.findIndex((item) => item.email_key === emailKey);
    if (feedIndex >= 0) return { doc, state, index: -1 };
  }
  return null;
}

async function applyConfirmedItem(store: CoreStore, item: InboxAutomationItem, job: StoredRecord, ctx: CoreContext): Promise<{ job: StoredRecord; change_ids: number[] }> {
  const changeIds: number[] = [];
  const nextStatus = targetStatusForIntent(item.intent);
  let current = job;
  const terminalConfirm = item.confirmation_kind === "terminal_status";
  // Forward-only like the automatic path; the one explicit override is the user
  // confirming an Offer for a job that was rejected.
  const offerAfterRejection = item.confirmation_kind === "offer_after_rejection" && nextStatus === "offer";
  if (shouldAdvanceStatus(current.status as JobStatus, nextStatus) || (offerAfterRejection && current.status !== "offer")) {
    const updated = await saveRecord(store, {
      type: "job",
      id: current.id,
      data: { status: nextStatus, ...(terminalConfirm && current.pending_confirmation ? { pending_confirmation: null } : {}) },
    }, ctx);
    current = updated.record;
    if (updated.change_id) changeIds.push(updated.change_id);
  }
  if (terminalConfirm && current.pending_confirmation) {
    const cleared = await saveRecord(store, { type: "job", id: current.id, data: { pending_confirmation: null } }, { ...ctx, actor: USER_ACTOR });
    current = cleared.record;
    if (cleared.change_id) changeIds.push(cleared.change_id);
  }
  const itemKind = /笔试|测评|考试|coding|assessment/i.test(`${item.subject}\n${item.round ?? ""}`) ? "test" : "interview";
  if (item.event_at && ["interview_invite", "test_invite", "deadline", "reschedule", "offer"].includes(item.intent)) {
    const kind = item.intent === "test_invite" ? "test" : item.intent === "deadline" || item.intent === "offer" ? "deadline" : itemKind;
    const open = (await store.all("event")).filter((event) => event.job_id === current.id && event.kind === kind && !event.done);
    const existing = item.intent === "reschedule" ? open.at(-1) : null;
    if (existing) {
      const updated = await saveRecord(store, { type: "event", id: existing.id, data: {
        at: item.event_at,
        ...(item.event_url ? { url: item.event_url } : {}),
        notes: `[已改期] 来自待确认邮件「${item.subject}」`,
      } }, ctx);
      item.event_id = updated.record.id;
      item.event_title = String(updated.record.title ?? "日程");
      if (updated.change_id) changeIds.push(updated.change_id);
    } else {
      const title = `${item.company || "公司"} ${kind === "interview" ? "面试" : kind === "test" ? "笔试/测评" : "截止提醒"}${item.role_title ? ` · ${item.role_title}` : ""}`;
      const created = await saveRecord(store, { type: "event", data: {
        kind, title, job_id: current.id, at: item.event_at,
        ...(item.event_url ? { url: item.event_url } : {}),
        round: item.round ?? null,
        notes: `来自待确认邮件「${item.subject}」`,
      } }, ctx);
      item.event_id = created.record.id;
      item.event_title = title;
      if (created.change_id) changeIds.push(created.change_id);
    }
  }
  if (item.intent === "cancellation") {
    const events = await store.all("event");
    const target = events.filter((event) => event.job_id === current.id && event.kind === itemKind && !event.done).at(-1);
    if (target) {
      const updated = await saveRecord(store, { type: "event", id: target.id, data: { done: true, notes: "[已取消] 用户确认" } }, ctx);
      item.event_id = updated.record.id;
      if (updated.change_id) changeIds.push(updated.change_id);
    }
  }
  return { job: current, change_ids: changeIds };
}

type ResolveInput = { action: "attach_job" | "create_job" | "ignore"; job_id?: number | null; company?: string | null; role_title?: string | null; application_cycle?: string | null };

export function resolvePendingInboxItem(store: CoreStore, emailKey: string, input: ResolveInput, ctx: CoreContext): Promise<{ item: InboxAutomationItem; change_ids: number[] }> {
  return withInboxLock(store, () => resolvePendingInboxItemLocked(store, emailKey, input, ctx));
}

async function resolvePendingInboxItemLocked(store: CoreStore, emailKey: string, input: ResolveInput, ctx: CoreContext): Promise<{ item: InboxAutomationItem; change_ids: number[] }> {
  const found = await findStateByEmailKey(store, emailKey);
  if (!found) throw new CoreError(`待确认邮件不存在：${emailKey}`, "not_found");
  const { doc, state, index } = found;
  if (index < 0) {
    // Already resolved: a repeat of the same answer (double click, retry) returns
    // the earlier result; a different answer must not apply on top of it.
    const done = state.recent_feed.find((entry) => entry.email_key === emailKey);
    if (!done) throw new CoreError(`待确认邮件不存在：${emailKey}`, "not_found");
    const same = !done.undone && (input.action === "ignore"
      ? done.ignored === true
      : !done.ignored && done.job_id !== null && (input.action === "create_job" || done.job_id === input.job_id));
    if (same) return { item: done, change_ids: done.change_ids };
    throw new CoreError("这封邮件已经处理过了；如需改归属，请先撤销上一次处理", "conflict");
  }
  const item = state.pending_confirmations[index];
  if (input.action === "ignore") {
    item.ignored = true;
    item.needs_confirmation = false;
    state.pending_confirmations = state.pending_confirmations.filter((entry) => entry.email_key !== emailKey);
    const ignoredFeed = state.recent_feed.find((entry) => entry.email_key === emailKey);
    if (ignoredFeed) Object.assign(ignoredFeed, item);
    state.processed_keys[emailKey] = { seen_at: ctx.now, disposition: "ignored" };
    if (item.confirmation_kind === "terminal_status") {
      // Ignoring a terminal-status confirmation must also clear the job-level pending_confirmation
      // that the mail gate attached, otherwise an orphan card stays stuck on DecisionCard / JobDetail.
      const candidateIds = new Set<number>();
      if (typeof item.job_id === "number") candidateIds.add(item.job_id);
      for (const id of item.candidate_job_ids ?? []) if (typeof id === "number") candidateIds.add(id);
      const changeIds: number[] = [];
      for (const jobId of candidateIds) {
        const job = await store.get("job", jobId);
        if (!job || !job.pending_confirmation) continue;
        const cleared = await saveRecord(store, { type: "job", id: jobId, data: { pending_confirmation: null } }, { ...ctx, actor: USER_ACTOR });
        if (cleared.change_id) changeIds.push(cleared.change_id);
      }
      item.change_ids = changeIds;
      if (ignoredFeed) Object.assign(ignoredFeed, item);
    }
    await saveMailboxState(store, doc?.id, state, ctx);
    return { item, change_ids: item.change_ids ?? [] };
  }
  // 确认这封邮件带来的写入（新建岗位、状态、事项）也是一个批次。
  ctx = ctx.op ? ctx : { ...ctx, op: newBatchId("mail") };
  // The user's explicit confirmation of a terminal-status card is a user write: it may advance
  // the job to the terminal status and clear pending_confirmation (not re-gate itself).
  if (item.confirmation_kind === "terminal_status") ctx = { ...ctx, actor: USER_ACTOR };
  let job = input.action === "attach_job" && input.job_id ? await store.get("job", input.job_id) : null;
  const changeIds: number[] = [];
  if (input.action === "create_job") {
    // The card's own company / role, as the user confirmed (and could edit) them; never the parsed guess.
    const company = cleanCompany(input.company).value;
    const role = cleanRole(input.role_title).value;
    if (!company || !role) throw new CoreError("新建岗位需要你确认过的公司和岗位名", "invalid");
    const created = await saveRecord(store, { type: "job", data: {
      company, title: role, status: "applied", source: "mail",
      application_cycle: input.application_cycle ?? item.application_cycle ?? null,
      series_key: seriesKey(company, role),
      previous_job_id: item.confirmation_kind === "new_job" ? item.candidate_job_ids[0] ?? null : null,
      latest_mail_at: item.date,
    } }, ctx);
    job = created.record;
    if (created.change_id) changeIds.push(created.change_id);
  }
  if (!job) throw new CoreError("要选择一个已有岗位，或新建岗位", "invalid");
  const applied = await applyConfirmedItem(store, item, job, ctx);
  changeIds.push(...applied.change_ids);
  item.needs_confirmation = false;
  item.job_id = applied.job.id;
  item.job_label = label(applied.job);
  item.after_status = applied.job.status as JobStatus;
  item.change_ids = changeIds;
  state.pending_confirmations = state.pending_confirmations.filter((entry) => entry.email_key !== emailKey);
  state.processed_keys[emailKey] = { seen_at: ctx.now, disposition: "applied", job_id: applied.job.id };
  const feed = state.recent_feed.find((entry) => entry.email_key === emailKey);
  if (feed) Object.assign(feed, item);
  else state.recent_feed = [item, ...state.recent_feed]
    .sort((a, b) => byMailDateAsc(b, a))
    .slice(0, 100);
  await saveMailboxState(store, doc?.id, state, ctx);
  return { item, change_ids: changeIds };
}

export function undoInboxItem(store: CoreStore, emailKey: string, ctx: CoreContext): Promise<{ item: InboxAutomationItem; change_ids: number[] }> {
  return withInboxLock(store, () => undoInboxItemLocked(store, emailKey, ctx));
}

async function undoInboxItemLocked(store: CoreStore, emailKey: string, ctx: CoreContext): Promise<{ item: InboxAutomationItem; change_ids: number[] }> {
  const found = await findStateByEmailKey(store, emailKey);
  if (!found) throw new CoreError(`邮件条目不存在：${emailKey}`, "not_found");
  const { doc, state, index } = found;
  const item = index >= 0 ? state.pending_confirmations[index] : state.recent_feed.find((entry) => entry.email_key === emailKey);
  if (!item) throw new CoreError(`邮件条目不存在：${emailKey}`, "not_found");
  if (item.undone) return { item, change_ids: item.change_ids };
  // Check the whole chain before touching anything, so a later manual edit
  // fails the undo up front instead of leaving half of it applied. Changes
  // already undone (a retry after an older partial undo) are skipped.
  const rows = [];
  for (const changeId of item.change_ids) {
    const row = await store.getChange(changeId);
    if (!row) throw new CoreError(`改动 #${changeId} 不存在`, "not_found");
    if (!row.undone_at) rows.push(row);
  }
  rows.sort((a, b) => b.id - a.id);
  const expected = new Map<string, string>();
  for (const row of rows) {
    const key = `${row.type}:${row.record_id}`;
    const current = expected.get(key) ?? stable(plain(await store.get(row.type, row.record_id)));
    if (current !== stable(row.after)) {
      throw new CoreError("这封邮件带来的记录之后又被改过，整条撤销会盖掉后面的改动；请先撤销更新的那条", "conflict");
    }
    expected.set(key, stable(row.before));
  }
  // 逐条撤（batch:false）：这里已经把整封邮件的改动链核对好了；按批次撤会在第一条就撤掉整批，后面的报「已经撤销过了」。
  for (const row of rows) {
    await undoChange(store, { change_id: row.id, batch: false }, ctx);
  }
  item.undone = true;
  item.needs_confirmation = false;
  state.pending_confirmations = state.pending_confirmations.filter((entry) => entry.email_key !== emailKey);
  const undoneFeed = state.recent_feed.find((entry) => entry.email_key === emailKey);
  if (undoneFeed) Object.assign(undoneFeed, item);
  state.processed_keys[emailKey] = { seen_at: ctx.now, disposition: "undone" };
  await saveMailboxState(store, doc?.id, state, ctx);
  return { item, change_ids: item.change_ids };
}

export function formatStatusTransition(item: InboxAutomationItem): string {
  if (item.needs_confirmation) return "歧义待确认";
  if (!item.after_status) return "无需变更";
  const after = JOB_STATUS[item.after_status] ?? item.after_status;
  if (!item.before_status) return `新建岗位 → ${after}`;
  if (item.before_status === item.after_status) return `保持 ${after}`;
  return `${JOB_STATUS[item.before_status] ?? item.before_status} → ${after}`;
}
