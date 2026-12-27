// Passive, read-only domestic board activity reader (BOSS / Zhilian / 51job / Liepin).
// Reads ONLY already-rendered DOM cards on the page the user opened: zero network calls,
// zero clicks, zero form submits, zero navigation and zero script evaluation.

export const BOARD_ACTIVITY_PLATFORMS = ["boss", "zhilian", "job51", "liepin"] as const;
export type BoardActivityPlatform = (typeof BOARD_ACTIVITY_PLATFORMS)[number];

export const BOARD_ACTIVITY_STATUSES = ["greeted", "delivered", "viewed", "replied", "interview", "rejected"] as const;
export type BoardActivityStatus = (typeof BOARD_ACTIVITY_STATUSES)[number];

export const BOARD_ACTIVITY_MAX_ITEMS = 50;
export const BOARD_ACTIVITY_MAX_HR_NAME = 80;
export const BOARD_ACTIVITY_MAX_LAST_MESSAGE = 500;
const MAX_COMPANY = 120;
const MAX_TITLE = 160;
const MAX_URL = 2000;

export interface BoardActivityRecord {
  platform: BoardActivityPlatform;
  board_status: BoardActivityStatus;
  company: string;
  title: string;
  url?: string;
  hr_name?: string;
  last_message?: string;
  interview_at?: string;
}

export interface BoardActivityReadOptions {
  platform?: BoardActivityPlatform | null;
  url?: string | null;
  maxItems?: number;
}

export interface BoardActivityReadResult {
  platform: BoardActivityPlatform | null;
  records: BoardActivityRecord[];
  skipped: number;
  truncated: boolean;
  page_url: string;
}

const CARD_SELECTORS: Record<BoardActivityPlatform, readonly string[]> = {
  boss: [".chat-item", ".boss-chat-global-list-item", ".user-card", ".geek-item", ".chat-list-item", "[data-board-card]"],
  zhilian: [".apply-item", ".resume-item", ".job-item", ".apply-record-item", ".chat-item", "[data-board-card]"],
  liepin: [".apply-record-item", ".apply-item", ".chat-item", ".job-item", ".resume-item", "[data-board-card]"],
  job51: [".apply-record", ".deliver-item", ".job-item", ".chat-item", ".resume-item", "[data-board-card]"],
};

const TITLE_SELECTORS = [".job-name", ".position-name", ".job-title", ".position-title"] as const;
const COMPANY_SELECTORS = [".company-name", ".brand-name", ".company"] as const;
const HR_SELECTORS = [".hr-name", ".boss-name", ".recruiter-name", ".hr"] as const;
const STATUS_SELECTORS = [".status-text", ".chat-status", ".apply-status", ".progress-status", ".stage", ".status"] as const;
const MESSAGE_SELECTORS = [".last-message", ".last-msg", ".message-preview", ".message"] as const;
const INTERVIEW_SELECTORS = [".interview-time", ".interview-at"] as const;

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function bounded(value: string, maxLength: number): string {
  return value.slice(0, maxLength);
}

function attr(card: Element, name: string): string {
  return normalizeText(card.getAttribute(name));
}

function firstText(card: Element, selectors: readonly string[]): string {
  for (const selector of selectors) {
    const text = normalizeText(card.querySelector(selector)?.textContent);
    if (text) return text;
  }
  return "";
}

function parseStatus(raw: string): BoardActivityStatus | null {
  const text = normalizeText(raw);
  if (!text) return null;
  if ((BOARD_ACTIVITY_STATUSES as readonly string[]).includes(text)) return text as BoardActivityStatus;
  if (/未通过|不合适|已拒绝|拒绝|淘汰|暂不匹配|不匹配/.test(text)) return "rejected";
  if (/面试|约面|面试邀请|发面试/.test(text)) return "interview";
  if (/已回复|回复|新消息|HR.*回|已回/.test(text)) return "replied";
  if (/已读|已查看|查看了|已阅/.test(text)) return "viewed";
  if (/已投递|已送达|送达|投递成功|已交付|已投/.test(text)) return "delivered";
  if (/打招呼|已招呼|已沟通|沟通过|已聊|已发起/.test(text)) return "greeted";
  return null;
}

function parseInterviewAt(card: Element): string | undefined {
  const raw = attr(card, "data-interview-at") || firstText(card, INTERVIEW_SELECTORS);
  if (!raw) return undefined;
  const normalized = raw.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T").trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(normalized)) return undefined;
  if (!Number.isFinite(Date.parse(normalized))) return undefined;
  return normalized.slice(0, 40);
}

function parseUrl(card: Element, baseUrl: string): string | undefined {
  const raw = attr(card, "data-url") || normalizeText(card.querySelector("a[href]")?.getAttribute("href"));
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw)) return raw.slice(0, MAX_URL);
  if (!baseUrl) return undefined;
  try {
    const resolved = new URL(raw, baseUrl);
    return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.toString().slice(0, MAX_URL) : undefined;
  } catch {
    return undefined;
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Infer the domestic board from the current page URL (hostname only; no network). */
export function detectBoardPlatform(url: string | null | undefined): BoardActivityPlatform | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (hostMatches(host, "zhipin.com")) return "boss";
    if (hostMatches(host, "zhaopin.com")) return "zhilian";
    if (hostMatches(host, "51job.com")) return "job51";
    if (hostMatches(host, "liepin.com")) return "liepin";
    return null;
  } catch {
    return null;
  }
}

function currentPageUrl(): string {
  try {
    return typeof location !== "undefined" && location ? location.href : "";
  } catch {
    return "";
  }
}

/**
 * Read structured in-site activity cards from an already-rendered document/root.
 * The caller chooses the tab the user opened (沟通过 / 已投递 / 面试) and explicitly
 * clicks 「同步本页站内进度」; this function only inspects existing DOM text.
 */
export function readBoardActivities(
  root?: ParentNode | Document | null,
  options: BoardActivityReadOptions = {},
): BoardActivityReadResult {
  const pageUrl = options.url ?? currentPageUrl();
  const platform = options.platform ?? detectBoardPlatform(pageUrl);
  if (!platform) {
    return { platform: null, records: [], skipped: 0, truncated: false, page_url: pageUrl };
  }
  const scope: ParentNode | null = root ?? (typeof document !== "undefined" ? document : null);
  if (!scope) {
    return { platform, records: [], skipped: 0, truncated: false, page_url: pageUrl };
  }
  const maxItemsRaw = options.maxItems === undefined ? BOARD_ACTIVITY_MAX_ITEMS : Math.trunc(options.maxItems);
  const maxItems = Math.max(1, Math.min(BOARD_ACTIVITY_MAX_ITEMS, Number.isFinite(maxItemsRaw) ? maxItemsRaw : BOARD_ACTIVITY_MAX_ITEMS));
  const cards: Element[] = [];
  const seen = new Set<Element>();
  for (const selector of CARD_SELECTORS[platform]) {
    for (const card of Array.from(scope.querySelectorAll(selector))) {
      if (seen.has(card)) continue;
      seen.add(card);
      cards.push(card);
    }
  }
  const records: BoardActivityRecord[] = [];
  let skipped = 0;
  let truncated = false;
  for (const card of cards) {
    const title = bounded(attr(card, "data-title") || firstText(card, TITLE_SELECTORS), MAX_TITLE);
    const company = bounded(attr(card, "data-company") || firstText(card, COMPANY_SELECTORS), MAX_COMPANY);
    const status = parseStatus(attr(card, "data-status") || firstText(card, STATUS_SELECTORS));
    if (!title || !company || !status) {
      skipped += 1;
      continue;
    }
    if (records.length >= maxItems) {
      truncated = true;
      continue;
    }
    const hrName = bounded(attr(card, "data-hr-name") || firstText(card, HR_SELECTORS), BOARD_ACTIVITY_MAX_HR_NAME);
    const lastMessage = bounded(
      attr(card, "data-last-message") || firstText(card, MESSAGE_SELECTORS),
      BOARD_ACTIVITY_MAX_LAST_MESSAGE,
    );
    const interviewAt = parseInterviewAt(card);
    const url = parseUrl(card, pageUrl);
    records.push({
      platform,
      board_status: status,
      company,
      title,
      ...(url ? { url } : {}),
      ...(hrName ? { hr_name: hrName } : {}),
      ...(lastMessage ? { last_message: lastMessage } : {}),
      ...(interviewAt ? { interview_at: interviewAt } : {}),
    });
  }
  return { platform, records, skipped, truncated, page_url: pageUrl };
}
