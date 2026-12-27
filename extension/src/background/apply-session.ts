// Apply sessions: remember which job + bound resume the user is applying to.
// Sessions are keyed primarily by tabId so SSO redirects (jobs.company.com ->
// sso.company.com -> company.wd5.myworkdayjobs.com) keep the same context; a
// rootHost fallback covers newly spawned child tabs. TTL is 30 minutes.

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
  url?: string | null;
  now?: number;
}

export async function getApplySessionForTab(
  deps: ResolveApplySessionDeps,
): Promise<ApplySession | null> {
  const now = deps.now ?? Date.now();
  const raw = await loadRecords(deps.store);
  const records = pruneRecords(raw, now);
  const changedByPrune = records.length !== raw.length;
  let matched: StoredApplySession | null = null;
  if (typeof deps.tabId === "number" && deps.tabId > 0) {
    matched = records.find((row) => row.tabId === deps.tabId) ?? null;
  }
  if (!matched) {
    const host = rootHostOf(deps.url);
    if (host) {
      matched = records.find((row) => row.rootHost === host) ?? null;
      if (matched && typeof deps.tabId === "number" && deps.tabId > 0) {
        // Newly spawned child tab: bind the fallback host match to this tabId.
        const bound: StoredApplySession = { ...matched, tabId: Math.trunc(deps.tabId) };
        const next = pruneRecords(
          [bound, ...records.filter((row) => row.session.sessionId !== bound.session.sessionId)],
          now,
        );
        await saveRecords(deps.store, next);
        return bound.session;
      }
    }
  }
  if (changedByPrune) await saveRecords(deps.store, records);
  return matched?.session ?? null;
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
  const records = pruneRecords(await loadRecords(deps.store), now);
  let index = -1;
  if (typeof deps.tabId === "number" && deps.tabId > 0) {
    index = records.findIndex((row) => row.tabId === deps.tabId);
  }
  if (index < 0) {
    const host = rootHostOf(deps.url);
    if (host) index = records.findIndex((row) => row.rootHost === host);
  }
  if (index < 0) return null;
  const current = records[index];
  const updated: StoredApplySession = {
    ...current,
    tabId: typeof deps.tabId === "number" && deps.tabId > 0 ? Math.trunc(deps.tabId) : current.tabId,
    session: {
      ...current.session,
      stepCount: Math.min(99, current.session.stepCount + 1),
    },
  };
  const next = [...records];
  next[index] = updated;
  await saveRecords(deps.store, next);
  return updated.session;
}

export async function clearApplySession(
  store: ApplySessionStore,
  tabId: number | null,
  now: number = Date.now(),
): Promise<boolean> {
  const records = await loadRecords(store);
  const kept = pruneRecords(records, now);
  const remaining = kept.filter((row) => (
    typeof tabId === "number" && tabId > 0 ? row.tabId !== tabId : true
  ));
  const removed = remaining.length < kept.length;
  if (removed || remaining.length !== records.length) {
    await saveRecords(store, remaining);
  }
  return removed;
}

export async function listApplySessions(store: ApplySessionStore, now: number = Date.now()): Promise<ApplySession[]> {
  return pruneRecords(await loadRecords(store), now).map((row) => row.session);
}
