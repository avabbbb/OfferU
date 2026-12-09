// Pure-TS mail body pipeline: HTML tables → text, quote-chain splitting, footer trimming,
// structured links, .ics parsing and the smart / full / compact body policies.
// No DOM, no node:*: the companion only hands over raw text / html / calendar text.

import { unescapeHtml } from "../tools/posting-guard";
import type { MailAttachmentMeta } from "./account";

export type MailBodyPolicy = "smart" | "full" | "compact";
export type MailBodyCoverage = "full" | "sectioned" | "escalated_full" | "preview_only";
export type MailLinkKind = "meeting" | "assessment" | "portal" | "other";

export type MailLink = { url: string; kind: MailLinkKind; label?: string };

export type CalendarInvite = {
  method: string | null;
  status: string | null;
  summary: string | null;
  /** Wall-clock start as written in the invite, YYYY-MM-DD or YYYY-MM-DDTHH:MM. */
  start: string | null;
  start_timezone: string | null;
  end: string | null;
  end_timezone: string | null;
  location: string | null;
  url: string | null;
};

export type MailBodyExtraction = {
  /** Cleaned latest author text, before any policy budget is applied. */
  latest_message: string;
  /** Text handed to the model under the chosen policy (may contain omission markers). */
  payload: string;
  quoted_thread: string[];
  quoted_preview: string | null;
  links: MailLink[];
  calendar_invite: CalendarInvite | null;
  attachments: MailAttachmentMeta[];
  body_coverage: MailBodyCoverage;
  omitted_chars: number;
  has_quoted: boolean;
  can_escalate: boolean;
};

const IMAGE_URL = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico)(?:[?#].*)?$/i;
const TRACKING_URL = /(?:unsubscribe|退订|取消订阅|privacy|policy|track(?:ing|er)?|pixel|beacon|click\.mail)/i;
const MEETING_URL = /(?:meeting\.tencent|voovmeeting|zoom\.(?:us|com|cn)|meet\.google|teams\.(?:microsoft|live)|teams\.cn|welink|feishu\.cn|v\.qq\.com|huddle|webinar|meeting)/i;
const ASSESSMENT_URL = /(?:\bexam(?:s|ination)?\b|\bassessment\b|\bcoding\b|codility|hackerrank|nowcoder|\bshl\b|questionmark|italent|beisen|kaoshi|ceping|\btest\b|笔试|测评|考试)/i;
const PORTAL_URL = /(?:jobs?|careers?|mokahr|greenhouse|lever|workday|zhaopin|liepin|51job|boss|recruit|talent|apply|application|offer|portal)/i;

const QUOTE_HEADERS: RegExp[] = [
  /^[ \t]*On\b.{0,320}\bwrote:[ \t]*$/im,
  /^[ \t]*-{2,}[ \t]*Original Message[ \t]*-{2,}[ \t]*$/im,
  /^[ \t]*-{2,}[ \t]*(?:原始邮件|转发邮件)[ \t]*-{2,}[ \t]*$/im,
  /^[ \t]*(?:From|发件人)[ \t]*[:：].*(?:\r?\n[ \t]*(?:Sent|Date|发送时间|日期)[ \t]*[:：].*)+/im,
  /^[ \t]*在.{0,140}写道[:：][ \t]*$/im,
];

const FOOTER_MARKERS = /(?:This (?:email|message) and any attachments|CONFIDENTIALITY(?: NOTICE)?|本(?:邮件|电邮)(?:及|和|及其)?(?:其)?附件|保密声明|免责声明|此邮件仅(?:发送|发给)|如果您不是(?:本邮件|该邮件|指定)|Unsubscribe|取消订阅|退订|Privacy Policy|隐私政策)/i;

const SIGNAL = /(?:面试|笔试|测评|截止|有效期|改期|取消|录用|offer|拒|通过|未通过|时间|日期|地点|链接|会议|腾讯会议|zoom|teams|meeting|interview|assessment|deadline|schedule|reschedul|cancel|offer|location|date|time|link|join|\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}|\d{1,2}:\d{2}|https?:\/\/)/i;

const REPLY_BLOCKQUOTE = /\btype\s*=\s*["']?cite\b|gmail_quote|\bcite\s*=|yahoo_quoted|moz-cite|ReplyQuote/i;
const REPLY_LEAD = /(?:写道|wrote)\s*[:：]?\s*$/i;

/** HTML mail → readable text that keeps table key/value pairs (面试时间 | 2026-10-20 14:00). */
export function htmlToText(html: string): string {
  const withoutHidden = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|head|noscript|template|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<([a-zA-Z][\w:-]*)\b[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)[^"']*["'][^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const withBreaks = withoutHidden
    // Only a reply-style blockquote starts the quote chain; a quoted tip or a
    // callout inside the author's own text keeps the text after it.
    .replace(/<\s*blockquote\b([^>]*)>/gi, (_match, attrs: string, offset: number, whole: string) =>
      (REPLY_BLOCKQUOTE.test(attrs) || REPLY_LEAD.test(whole.slice(Math.max(0, offset - 400), offset).replace(/<[^>]*>/g, " "))
        ? "\n\n-----Original Message-----\n\n"
        : "\n"))
    .replace(/<\s*\/\s*blockquote\s*>/gi, "\n")
    .replace(/<\s*(?:td|th)\b[^>]*>/gi, " | ")
    .replace(/<\s*\/\s*(?:td|th)\s*>/gi, " ")
    .replace(/<\s*tr\b[^>]*>/gi, "\n")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article|header|footer)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return unescapeHtml(withBreaks)
    .split(/\r?\n/)
    .map((line) => line
      .replace(/[ \t\u00a0]+/g, " ")
      .replace(/\s*\|\s*/g, " | ")
      .replace(/^(?:\|\s*)+/, "")
      .replace(/(?:\s*\|)+$/, "")
      .trim())
    .filter((line, index, all) => line || all[index - 1] !== "")
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const MAX_SPLIT_CHARS = 64 * 1024;
const BARE_QUOTE = /^[ \t]*>/;

/** Line starts of every explicit quote header, found once per pattern. */
function headerStarts(text: string): Set<number> {
  const starts = new Set<number>();
  for (const pattern of QUOTE_HEADERS) {
    const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    for (const match of text.matchAll(re)) starts.add(match.index);
  }
  return starts;
}

/**
 * Split the newest author text from the quoted reply chain (at most two historical
 * segments). A bare `>` block only covers its continuous lines (blank lines inside
 * it included); a normal line after it belongs to the author again. Explicit headers
 * (`On ... wrote:`) quote everything that follows them. One linear pass over the
 * lines; input past 64 KB is ignored.
 */
export function splitQuotedBody(input: string): { latest: string; quoted: string[] } {
  const text = input.length > MAX_SPLIT_CHARS ? input.slice(0, MAX_SPLIT_CHARS) : input;
  const headers = headerStarts(text);
  const regions: Array<{ start: number; end: number }> = [];
  let open = -1;
  let blankStart = -1;
  let position = 0;
  while (position < text.length) {
    const newline = text.indexOf("\n", position);
    const lineEnd = newline < 0 ? text.length : newline;
    const line = text.slice(position, lineEnd);
    if (open >= 0) {
      if (BARE_QUOTE.test(line)) blankStart = -1;
      else if (!line.trim()) blankStart = blankStart < 0 ? position : blankStart;
      else {
        regions.push({ start: open, end: blankStart >= 0 ? blankStart : position });
        open = -1;
        blankStart = -1;
      }
    }
    if (open < 0) {
      if (headers.has(position)) {
        regions.push({ start: position, end: text.length });
        position = text.length;
        break;
      }
      if (BARE_QUOTE.test(line)) open = position;
    }
    position = lineEnd + 1;
  }
  if (open >= 0) regions.push({ start: open, end: blankStart >= 0 ? blankStart : text.length });
  let latest = "";
  let cursor = 0;
  for (const region of regions) {
    latest += text.slice(cursor, region.start);
    cursor = region.end;
  }
  latest += text.slice(cursor);
  const quoted = regions
    .slice(0, 2)
    .map((region) => text.slice(region.start, region.end)
      .replace(/^[ \t]*>{1,}[ \t]?/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim())
    .filter(Boolean);
  return { latest: latest.replace(/\n{3,}/g, "\n\n").trim(), quoted };
}

/** Cut standard confidentiality / unsubscribe footers, but never a short message's opening lines. */
export function trimMailFooter(text: string): string {
  const match = FOOTER_MARKERS.exec(text);
  if (!match) return text.trim();
  if (match.index < Math.max(240, text.length * 0.45)) return text.trim();
  return text.slice(0, match.index).replace(/\s+$/, "");
}

// ASCII-only URL charset: CJK text or full-width punctuation glued to a link ends it.
const URL_TEXT = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&*+,;=%()]+/gi;

function normalizeUrl(raw: string): string {
  return unescapeHtml(raw.trim()).replace(/[)\],.;:!?*]+$/, "");
}

function linkKind(url: string, label: string): MailLinkKind {
  const hay = `${url}\n${label}`;
  if (MEETING_URL.test(hay)) return "meeting";
  if (ASSESSMENT_URL.test(hay)) return "assessment";
  if (PORTAL_URL.test(hay)) return "portal";
  return "other";
}

function usableUrl(url: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(url)) return false;
  if (IMAGE_URL.test(url) || TRACKING_URL.test(url)) return false;
  return true;
}

/** Links from <a href> (with anchor text) and plain text; images / unsubscribe / tracking are dropped. */
export function extractMailLinks(text: string, html: string | null, calendar: CalendarInvite | null = null): MailLink[] {
  const found: MailLink[] = [];
  const push = (raw: string, label = "") => {
    const url = normalizeUrl(raw);
    if (!usableUrl(url)) return;
    if (found.some((item) => item.url === url)) return;
    const cleanLabel = label.replace(/\s+/g, " ").trim().slice(0, 80) || undefined;
    found.push({ url, kind: linkKind(url, cleanLabel ?? ""), ...(cleanLabel ? { label: cleanLabel } : {}) });
  };
  if (calendar?.url) push(calendar.url, "日程邀请");

  // Mark each anchor with a unique text token, convert the whole HTML to text,
  // split the quote chain, and keep only anchors whose token survives in the
  // latest segment. This works even for empty/generic anchor labels and images.
  const anchors: Array<{ url: string; label: string; token: string }> = [];
  let markedHtml = html ?? "";
  if (html) {
    let index = 0;
    markedHtml = html.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (full, href: string, inner: string) => {
      const token = `[[OU_LINK_${index}]]`;
      anchors.push({ url: href, label: htmlToText(inner), token });
      index += 1;
      return full.replace(/<\/a\s*>$/i, ` ${token}</a>`);
    });
  }
  const latestHtml = markedHtml ? splitQuotedBody(htmlToText(markedHtml)).latest : "";
  for (const anchor of anchors) {
    if (latestHtml.includes(anchor.token)) push(anchor.url, anchor.label);
  }

  // Plain-text links are also restricted to the latest author segment, so a
  // caller passing a full body (mailLinks / inbox-sync) cannot pick up quoted ones.
  const latestText = splitQuotedBody(text).latest;
  for (const match of latestText.matchAll(URL_TEXT)) push(match[0]);
  const priority: Record<MailLinkKind, number> = { meeting: 0, assessment: 1, portal: 2, other: 3 };
  return found.sort((a, b) => priority[a.kind] - priority[b.kind]).slice(0, 20);
}

function icsUnfold(raw: string): string[] {
  const lines: string[] = [];
  for (const line of raw.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^[ \t]/.test(line) && lines.length) lines[lines.length - 1] += line.slice(1);
    else lines.push(line);
  }
  return lines;
}

function icsUnescape(value: string): string {
  return value
    .replace(/\\[nN]/g, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

function icsProperty(line: string): { name: string; params: Record<string, string>; value: string } | null {
  const match = /^([A-Za-z0-9-]+)((?:;[^:]*)*):([\s\S]*)$/.exec(line);
  if (!match) return null;
  const params: Record<string, string> = {};
  for (const part of match[2].split(";").filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: match[1].toUpperCase(), params, value: match[3] };
}

function icsDate(value: string, params: Record<string, string>): { wall: string; timezone: string | null } | null {
  const utc = /Z$/i.test(value);
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?/.exec(value.replace(/Z$/i, ""));
  if (!match) return null;
  const wall = `${match[1]}-${match[2]}-${match[3]}${match[4] ? `T${match[4]}:${match[5]}` : ""}`;
  return { wall, timezone: utc ? "UTC" : params.TZID ?? null };
}

function firstMeetingUrl(values: string[]): string | null {
  const urls = values.flatMap((value) => value.match(URL_TEXT) ?? []).map(normalizeUrl);
  return urls.find((url) => MEETING_URL.test(url)) ?? urls[0] ?? null;
}

/** Minimal RFC 5545 VEVENT reader: METHOD / STATUS / SUMMARY / DTSTART / DTEND / LOCATION / URL. */
export function parseCalendarInvite(raw: string | null | undefined): CalendarInvite | null {
  if (!raw || !/BEGIN:VCALENDAR/i.test(raw)) return null;
  let method: string | null = null;
  let inEvent = false;
  let sawEvent = false;
  const event: Record<string, { value: string; params: Record<string, string> }> = {};
  for (const line of icsUnfold(raw)) {
    const property = icsProperty(line);
    if (!property) continue;
    if (property.name === "BEGIN" && property.value.toUpperCase() === "VEVENT") {
      inEvent = true;
      sawEvent = true;
      continue;
    }
    if (property.name === "END" && property.value.toUpperCase() === "VEVENT") {
      inEvent = false;
      continue;
    }
    if (!inEvent) {
      if (property.name === "METHOD") method = property.value.trim().toUpperCase();
      continue;
    }
    if (!(property.name in event)) event[property.name] = { value: property.value, params: property.params };
  }
  if (!sawEvent) return null;
  const get = (name: string) => event[name]?.value ?? null;
  const start = event.DTSTART ? icsDate(event.DTSTART.value, event.DTSTART.params) : null;
  const end = event.DTEND ? icsDate(event.DTEND.value, event.DTEND.params) : null;
  const location = get("LOCATION") ? icsUnescape(get("LOCATION")!) : null;
  const description = get("DESCRIPTION") ? icsUnescape(get("DESCRIPTION")!) : "";
  const url = firstMeetingUrl([
    get("URL") ? icsUnescape(get("URL")!) : "",
    get("X-GOOGLE-CONFERENCE") ? icsUnescape(get("X-GOOGLE-CONFERENCE")!) : "",
    get("CONFERENCE") ? icsUnescape(get("CONFERENCE")!) : "",
    location ?? "",
    description,
  ]);
  return {
    method,
    status: get("STATUS")?.toUpperCase() ?? null,
    summary: get("SUMMARY") ? icsUnescape(get("SUMMARY")!) : null,
    start: start?.wall ?? null,
    start_timezone: start?.timezone ?? null,
    end: end?.wall ?? null,
    end_timezone: end?.timezone ?? null,
    location,
    url,
  };
}

function paragraphsOf(text: string): string[] {
  const blocks = text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  if (blocks.length >= 3 || text.length < 1_500) return blocks;
  return text.split(/\n/).map((part) => part.trim()).filter(Boolean);
}

type BodySelection = { payload: string; coverage: MailBodyCoverage; omitted: number };

/**
 * smart: <= 6,000 chars complete; longer → 8,000-char head/signal/tail budget.
 * escalated smart: up to 16,000 chars (one second pass).
 * compact: 3,500 chars; full: up to 24,000 chars, then sectioned.
 */
export function selectMailBody(text: string, policy: MailBodyPolicy = "smart", escalated = false): BodySelection {
  const trimmed = text.trim();
  if (!trimmed) return { payload: "", coverage: "preview_only", omitted: 0 };
  const completeLimit = policy === "smart" ? (escalated ? 16_000 : 6_000) : policy === "full" ? 24_000 : 3_500;
  if (trimmed.length <= completeLimit) return { payload: trimmed, coverage: escalated ? "escalated_full" : "full", omitted: 0 };
  const limit = policy === "full" ? 24_000 : policy === "compact" ? 3_500 : escalated ? 16_000 : 8_000;
  const headBudget = policy === "compact" ? 1_200 : escalated ? 2_000 : 1_500;
  const tailBudget = policy === "compact" ? 800 : 1_000;
  const head = trimmed.slice(0, headBudget).trimEnd();
  const tail = trimmed.slice(-tailBudget).trimStart();
  const middle = trimmed.slice(head.length, trimmed.length - tail.length);
  const paragraphs = paragraphsOf(middle);
  const selected = new Set<number>();
  paragraphs.forEach((paragraph, index) => {
    if (SIGNAL.test(paragraph)) {
      selected.add(index - 1);
      selected.add(index);
      selected.add(index + 1);
    }
  });
  if (![...selected].some((index) => index >= 0 && index < paragraphs.length)) {
    for (let index = 0; index < Math.min(2, paragraphs.length); index += 1) selected.add(index);
  }
  const middleBudget = Math.max(0, limit - head.length - tail.length);
  let used = 0;
  let omitted = 0;
  let gap = "";
  let section = 0;
  const rendered: string[] = [];
  paragraphs.forEach((paragraph, index) => {
    const include = selected.has(index) && used + paragraph.length <= middleBudget;
    if (!include) {
      omitted += paragraph.length;
      return;
    }
    if (omitted > 0) {
      section += 1;
      rendered.push(gap || `[...省略 ${omitted} 字, section=S${section}...]`);
      gap = "";
      omitted = 0;
    }
    rendered.push(paragraph);
    used += paragraph.length;
  });
  if (omitted > 0) {
    section += 1;
    rendered.push(`[...省略 ${omitted} 字, section=S${section}...]`);
  }
  const payload = [head, rendered.join("\n\n"), tail].filter(Boolean).join("\n\n");
  return { payload, coverage: "sectioned", omitted };
}

/** Full pipeline used by the mail tool and the inbox classifier. */
export function extractMailBody(input: {
  text?: string | null;
  html?: string | null;
  policy?: MailBodyPolicy;
  escalated?: boolean;
  include_quoted?: boolean;
  attachments?: MailAttachmentMeta[];
  calendar_ics?: string | null;
}): MailBodyExtraction {
  const raw = input.text?.trim() || (input.html ? htmlToText(input.html) : "");
  const calendar = parseCalendarInvite(input.calendar_ics ?? null);
  const split = splitQuotedBody(raw);
  const latest = trimMailFooter(split.latest);
  const selected = selectMailBody(latest, input.policy ?? "smart", input.escalated === true);
  const quoted = split.quoted;
  const payload = input.include_quoted && quoted.length
    ? `${selected.payload}\n\n--- 历史引用 ---\n${quoted[0]}`
    : selected.payload;
  return {
    latest_message: latest,
    payload,
    quoted_thread: quoted,
    quoted_preview: quoted[0]?.slice(0, 1_500) ?? null,
    links: extractMailLinks(latest, input.html ?? null, calendar),
    calendar_invite: calendar,
    attachments: input.attachments ?? [],
    body_coverage: latest ? selected.coverage : "preview_only",
    omitted_chars: selected.omitted,
    has_quoted: quoted.length > 0,
    can_escalate: selected.coverage === "sectioned" && selected.omitted > 0,
  };
}
