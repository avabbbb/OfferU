import { MAIL_ACTOR, SAMPLE_PACK_TAG, companyKey, jobUrlKey, titleKey } from "@offeru/core";
import type { ChangeRow, Json, PlainRecord, RecordType, StoredRecord } from "@offeru/core";

import { parseBridgeBaseFromSearch } from "@/lib/bridge";

const STATE_KEY = "offeru-demo-state:v1";
const INTERNAL_DOC_RE = /^__offeru_[a-z0-9_]+__$/i;
const INVALID_BRIDGE_BASE_MESSAGE = "无效的本机伴侣地址，只允许 http://127.0.0.1 / localhost / [::1] 及有效端口（1–65535）。";

export interface LocalRecordCounts {
  profile: number;
  job: number;
  memory: number;
  event: number;
  doc: number;
  resume: number;
  otherDoc: number;
  total: number;
}

export interface LocalIndexedDbState {
  records: StoredRecord[];
  changes: ChangeRow[];
}

export type LocalDbClassification =
  | { kind: "empty"; counts: LocalRecordCounts; userRecords: StoredRecord[] }
  | { kind: "untouched_demo_seed"; counts: LocalRecordCounts; userRecords: StoredRecord[] }
  | { kind: "has_user_data"; counts: LocalRecordCounts; userRecords: StoredRecord[] };

export interface PairMergeResult {
  imported: Record<RecordType, number>;
  skipped: Record<RecordType, number>;
  jobIdMap: Map<number, number>;
}

export type PairBridgeTarget =
  | { valid: true; explicit: false }
  | { valid: true; explicit: true; base: string }
  | { valid: false; explicit: true; error: string };

export type CompanionToolCaller = (
  tool: "list" | "save",
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

function hasExplicitCompanionParam(search: string, hash: string): boolean {
  const hashQueryIdx = hash.indexOf("?");
  if (hashQueryIdx >= 0) {
    const hashParams = new URLSearchParams(hash.slice(hashQueryIdx + 1));
    if (hashParams.has("companion") || hashParams.has("port")) return true;
  }
  const cleanSearch = search.startsWith("?") ? search.slice(1) : search;
  if (!cleanSearch) return false;
  const searchParams = new URLSearchParams(cleanSearch);
  return searchParams.has("companion") || searchParams.has("port");
}

/** Validate explicit `?companion=` or `?port=` parameters from HashRouter or window URL. */
export function resolvePairBridgeTarget(search: string, hash = "", routerSearch = ""): PairBridgeTarget {
  const effectiveSearch = routerSearch || search;
  const explicit = hasExplicitCompanionParam(effectiveSearch, hash) || hasExplicitCompanionParam(search, "");
  if (!explicit) return { valid: true, explicit: false };
  const base = parseBridgeBaseFromSearch(effectiveSearch, hash) ?? (routerSearch ? parseBridgeBaseFromSearch(search, "") : null);
  if (!base) return { valid: false, explicit: true, error: INVALID_BRIDGE_BASE_MESSAGE };
  return { valid: true, explicit: true, base };
}

function isInternalSystemDoc(record: StoredRecord): boolean {
  return record.type === "doc" && typeof record.title === "string" && INTERNAL_DOC_RE.test(record.title.trim());
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => stableEqual(item, b[idx]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((key) => objA[key] !== undefined);
  const keysB = Object.keys(objB).filter((key) => objB[key] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => key in objB && stableEqual(objA[key], objB[key]));
}

function onlySamplePackAdded(before: PlainRecord | null, after: PlainRecord | null): boolean {
  if (!before || !after) return false;
  if (before.sample_pack === SAMPLE_PACK_TAG || after.sample_pack !== SAMPLE_PACK_TAG) return false;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (key === "sample_pack") continue;
    if (!stableEqual(before[key], after[key])) return false;
  }
  return true;
}

function isWithinSeedWindow(changeAt: string, createdAt: string): boolean {
  const changeMs = Date.parse(changeAt);
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(changeMs) || !Number.isFinite(createdMs)) return false;
  return Math.abs(changeMs - createdMs) <= 5_000;
}

function isAllowedSampleSeedChange(change: ChangeRow, record: StoredRecord): boolean {
  if (change.undone_at !== null && change.undone_at !== undefined) return false;
  if (change.before === null && change.after?.sample_pack === SAMPLE_PACK_TAG) return true;
  if (onlySamplePackAdded(change.before, change.after)) return true;
  if (change.actor === MAIL_ACTOR && Boolean(change.op?.startsWith("mail:")) && change.after !== null) {
    if (change.before === null) return true;
    return isWithinSeedWindow(change.at, record.created_at);
  }
  return false;
}

function isUntouchedSampleRecord(record: StoredRecord, changesByRecordKey?: Map<string, ChangeRow[]>): boolean {
  if (record.sample_pack !== SAMPLE_PACK_TAG) return false;
  const recordChanges = changesByRecordKey?.get(`${record.type}:${record.id}`) ?? [];
  if (recordChanges.length === 0) return record.updated_at === record.created_at;
  return recordChanges.every((change) => isAllowedSampleSeedChange(change, record));
}

function indexChangesByRecord(changes: ChangeRow[]): Map<string, ChangeRow[]> {
  const map = new Map<string, ChangeRow[]>();
  for (const change of changes) {
    if (!change || !change.type || typeof change.record_id !== "number") continue;
    const key = `${change.type}:${change.record_id}`;
    const list = map.get(key);
    if (list) list.push(change);
    else map.set(key, [change]);
  }
  return map;
}

function countRecords(records: StoredRecord[]): LocalRecordCounts {
  const counts: LocalRecordCounts = {
    profile: 0,
    job: 0,
    memory: 0,
    event: 0,
    doc: 0,
    resume: 0,
    otherDoc: 0,
    total: 0,
  };
  for (const record of records) {
    counts.total += 1;
    if (record.type === "profile") counts.profile += 1;
    else if (record.type === "job") counts.job += 1;
    else if (record.type === "memory") counts.memory += 1;
    else if (record.type === "event") counts.event += 1;
    else if (record.type === "doc") {
      counts.doc += 1;
      if (record.kind === "resume") counts.resume += 1;
      else counts.otherDoc += 1;
    }
  }
  return counts;
}

/** Classify local browser records (and optional change log) into empty, untouched sample seed, or real user data. */
export function classifyLocalRecords(
  records: StoredRecord[] | null | undefined,
  changes: ChangeRow[] | null | undefined = [],
): LocalDbClassification {
  const list = Array.isArray(records) ? records : [];
  const visible = list.filter((record) => record && !isInternalSystemDoc(record));
  if (visible.length === 0) {
    return { kind: "empty", counts: countRecords([]), userRecords: [] };
  }
  const changesByRecordKey = indexChangesByRecord(Array.isArray(changes) ? changes : []);
  const userRecords = visible.filter((record) => !isUntouchedSampleRecord(record, changesByRecordKey));
  if (userRecords.length === 0) {
    return { kind: "untouched_demo_seed", counts: countRecords([]), userRecords: [] };
  }
  return { kind: "has_user_data", counts: countRecords(userRecords), userRecords };
}

/**
 * Inspect IndexedDB ("offeru-local") directly without creating a new database when absent.
 * Returns null if IndexedDB is unavailable, blocked, or the database/state does not exist.
 */
export async function readLocalIndexedDbState(database = "offeru-local"): Promise<LocalIndexedDbState | null> {
  if (typeof globalThis.indexedDB === "undefined") return null;
  try {
    if (typeof globalThis.indexedDB.databases === "function") {
      const existing = await globalThis.indexedDB.databases().catch(() => null);
      if (Array.isArray(existing) && !existing.some((entry) => entry?.name === database)) {
        return null;
      }
    }
    return await new Promise<LocalIndexedDbState | null>((resolve) => {
      let abortedForAbsence = false;
      const request = globalThis.indexedDB.open(database);
      request.onupgradeneeded = () => {
        abortedForAbsence = true;
        try { request.transaction?.abort(); } catch { /* ignore */ }
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
      request.onsuccess = () => {
        const db = request.result;
        if (abortedForAbsence || !db.objectStoreNames.contains("records")) {
          try { db.close(); } catch { /* ignore */ }
          resolve(null);
          return;
        }
        try {
          const tx = db.transaction("records", "readonly");
          const getReq = tx.objectStore("records").get(STATE_KEY);
          getReq.onsuccess = () => {
            const state = getReq.result as { version?: unknown; records?: unknown; changes?: unknown } | undefined;
            try { db.close(); } catch { /* ignore */ }
            if (state && state.version === 1 && Array.isArray(state.records)) {
              resolve({
                records: state.records as StoredRecord[],
                changes: Array.isArray(state.changes) ? (state.changes as ChangeRow[]) : [],
              });
              return;
            }
            resolve(null);
          };
          getReq.onerror = () => {
            try { db.close(); } catch { /* ignore */ }
            resolve(null);
          };
        } catch {
          try { db.close(); } catch { /* ignore */ }
          resolve(null);
        }
      };
    });
  } catch {
    return null;
  }
}

export async function readLocalIndexedDbRecords(database = "offeru-local"): Promise<StoredRecord[] | null> {
  const state = await readLocalIndexedDbState(database);
  return state ? state.records : null;
}

function normText(value: unknown): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function jobPairKey(record: Json): string {
  const company = companyKey(record.company);
  const title = titleKey(record.title);
  return company && title ? `${company}\u0000${title}` : "";
}

function docBodyKey(record: Json): string {
  if (typeof record.body === "string" && record.body.trim()) return normText(record.body);
  const structured = record.resume ?? record.goal_spec ?? record.panel_spec ?? record.skill_spec;
  return structured !== undefined ? normText(JSON.stringify(structured)) : "";
}

function childFingerprint(type: "memory" | "event" | "doc", record: Json, jobId: number | null): string {
  const target = jobId === null ? "" : String(jobId);
  if (type === "memory") return `memory|${normText(record.kind)}|${normText(record.title)}|${normText(record.body)}|${target}`;
  if (type === "event") return `event|${normText(record.kind)}|${normText(record.title)}|${normText(record.at)}|${target}`;
  return `doc|${normText(record.kind)}|${normText(record.title)}|${docBodyKey(record)}|${target}`;
}

const STRIP_KEYS = new Set([
  "id",
  "type",
  "job_id",
  "created_at",
  "updated_at",
  "label",
  "applied_resume_id",
  "source_resume_id",
  "previous_job_id",
  "also_seen_on",
  "sample_pack",
]);

function stripMetaFields(record: StoredRecord): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(record)) {
    if (STRIP_KEYS.has(key) || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

function itemsOf(payload: Record<string, unknown>): StoredRecord[] {
  return Array.isArray(payload.items) ? (payload.items as StoredRecord[]) : [];
}

/**
 * Incrementally merge browser user records into the paired companion via per-record
 * `list` + `save` (NEVER `import_data` / `replaceAll`). Existing companion records are
 * never overwritten; duplicate jobs map old browser IDs to existing companion IDs.
 */
export async function mergeUserRecordsToCompanion(
  records: StoredRecord[],
  callTool: CompanionToolCaller,
): Promise<PairMergeResult> {
  const imported: Record<RecordType, number> = { profile: 0, job: 0, memory: 0, event: 0, doc: 0 };
  const skipped: Record<RecordType, number> = { profile: 0, job: 0, memory: 0, event: 0, doc: 0 };
  const jobIdMap = new Map<number, number>();

  const candidates = records.filter((record) => !isInternalSystemDoc(record) && !isUntouchedSampleRecord(record));
  const profiles = candidates.filter((record) => record.type === "profile");
  const jobs = candidates.filter((record) => record.type === "job");

  // 1. Profile: preserve existing companion profile without overwriting.
  if (profiles.length > 0) {
    const existingProfiles = itemsOf(await callTool("list", { type: "profile", limit: 10, full: true }));
    if (existingProfiles.length > 0) {
      skipped.profile += profiles.length;
    } else {
      await callTool("save", { type: "profile", data: stripMetaFields(profiles[0]) });
      imported.profile += 1;
      if (profiles.length > 1) skipped.profile += profiles.length - 1;
    }
  }

  // 2. Jobs: dedupe by normalized URL or normalized (company, title) and build oldId -> targetId map.
  if (jobs.length > 0) {
    const existingJobs = itemsOf(await callTool("list", { type: "job", limit: 500, full: true }));
    const byUrl = new Map<string, number>();
    const byPair = new Map<string, number>();
    const indexJob = (job: Json, id: number) => {
      const urlKey = jobUrlKey(job.url);
      if (urlKey && !byUrl.has(urlKey)) byUrl.set(urlKey, id);
      const pairKey = jobPairKey(job);
      if (pairKey && !byPair.has(pairKey)) byPair.set(pairKey, id);
    };
    for (const existing of existingJobs) indexJob(existing, existing.id);

    for (const job of jobs) {
      const urlKey = jobUrlKey(job.url);
      const pairKey = jobPairKey(job);
      const matchedId = (urlKey ? byUrl.get(urlKey) : undefined) ?? (pairKey ? byPair.get(pairKey) : undefined);
      if (matchedId !== undefined) {
        jobIdMap.set(job.id, matchedId);
        skipped.job += 1;
        continue;
      }
      const saved = await callTool("save", { type: "job", data: stripMetaFields(job) });
      const created = saved.record as StoredRecord | undefined;
      if (created && typeof created.id === "number") {
        jobIdMap.set(job.id, created.id);
        indexJob(created, created.id);
      }
      imported.job += 1;
    }
  }

  // 3. Linked records (memory / event / doc): remap job_id FK and dedupe by content fingerprint.
  for (const type of ["memory", "event", "doc"] as const) {
    const rows = candidates.filter((record) => record.type === type);
    if (rows.length === 0) continue;
    const existingRows = itemsOf(await callTool("list", { type, limit: 500, full: true }));
    const seen = new Set<string>(
      existingRows.map((row) => childFingerprint(type, row, typeof row.job_id === "number" ? row.job_id : null)),
    );
    for (const row of rows) {
      const targetJobId = typeof row.job_id === "number" ? (jobIdMap.get(row.job_id) ?? null) : null;
      const fingerprint = childFingerprint(type, row, targetJobId);
      if (seen.has(fingerprint)) {
        skipped[type] += 1;
        continue;
      }
      const data = stripMetaFields(row);
      if (targetJobId !== null) data.job_id = targetJobId;
      await callTool("save", { type, data });
      seen.add(fingerprint);
      imported[type] += 1;
    }
  }

  return { imported, skipped, jobIdMap };
}

/** Call companion list or save tool endpoints directly using the active pairing headers. */
export function createCompanionToolCaller(base: string, headers: Record<string, string>): CompanionToolCaller {
  return async (tool, args) => {
    const response = await fetch(`${base}/api/tools/${tool}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(args),
      redirect: "error",
    });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(String(payload.detail || `本机伴侣写入失败（HTTP ${response.status}）`));
    }
    return payload;
  };
}

/** Format user record counts for the `#/pair` merge interstitial. */
export function formatLocalCountsSummary(counts: LocalRecordCounts): string {
  const parts = [`${counts.job} 个岗位`, `${counts.memory} 条经历`, `${counts.resume} 份简历`];
  if (counts.otherDoc > 0) parts.push(`${counts.otherDoc} 份其他文档`);
  if (counts.event > 0) parts.push(`${counts.event} 条事项`);
  if (counts.profile > 0) parts.push(`${counts.profile} 份档案`);
  return parts.join(" · ");
}
