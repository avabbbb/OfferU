// records ⇄ vault files (docs/vault.md). Pure: export takes records and returns
// {path, content}; import takes {path, content} and writes through saveRecord, so every
// change is logged and undoable. The file system lives in the callers (CLI, companion, browser zip).

import { DOC_KIND, EVENT_KIND, isRecordType, withoutMeta } from "../labels";
import { saveRecordInTx } from "../operations";
import { normalizeResumeDoc } from "../resume/doc";
import { CoreError, isCoreError, type CoreContext, type CoreStore, type DocKind, type Json, type MemoryKind, type RecordType, type StoredRecord } from "../types";
import {
  DOC_KIND_FILE, JOB_NOTE, joinName, MEMORY_KIND_FILE, PathAllocator, PROFILE_FILE, ROOT_GUIDES, safeName, UID_PREFIX, VAULT_DIRS, VAULT_META,
} from "./layout";
import { joinFrontmatter, splitFrontmatter, YamlError } from "./yaml";
import { vaultGuide } from "./guide";
import { sha256HexSync } from "./sha256";

export type VaultFile = { path: string; content: string };

export const VAULT_FORMAT = "offeru-vault";
export const VAULT_VERSION = 1;

const TYPES: RecordType[] = ["profile", "memory", "job", "event", "doc"];
/** Frontmatter keys the vault owns; never record fields. */
const LINK_KEYS = new Set(["uid", "type", "job", "job_uid", "resume_uid", "applied_resume_uid", "attachments", "created_at", "updated_at", "base_hash"]);
const KEY_ORDER: Record<RecordType, string[]> = {
  profile: ["name", "school", "major", "degree", "grad_year", "phone", "email", "city", "target", "stage"],
  memory: ["kind", "title", "start", "end", "mode", "tags", "source", "confirmed", "quote", "said_at"],
  job: ["company", "title", "status", "url", "city", "source", "tags", "auto_tags", "tags_muted", "applied_at", "score", "images"],
  event: ["title", "kind", "at", "done", "url", "mail_stage"],
  doc: ["kind", "title", "template"],
};
/** The record field that is the Markdown body (job splits jd / notes under fixed headings). */
const BODY_FIELD: Record<Exclude<RecordType, "job">, string> = { profile: "about", memory: "body", event: "notes", doc: "body" };
const JD_HEADING = "## JD";
const NOTES_HEADING = "## 备注";

// ---------- uid ----------

function fnv(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (const unit of new TextEncoder().encode(text)) {
    hash ^= unit;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const UID_PATTERN = /^[a-z]+_[0-9A-Za-z]{6,40}$/;

/**
 * A record's vault id: data.uid when it has one (set by an import), else derived from
 * (type, id, created_at) so the same record exports under the same uid every time without
 * writing anything to the store.
 */
export function recordUid(record: Pick<StoredRecord, "type" | "id" | "created_at"> & Json): string {
  if (typeof record.uid === "string" && UID_PATTERN.test(record.uid)) return record.uid;
  const key = `${record.type}|${record.id}|${record.created_at}`;
  return `${UID_PREFIX[record.type]}_${fnv(key, 0x811c9dc5)}${fnv(key, 0x050c5d1f)}`;
}

export function newUid(type: RecordType): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `${UID_PREFIX[type]}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ---------- export ----------

export async function vaultRecords(store: CoreStore): Promise<StoredRecord[]> {
  const out: StoredRecord[] = [];
  for (const type of TYPES) out.push(...(await store.all(type)));
  return out.sort((a, b) => a.id - b.id);
}

export type VaultExportOptions = {
  /** ISO time stamped in .offeru/vault.json. */
  now: string;
  /** Keep the id of a vault being re-exported. */
  vaultId?: string;
  /** uid → path already on disk: re-export writes there instead of renaming (people rename files). */
  existing?: Record<string, string>;
  /** Uploaded file name → its path in the export (附件/…): a record that names one gets an `attachments` link. */
  attachments?: Record<string, string>;
};

export type VaultExport = { files: VaultFile[]; counts: Record<RecordType, number> };

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function frontmatterOf(record: StoredRecord, uid: string, links: Json): Json {
  const data = withoutMeta(record) ?? {};
  delete data.uid;
  const body = record.type === "job" ? ["jd", "notes"] : [BODY_FIELD[record.type]];
  const fm: Json = { uid, type: record.type };
  const rest = Object.keys(data).filter((key) => !body.includes(key) && !KEY_ORDER[record.type].includes(key) && !LINK_KEYS.has(key)).sort();
  for (const key of [...KEY_ORDER[record.type], ...rest]) {
    if (body.includes(key) || data[key] === null || data[key] === undefined) continue;
    fm[key] = data[key];
  }
  Object.assign(fm, links);
  fm.created_at = record.created_at;
  fm.updated_at = record.updated_at;
  return fm;
}

function bodyOf(record: StoredRecord): string {
  if (record.type !== "job") return str(record[BODY_FIELD[record.type]]);
  const parts: string[] = [];
  if (str(record.jd).trim()) parts.push(`${JD_HEADING}\n\n${str(record.jd).trim()}`);
  if (str(record.notes).trim()) parts.push(`${NOTES_HEADING}\n\n${str(record.notes).trim()}`);
  return parts.join("\n\n");
}

/** Paths of the uploads a record names anywhere in its fields (profile.photo, doc.style.logo…). */
function filesNamedBy(value: unknown, attachments: Record<string, string>, found = new Set<string>()): string[] {
  if (typeof value === "string" && Object.prototype.hasOwnProperty.call(attachments, value)) found.add(attachments[value]);
  else if (Array.isArray(value)) for (const item of value) filesNamedBy(item, attachments, found);
  else if (value && typeof value === "object") for (const item of Object.values(value)) filesNamedBy(item, attachments, found);
  return [...found].sort();
}

const linkOf = (path: string) => `[[${path.replace(/\.md$/, "")}]]`;
const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

function stableJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Deterministic SHA-256 over a record's canonical vault content, excluding updated_at / id / uid.
 * Bodies are normalized exactly like exportVault/parseVaultFile round-trips them (trimmed, empty omitted),
 * and cross-record references are normalized to vault uids so the hash survives a fresh-store round-trip.
 */
export function vaultBaseHash(record: StoredRecord, uidOf?: (id: number) => string | null): string {
  const { id: _id, updated_at: _updatedAt, uid: _uid, type, created_at, job_id, resume_id, applied_resume_id, ...raw } = record;
  const data: Json = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    data[key] = value;
  }
  if (type === "job") {
    for (const field of ["jd", "notes"]) {
      const value = typeof data[field] === "string" ? String(data[field]).trim() : "";
      if (value) data[field] = value;
      else delete data[field];
    }
  } else {
    const bodyField = BODY_FIELD[type];
    const value = typeof data[bodyField] === "string" ? String(data[bodyField]).trim() : "";
    if (value) data[bodyField] = value;
    else delete data[bodyField];
  }
  const normalized = {
    type,
    created_at: created_at ?? null,
    data,
    job_uid: typeof job_id === "number" ? (uidOf ? uidOf(job_id) ?? null : null) : null,
    resume_uid: typeof resume_id === "number" ? (uidOf ? uidOf(resume_id) ?? null : null) : null,
    applied_resume_uid: typeof applied_resume_id === "number" ? (uidOf ? uidOf(applied_resume_id) ?? null : null) : null,
  };
  return sha256HexSync(stableJson(normalized));
}

/** records → vault files (Markdown + YAML frontmatter, plus OFFERU.md / AGENTS.md / .offeru/vault.json). */
export function exportVault(records: StoredRecord[], options: VaultExportOptions): VaultExport {
  const existing = options.existing ?? {};
  const paths = new PathAllocator();
  for (const path of [...ROOT_GUIDES, VAULT_META, ...Object.values(existing)]) paths.reserve(path);
  const uidOf = new Map<number, string>();
  for (const record of records) uidOf.set(record.id, recordUid(record));
  const pathOf = new Map<string, string>();
  const kept = (record: StoredRecord) => existing[uidOf.get(record.id)!];
  const take = (record: StoredRecord, dir: string, name: string) => {
    const path = kept(record) ?? paths.take(dir, name);
    pathOf.set(uidOf.get(record.id)!, path);
    return path;
  };

  const byType = (type: RecordType) => records.filter((record) => record.type === type);
  const jobs = new Map(byType("job").map((job) => [job.id, job]));
  const folderOf = new Map<number, string>();

  for (const profile of byType("profile").slice(0, 1)) take(profile, "", PROFILE_FILE.replace(/\.md$/, ""));
  for (const memory of byType("memory")) {
    const kind = MEMORY_KIND_FILE[memory.kind as MemoryKind] ?? "其他";
    take(memory, VAULT_DIRS.memory, joinName([kind, memory.title || str(memory.body).slice(0, 30)], kind));
  }
  for (const job of jobs.values()) {
    const path = kept(job) ?? `${paths.take(VAULT_DIRS.job, joinName([job.company, job.title], `岗位 ${job.id}`), "")}/${JOB_NOTE}`;
    paths.reserve(path);
    pathOf.set(uidOf.get(job.id)!, path);
    folderOf.set(job.id, dirOf(path));
  }
  for (const event of byType("event")) {
    const job = event.job_id !== null ? jobs.get(event.job_id) : undefined;
    const day = /^\d{4}-\d{2}-\d{2}/.exec(str(event.at))?.[0] ?? "未定日期";
    take(event, VAULT_DIRS.event, safeName([day, job?.company, event.title || EVENT_KIND[event.kind as keyof typeof EVENT_KIND]].filter(Boolean).join(" ")));
  }
  for (const doc of byType("doc")) {
    const kind = doc.kind as DocKind;
    const folder = doc.job_id !== null ? folderOf.get(doc.job_id) : undefined;
    if (folder) {
      const base = DOC_KIND_FILE[kind] ?? "笔记";
      const withTitle = kind === "review" || kind === "note" || !DOC_KIND_FILE[kind];
      const day = kind === "review" ? /^\d{4}-\d{2}-\d{2}/.exec(str(doc.created_at))?.[0] : undefined;
      take(doc, folder, withTitle ? joinName([base, day, doc.title !== DOC_KIND[kind] ? doc.title : ""], base) : base);
    } else {
      const dir = kind === "resume" ? VAULT_DIRS.resume : VAULT_DIRS.note;
      take(doc, dir, safeName(doc.title || DOC_KIND[kind] || "笔记"));
    }
  }

  const files: VaultFile[] = [];
  const counts = { profile: 0, memory: 0, job: 0, event: 0, doc: 0 } as Record<RecordType, number>;
  for (const record of records) {
    const uid = uidOf.get(record.id)!;
    const path = pathOf.get(uid);
    if (!path) continue; // a second profile row: the vault has one 档案.md
    const links: Json = {};
    if ((record.type === "event" || record.type === "doc" || record.type === "memory") && record.job_id !== null && jobs.has(record.job_id)) {
      const jobUid = uidOf.get(record.job_id)!;
      links.job = linkOf(pathOf.get(jobUid)!);
      links.job_uid = jobUid;
    }
    if (record.type === "doc" && typeof record.resume_id === "number" && uidOf.has(record.resume_id)) {
      links.resume_uid = uidOf.get(record.resume_id)!;
    }
    // 岗位投递用的简历：库里 id 换一个库就变，存成简历的 uid。
    if (record.type === "job" && typeof record.applied_resume_id === "number" && uidOf.has(record.applied_resume_id)) {
      links.applied_resume_uid = uidOf.get(record.applied_resume_id)!;
    }
    const named = options.attachments ? filesNamedBy(withoutMeta(record), options.attachments) : [];
    if (named.length) links.attachments = named.map((path) => `[[${path}]]`);
    const fm = frontmatterOf(record, uid, links);
    if (links.resume_uid) delete fm.resume_id;
    if (links.applied_resume_uid) delete fm.applied_resume_id;
    fm.base_hash = vaultBaseHash(record, (id) => uidOf.get(id) ?? null);
    files.push({ path, content: joinFrontmatter(fm, bodyOf(record)) });
    counts[record.type] += 1;
  }

  const guide = vaultGuide();
  files.push({ path: "OFFERU.md", content: guide });
  files.push({ path: "AGENTS.md", content: guide });
  files.push({
    path: VAULT_META,
    content: `${JSON.stringify({ format: VAULT_FORMAT, version: VAULT_VERSION, vault_id: options.vaultId ?? newUid("profile").replace(/^profile_/, "vault_"), exported_at: options.now }, null, 2)}\n`,
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, counts };
}

export async function exportVaultFromStore(store: CoreStore, options: VaultExportOptions): Promise<VaultExport> {
  return exportVault(await vaultRecords(store), options);
}

// ---------- parse ----------

export type ParsedVaultFile = {
  path: string;
  type: RecordType;
  uid: string | null;
  /** Record fields (frontmatter minus vault keys, plus the body fields). */
  data: Json;
  jobUid: string | null;
  /** `job: [[...]]` target path (with .md) when the file links its job by wikilink only. */
  jobLink: string | null;
  resumeUid: string | null;
  /** job: the resume the user applied with (applied_resume_id), by uid. */
  appliedResumeUid: string | null;
  createdAt: string | null;
  /** Deterministic optimistic-concurrency hash emitted by exportVault; null for handmade files. */
  baseHash: string | null;
  frontmatter: Json | null;
  /** Fields taken from the path / file name, written into the frontmatter on uid write-back. */
  inferred: Json;
  body: string;
};

/** Files the importer reads: Markdown, outside dot folders, not the root guides. */
export function isRecordPath(path: string): boolean {
  if (!path.endsWith(".md")) return false;
  if (path.split("/").some((segment) => segment.startsWith("."))) return false;
  if (ROOT_GUIDES.includes(path) || path === "CLAUDE.md") return false;
  return !path.startsWith("附件/");
}

function inferType(path: string): RecordType {
  if (path === PROFILE_FILE) return "profile";
  const [top] = path.split("/");
  if (top === VAULT_DIRS.memory) return "memory";
  if (top === VAULT_DIRS.event) return "event";
  if (top === VAULT_DIRS.job && path.endsWith(`/${JOB_NOTE}`) && path.split("/").length === 3) return "job";
  return "doc";
}

function inferDocKind(path: string): DocKind {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (path.startsWith(`${VAULT_DIRS.resume}/`)) return "resume";
  for (const [kind, prefix] of Object.entries(DOC_KIND_FILE)) if (name.startsWith(prefix)) return kind as DocKind;
  return "note";
}

function splitJobBody(body: string): Json {
  const lines = body.split("\n");
  const jdAt = lines.findIndex((line) => line.trim() === JD_HEADING);
  const notesAt = lines.findIndex((line, i) => line.trim() === NOTES_HEADING && (jdAt < 0 || i > jdAt));
  if (jdAt < 0 && notesAt < 0) return body.trim() ? { notes: body.trim() } : {};
  const firstHeading = Math.min(...[jdAt, notesAt].filter((i) => i >= 0));
  const preamble = lines.slice(0, firstHeading).join("\n").trim();
  const jd = jdAt >= 0 ? lines.slice(jdAt + 1, notesAt > jdAt ? notesAt : undefined).join("\n").trim() : "";
  const notes = [preamble, notesAt >= 0 ? lines.slice(notesAt + 1).join("\n").trim() : ""].filter(Boolean).join("\n\n");
  return { ...(jd ? { jd } : {}), ...(notes ? { notes } : {}) };
}

function wikiTarget(value: unknown): string | null {
  const match = typeof value === "string" ? /^\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(value.trim()) : null;
  return match ? `${match[1].trim().replace(/\.md$/, "")}.md` : null;
}

const asString = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** One vault file → record fields. Throws YamlError / CoreError("invalid") with a readable reason. */
export function parseVaultFile(path: string, content: string): ParsedVaultFile {
  const { data: fm, body } = splitFrontmatter(content);
  const declared = fm?.type;
  if (declared !== undefined && declared !== null && !isRecordType(declared)) {
    throw new CoreError(`type 只能是 profile / memory / job / event / doc，不是 ${String(declared)}`);
  }
  const type = (declared as RecordType | undefined | null) ?? inferType(path);
  const uid = fm?.uid === undefined || fm.uid === null ? null : asString(fm.uid);
  if (fm && fm.uid !== undefined && fm.uid !== null && (!uid || !UID_PATTERN.test(uid))) throw new CoreError(`uid 格式不对：${String(fm.uid)}`);
  const data: Json = {};
  for (const [key, value] of Object.entries(fm ?? {})) {
    if (LINK_KEYS.has(key) || value === null || value === undefined) continue;
    data[key] = value;
  }
  if (type === "job") Object.assign(data, splitJobBody(body));
  else if (body.trim()) data[BODY_FIELD[type]] = body;
  // A hand-made file (no frontmatter) gets its kind / title from where it sits and its name.
  const inferred: Json = {};
  if (type === "doc" && data.kind === undefined) inferred.kind = inferDocKind(path);
  if (!fm && type !== "profile" && type !== "job" && data.title === undefined) inferred.title = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
  Object.assign(data, inferred);
  const createdAt = asString(fm?.created_at);
  return {
    path,
    type,
    uid,
    data,
    jobUid: asString(fm?.job_uid),
    jobLink: wikiTarget(fm?.job),
    resumeUid: asString(fm?.resume_uid),
    appliedResumeUid: asString(fm?.applied_resume_uid),
    createdAt: createdAt && !Number.isNaN(Date.parse(createdAt)) ? createdAt : null,
    baseHash: asString(fm?.base_hash),
    frontmatter: fm,
    inferred,
    body,
  };
}

// ---------- import ----------

export type VaultImportItem = { path: string; uid: string; type: RecordType; id: number };
export type VaultImportReport = {
  dry_run: boolean;
  created: VaultImportItem[];
  updated: VaultImportItem[];
  unchanged: number;
  /** Several files claim the same uid: none of them is imported. */
  conflicts: Array<{ uid: string; paths: string[] }>;
  /** Files skipped because their base_hash no longer matches the stored record (unless force). */
  stale: Array<{ path: string; uid: string; record_id: number; base_hash: string; current_hash: string }>;
  /** Files skipped: bad YAML, bad type, a field the rules reject. Nothing else is affected. */
  errors: Array<{ path: string; error: string; code: string }>;
  warnings: Array<{ path: string; warning: string }>;
  /** Files that had no uid: the caller writes these back so the next import updates instead of duplicating. */
  writes: VaultFile[];
  /** Undoable change rows produced by this import. */
  change_ids: number[];
};

function same(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.trimEnd() === b.trimEnd();
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => (value as Json)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical((value as Json)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

class DryRunDone extends Error {}

/**
 * Upsert vault files into the store by uid through saveRecord (validated, logged, undoable).
 * Records with no file are left alone. dryRun runs the same writes in a transaction and rolls it back.
 */
export async function importVault(
  store: CoreStore,
  files: VaultFile[],
  ctx: CoreContext,
  options: { dryRun?: boolean; force?: boolean } = {},
): Promise<VaultImportReport> {
  const report: VaultImportReport = { dry_run: Boolean(options.dryRun), created: [], updated: [], unchanged: 0, conflicts: [], stale: [], errors: [], warnings: [], writes: [], change_ids: [] };
  const parsed: ParsedVaultFile[] = [];
  for (const file of files) {
    if (!isRecordPath(file.path)) continue;
    try {
      parsed.push(parseVaultFile(file.path, file.content));
    } catch (cause) {
      report.errors.push({ path: file.path, error: cause instanceof Error ? cause.message : String(cause), code: cause instanceof YamlError ? "invalid_yaml" : isCoreError(cause) ? cause.code : "invalid" });
    }
  }

  // Files without a uid get one now; the caller writes it back.
  for (const file of parsed) {
    if (file.uid) continue;
    file.uid = newUid(file.type);
    const fm = { uid: file.uid, type: file.type, ...file.inferred, ...(file.frontmatter ?? {}) };
    report.writes.push({ path: file.path, content: joinFrontmatter(fm, file.body) });
  }

  const byUid = new Map<string, ParsedVaultFile[]>();
  for (const file of parsed) byUid.set(file.uid!, [...(byUid.get(file.uid!) ?? []), file]);
  const unique: ParsedVaultFile[] = [];
  for (const [uid, group] of byUid) {
    if (group.length > 1) report.conflicts.push({ uid, paths: group.map((file) => file.path).sort() });
    else unique.push(group[0]);
  }
  const profiles = unique.filter((file) => file.type === "profile");
  for (const extra of profiles.slice(1)) report.errors.push({ path: extra.path, error: "库里只能有一份档案（profile）", code: "conflict" });
  const fileOfPath = new Map(parsed.map((file) => [file.path.normalize("NFC"), file]));

  const run = async () => {
    const existing = await vaultRecords(store);
    const idOfUid = new Map<string, number>();
    const recordOfUid = new Map<string, StoredRecord>();
    const uidById = new Map<number, string>();
    for (const record of existing) {
      const uid = recordUid(record);
      idOfUid.set(uid, record.id);
      recordOfUid.set(uid, record);
      uidById.set(record.id, uid);
    }
    // jobs must be imported before memories/events/docs so job_uid links resolve on fresh stores.
    const order: RecordType[] = ["profile", "job", "memory", "event", "doc"];
    const queue = unique
      .filter((file) => file.type !== "profile" || file === profiles[0])
      .sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || Number(Boolean(a.resumeUid)) - Number(Boolean(b.resumeUid)) || (a.path < b.path ? -1 : 1));

    const deferredAppliedResume: ParsedVaultFile[] = [];
    const jobUidOf = (file: ParsedVaultFile): string | null => {
      if (file.jobUid) return file.jobUid;
      const linked = file.jobLink ? fileOfPath.get(file.jobLink.normalize("NFC")) : undefined;
      if (linked?.type === "job") return linked.uid;
      const parts = file.path.split("/");
      if (file.type === "doc" && parts[0] === VAULT_DIRS.job && parts.length === 3) {
        const note = fileOfPath.get(`${parts[0]}/${parts[1]}/${JOB_NOTE}`.normalize("NFC"));
        if (note?.type === "job") return note.uid;
      }
      return null;
    };

    for (const file of queue) {
      const uid = file.uid!;
      try {
        let current = file.type === "profile" ? await store.first("profile") : recordOfUid.get(uid) ?? null;
        if (current && current.type !== file.type) throw new CoreError(`uid ${uid} 已经是一条 ${current.type}，不能当 ${file.type} 导入`, "conflict");
        if (current) current = await store.get(current.type, current.id);
        const desired: Json = { ...file.data };
        let jobId: number | null | undefined;
        if (file.type === "event" || file.type === "doc" || file.type === "memory") {
          const jobUid = jobUidOf(file);
          jobId = jobUid ? idOfUid.get(jobUid) ?? null : null;
          if (jobUid && jobId === null) report.warnings.push({ path: file.path, warning: `找不到 job_uid ${jobUid} 对应的岗位，先不挂岗位` });
        }
        if (file.resumeUid) {
          const resumeId = idOfUid.get(file.resumeUid);
          if (resumeId === undefined) report.warnings.push({ path: file.path, warning: `找不到 resume_uid ${file.resumeUid} 对应的简历` });
          else desired.resume_id = resumeId;
        }
        // 岗位先于简历导入：简历还没建的，等全部导完再补上。
        if (file.appliedResumeUid) {
          const resumeId = idOfUid.get(file.appliedResumeUid);
          if (resumeId === undefined) deferredAppliedResume.push(file);
          else desired.applied_resume_id = resumeId;
        }

        if (!current) {
          const data: Json = { ...desired };
          data.uid = uid;
          if (jobId !== undefined && jobId !== null) data.job_id = jobId;
          if (file.type === "doc" && data.kind === "resume" && data.resume !== undefined) {
            // body is derived from resume; when the body was edited, the body wins.
            const derived = normalizeResumeDoc({ resume: data.resume }, "resume").body;
            if (typeof data.body === "string" && !same(derived, data.body)) delete data.resume;
            else delete data.body;
          }
          const saved = await saveRecordInTx(store, { type: file.type, data }, ctx, { createdAt: file.createdAt ?? undefined, allowCrossJobResume: true });
          idOfUid.set(uid, saved.record.id);
          recordOfUid.set(uid, saved.record);
          uidById.set(saved.record.id, uid);
          if (saved.change_id != null) report.change_ids.push(saved.change_id);
          report.created.push({ path: file.path, uid, type: file.type, id: saved.record.id });
          continue;
        }

        const have = withoutMeta(current) ?? {};
        delete have.uid;
        const patch: Json = {};
        for (const [key, value] of Object.entries(desired)) if (!same(have[key], value)) patch[key] = value;
        const bodyField = file.type === "job" ? null : BODY_FIELD[file.type];
        for (const key of Object.keys(have)) {
          if (key in desired || key === "resume") continue;
          // An emptied Markdown body means "" rather than deleting the field to undefined.
          if (bodyField && key === bodyField && (have[key] === "" || have[key] === undefined)) continue;
          patch[key] = null;
        }
        if (bodyField && patch[bodyField] === null) patch[bodyField] = "";
        if (file.type === "doc" && (current.kind === "resume" || desired.kind === "resume")) {
          if ("resume" in patch) delete patch.body;
          else if ("body" in patch) delete patch.resume;
        }
        if (jobId !== undefined && jobId !== current.job_id) patch.job_id = jobId;
        if (!Object.keys(patch).length) {
          report.unchanged += 1;
          continue;
        }
        if (file.baseHash && !options.force) {
          const currentHash = vaultBaseHash(current, (refId) => uidById.get(refId) ?? null);
          if (currentHash !== file.baseHash) {
            report.stale.push({ path: file.path, uid, record_id: current.id, base_hash: file.baseHash, current_hash: currentHash });
            continue;
          }
        }
        const saved = await saveRecordInTx(store, { type: file.type, id: current.id, data: patch }, ctx, { allowCrossJobResume: true });
        recordOfUid.set(uid, saved.record);
        uidById.set(current.id, uid);
        if (saved.change_id != null) report.change_ids.push(saved.change_id);
        report.updated.push({ path: file.path, uid, type: file.type, id: current.id });
      } catch (cause) {
        report.errors.push({ path: file.path, error: cause instanceof Error ? cause.message : String(cause), code: isCoreError(cause) ? cause.code : "invalid" });
      }
    }
    for (const file of deferredAppliedResume) {
      const jobId = idOfUid.get(file.uid!);
      const resumeId = idOfUid.get(file.appliedResumeUid!);
      if (jobId === undefined) continue;
      if (resumeId === undefined) {
        report.warnings.push({ path: file.path, warning: `找不到 applied_resume_uid ${file.appliedResumeUid} 对应的简历` });
        continue;
      }
      try {
        const saved = await saveRecordInTx(store, { type: "job", id: jobId, data: { applied_resume_id: resumeId } }, ctx, { allowCrossJobResume: true });
        if (saved.change_id != null) report.change_ids.push(saved.change_id);
      } catch (cause) {
        report.errors.push({ path: file.path, error: cause instanceof Error ? cause.message : String(cause), code: isCoreError(cause) ? cause.code : "invalid" });
      }
    }
    if (options.dryRun) throw new DryRunDone();
  };

  try {
    await store.transaction(run);
  } catch (cause) {
    if (!(cause instanceof DryRunDone)) throw cause;
  }
  return report;
}

