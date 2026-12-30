// Passive submission receipt detector.
// Detects submit intent + CN/EN confirmation pages and emits a deterministic
// SubmissionCandidate + idempotencyKey. NEVER calls .click() / .submit().
import type { ReceiptEvidence, SubmissionCandidate } from "../../../framework/workflow.js";
export type { ReceiptEvidence, SubmissionCandidate } from "../../../framework/workflow.js";

export interface ReceiptDetectionOptions {
  url?: string;
  now?: number;
  company?: string;
  role?: string;
  applicationId?: string;
  jobId?: number;
  submitIntent?: boolean;
  requireSubmitIntent?: boolean;
  /** Optional text override (tests / cross-document extraction). */
  text?: string;
}

export interface ReceiptDetectorHandle {
  scan(): SubmissionCandidate | null;
  markIntent(): void;
  stop(): void;
  dispose(): void;
  hasSubmitIntent(): boolean;
}

interface IntentState {
  intentAt: number | null;
  lastSource?: string;
}

const intentStates = new WeakMap<Document, IntentState>();

function stateOf(doc: Document): IntentState {
  let state = intentStates.get(doc);
  if (!state) {
    state = { intentAt: null };
    intentStates.set(doc, state);
  }
  return state;
}

const CN_EN_CONFIRMATION_PATTERNS: RegExp[] = [
  /(?:申请|简历|投递|网申|报名|应聘)[^。！!\n]{0,12}(?:已|已经|成功|完成)[^。！!\n]{0,6}(?:提交|投递|发送|收到|成功|完成)/,
  /(?:提交|投递|网申|申请|报名)(?:已)?(?:成功|完成)/,
  /(?:已|已经)(?:成功)?(?:收到|接收)(?:您|你)?(?:的)?(?:申请|简历|投递|报名)/,
  /感谢(?:您|你)(?:的)?(?:申请|投递|提交|应聘|关注)/,
  /网申(?:已|已经)?(?:提交|完成)/,
  /(?:应聘|投递)(?:已)?完成/,
  /application\s+(?:has\s+been\s+|was\s+)?(?:successfully\s+)?(?:submitted|received|completed|sent)/i,
  /(?:successfully|successful)\s+(?:submitted|applied|completed|sent)/i,
  /thank\s+you\s+for\s+(?:applying|your\s+application|submitting|your\s+interest)/i,
  /your\s+application\s+(?:has\s+been|was)\s+(?:successfully\s+)?(?:submitted|received|completed|accepted)/i,
  /we(?:'ve|\s+have)\s+(?:successfully\s+)?received\s+your\s+(?:application|submission|resume)/i,
  /application\s+(?:submission\s+)?(?:complete|completed|confirmed|successful)/i,
  /submission\s+(?:received|successful|confirmed|complete)/i,
  /(?:application|submission)\s+(?:has\s+been\s+)?(?:successfully\s+)?(?:sent|submitted)/i,
];

const CONFIRMATION_PATH = /(?:^|\/)(?:thank[-_]?you|thanks|success|successful|confirm(?:ation)?|complete[d]?|submitted|receipt|applied|application[-_]?sent)(?:\/|$)/i;

function safeDocUrl(doc: Document): string {
  try {
    if (typeof doc.URL === "string" && doc.URL) return doc.URL;
    return String(doc.location?.href || "");
  } catch {
    return "";
  }
}

function safeDocTitle(doc: Document): string {
  try {
    return String(doc.title || "");
  } catch {
    return "";
  }
}

const SKIP_TEXT_TAGS = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i;
const BLOCK_TEXT_TAGS = /^(P|DIV|H[1-6]|LI|UL|OL|SECTION|ARTICLE|MAIN|HEADER|FOOTER|TR|TD|TH|DT|DD|BR|FORM|LABEL|FIELDSET|LEGEND|BLOCKQUOTE|PRE)$/i;

function collectReadableText(root: Node, parts: string[] = []): string[] {
  try {
    if (root.nodeType === 3) {
      const text = (root.textContent || "").trim();
      if (text) parts.push(text);
      return parts;
    }
    if (root.nodeType !== 1) return parts;
    const element = root as Element;
    if (SKIP_TEXT_TAGS.test(element.tagName || "")) return parts;
    const isBlock = BLOCK_TEXT_TAGS.test(element.tagName || "");
    if (isBlock) parts.push("\n");
    for (const child of Array.from(element.childNodes)) collectReadableText(child, parts);
    if (isBlock) parts.push("\n");
    else parts.push(" ");
  } catch { /* ignore */ }
  return parts;
}

function safeBodyText(doc: Document): string {
  try {
    const body = doc.body;
    if (!body) return "";
    const raw = body.textContent || "";
    const inner = typeof body.innerText === "string" ? body.innerText : "";
    const text = inner && inner !== raw ? inner : collectReadableText(body).join("");
    return text.slice(0, 20000);
  } catch {
    return "";
  }
}

function normalizeWhitespace(text: string): string {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function hashString(text: string): string {
  return `${fnv1a(text)}${fnv1a(`offeru:${text}`).slice(0, 4)}`;
}

function urlKeyOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url || "").split(/[?#]/)[0];
  }
}

export function hasConfirmationText(text: string, url = ""): boolean {
  const normalized = normalizeWhitespace(text);
  if (normalized && CN_EN_CONFIRMATION_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  if (url) {
    try {
      const parsed = new URL(url);
      if (CONFIRMATION_PATH.test(parsed.pathname) && /(?:application|申请|提交|投递|submit|received|thank)/i.test(normalized)) {
        return true;
      }
    } catch { /* ignore invalid url */ }
  }
  return false;
}

function firstSelectorText(doc: Document, selectors: string[]): string {
  for (const selector of selectors) {
    try {
      const element = doc.querySelector(selector);
      if (!element) continue;
      const text = (element.textContent || element.getAttribute("content") || "").trim();
      if (text) return normalizeWhitespace(text);
    } catch { /* ignore selector */ }
  }
  return "";
}

function firstSelectorAttr(doc: Document, selectors: string[], attributes: string[]): string {
  for (const selector of selectors) {
    try {
      const element = doc.querySelector(selector);
      if (!element) continue;
      for (const attribute of attributes) {
        const value = element.getAttribute(attribute)?.trim();
        if (value) return value;
      }
      const content = (element.textContent || "").trim();
      if (content) return content;
    } catch { /* ignore selector */ }
  }
  return "";
}

function extractApplicationId(doc: Document, text: string, options: ReceiptDetectionOptions): string | undefined {
  if (options.applicationId?.trim()) return options.applicationId.trim();
  const fromDom = firstSelectorAttr(
    doc,
    [
      "[data-application-id]",
      "[data-applicationid]",
      "[data-testid*='application-id']",
      "[data-testid*='confirmation']",
      "[class*='application-id']",
      "[class*='confirmation-number']",
      "#application-id",
      "#confirmation-number",
    ],
    ["data-application-id", "data-applicationid", "data-confirmation-number", "value"],
  );
  if (fromDom) return fromDom;

  const enExplicit = text.match(
    /\b(?:application|reference|confirmation|candidate|submission)\s*(?:id|number|no\.?|#)\s*[:：#-]?\s*([A-Za-z0-9][A-Za-z0-9_-]{2,31})\b/i,
  );
  if (enExplicit?.[1]) return enExplicit[1].trim();
  const cnExplicit = text.match(
    /(?:申请|应聘|投递|报名|确认)(?:编号|号码|号|ID)\s*[:：#-]?\s*([A-Za-z0-9][A-Za-z0-9_-]{2,31})/i,
  );
  if (cnExplicit?.[1]) return cnExplicit[1].trim();
  const hashId = text.match(/(?:^|\s)#\s*([A-Z0-9][A-Z0-9_-]{3,31})\b/);
  if (hashId?.[1] && /\d/.test(hashId[1])) return hashId[1].trim();
  return undefined;
}

function extractLabeled(text: string, labelPattern: string): string {
  try {
    const pattern = new RegExp(`(?:${labelPattern})\\s*[:：]\\s*([^\\n\\r|。；;，,]{1,200})`, "i");
    const match = text.match(pattern);
    if (!match?.[1]) return "";
    const nextLabelStop = /(?=\s*(?:(?:Company|Employer|Position|Role|Job\s*Title|Applying\s*for|Application\s*ID)\s*[:：]|(?:公司|企业|岗位|职位|申请编号|应聘|投递|报名)\s*[:：]|感谢))/i;
    const value = match[1].split(nextLabelStop)[0];
    return normalizeWhitespace(value).slice(0, 120);
  } catch {
    return "";
  }
}

const COMPANY_LABELS = "Company|Employer|公司|企业";
const ROLE_LABELS = "Position|Role|Job\\s*Title|Applying\\s*for|岗位|职位";

function extractCompany(doc: Document, text: string, options: ReceiptDetectionOptions): string {
  if (options.company?.trim()) return options.company.trim();
  const fromDom = firstSelectorText(doc, [
    "[data-company]",
    "[data-testid*='company']",
    "[class*='company-name']",
    "[class*='companyName']",
    ".company",
  ]);
  if (fromDom) return fromDom;
  const labeled = extractLabeled(text, COMPANY_LABELS);
  if (labeled) return labeled;
  const siteName = firstSelectorText(doc, ['meta[property="og:site_name"]']);
  if (siteName && !/greenhouse|lever|workday|myworkdayjobs|jobs?/i.test(siteName)) return siteName;
  return "";
}

function extractRole(doc: Document, text: string, options: ReceiptDetectionOptions): string {
  if (options.role?.trim()) return options.role.trim();
  const fromDom = firstSelectorText(doc, [
    "[data-role]",
    "[data-job-title]",
    "[data-testid*='job-title']",
    "[data-testid*='role']",
    ".job-title",
    ".role-title",
    ".position-title",
  ]);
  if (fromDom) return fromDom;
  const labeled = extractLabeled(text, ROLE_LABELS);
  if (labeled) return labeled;
  try {
    const heading = doc.querySelector("h1")?.textContent?.trim() || "";
    if (heading && !hasConfirmationText(heading) && heading.length <= 120) return normalizeWhitespace(heading);
  } catch { /* ignore */ }
  return "";
}

export function buildReceiptIdempotencyKey(input: {
  url?: string;
  applicationId?: string;
  company?: string;
  role?: string;
  title?: string;
}): string {
  const urlKey = urlKeyOf(input.url || "");
  const identity = input.applicationId?.trim()
    ? `${urlKey}|${input.applicationId.trim()}`
    : `${urlKey}|${(input.company || "").trim()}|${(input.role || "").trim()}|${(input.title || "").trim()}`;
  return `receipt_${hashString(identity)}`;
}

function normalizeOptions(
  optionsOrUrl?: ReceiptDetectionOptions | string,
  maybeNow?: number,
): ReceiptDetectionOptions {
  if (typeof optionsOrUrl === "string") {
    return { url: optionsOrUrl, now: maybeNow };
  }
  const options = { ...(optionsOrUrl || {}) };
  if (options.now === undefined && maybeNow !== undefined) options.now = maybeNow;
  return options;
}

/**
 * Detect a submission confirmation on the current document. Pure read-only:
 * never triggers clicks, submits, or network requests.
 */
export function detectSubmissionReceipt(
  doc: Document = document,
  optionsOrUrl?: ReceiptDetectionOptions | string,
  maybeNow?: number,
): SubmissionCandidate | null {
  const options = normalizeOptions(optionsOrUrl, maybeNow);
  const state = intentStates.get(doc);
  const hasIntent = options.submitIntent === true || state?.intentAt != null;
  if (options.requireSubmitIntent && !hasIntent) return null;

  const url = options.url ?? safeDocUrl(doc);
  const title = safeDocTitle(doc);
  const bodyText = options.text ?? safeBodyText(doc);
  const combined = normalizeWhitespace(`${title}\n${bodyText}`);
  if (!hasConfirmationText(combined, url)) return null;

  const now = options.now ?? state?.intentAt ?? Date.now();
  const applicationId = extractApplicationId(doc, combined, options);
  const company = extractCompany(doc, combined, options);
  const role = extractRole(doc, combined, options);
  const urlKey = urlKeyOf(url);
  const sourceHash = hashString(`${urlKey}|${title}|${combined.slice(0, 4000)}`);
  const idempotencyKey = buildReceiptIdempotencyKey({
    url,
    applicationId,
    company,
    role,
    title,
  });
  const candidateId = `cand_${hashString(`${idempotencyKey}|${sourceHash}`)}`;

  const evidence: ReceiptEvidence = {
    company,
    role,
    ...(applicationId ? { applicationId } : {}),
    occurredAt: now,
    sourceUrl: url,
    sourceHash,
  };

  return {
    candidateId,
    evidence,
    idempotencyKey,
    createdAt: now,
  };
}

export const detectSubmissionCandidate = detectSubmissionReceipt;
export const detectReceipt = detectSubmissionReceipt;
export const detectReceiptCandidate = detectSubmissionReceipt;
export const detectReceiptForDocument = detectSubmissionReceipt;
export const detectSubmission = detectSubmissionReceipt;

export function isConfirmationPage(doc: Document = document, url?: string): boolean {
  const resolvedUrl = url ?? safeDocUrl(doc);
  const text = `${safeDocTitle(doc)}\n${safeBodyText(doc)}`;
  return hasConfirmationText(text, resolvedUrl);
}

export function hasSubmitIntent(doc: Document): boolean {
  return intentStates.get(doc)?.intentAt != null;
}

export const hasSubmitIntentObserved = hasSubmitIntent;

export function markSubmitIntent(doc: Document = document, at: number = Date.now(), source = "manual"): void {
  const state = stateOf(doc);
  state.intentAt = at;
  state.lastSource = source;
}

export const recordSubmitIntent = markSubmitIntent;

export function resetSubmissionIntent(doc: Document = document): void {
  intentStates.delete(doc);
}

const SUBMIT_TEXT = /提交|投递|申请|报名|submit|apply|send|finish|complete/i;

function isSubmitControl(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as Element;
  let control: Element | null = element;
  try {
    if (typeof control.closest === "function") {
      control = control.closest("button, input[type='submit'], input[type='button'], [role='button'], a");
    }
  } catch {
    control = element;
  }
  if (!control) return false;
  const tag = String(control.tagName || "").toUpperCase();
  if (tag === "INPUT") {
    const type = String(control.getAttribute("type") || "").toLowerCase();
    if (type === "submit") return true;
    if (type === "button" && SUBMIT_TEXT.test(control.getAttribute("value") || "")) return true;
    return false;
  }
  if (tag === "BUTTON") {
    const type = String(control.getAttribute("type") || "").toLowerCase();
    if (type === "submit") return true;
    return SUBMIT_TEXT.test(control.textContent || "");
  }
  return SUBMIT_TEXT.test(control.textContent || "");
}

/**
 * Passive observer: marks submit intent from submit events / submit-button clicks,
 * watches DOM mutations for a confirmation page, and emits deduplicated candidates.
 * It never clicks or submits forms on its own.
 */
export function observeSubmissionReceipts(
  doc: Document = document,
  onCandidate: (candidate: SubmissionCandidate) => void,
  options: ReceiptDetectionOptions = {},
): ReceiptDetectorHandle {
  const requireIntent = options.requireSubmitIntent ?? true;
  const emitted = new Set<string>();
  let stopped = false;

  const scanNow = (): SubmissionCandidate | null => {
    if (stopped) return null;
    const candidate = detectSubmissionReceipt(doc, {
      ...options,
      requireSubmitIntent: requireIntent,
    });
    if (!candidate) return null;
    if (!emitted.has(candidate.idempotencyKey)) {
      emitted.add(candidate.idempotencyKey);
      try { onCandidate(candidate); } catch { /* listener errors must not break page */ }
    }
    return candidate;
  };

  const onSubmit = (): void => {
    markSubmitIntent(doc, Date.now(), "submit");
  };
  const onClick = (event: Event): void => {
    if (isSubmitControl(event.target)) {
      markSubmitIntent(doc, Date.now(), "click");
    }
  };

  try { doc.addEventListener("submit", onSubmit, true); } catch { /* ignore */ }
  try { doc.addEventListener("click", onClick, true); } catch { /* ignore */ }

  let observer: MutationObserver | null = null;
  try {
    const win = doc.defaultView as unknown as { MutationObserver?: typeof MutationObserver } | null;
    const ObserverCtor = win?.MutationObserver
      ?? (typeof MutationObserver !== "undefined" ? MutationObserver : null);
    if (ObserverCtor && doc.documentElement) {
      observer = new ObserverCtor(() => {
        if (stopped) return;
        scanNow();
      });
      observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  } catch { /* observer unavailable */ }

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    try { doc.removeEventListener("submit", onSubmit, true); } catch { /* ignore */ }
    try { doc.removeEventListener("click", onClick, true); } catch { /* ignore */ }
    try { observer?.disconnect(); } catch { /* ignore */ }
    resetSubmissionIntent(doc);
  };

  return {
    scan: scanNow,
    markIntent: () => markSubmitIntent(doc, Date.now(), "manual"),
    stop,
    dispose: stop,
    hasSubmitIntent: () => hasSubmitIntent(doc),
  };
}

export const createReceiptDetector = observeSubmissionReceipts;
export const createReceiptObserver = observeSubmissionReceipts;

export const __ReceiptDetectorInternals = {
  hasConfirmationText,
  extractApplicationId,
  extractCompany,
  extractRole,
  urlKeyOf,
  hashString,
  CN_EN_CONFIRMATION_PATTERNS,
};
