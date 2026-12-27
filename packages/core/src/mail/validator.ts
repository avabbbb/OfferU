// Deterministic guardrails for the two-stage mail classifier. AI decides semantics;
// this module owns the fields a model must never invent: evidence envelope, enum
// membership, calendar-valid dates, link provenance, company/role shape, redaction.

import { safeRedactText } from "../agent/safe-redact";
import { userTimeZone } from "../labels";
import type { MailAttachmentMeta } from "./account";
import { mailLocalDate } from "./account";
import type { CalendarInvite, MailBodyExtraction, MailLink } from "./body-extractor";

export const JOB_EMAIL_INTENTS = [
  "interview_invite",
  "test_invite",
  "reschedule",
  "cancellation",
  "deadline",
  "application_receipt",
  "offer",
  "rejection",
  "recruiter_followup",
  "interview_feedback",
  "irrelevant",
] as const;

export type MailJobEmailIntent = (typeof JOB_EMAIL_INTENTS)[number];

export type EmailEvidenceLink = {
  url: string;
  kind: "meeting" | "assessment" | "portal" | "other";
  label?: string;
};

export interface EmailEvidence {
  message_id: string | null;
  email_key: string;
  uid: string | null;
  subject: string;
  from: string;
  date: string | null;
  date_local: string | null;
  date_label: string | null;
  quote: string;
  links: EmailEvidenceLink[];
  body_coverage: MailBodyExtraction["body_coverage"];
}

export interface EmailExtractionAIOutput {
  intent: MailJobEmailIntent;
  company: string | null;
  role_title: string | null;
  department: string | null;
  event_at: string | null;
  event_timezone: string | null;
  event_url: string | null;
  round: string | null;
  application_cycle: string | null;
  confidence: number;
  rationale: string;
  quote: string;
  needs_more_context: boolean;
  missing_fields?: string[];
  /** event_at is the wall clock as written; its zone (event_timezone) could not be resolved. */
  timezone_unresolved?: boolean;
}

const INTENTS = new Set<string>(JOB_EMAIL_INTENTS);

export type MailEvidenceSource = {
  id: string;
  from: string;
  subject: string;
  date: string | null;
  text: string;
  html?: string | null;
  message_id?: string | null;
  uid?: string | null;
  uid_validity?: string | null;
  account?: string | null;
  attachments?: MailAttachmentMeta[];
};

export type ValidatedExtraction = {
  output: EmailExtractionAIOutput;
  evidence: EmailEvidence;
  dirty_fields: string[];
  confidence: number;
};

const GENERIC_COMPANY = /^(?:系统|平台|通知|中心|招聘|校招|社招|团队|未知|未知公司|system|noreply|admin|hr|招聘小秘书|小秘书|招聘团队|招聘中心|实习僧|智联招聘|智联|猎聘|前程无忧|51job|boss直聘|拉勾|牛客网|牛客|应届生|大街网|脉脉|领英|linkedin|indeed|glassdoor|moka|mokahr|北森|beisen|workday|greenhouse|lever|ashby)$/i;
const GENERIC_ROLE = /^(?:招聘岗位|岗位|职位|其他|未知|待定)$/i;
const COMPANY_TRIM = /^[\s_\-—–·|:：,，。.;；"'“”‘’《》【】]+|[\s_\-—–·|:：,，。.;；"'“”‘’《》【】]+$/g;
const ROLE_TRIM = /^[\s_\-—–·|:：,，。.;；"'“”‘’《》【】]+|[\s_\-—–·|:：,，。.;；"'“”‘’《》【】]+$/g;
// Keep matched parentheses in names such as「产品经理（AI应用）」. Only an
// unbalanced pair is a dirty extraction, and should be rejected rather than
// silently truncated by edge trimming.
const BALANCED_BRACKETS = (value: string) =>
  (value.match(/（/g) ?? []).length === (value.match(/）/g) ?? []).length
  && (value.match(/\(/g) ?? []).length === (value.match(/\)/g) ?? []).length;
const ENGLISH_BODY = /(?:interview\s+on|we\s+sincerely|please\b|dear\b|best\s+regards?|kind\s+regards|this\s+email)/i;
const MULTI_SENTENCE = /[.!?]\s+[A-Za-z]/;
// Only an actual request to fill a survey counts; a bare mention such as
// “面试反馈将在面试后告知 / 我们重视您的面试体验” is not a feedback email.
const FEEDBACK = /(?:请|邀请|麻烦|需要|完成|填写|提交|参与|诚邀)[^。；;\n]{0,32}(?:对[^。；;\n]{0,12})?(?:面试|此次面试|本次面试)[^。；;\n]{0,16}(?:作出|做|进行)?(?:评价|反馈|问卷|调研|满意度)|(?:面试评价|面试反馈|面试问卷|面试调研|面试体验)[^。；;\n]{0,10}(?:请[^。；;\n]{0,6}(?:填写|完成|提交|参与|作出|评价)|填写|提交|完成|参与)|(?:面试评价|面试反馈|面试问卷|面试调研)[^。；;\n]{0,40}(?:请[^。；;\n]{0,8}(?:填写|完成|提交|参与|作出|评价)|填写|提交|完成|参与)|(?:面试评价|面试反馈)(?:邀请|调研)|(?:interview\s+(?:feedback|experience)\s+(?:survey|review)|feedback\s+survey|post[-\s]?interview\s+survey|candidate\s+experience\s+survey|rate\s+your\s+interview|share\s+your\s+interview\s+(?:feedback|experience)|complete\s+the\s+interview\s+(?:feedback|experience)\s+survey)/i;
// Only strong negations of the offer/employment itself. Ordinary wording such as
// “不构成劳动合同 / 不同岗位 / 不提供住宿” must never flip an offer.
// Strong negations must directly govern the offer/employment object. Benefits
// (“不提供住宿 / offer 纸质版 / relocation”), the candidate's right to decline,
// hiring policy (“不招聘兼职”), and future/conditional revocation are not
// present-tense rejections of this candidate.
// “不录用期间 / 不录用的情况下 / 不录用者…的报酬不予发放” names a period or case, not this
// candidate's outcome (lookahead after 录用).
// High-precision outcome phrases. The guard only decides when one of these is
// present; ordinary apologies, benefits, conditional revocation, and policy
// wording are deliberately not rejection signals.
const CLEAR_REJECTION = /(?:不予|不予以|未被|未获|未予|无法|未能|不能|不)\s*(?:正式|最终|再|予)?\s*(?:录用|录取|聘用)(?!期间|期内|的?情[况形]|之?时|者|人员|[^。；;\n，,]{0,12}(?:报酬|工资|薪资|费用|补贴)[^。；;\n，,]{0,6}(?:不予|不|无)\s*(?:发放|支付|结算))|不符合.{0,12}录用条件|(?:没有|无)\s*offer|(?:不|未|无法|未能|不能|不会)(?:再|予)?(?:向|为|给)?(?:您|你)?(?:发放|提供|发出|发送|发|给|附上)\s*(?:offer|录用通知)|(?:决定|不得不|正式|现)\s*(?:撤销|撤回|取消)\s*(?:您的|您)?\s*(?:offer|录用通知)|(?:cannot|can't|unable|not\s+able|will\s+not|won't|not\s+going|decided\s+not)\s+(?:to\s+)?(?:be\s+)?(?:able\s+to\s+)?offering\s+(?:(?:you|your)\s+)?(?:a|an|the)?\s*(?:\w+\s+)?(?:position|role|job|employment)\b|(?:cannot|can't|unable|not\s+able|will\s+not|won't|not\s+going|decided\s+not)\s+(?:to\s+)?(?:be\s+)?(?:able\s+to\s+)?offer\s+(?:(?:you|your)\s+)?(?:a|an|the)?\s*(?:\w+\s+)?(?:position|role|job|employment)\b|will\s+not\s+be\s+sending\s+(?:(?:you|your)\s+)?(?:an?\s+)?(?:offer|录用通知)|unable\s+to\s+extend\s+(?:(?:you|your)\s+)?(?:an?\s+)?(?:offer|position)|decided\s+not\s+to\s+(?:extend|move\s+forward)|录用(?:了)?\s*(?:其他|另一|别的)\s*(?:候选人|应聘者)|offer\s+(?:to\s+)?(?:other|another)\s+candidates?/i;
const POSTPOSED_REVOCATION = /(?:offer|录用通知)[^。；;\n]{0,10}(?:已被|已|被|现已|正式)\s*(?:撤销|取消|撤回|失效)/i;
const CLEAR_OFFER = /(?:决定|正式|确认|同意|可以)\s*(?:录用|录取|聘用)(?:您|你)|(?:恭喜(?:您|你)?(?:获得|收到|拿到)|发放|提供|附上|随信附上|准备|发送|发出|这是|附件是|见附件)[^。；;\n]{0,20}(?:offer|录用通知)|(?:录用通知|offer)\s*(?:(?:is\s+)?attached|letter|附件|已发送|见附件)|(?:已被|已)\s*(?:正式|最终)?\s*录用|we\s+(?:are\s+)?(?:pleased|happy|glad)\s+to\s+offer|would\s+like\s+to\s+offer|can\s+offer\s+you\s+(?:a|an|the|another)/i;
const BENEFIT_OBJECT = /住宿|福利|纸质|薪资|工资|股票|期权|签字费|补贴|报销|relocation|benefit|housing|salary|equity|visa|sponsorship|remote|签证|远程/i;
const CHOICE_OBJECT = /有权|可以|请勿|选择|拒绝\s*offer|decline/i;
const POLICY_OBJECT = /不招聘|不招|仅招|只招|不提供.{0,8}(?:兼职|实习|岗位)/i;
const FUTURE_CONSEQUENCE = /逾期|到期|未按期|不合格/i;
const CONDITION_SETUP = /以[^。；;\n]{0,40}(?:为前提|为条件)|contingent\s+on|subject\s+to/i;
const EXPLICIT_CONDITION = /(?:如果|如|若|unless|if|否则)[^。；;\n]{0,80}(?:未|无法|不能|不会|不|取消|拒绝|没有|unable|cannot|not)/i;
const CONDITION_TOPIC = /背调|背景调查|审核|材料|学历|毕业|体检|试用期|离职证明|入职|background\s+check|probation|onboarding|documents?/i;
const CONDITION_FAILURE = /不通过|未通过|不符合|不合格|不齐|不全|不符|异常|无法提供|无法按时|未按时|failure|unable/i;
const FACTUAL_FAILURE = /由于您|经核实|经评估|现决定|很遗憾|很抱歉|抱歉|本次|未能|已核实/i;
const CONDITIONAL_OUTCOME = /将|则|即|会|可以|有权|will|may/i;
const NEGATED_OTHER = /(?:不会|不|未|无法|没有)[^。；;\n]{0,8}(?:录用|offer)[^。；;\n]{0,12}(?:其他|另一|别的|other|another)/i;
const ASSESSMENT_SECRET = /((?:笔试|考试|测评|登录|会议)?(?:密码|口令)|(?:笔试|测评|面试)?(?:验证码|邀请码)|assessment\s*password|passcode)\s*(?:(?:为|是|is)\s*)?[:：=]?\s*[A-Za-z0-9!@#$%^&*._-]{4,}/gi;
// 18-digit (YYYYMMDD) and 15-digit (YYMMDD) IDs, optionally grouped 6-8-4 / 6-6-3.
const ID_CARD = /(?<![\dA-Za-z])\d{6}[ -]?(?:(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[ -]?\d{3}[\dXx]|\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[ -]?\d{3})(?![\dA-Za-z])/g;
// Bank cards: 16–19 digits, optionally grouped by spaces / dashes, and Luhn-valid
// (a 16-digit meeting ID or order number is not a card).
const BANK_CARD = /(?<![\d-])\d(?:[ -]?\d){15,18}(?![\d-])/g;
const URL_SPAN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&()*+,;=%]+/gi;
const IMAGE_URL = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico)(?:[?#].*)?$/i;
const TRACKING_URL = /(?:unsubscribe|退订|取消订阅|privacy|policy|track(?:ing|er)?|pixel|beacon|click\.mail)/i;

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * safeRedactText covers phones/emails/tokens; mail also carries IDs, bank cards
 * and assessment passwords. This wrapper runs on every quote/rationale and on
 * every model prompt.
 */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function redactMailSegment(text: string): string {
  return text
    .replace(ID_CARD, "[REDACTED_ID]")
    .replace(BANK_CARD, (match) => (luhn(match.replace(/[ -]/g, "")) ? "[REDACTED_BANK]" : match))
    .replace(ASSESSMENT_SECRET, (_match, label: string) => `${label} [REDACTED_PASSWORD]`);
}

export function redactMailSensitive(text: string): string {
  // Mail-specific passes run before the generic phone pass (which would eat a
  // grouped ID) and never inside a URL (path ids are not cards).
  let out = "";
  let position = 0;
  for (const match of text.matchAll(URL_SPAN)) {
    out += redactMailSegment(text.slice(position, match.index)) + match[0];
    position = match.index + match[0].length;
  }
  out += redactMailSegment(text.slice(position));
  return safeRedactText(out);
}

export function normalizeIntent(raw: unknown): MailJobEmailIntent | null {
  const value = str(raw) as MailJobEmailIntent;
  return INTENTS.has(value) ? value : null;
}

export function normalizeMessageId(raw: unknown): string | null {
  // Strip RFC angle brackets, whitespace and case so "<MSG-1@X>" and "msg-1@x" are one identity.
  const value = str(raw).replace(/[<>]/g, "").replace(/\s+/g, "").trim().toLowerCase();
  return value || null;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function mailEmailKey(email: MailEvidenceSource, account?: string | null): string {
  const mailbox = str(account || email.account) || "mail";
  const messageId = normalizeMessageId(email.message_id);
  if (messageId) return `${mailbox}|mid:${messageId}`;
  const uid = str(email.uid) || (/^\d+$/.test(email.id) ? email.id : "");
  if (uid) return `${mailbox}|uid:${str(email.uid_validity) || "0"}:${uid}`;
  const norm = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
  const digest = fnv1a(`${norm(email.from)}|${norm(email.subject)}|${(email.date ?? "").slice(0, 16)}|${norm(email.text).slice(0, 512)}`);
  return `${mailbox}|raw:${digest}`;
}

export function cleanCompany(raw: unknown): { value: string | null; dirty: boolean } {
  const original = str(raw);
  if (!original) return { value: null, dirty: false };
  const value = original.replace(COMPANY_TRIM, "");
  if (!value || value.length < 2 || value.length > 40 || /[\r\n]|https?:\/\/|<[^>]+>/.test(value)
    || !BALANCED_BRACKETS(value) || GENERIC_COMPANY.test(value)) {
    return { value: null, dirty: true };
  }
  return { value, dirty: false };
}

const ROLE_TAIL = /(?:工程师|实习生|实习|经理|设计师|研究员|开发|研发|运营|分析师|分析|策划|专员|顾问|助理|算法|测试|架构师|科学家|主管|总监|培训生|管培生|编辑|销售|Intern(?:ship)?|Engineer|Manager|Developer|Scientist|Designer|Analyst|Researcher|Associate|SWE|SDE|PM)$/i;
const ROLE_JUNK_HEAD = /^(?:的|在线|在|该|本|此|其|全部|相关|以上|如下)/;

/** Ends like a job title (工程师 / 实习生 / Engineer …): the rule path keeps only such roles (I5). */
export function isRoleShaped(value: string): boolean {
  const text = value.trim();
  return ROLE_TAIL.test(text) && !/^(?:的|该|本|此|其|全部|相关|以上|如下)/.test(text);
}

export function cleanRole(raw: unknown): { value: string | null; dirty: boolean } {
  const original = str(raw);
  if (!original) return { value: null, dirty: false };
  const value = original.replace(ROLE_TRIM, "");
  if (GENERIC_ROLE.test(value)) return { value: null, dirty: false };
  // 「的全部」「在线」: a fragment cut out of running text, not a title.
  if (ROLE_JUNK_HEAD.test(value) && !ROLE_TAIL.test(value)) return { value: null, dirty: true };
  if (!value || value.length < 2 || value.length > 50 || /[\r\n]|https?:\/\/|<[^>]+>/.test(value)
    || !BALANCED_BRACKETS(value)
    || ENGLISH_BODY.test(value) || MULTI_SENTENCE.test(value)
    || (/\d{1,2}:\d{2}/.test(value) && /[A-Za-z]{4,}/.test(value))) {
    return { value: null, dirty: true };
  }
  return { value, dirty: false };
}

function partsInZone(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(date);
    const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((item) => item.type === type)?.value ?? "");
    const value = { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute"), second: part("second") };
    return Object.values(value).every((item) => Number.isFinite(item)) ? value : null;
  } catch {
    return null;
  }
}

function zoneOffsetMinutes(date: Date, timeZone: string): number | null {
  const parts = partsInZone(date, timeZone);
  if (!parts) return null;
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return Math.round((asUtc - date.getTime()) / 60_000);
}

function numericOffset(timezone: string): number | null {
  const match = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(timezone.trim());
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3] ?? 0));
}

// Model-written zone names. Common unambiguous abbreviations are mapped (DST variants
// resolve through the IANA zone); ambiguous or unknown ones (IST…) are dirty rather than
// guessed. CST is ambiguous (China / US Central): it maps to Asia/Shanghai only when the mail is
// written in Chinese, see resolveZone.
const ZONE_ALIASES: Record<string, string> = {
  "北京时间": "Asia/Shanghai",
  "中国标准时间": "Asia/Shanghai",
  "china standard time": "Asia/Shanghai",
  "beijing time": "Asia/Shanghai",
  "东八区": "Asia/Shanghai",
  pst: "America/Los_Angeles",
  pdt: "America/Los_Angeles",
  pt: "America/Los_Angeles",
  est: "America/New_York",
  edt: "America/New_York",
  et: "America/New_York",
  mst: "America/Denver",
  mdt: "America/Denver",
  jst: "Asia/Tokyo",
  "东京时间": "Asia/Tokyo",
  kst: "Asia/Seoul",
  sgt: "Asia/Singapore",
  hkt: "Asia/Hong_Kong",
  "香港时间": "Asia/Hong_Kong",
  cet: "Europe/Paris",
  cest: "Europe/Paris",
  utc: "UTC",
  gmt: "UTC",
  z: "UTC",
};

function resolveOneZone(value: string, cjk: boolean): { name: string; offset: number | null } | null {
  if (/^cst$/i.test(value)) return cjk ? { name: "Asia/Shanghai", offset: null } : null;
  const alias = ZONE_ALIASES[value.toLowerCase()];
  if (alias) return { name: alias, offset: null };
  const fixed = numericOffset(value);
  if (fixed !== null) return Math.abs(fixed) <= 14 * 60 ? { name: value, offset: fixed } : null;
  if (!value.includes("/")) return null;
  return partsInZone(new Date(0), value) ? { name: value, offset: null } : null;
}

/**
 * A zone the model or the rules wrote → an IANA name or a fixed offset in minutes; null = unknown.
 * Brackets are read, not rejected: 「(UTC+8)」「北京时间(UTC+08:00)」. `cjk`: the mail is written in Chinese.
 */
function resolveZone(raw: string, cjk = false): { name: string; offset: number | null } | null {
  // "PST -> UTC+8" notes mean event_at is already written in the zone after the arrow.
  const parts = raw.split(/\s*(?:->|→|=>)\s*/);
  const value = parts[parts.length - 1].trim();
  const pieces = [value, value.replace(/[()（）]/g, " ").trim(), ...value.split(/[()（）]/).map((item) => item.trim())].filter(Boolean);
  for (const piece of pieces) {
    const zone = resolveOneZone(piece, cjk);
    if (zone) return zone;
  }
  return null;
}

type ParsedWall = { date: string; hour: string | null; minute: string | null; offset: number | null; zone: string | null };

// YYYY-MM-DD, or YYYY-MM-DD[T| ]HH:MM[:SS][Z|±HH:MM]. An explicit Z / offset wins
// over the separate event_timezone field.
function parseWall(raw: string): ParsedWall | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(raw.trim());
  if (!match) return null;
  const [, date, hour, minute, zone] = match;
  const offset = !zone ? null : /^z$/i.test(zone) ? 0 : numericOffset(zone);
  return { date, hour: hour ?? null, minute: minute ?? null, offset, zone: zone ? (offset === 0 ? "UTC" : zone) : null };
}

function wallToUserLocal(wall: string, offset: number): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(wall);
  if (!match) return null;
  const wallUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]));
  return mailLocalDate(new Date(wallUtc - offset * 60_000).toISOString(), userTimeZone())?.iso ?? null;
}

function zoneOffsetAtWall(wall: string, zone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(wall);
  if (!match) return null;
  const wallUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]));
  const first = zoneOffsetMinutes(new Date(wallUtc), zone);
  if (first === null) return null;
  return zoneOffsetMinutes(new Date(wallUtc - first * 60_000), zone) ?? first;
}

function validCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return false;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function shiftDate(iso: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return iso;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return date.toISOString().slice(0, 10);
}

/**
 * Model event_at → the user's wall clock (userTimeZone(), never the process TZ).
 * `timezone` is the zone the mail wrote the time in; absent means the user's own.
 */
export function validateEventAt(raw: unknown, emailDate: string | null, timezone?: unknown, options: { cjk?: boolean } = {}): { value: string | null; timezone: string | null; dirty: boolean; unresolved?: boolean } {
  const original = str(raw);
  if (!original) return { value: null, timezone: null, dirty: false };
  const parsed = parseWall(original);
  const wall = parsed ? (parsed.hour === null ? parsed.date : `${parsed.date}T${parsed.hour}:${parsed.minute}`) : "";
  if (!parsed || !validCalendarDate(wall)) return { value: null, timezone: null, dirty: true };
  const zoneText = str(timezone);
  const zone = zoneText ? resolveZone(zoneText, options.cjk === true) : null;
  // A zone we cannot pin down (IST, CST in an English mail…): keep the time exactly as written and
  // flag it, so the item waits for the user instead of losing the time or shifting it silently (I8).
  if (zoneText && !zone && parsed.offset === null) return { value: wall, timezone: zoneText, dirty: true, unresolved: true };
  const zoneName = parsed.zone ?? zone?.name ?? null;
  let local: string | null = wall;
  if (parsed.hour !== null) {
    const userZone = userTimeZone();
    const offset = parsed.offset ?? zone?.offset
      ?? (zone && zone.name !== userZone ? zoneOffsetAtWall(wall, zone.name) : null);
    if (offset !== null && offset !== undefined) local = wallToUserLocal(wall, offset);
  }
  if (!local || !validCalendarDate(local)) return { value: null, timezone: zoneName, dirty: true };
  const localDate = mailLocalDate(emailDate, userTimeZone());
  if (localDate && local.slice(0, 10) < shiftDate(localDate.iso, -7)) {
    return { value: null, timezone: zoneName, dirty: true };
  }
  return { value: local, timezone: zoneName, dirty: false };
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/^[\[<{(]+/, "").replace(/[\]>})),.;:!?]+$/, "");
}

function usableLink(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url) && !IMAGE_URL.test(url) && !TRACKING_URL.test(url);
}

/**
 * The URLs a Stage-2 prompt shows as placeholders L1, L2…: extracted links, then
 * the invite URL. Placeholders keep tokens / long ids away from PII redaction;
 * validateEventUrl maps them back.
 */
export function mailLinkRefs(links: readonly MailLink[], calendar: CalendarInvite | null): string[] {
  const refs = links.map((item) => item.url);
  if (calendar?.url && !refs.includes(calendar.url)) refs.push(calendar.url);
  return refs;
}

const LINK_REF = /^\[?L(\d{1,2})\]?$/i;

export function validateEventUrl(raw: unknown, links: readonly MailLink[], calendar: CalendarInvite | null): { value: string | null; dirty: boolean } {
  const ref = LINK_REF.exec(str(raw));
  if (ref) {
    const url = mailLinkRefs(links, calendar)[Number(ref[1]) - 1];
    return url ? { value: url, dirty: false } : { value: null, dirty: true };
  }
  const original = normalizeUrl(str(raw));
  if (!original) return { value: null, dirty: false };
  if (!usableLink(original)) return { value: null, dirty: true };
  const candidates = new Set(links.map((item) => normalizeUrl(item.url)));
  if (calendar?.url) candidates.add(normalizeUrl(calendar.url));
  return candidates.has(original) ? { value: original, dirty: false } : { value: null, dirty: true };
}

function normalizedWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A quote must be a verbatim substring of the subject or latest message (the
 * model may have seen redacted / placeholder text, so those forms count too).
 * Quoted history is deliberately excluded: HTML-only mail has empty email.text,
 * and the extractor's latest message is the only trustworthy provenance source.
 */
function quoteInSource(quote: string, email: MailEvidenceSource, extraction: MailBodyExtraction): boolean {
  const refs = mailLinkRefs(extraction.links, extraction.calendar_invite);
  const restored = quote.replace(/\[L(\d{1,2})\]/g, (match, index: string) => refs[Number(index) - 1] ?? match);
  const haystack = normalizedWhitespace(`${email.subject}\n${extraction.latest_message}`);
  return haystack.includes(restored) || redactMailSensitive(haystack).includes(quote);
}

export function buildEmailEvidence(email: MailEvidenceSource, extraction: MailBodyExtraction, quote: string): EmailEvidence {
  const local = mailLocalDate(email.date, userTimeZone());
  const rawQuote = normalizedWhitespace(quote).slice(0, 180);
  // HTML-only mail has empty email.text; the extractor's latest message is the
  // only trustworthy provenance source. Quoted history is deliberately excluded.
  const safeQuote = rawQuote && quoteInSource(rawQuote, email, extraction) ? rawQuote : email.subject.slice(0, 180);
  return {
    message_id: normalizeMessageId(email.message_id),
    email_key: mailEmailKey(email),
    uid: str(email.uid) || (/^\d+$/.test(email.id) ? email.id : null),
    subject: email.subject,
    from: email.from,
    date: email.date,
    date_local: local?.iso ?? null,
    date_label: local?.label ?? null,
    quote: redactMailSensitive(safeQuote || email.subject).slice(0, 180),
    links: extraction.links.map((item): EmailEvidenceLink => ({ url: item.url, kind: item.kind, ...(item.label ? { label: item.label } : {}) })),
    body_coverage: extraction.body_coverage,
  };
}

function clampConfidence(raw: unknown): number {
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

/**
 * Clause-aware offer/rejection guard. A conditional clause such as
 * “如未通过背调，我们将无法发放 offer” is not the main outcome; a clean
 * “很遗憾，本次不予录用” is.
 */
function splitSentences(text: string): string[] {
  return text.split(/[。！!？?]+|\.\s+/).map((item) => item.trim()).filter(Boolean);
}

function splitClauses(sentence: string): string[] {
  return sentence.split(/[，,；;\n、]+|\s+but\s+|\s+however\s+|但(?:是)?|不过/i)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function offerIntentSignal(text: string): "offer" | "rejection" | null {
  const hasClearOffer = splitSentences(text)
    .some((sentence) => splitClauses(sentence).some((clause) => CLEAR_OFFER.test(clause)));
  let lastSignal: "offer" | "rejection" | null = null;
  let pendingCondition = false;

  for (const sentence of splitSentences(text)) {
    // A previous "以…为前提" carries into an explicit conditional sentence or a
    // bare consequence sentence ("未通过背景调查将…"); a new factual sentence resets it.
    const conditionalStart = /^(?:如果|如|若|unless|if|否则)/i.test(sentence);
    const consequenceStart = /^(?:未通过|不合格|未按期|逾期|否则|背调|背景调查|审核|材料|学历|毕业|体检|试用期|离职证明|failure|unable)/i.test(sentence);
    let localCondition = pendingCondition && (conditionalStart || consequenceStart);
    let conditionSetup = false;
    let conditionTopicInSentence = false;
    let sentenceConditionalConsequence = false;
    const sentenceHasOutcome = CONDITIONAL_OUTCOME.test(sentence);
    const sentenceFactual = FACTUAL_FAILURE.test(sentence);
    const clauses = splitClauses(sentence);

    for (let index = 0; index < clauses.length; index += 1) {
      const clause = clauses[index];
      const nextClause = clauses[index + 1] ?? "";
      const conditionHint = CONDITION_SETUP.test(clause) || EXPLICIT_CONDITION.test(clause)
        || /^(?:如果|如|若|unless|if|否则)/i.test(clause);
      const conditional = localCondition || conditionHint || sentenceConditionalConsequence;
      const future = FUTURE_CONSEQUENCE.test(clause);
      const negatedOther = NEGATED_OTHER.test(clause);
      const benefit = BENEFIT_OBJECT.test(clause);
      const choice = CHOICE_OBJECT.test(clause);
      const policy = POLICY_OBJECT.test(clause);
      const topic = CONDITION_TOPIC.test(clause);
      const conditionalPolicy = (topic || conditionTopicInSentence) && CONDITION_FAILURE.test(clause)
        && !sentenceFactual && (CONDITIONAL_OUTCOME.test(clause) || sentenceHasOutcome);
      conditionTopicInSentence = conditionTopicInSentence || topic;
      const conditionSignal = (topic && CONDITION_FAILURE.test(clause)) || /(?:逾期|未按期|到期)/.test(clause);
      const carryConsequence = conditionSignal && !sentenceFactual
        && (CONDITIONAL_OUTCOME.test(clause) || sentenceHasOutcome
          || /^(?:公司|我们|单位|employer|we|the\s+company|将|则|即|会)/i.test(nextClause));

      let rejection = CLEAR_REJECTION.test(clause);
      if (POSTPOSED_REVOCATION.test(clause)
        && !/(?:不会|未被|未|无需|不需要)/.test(clause)
        && !/(?:天后|自动|将|会|过期|逾期|未确认|有效期)/.test(clause)) {
        rejection = true;
      }
      if (negatedOther) rejection = false;
      if (benefit || choice || policy) rejection = false;
      if (conditional || future || conditionalPolicy) rejection = false;

      const talent = /(?:加入|进入)[^。；;\n]{0,8}人才库/.test(clause)
        && !/(?:offer|录用|培养|计划|优先|后续)/.test(clause)
        && !hasClearOffer;
      if (talent && !conditional) rejection = true;

      const offer = CLEAR_OFFER.test(clause);
      if (rejection && offer) {
        // Same clause: a negation of the offer wins ("无法提供 offer").
        lastSignal = "rejection";
      } else if (rejection) {
        lastSignal = "rejection";
      } else if (offer) {
        lastSignal = "offer";
      }

      if (carryConsequence) sentenceConditionalConsequence = true;
      if (rejection) localCondition = false;
      else localCondition = localCondition || conditionHint;
      if (CONDITION_SETUP.test(clause)) conditionSetup = true;
    }
    pendingCondition = conditionSetup;
  }
  return lastSignal;
}

const STRONG_REJECTION = /很?遗憾|未能通过|暂未通过|未通过(?:本轮|本次|此次)?(?:面试|笔试|筛选|评估|考核)|暂不匹配|不太匹配|暂不推进|未能进入下一|进入人才库|unfortunately|regret\s+to\s+inform|not\s+moving\s+forward|decided\s+not\s+to\s+proceed|moved?\s+forward\s+with\s+other|other\s+candidates/i;
const SCHEDULING_REGRET = /(?:时间|时段|场次|名额|会议室)[^。；;\n]{0,8}(?:已满|约满|冲突|取消)/;

/**
 * Positive evidence of a rejection (I2): a clear rejection clause, or a regret phrase that is not a
 * condition ("如未通过背调将不予录用") and not about scheduling; never when the text is an offer.
 */
export function hasRejectionEvidence(text: string): boolean {
  const signal = offerIntentSignal(text);
  if (signal) return signal === "rejection";
  return splitSentences(text).some((sentence) => !SCHEDULING_REGRET.test(sentence)
    && splitClauses(sentence).some((clause) => STRONG_REJECTION.test(clause)
      && !EXPLICIT_CONDITION.test(clause) && !CONDITION_SETUP.test(clause) && !/^(?:如果|如|若|unless|if|否则)/i.test(clause)));
}

const OFFER_ATTACHMENT = /offer|录用|聘用/i;
// 「本 offer 以通过背景调查为前提」: the mail is the offer itself, even when every clause is a condition.
const OFFER_REFERENCE = /(?:本|此|该|这份|您的|你的)\s*(?:offer|录用通知)|(?:offer|录用通知)[^。；;\n]{0,8}(?:见附件|附件|attached)|\b(?:this|your)\s+offer\b/i;

/** Positive evidence of an offer (I2): a clear offer clause, or the mail naming itself as the offer with no rejection. */
export function hasOfferEvidence(text: string): boolean {
  const signal = offerIntentSignal(text);
  return signal === "offer" || (signal === null && OFFER_REFERENCE.test(text));
}

const grounding = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** A company / role the model names must be written in the sender, subject or latest message. */
function groundedIn(value: string | null, source: string): boolean {
  return !value || grounding(source).includes(grounding(value));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad2 = (value: string | number) => String(value).padStart(2, "0");

/** Date tokens written in the mail: full YYYY-MM-DD plus yearless MM-DD. */
function sourceDates(text: string): Set<string> {
  const dates = new Set<string>();
  for (const match of text.matchAll(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/g)) {
    dates.add(`${match[1]}-${pad2(match[2])}-${pad2(match[3])}`);
  }
  for (const match of text.matchAll(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})(?!\d)/g)) dates.add(`${pad2(match[1])}-${pad2(match[2])}`);
  for (const match of text.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/g)) dates.add(`${pad2(match[1])}-${pad2(match[2])}`);
  const month = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
  for (const match of text.matchAll(new RegExp(`\\b${month}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "gi"))) {
    dates.add(`${pad2(MONTHS.indexOf(match[1].toLowerCase()) + 1)}-${pad2(match[2])}`);
  }
  for (const match of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${month}`, "gi"))) {
    dates.add(`${pad2(MONTHS.indexOf(match[2].toLowerCase()) + 1)}-${pad2(match[1])}`);
  }
  return dates;
}

/** The event's own (pre-conversion) date must appear in the body, subject or .ics. */
function eventDateGrounded(rawEventAt: unknown, source: string, calendar: CalendarInvite | null): boolean {
  const date = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(rawEventAt));
  if (!date) return false;
  if (calendar?.start?.startsWith(date[0])) return true;
  const dates = sourceDates(source);
  // A time converted across zones can land on the neighbouring calendar day
  // (10:00 PST on Dec 6 is 02:00 Dec 7 in Shanghai), so ±1 day still counts.
  const day = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
  return [-1, 0, 1].some((shift) => {
    const iso = new Date(day + shift * 86_400_000).toISOString().slice(0, 10);
    return dates.has(iso) || dates.has(iso.slice(5));
  });
}

/** Each line joined with the next two, so a cue split over 2–3 lines still reads as one. */
function lineWindows(text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.map((_line, index) => lines.slice(index, index + 3).join(" "));
}

/**
 * Normalize one Stage-2 AI result. Returns null only when the intent is outside
 * the 11-intent contract; every other dirty field is nulled and confidence capped.
 */
export function validateExtraction(
  raw: Partial<EmailExtractionAIOutput> | null | undefined,
  email: MailEvidenceSource,
  extraction: MailBodyExtraction,
): ValidatedExtraction | null {
  if (!raw) return null;
  const intent = normalizeIntent(raw.intent);
  if (!intent) return null;
  // Use the cleaned latest author text, not raw email.text: HTML-only bodies are
  // empty there, and the quoted chain must not flip a new invite/offer.
  const text = `${email.subject}\n${extraction.latest_message}`;
  const company = cleanCompany(raw.company);
  const role = cleanRole(raw.role_title);
  const event = validateEventAt(raw.event_at, email.date, raw.event_timezone, { cjk: /[\u4e00-\u9fff]/.test(`${email.from}\n${text}`) });
  const eventUrl = validateEventUrl(raw.event_url, extraction.links, extraction.calendar_invite);
  // Facts a model can invent: company / role must be written by the sender, and
  // the event date must be a date token of the mail itself.
  const grounded = `${email.from}\n${text}`;
  if (!groundedIn(company.value, grounded)) Object.assign(company, { value: null, dirty: true });
  if (!groundedIn(role.value, grounded)) Object.assign(role, { value: null, dirty: true });
  if (event.value && !eventDateGrounded(raw.event_at, text, extraction.calendar_invite)) Object.assign(event, { value: null, dirty: true, unresolved: false });
  const evidence = buildEmailEvidence(email, extraction, str(raw.quote));
  const dirty: string[] = [];
  if (company.dirty) dirty.push("company");
  if (role.dirty) dirty.push("role_title");
  if (event.dirty) dirty.push("event_at");
  if (eventUrl.dirty) dirty.push("event_url");
  const rawQuote = normalizedWhitespace(str(raw.quote)).slice(0, 180);
  if (rawQuote && !quoteInSource(rawQuote, email, extraction)) dirty.push("quote");
  // A feedback deadline or a past interview time is not a current meeting. A calendar
  // invite, a meeting link, or an explicit 面试时间/面试安排 line counts.
  const meetingLine = /(?:面试|笔试|测评)(?:时间|安排|将于|定于)[^。；;\n]{0,24}(?:\d{1,2}月\d{1,2}日|\d{4}[-/年]\d{1,2}[-/月]\d{1,2})/i.test(extraction.latest_message);
  const hasMeeting = Boolean(extraction.calendar_invite?.start || extraction.calendar_invite?.url
    || extraction.links.some((item) => item.kind === "meeting")
    || meetingLine);
  // An invitation cue wins over a survey request: the model's primary intent is
  // safer than forcing feedback on an email that also schedules an interview.
  // The cue must govern an actual interview, not “诚邀您对此次面试作出评价”; it may
  // span up to three body lines (「面试安排如下：\n时间：…」).
  const feedbackParticipation = /(?:参加|参与|出席)[^。；;\n]{0,10}(?:面试)?(?:反馈|评价|问卷|调研|体验)/i.test(extraction.latest_message);
  const invitationCue = !feedbackParticipation && [email.subject, ...lineWindows(extraction.latest_message)].some((window) =>
    /(?:诚邀|邀请|请您|邀请您于|为您安排|现定于|定于|安排)[^。；;\n]{0,30}(?:参加|出席|进行|到)[^。；;\n]{0,20}面试/i.test(window)
    || /(?:为您安排|现定于|定于)[^。；;\n]{0,30}面试/i.test(window)
    || /面试(?:时间|安排)[^。；;\n]{0,20}(?:\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}|下周|明天|后天|周[一二三四五六日天])/i.test(window)
    || /面试[^。；;\n]{0,20}(?:地点|地址)/i.test(window));
  // A valid current time plus 时间 / 地点 field lines is a schedule, not a survey.
  const scheduleFields = Boolean(event.value) && /(?:^|\n)[ \t]*(?:面试|笔试)?(?:时间|地点|地址)[ \t]*[:：]/.test(extraction.latest_message);
  let finalIntent = intent;
  if (intent === "interview_invite" && FEEDBACK.test(text) && !invitationCue && !hasMeeting && !scheduleFields) finalIntent = "interview_feedback";
  // Offer and rejection both need positive evidence in the subject / latest text (I2), whoever proposed them.
  const signal = offerIntentSignal(text);
  if (intent === "offer" && !hasOfferEvidence(text) && !extraction.attachments.some((item) => OFFER_ATTACHMENT.test(item.filename))) {
    finalIntent = signal === "rejection" ? "rejection" : "recruiter_followup";
  }
  if (finalIntent === "rejection" && !hasRejectionEvidence(text)) finalIntent = signal === "offer" ? "offer" : "recruiter_followup";
  if (finalIntent !== intent) dirty.push("intent_guard");
  let confidence = clampConfidence(raw.confidence);
  if (dirty.length) confidence = Math.min(confidence, 0.65);
  const output: EmailExtractionAIOutput = {
    intent: finalIntent,
    company: company.value,
    role_title: role.value,
    department: str(raw.department).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 40) || null,
    event_at: event.value,
    event_timezone: event.timezone,
    event_url: eventUrl.value,
    round: str(raw.round).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 24) || null,
    application_cycle: str(raw.application_cycle).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 24) || null,
    confidence,
    rationale: redactMailSensitive(str(raw.rationale)).slice(0, 60),
    quote: evidence.quote,
    needs_more_context: raw.needs_more_context === true,
    ...(event.unresolved && event.value ? { timezone_unresolved: true } : {}),
    missing_fields: Array.isArray(raw.missing_fields) ? raw.missing_fields.map(String).slice(0, 8) : [],
  };
  return {
    output,
    evidence,
    dirty_fields: dirty,
    confidence,
  };
}
