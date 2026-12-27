// Apply sessions: remember which job + bound resume the user is applying to.
// Sessions are keyed primarily by tabId so SSO redirects (jobs.company.com ->
// sso.company.com -> company.wd5.myworkdayjobs.com) keep the same context. For
// newly spawned child tabs we only fall back via openerTabId or a unique
// single-tenant rootHost match; shared multi-tenant ATS roots (Workday,
// Greenhouse, Lever, Moka, Feishu...) additionally require the exact same
// tenant hostname so another company's application page can never inherit a
// session. TTL is 30 minutes.

export interface ApplySessionStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export const APPLY_SESSION_STORAGE_KEY = "offeruApplySessionsV1";
export const APPLY_SESSION_TTL_MS = 30 * 60 * 1000;
export const APPLY_SESSION_MAX_ENTRIES = 20;

export interface ApplySession {
  sessionId: string;
  job_id: number;
  company: string;
  title: string;
  url: string;
  resume_id: number | null;
  resume_title: string | null;
  resume_pdf_url: string | null;
  stepCount: number;
  createdAt: number;
  expiresAt: number;
}

export interface StoredApplySession {
  tabId: number | null;
  rootHost: string;
  session: ApplySession;
}

export interface ApplySessionInput {
  job_id: number;
  company?: string | null;
  title?: string | null;
  url?: string | null;
  resume_id?: number | null;
  resume_title?: string | null;
  resume_pdf_url?: string | null;
  stepCount?: number;
}

const SECOND_LEVEL_TLDS = new Set(["com.cn", "net.cn", "org.cn", "gov.cn", "co.uk", "org.uk", "co.jp", "com.au"]);

// Registrable roots shared by many unrelated tenants. Matching only by rootHost
// across these would hand one company's apply context to another company's page.
const SHARED_ATS_ROOTS = new Set([
  "myworkdayjobs.com",
  "myworkday.com",
  "workday.com",
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "smartrecruiters.com",
  "workable.com",
  "jobvite.com",
  "icims.com",
  "taleo.net",
  "successfactors.com",
  "feishu.cn",
  "larkoffice.com",
  "larksuite.com",
  "bytedance.net",
  "mokahr.com",
  "zhiye.com",
  "beisen.com",
  "hotjob.cn",
  "dayee.com",
  "yonyou.com",
]);

/** Coarse registrable host used only as a fallback key for child tabs. */
export function rootHostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const parts = host.split(".").filter(Boolean);
    if (parts.length <= 2) return host;
    const lastTwo = parts.slice(-2).join(".");
    if (SECOND_LEVEL_TLDS.has(lastTwo)) return parts.slice(-3).join(".");
    return lastTwo;
  } catch {
    return "";
  }
}

/** True for registrable ATS/SaaS roots where subdomains belong to different tenants. */
export function isSharedAtsRoot(host: string | null | undefined): boolean {
  const normalized = String(host || "").trim().toLowerCase().replace(/^www\./, "");
  if (!normalized) return false;
  for (const root of SHARED_ATS_ROOTS) {
    if (normalized === root || normalized.endsWith(`.${root}`)) return true;
  }
  return false;
}

// On shared ATS roots the tenant is encoded in the hostname (Workday, Feishu,
// Beisen/zhiye) or in a fixed path segment (Greenhouse, Lever, Moka, ...).
function sharedAtsTenantKey(url: string | null | undefined): string {
  if (!url) return "";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const segments = parsed.pathname.split("/").map((segment) => segment.trim().toLowerCase()).filter(Boolean);
  if (/(?:^|\.)mokahr\.com$/.test(host)) {
    // /social-recruitment/<company>/... or /campus_apply/<company>/...
    return `${host}|${segments[1] || segments[0] || ""}`;
  }
  if (/(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|workable\.com|jobvite\.com)$/.test(host)) {
    let tenant = segments[0] || "";
    if (/(?:^|\.)greenhouse\.io$/.test(host) && (tenant === "embed" || tenant === "job_app")) {
      tenant = (parsed.searchParams.get("for") || parsed.searchParams.get("board") || segments[1] || "").toLowerCase();
    }
    return `${host}|${tenant}`;
  }
  // Workday / Feishu / Beisen(zhiye) / dayee / hotjob: tenant subdomain is in the hostname.
  return host;
}

function normalizeTabId(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function hostCompatible(record: StoredApplySession, url: string | null | undefined): boolean {
  const targetRoot = rootHostOf(url);
  if (!targetRoot || record.rootHost !== targetRoot) return false;
  if (isSharedAtsRoot(targetRoot)) {
    const targetTenant = sharedAtsTenantKey(url);
    const recordTenant = sharedAtsTenantKey(record.session.url);
    return Boolean(targetTenant && recordTenant && targetTenant === recordTenant);
  }
  return true;
}

/** Resolve a newly spawned tab without trusting a shared multi-tenant ATS root alone. */
function findFallbackRecord(
  records: StoredApplySession[],
  url: string | null | undefined,
  openerTabId: number | null,
): StoredApplySession | null {
  if (!url) return null;
  if (openerTabId !== null) {
    const parent = records.find((row) => row.tabId === openerTabId && hostCompatible(row, url));
    if (parent) return parent;
  }
  const root = rootHostOf(url);
  if (!root) return null;
  const candidates = records.filter((row) => row.rootHost === root && hostCompatible(row, url));
  return candidates.length === 1 ? candidates[0] : null;
}

export function resolveResumePdfUrl(resumePdfUrl: string | null | undefined, serverUrl?: string | null): string | null {
  const raw = typeof resumePdfUrl === "string" ? resumePdfUrl.trim() : "";
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  const base = typeof serverUrl === "string" ? serverUrl.trim().replace(/\/+$/, "") : "";
  if (!base) return raw.startsWith("/") ? raw : `/${raw}`;
  try {
    const parsedBase = new URL(base);
    return new URL(raw, `${parsedBase.origin}/`).toString();
  } catch {
    return raw.startsWith("/") ? raw : `/${raw}`;
  }
}

export function sanitizeApplySession(raw: unknown): ApplySession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Partial<ApplySession>;
  const jobId = Number(value.job_id);
  const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
  const createdAt = Number(value.createdAt);
  const expiresAt = Number(value.expiresAt);
  if (!sessionId || !Number.isFinite(jobId) || jobId <= 0) return null;
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return null;
  const stepCountRaw = Number(value.stepCount);
  const resumeIdRaw = value.resume_id === null || value.resume_id === undefined ? null : Number(value.resume_id);
  return {
    sessionId,
    job_id: Math.trunc(jobId),
    company: typeof value.company === "string" ? value.company.slice(0, 200) : "",
    title: typeof value.title === "string" ? value.title.slice(0, 200) : "",
    url: typeof value.url === "string" ? value.url.slice(0, 2000) : "",
    resume_id: resumeIdRaw !== null && Number.isFinite(resumeIdRaw) && resumeIdRaw > 0 ? Math.trunc(resumeIdRaw) : null,
    resume_title: typeof value.resume_title === "string" ? value.resume_title.slice(0, 200) : null,
    resume_pdf_url: typeof value.resume_pdf_url === "string" && value.resume_pdf_url.trim()
      ? value.resume_pdf_url.trim().slice(0, 2000)
      : null,
    stepCount: Number.isFinite(stepCountRaw) && stepCountRaw > 0 ? Math.min(99, Math.trunc(stepCountRaw)) : 1,
    createdAt: Math.trunc(createdAt),
    expiresAt: Math.trunc(expiresAt),
  };
}

function sanitizeRecords(raw: unknown): StoredApplySession[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredApplySession[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Partial<StoredApplySession>;
    const session = sanitizeApplySession(row.session);
    if (!session) continue;
    const tabId = Number(row.tabId);
    out.push({
      tabId: Number.isFinite(tabId) && tabId > 0 ? Math.trunc(tabId) : null,
      rootHost: typeof row.rootHost === "string" ? row.rootHost : rootHostOf(session.url),
      session,
    });
  }
  return out;
}

function pruneRecords(records: StoredApplySession[], now: number): StoredApplySession[] {
  return records
    .filter((row) => row.session.expiresAt > now)
    .sort((a, b) => b.session.createdAt - a.session.createdAt)
    .slice(0, APPLY_SESSION_MAX_ENTRIES);
}

async function loadRecords(store: ApplySessionStore): Promise<StoredApplySession[]> {
  const raw = await store.get(APPLY_SESSION_STORAGE_KEY);
  return sanitizeRecords(raw);
}

async function saveRecords(store: ApplySessionStore, records: StoredApplySession[]): Promise<void> {
  if (records.length === 0) {
    await store.remove(APPLY_SESSION_STORAGE_KEY).catch(() => undefined);
    return;
  }
  await store.set(APPLY_SESSION_STORAGE_KEY, records);
}

function newSessionId(now: number): string {
  const bytes = new Uint8Array(6);
  try {
    globalThis.crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `apply-${now.toString(36)}-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface CreateApplySessionDeps {
  store: ApplySessionStore;
  tabId: number | null;
  now?: number;
  serverUrl?: string | null;
  sessionId?: string;
}

export async function createApplySession(
  input: ApplySessionInput,
  deps: CreateApplySessionDeps,
): Promise<StoredApplySession> {
  const now = deps.now ?? Date.now();
  const jobId = Number(input.job_id);
  if (!Number.isFinite(jobId) || jobId <= 0) throw new Error("job_id 无效");
  const url = typeof input.url === "string" ? input.url.trim().slice(0, 2000) : "";
  const resumeIdRaw = input.resume_id === null || input.resume_id === undefined ? null : Number(input.resume_id);
  const session: ApplySession = {
    sessionId: typeof deps.sessionId === "string" && deps.sessionId.trim()
      ? deps.sessionId.trim()
      : newSessionId(now),
    job_id: Math.trunc(jobId),
    company: typeof input.company === "string" ? input.company.slice(0, 200) : "",
    title: typeof input.title === "string" ? input.title.slice(0, 200) : "",
    url,
    resume_id: resumeIdRaw !== null && Number.isFinite(resumeIdRaw) && resumeIdRaw > 0 ? Math.trunc(resumeIdRaw) : null,
    resume_title: typeof input.resume_title === "string" ? input.resume_title.slice(0, 200) : null,
    resume_pdf_url: resolveResumePdfUrl(input.resume_pdf_url, deps.serverUrl),
    stepCount: 1,
    createdAt: now,
    expiresAt: now + APPLY_SESSION_TTL_MS,
  };
  const record: StoredApplySession = {
    tabId: typeof deps.tabId === "number" && deps.tabId > 0 ? Math.trunc(deps.tabId) : null,
    rootHost: rootHostOf(url),
    session,
  };
  const records = pruneRecords(await loadRecords(deps.store), now)
    .filter((row) => record.tabId === null || row.tabId !== record.tabId);
  records.unshift(record);
  await saveRecords(deps.store, pruneRecords(records, now));
  return record;
}

export interface ResolveApplySessionDeps {
  store: ApplySessionStore;
  tabId: number | null;
  /** chrome.tabs.Tab.openerTabId of the requesting tab when available. */
  openerTabId?: number | null;
  url?: string | null;
  now?: number;
}

export async function getApplySessionForTab(
  deps: ResolveApplySessionDeps,
): Promise<ApplySession | null> {
  const now = deps.now ?? Date.now();
  const tabId = normalizeTabId(deps.tabId);
  const openerTabId = normalizeTabId(deps.openerTabId);
  const raw = await loadRecords(deps.store);
  const records = pruneRecords(raw, now);
  const changedByPrune = records.length !== raw.length;

  const direct = tabId !== null ? records.find((row) => row.tabId === tabId) ?? null : null;
  if (direct) {
    if (changedByPrune) await saveRecords(deps.store, records);
    return direct.session;
  }

  const fallback = findFallbackRecord(records, deps.url, openerTabId);
  if (!fallback) {
    if (changedByPrune) await saveRecords(deps.store, records);
    return null;
  }
  if (tabId === null) {
    if (changedByPrune) await saveRecords(deps.store, records);
    return fallback.session;
  }
  // Bind a copy to the child tab while keeping the opener's own binding intact.
  const bound: StoredApplySession = { ...fallback, tabId };
  await saveRecords(deps.store, pruneRecords([bound, ...records], now));
  return bound.session;
}

export async function bindApplySessionTab(
  store: ApplySessionStore,
  sessionId: string,
  tabId: number | null,
  now: number = Date.now(),
): Promise<ApplySession | null> {
  if (!sessionId || typeof tabId !== "number" || tabId <= 0) return null;
  const records = pruneRecords(await loadRecords(store), now);
  const index = records.findIndex((row) => row.session.sessionId === sessionId);
  if (index < 0) return null;
  const target = Math.trunc(tabId);
  const bound: StoredApplySession = { ...records[index], tabId: target };
  const next = pruneRecords(
    [bound, ...records.filter((row) => row.session.sessionId !== sessionId)],
    now,
  );
  await saveRecords(store, next);
  return bound.session;
}

export async function advanceApplySessionStep(
  deps: ResolveApplySessionDeps,
): Promise<ApplySession | null> {
  const now = deps.now ?? Date.now();
  const tabId = normalizeTabId(deps.tabId);
  const openerTabId = normalizeTabId(deps.openerTabId);
  const records = pruneRecords(await loadRecords(deps.store), now);
  const index = tabId !== null ? records.findIndex((row) => row.tabId === tabId) : -1;
  const current = index >= 0
    ? records[index]
    : findFallbackRecord(records, deps.url, openerTabId);
  if (!current) return null;
  const updated: StoredApplySession = {
    ...current,
    tabId: tabId !== null ? tabId : current.tabId,
    session: {
      ...current.session,
      stepCount: Math.min(99, current.session.stepCount + 1),
    },
  };
  let next: StoredApplySession[];
  if (index >= 0) {
    next = [...records];
    next[index] = updated;
  } else {
    // Fallback child tab: add its own bound copy, keeping the opener's record.
    next = [updated, ...records];
  }
  await saveRecords(deps.store, pruneRecords(next, now));
  return updated.session;
}

export async function clearApplySession(
  store: ApplySessionStore,
  tabId: number | null,
  now: number = Date.now(),
): Promise<boolean> {
  const targetTabId = normalizeTabId(tabId);
  const records = await loadRecords(store);
  const kept = pruneRecords(records, now);
  const targetSessionId = targetTabId !== null
    ? kept.find((row) => row.tabId === targetTabId)?.session.sessionId ?? null
    : null;
  const remaining = kept.filter((row) => {
    if (targetTabId === null) return true;
    if (targetSessionId) return row.session.sessionId !== targetSessionId;
    return row.tabId !== targetTabId;
  });
  const removed = remaining.length < kept.length;
  if (removed || remaining.length !== records.length) {
    await saveRecords(store, remaining);
  }
  return removed;
}

export async function listApplySessions(store: ApplySessionStore, now: number = Date.now()): Promise<ApplySession[]> {
  const seen = new Set<string>();
  const out: ApplySession[] = [];
  for (const row of pruneRecords(await loadRecords(store), now)) {
    if (seen.has(row.session.sessionId)) continue;
    seen.add(row.session.sessionId);
    out.push(row.session);
  }
  return out;
}
