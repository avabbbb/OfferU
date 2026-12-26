// P4 Career Vault — Unified Obsidian-compatible Lossless Markdown Projection & Writeback:
// One vault protocol (vault/map.ts: uid + wikilinks + SHA-256 base_hash) for Career Vault
// queries, /api/data/vault/* and export-all/import-all. Legacy `offeru-vault-md` exports
// remain readable through a backward-compatible fallback reader.
// Pure TypeScript: ZERO node:* imports so it works identically in browser local-web & Node companion.

import { epochCached } from "./concurrency";
import { recordRow } from "./data";
import { RECORD_TYPES, USER_ACTOR } from "./labels";
import { CoreError, type CoreContext, type CoreStore, type Json, type RecordRow, type RecordType, type StoredRecord } from "./types";
import {
  VAULT_FORMAT,
  VAULT_META,
  VAULT_VERSION,
  exportVault,
  importVault,
  isRecordPath,
  parseVaultFile,
  recordUid,
  vaultRecords,
  type VaultFile,
  type VaultImportReport,
} from "./vault";

export const CAREER_VAULT_FORMAT = VAULT_FORMAT;
export const CAREER_VAULT_VERSION = VAULT_VERSION;

export interface CareerVaultFile {
  path: string;
  content: string;
}

export interface VaultExportBundle {
  format: typeof CAREER_VAULT_FORMAT;
  version: typeof CAREER_VAULT_VERSION;
  exported_at: string;
  record_count: number;
  files: CareerVaultFile[];
}

export interface VaultImportSummary {
  imported_records: number;
  updated_records: number;
  created_records: number;
  unchanged_records: number;
  change_ids: number[];
  conflicts: Array<{ path: string; record_id: number; reason: string }>;
}

// ---------------------------------------------------------------------------
// Legacy `offeru-vault-md` reader/writer (kept for backward-compatible imports)
// ---------------------------------------------------------------------------

const PRIMARY_BODY_FIELD: Record<RecordType, string> = {
  profile: "summary",
  memory: "body",
  job: "jd",
  event: "notes",
  doc: "body",
};

const LEGACY_FORMAT_MARKER = "offeru_vault_version";

function safeSlug(input: unknown, fallback: string): string {
  const cleaned = String(input ?? "")
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return cleaned || fallback;
}

function vaultPathForRow(row: RecordRow, jobSlugById: ReadonlyMap<number, string>): string {
  if (row.type === "profile") return `Profile/profile-${row.id}.md`;
  if (row.type === "memory") {
    const kind = safeSlug(row.data.kind, "note");
    const slug = safeSlug(row.data.title, `memory-${row.id}`);
    return `Memory/${kind}-${row.id}-${slug}.md`;
  }
  if (row.type === "job") {
    const folder = jobSlugById.get(row.id) ?? `${row.id}-job`;
    return `Jobs/${folder}/job.md`;
  }
  if (row.type === "event") {
    const slug = safeSlug(row.data.title, `event-${row.id}`);
    if (row.job_id && jobSlugById.has(row.job_id)) {
      return `Jobs/${jobSlugById.get(row.job_id)}/events/event-${row.id}-${slug}.md`;
    }
    return `Events/event-${row.id}-${slug}.md`;
  }
  const kind = safeSlug(row.data.kind, "doc");
  const slug = safeSlug(row.data.title, `doc-${row.id}`);
  if (row.job_id && jobSlugById.has(row.job_id)) {
    return `Jobs/${jobSlugById.get(row.job_id)}/docs/${kind}-${row.id}-${slug}.md`;
  }
  return `Docs/${kind}-${row.id}-${slug}.md`;
}

function encodeYamlString(value: string): string {
  return JSON.stringify(value);
}

function quickHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/** Serialize one legacy RecordRow into Obsidian-friendly Markdown with lossless frontmatter. */
export function serializeRecordToMarkdown(row: RecordRow): string {
  const bodyField = PRIMARY_BODY_FIELD[row.type];
  const bodyText = typeof row.data[bodyField] === "string" ? String(row.data[bodyField]) : "";
  const extraData: Json = {};
  for (const [k, v] of Object.entries(row.data)) {
    if (k === bodyField) continue;
    extraData[k] = v;
  }
  const baseHash = quickHash(stableJson(row.data));

  const frontmatter: string[] = [
    "---",
    `offeru_vault_version: ${CAREER_VAULT_VERSION}`,
    `id: ${row.id}`,
    `type: ${row.type}`,
    `job_id: ${row.job_id === null ? "null" : row.job_id}`,
    `created_at: ${encodeYamlString(row.created_at)}`,
    `updated_at: ${encodeYamlString(row.updated_at)}`,
    `base_hash: ${encodeYamlString(baseHash)}`,
    `body_field: ${bodyField}`,
  ];
  if (typeof row.data.title === "string") frontmatter.push(`title: ${encodeYamlString(row.data.title)}`);
  if (typeof row.data.company === "string") frontmatter.push(`company: ${encodeYamlString(row.data.company)}`);
  if (typeof row.data.status === "string") frontmatter.push(`status: ${encodeYamlString(row.data.status)}`);
  if (typeof row.data.kind === "string") frontmatter.push(`kind: ${encodeYamlString(row.data.kind)}`);
  if (typeof row.data.confirmed === "boolean") frontmatter.push(`confirmed: ${row.data.confirmed}`);
  frontmatter.push(`data_json: ${JSON.stringify(extraData)}`);
  frontmatter.push("---");

  return `${frontmatter.join("\n")}\n\n${bodyText}\n`;
}

/** Parse a legacy Career Vault Markdown file back into a RecordRow. */
export function parseVaultMarkdownWithMeta(content: string, path = "unknown.md"): { row: RecordRow; base_hash: string | null } {
  const normalized = content.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) throw new CoreError(`Vault 文件 ${path} 缺少合法的 YAML frontmatter`);

  const headerLines = match[1].split("\n");
  const rawBody = match[2].replace(/^\n/, "").replace(/\n$/, "");

  const meta: Record<string, string> = {};
  for (const line of headerLines) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    meta[key] = val;
  }

  const version = Number(meta.offeru_vault_version);
  if (version !== CAREER_VAULT_VERSION) throw new CoreError(`Vault 文件 ${path} 版本不支持：${meta.offeru_vault_version}`);

  const id = Number(meta.id);
  const type = meta.type as RecordType;
  if (!Number.isSafeInteger(id) || id <= 0 || !RECORD_TYPES.includes(type)) {
    throw new CoreError(`Vault 文件 ${path} 缺少合法的 id 或 type`);
  }
  const jobId = meta.job_id === "null" || meta.job_id === undefined ? null : Number(meta.job_id);
  if (jobId !== null && (!Number.isSafeInteger(jobId) || jobId <= 0)) {
    throw new CoreError(`Vault 文件 ${path} 的 job_id 无效`);
  }

  const parseJsonValue = (raw: string | undefined, fallback: unknown) => {
    if (raw === undefined) return fallback;
    try { return JSON.parse(raw); } catch { return raw.replace(/^["']|["']$/g, ""); }
  };

  const createdAt = String(parseJsonValue(meta.created_at, ""));
  const updatedAt = String(parseJsonValue(meta.updated_at, ""));
  const baseHash = meta.base_hash !== undefined ? String(parseJsonValue(meta.base_hash, "")) : null;
  const bodyField = meta.body_field || PRIMARY_BODY_FIELD[type];

  let extraData: Json = {};
  if (meta.data_json) {
    const parsed = parseJsonValue(meta.data_json, null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CoreError(`Vault 文件 ${path} 的 data_json 损坏`);
    }
    extraData = { ...(parsed as Json) };
  }

  if (meta.title !== undefined) extraData.title = String(parseJsonValue(meta.title, extraData.title ?? ""));
  if (meta.company !== undefined) extraData.company = String(parseJsonValue(meta.company, extraData.company ?? ""));
  if (meta.status !== undefined) extraData.status = String(parseJsonValue(meta.status, extraData.status ?? ""));
  if (meta.kind !== undefined) extraData.kind = String(parseJsonValue(meta.kind, extraData.kind ?? ""));
  if (meta.confirmed !== undefined) {
    const parsedBool = parseJsonValue(meta.confirmed, meta.confirmed);
    extraData.confirmed = parsedBool === true || String(parsedBool).toLowerCase() === "true";
  }

  if (rawBody.length > 0 || meta.body_field !== undefined || bodyField in extraData) {
    extraData[bodyField] = rawBody;
  }

  return {
    base_hash: baseHash,
    row: {
      id,
      type,
      job_id: jobId,
      data: extraData,
      created_at: createdAt,
      updated_at: updatedAt,
    },
  };
}

export function parseVaultMarkdown(content: string, path = "unknown.md"): RecordRow {
  return parseVaultMarkdownWithMeta(content, path).row;
}

function looksLikeLegacyCareerVault(content: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content.replace(/\r\n/g, "\n"));
  return Boolean(match && new RegExp(`^${LEGACY_FORMAT_MARKER}\\s*:`, "m").test(match[1]));
}

// ---------------------------------------------------------------------------
// Unified export / import / query
// ---------------------------------------------------------------------------

/** Export the entire CoreStore as an Obsidian-compatible unified Vault bundle (epoch-cached). */
export async function exportCareerVault(store: CoreStore, exportedAt: string): Promise<VaultExportBundle> {
  const cached = await epochCached(store, "vault:bundle", async () => {
    const records = await vaultRecords(store);
    const exported = exportVault(records, { now: exportedAt });
    return { record_count: records.length, files: exported.files as CareerVaultFile[] };
  });
  const files = cached.files.map((file) => {
    if (file.path !== VAULT_META) return file;
    try {
      const meta = JSON.parse(file.content) as Record<string, unknown>;
      return { ...file, content: `${JSON.stringify({ ...meta, exported_at: exportedAt }, null, 2)}\n` };
    } catch {
      return file;
    }
  });
  return {
    format: CAREER_VAULT_FORMAT,
    version: CAREER_VAULT_VERSION,
    exported_at: exportedAt,
    record_count: cached.record_count,
    files,
  };
}

async function legacyRowsToUnifiedFiles(
  store: CoreStore,
  legacyRows: Array<{ path: string; row: RecordRow }>,
): Promise<VaultFile[]> {
  const existing = await vaultRecords(store);
  const existingByKey = new Map(existing.map((record) => [`${record.type}:${record.id}`, record]));
  const legacyJobIds = new Set<number>();
  const wantedUids = new Set<string>();
  const synthetic: StoredRecord[] = [];
  for (const { row } of legacyRows) {
    const match = existingByKey.get(`${row.type}:${row.id}`);
    const uid = match ? recordUid(match) : recordUid({ type: row.type, id: row.id, created_at: row.created_at ?? "" });
    wantedUids.add(uid);
    synthetic.push({
      ...(row.data as Json),
      id: row.id,
      type: row.type,
      job_id: row.job_id,
      created_at: row.created_at ?? "",
      updated_at: row.updated_at ?? row.created_at ?? "",
      uid,
    } as StoredRecord);
    if (row.job_id !== null && !legacyRows.some((item) => item.row.type === "job" && item.row.id === row.job_id)) {
      legacyJobIds.add(row.job_id);
    }
  }
  for (const jobId of legacyJobIds) {
    const job = await store.get("job", jobId);
    if (job) synthetic.push(job);
  }
  const exported = exportVault(synthetic, { now: new Date().toISOString() });
  return exported.files.filter((file) => {
    if (!isRecordPath(file.path)) return false;
    try {
      const parsed = parseVaultFile(file.path, file.content);
      return parsed.uid !== null && wantedUids.has(parsed.uid);
    } catch {
      return false;
    }
  });
}

/**
 * Write back Obsidian Vault Markdown files into CoreStore through the unified vault importer.
 * - User-only (`USER_ACTOR`) to preserve memory confirmation & data safety invariants.
 * - Detects optimistic concurrency conflicts via base_hash (unless `force: true`).
 * - Legacy `offeru-vault-md` exports are read through a backward-compatible adapter.
 */
export async function importCareerVault(
  store: CoreStore,
  files: readonly CareerVaultFile[],
  ctx: CoreContext,
  options: { force?: boolean } = {},
): Promise<VaultImportSummary> {
  if (ctx.actor !== USER_ACTOR) {
    throw new CoreError("Vault 回写会修改用户记录，只能由用户本人触发。", "forbidden");
  }

  const unifiedFiles: VaultFile[] = [];
  const legacyRows: Array<{ path: string; row: RecordRow; base_hash: string | null }> = [];
  const conflicts: VaultImportSummary["conflicts"] = [];
  for (const file of files) {
    if (!file.path.endsWith(".md")) continue;
    if (file.path === "Vault-Index.md" || file.path === "OFFERU.md" || file.path === "AGENTS.md") continue;
    if (looksLikeLegacyCareerVault(file.content)) {
      try {
        const parsed = parseVaultMarkdownWithMeta(file.content, file.path);
        legacyRows.push({ path: file.path, row: parsed.row, base_hash: parsed.base_hash });
      } catch (cause) {
        conflicts.push({ path: file.path, record_id: 0, reason: cause instanceof Error ? cause.message : String(cause) });
      }
    } else {
      unifiedFiles.push({ path: file.path, content: file.content });
    }
  }

  // Legacy `offeru-vault-md` conflict semantics: compare the original legacy base_hash / updated_at
  // against the live record BEFORE adapting to unified files (otherwise fresh hashes look stale).
  // Identical content (ignoring the vault-internal persisted uid) short-circuits as non-diverged.
  const legacyDataWithoutUid = (data: Json): Json => {
    const { uid: _uid, ...rest } = data;
    return rest;
  };
  const legacyComparable = (data: Json): Json => {
    const out: Json = {};
    for (const [key, value] of Object.entries(legacyDataWithoutUid(data))) {
      if (value === "" || value === undefined) continue;
      out[key] = value;
    }
    return out;
  };
  const acceptedLegacy: Array<{ path: string; row: RecordRow }> = [];
  for (const item of legacyRows) {
    const existing = await store.get(item.row.type, item.row.id);
    if (existing) {
      const existingRow = recordRow(existing);
      const existingComparable = legacyComparable(existingRow.data);
      const incomingComparable = legacyComparable(item.row.data);
      const sameContent = stableJson(existingComparable) === stableJson(incomingComparable)
        && (existing.job_id ?? null) === (item.row.job_id ?? null);
      if (!sameContent) {
        const currentHash = quickHash(stableJson(existingComparable));
        const currentRawHash = quickHash(stableJson(legacyDataWithoutUid(existingRow.data)));
        const hashMatches = !item.base_hash || item.base_hash === currentHash || item.base_hash === currentRawHash;
        const diverged = Boolean((item.row.updated_at && existingRow.updated_at > item.row.updated_at) || !hashMatches);
        if (diverged && !options.force) {
          conflicts.push({
            path: item.path,
            record_id: item.row.id,
            reason: `存储中记录 #${item.row.id} 已被修改（当前版本 ${existingRow.updated_at} / ${currentHash}，Vault 基线 ${item.row.updated_at} / ${item.base_hash ?? "none"}），已跳过避免静默覆盖。`,
          });
          continue;
        }
      }
    }
    acceptedLegacy.push({ path: item.path, row: item.row });
  }

  const reports: VaultImportReport[] = [];
  if (unifiedFiles.length) {
    reports.push(await importVault(store, unifiedFiles, ctx, { force: Boolean(options.force) }));
  }
  if (acceptedLegacy.length) {
    const adapted = await legacyRowsToUnifiedFiles(store, acceptedLegacy);
    // Legacy conflicts were already checked above; bypass the unified hash check for adapted files.
    reports.push(await importVault(store, adapted, ctx, { force: true }));
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const changeIds: number[] = [];
  for (const report of reports) {
    created += report.created.length;
    updated += report.updated.length;
    unchanged += report.unchanged;
    changeIds.push(...(report.change_ids ?? []));
    for (const item of report.stale) {
      conflicts.push({
        path: item.path,
        record_id: item.record_id,
        reason: `存储中记录 #${item.record_id} 已被修改（当前 base_hash ${item.current_hash.slice(0, 12)}… / Vault 基线 ${item.base_hash.slice(0, 12)}…），已跳过避免静默覆盖。`,
      });
    }
    for (const conflict of report.conflicts) {
      conflicts.push({
        path: conflict.paths[0] ?? "",
        record_id: 0,
        reason: `多个 Vault 文件声明了同一个 uid ${conflict.uid}：${conflict.paths.join("、")}，均未导入`,
      });
    }
    for (const error of report.errors) {
      conflicts.push({ path: error.path, record_id: 0, reason: error.error });
    }
  }
  return {
    imported_records: created + updated + unchanged,
    updated_records: updated,
    created_records: created,
    unchanged_records: unchanged,
    change_ids: changeIds,
    conflicts,
  };
}

export interface VaultSearchHit {
  path: string;
  record_id: number | null;
  type: RecordType | "index";
  job_id: number | null;
  title: string;
  snippet: string;
  wikilink: string;
}

export type CareerVaultQueryResult =
  | { action: "list"; total: number; files: Array<{ path: string; record_id: number | null; type: RecordType | "index"; job_id: number | null; title: string; wikilink: string }> }
  | { action: "search"; query: string; total: number; hits: VaultSearchHit[] }
  | { action: "read"; path: string; wikilink: string; content: string; truncated: boolean; linked_files: Array<{ path: string; wikilink: string }> };

type VaultMeta = { record_id: number | null; type: RecordType | "index"; job_id: number | null; title: string };

function vaultMetaFromFile(
  file: CareerVaultFile,
  byUid: ReadonlyMap<string, StoredRecord>,
  byId: ReadonlyMap<number, StoredRecord>,
): VaultMeta {
  try {
    const parsed = parseVaultFile(file.path, file.content);
    const record = parsed.uid ? byUid.get(parsed.uid) ?? null : null;
    const jobRecord = parsed.jobUid ? byUid.get(parsed.jobUid) ?? null : null;
    const title = String(
      parsed.data.title
      ?? (parsed.data.company ? `${parsed.data.company} · ${parsed.data.title ?? ""}` : parsed.data.name ?? file.path),
    ).trim();
    return {
      record_id: record?.id ?? null,
      type: parsed.type,
      job_id: parsed.type === "job" ? record?.id ?? null : jobRecord?.id ?? record?.job_id ?? null,
      title,
    };
  } catch {
    const text = file.content.replace(/\r\n/g, "\n");
    if (text.includes(LEGACY_FORMAT_MARKER)) {
      try {
        const { row } = parseVaultMarkdownWithMeta(file.content, file.path);
        return { record_id: row.id, type: row.type, job_id: row.job_id, title: String(row.data.title ?? row.data.company ?? file.path).trim() };
      } catch {
        // fall through
      }
    }
    return { record_id: null, type: "index", job_id: null, title: file.path };
  }
}

function toWikilink(path: string): string {
  return `[[${path.replace(/\.md$/i, "")}]]`;
}

/**
 * Obsidian-style Career Vault read-only query (list / plain keyword search / on-demand read + backlinks).
 * Reads unified vault/map.ts frontmatter (uid/type/kind/title/job_uid) and resolves ids from live records.
 */
export async function queryCareerVault(
  store: CoreStore,
  input: { action: "list" | "search" | "read"; query?: string | null; path?: string | null; job_id?: number | null; limit?: number },
  now = new Date().toISOString().slice(0, 19),
): Promise<CareerVaultQueryResult> {
  const bundle = await exportCareerVault(store, now);
  const records = await vaultRecords(store);
  const byUid = new Map<string, StoredRecord>();
  const byId = new Map<number, StoredRecord>();
  for (const record of records) {
    byUid.set(recordUid(record), record);
    byId.set(record.id, record);
  }
  const limit = Math.max(1, Math.min(50, Math.trunc(input.limit ?? 20)));
  const metas = bundle.files
    .filter((file) => file.path !== "Vault-Index.md" && isRecordPath(file.path))
    .map((file) => ({ file, meta: vaultMetaFromFile(file, byUid, byId) }));

  if (input.action === "list") {
    const filtered = typeof input.job_id === "number"
      ? metas.filter(({ meta }) => (meta.type === "job" && meta.record_id === input.job_id) || meta.job_id === input.job_id)
      : metas;
    return {
      action: "list",
      total: filtered.length,
      files: filtered.slice(0, limit).map(({ file, meta }) => ({
        path: file.path,
        record_id: meta.record_id,
        type: meta.type,
        job_id: meta.job_id,
        title: meta.title,
        wikilink: toWikilink(file.path),
      })),
    };
  }

  if (input.action === "read") {
    const targetPath = String(input.path ?? "").trim();
    if (!targetPath) throw new CoreError("action=read 需要提供 Vault 文件路径 path", "invalid");
    const found = metas.find(({ file }) => file.path === targetPath || file.path.toLowerCase() === targetPath.toLowerCase() || toWikilink(file.path) === targetPath);
    if (!found) throw new CoreError(`Career Vault 中未找到文件 ${targetPath}`, "not_found");
    const maxChars = 8000;
    const truncated = found.file.content.length > maxChars;
    const anchorJobId = found.meta.type === "job" ? found.meta.record_id : found.meta.job_id;
    const linked = anchorJobId
      ? metas
        .filter(({ file, meta }) => file.path !== found.file.path && ((meta.type === "job" && meta.record_id === anchorJobId) || meta.job_id === anchorJobId))
        .slice(0, 12)
        .map(({ file }) => ({ path: file.path, wikilink: toWikilink(file.path) }))
      : [];
    return {
      action: "read",
      path: found.file.path,
      wikilink: toWikilink(found.file.path),
      content: truncated ? `${found.file.content.slice(0, maxChars)}\n…[已截断，完整共 ${found.file.content.length} 字]` : found.file.content,
      truncated,
      linked_files: linked,
    };
  }

  const query = String(input.query ?? "").trim();
  if (!query) throw new CoreError("action=search 需要提供关键词 query", "invalid");
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored: Array<{ score: number; hit: VaultSearchHit }> = [];

  for (const { file, meta } of metas) {
    if (file.path === "Vault-Index.md") continue;
    if (typeof input.job_id === "number" && !((meta.type === "job" && meta.record_id === input.job_id) || meta.job_id === input.job_id)) {
      continue;
    }
    const pathLower = file.path.toLowerCase();
    const titleLower = meta.title.toLowerCase();
    const bodyLower = file.content.toLowerCase();
    let score = 0;
    let firstIdx = -1;
    for (const term of terms) {
      if (titleLower.includes(term)) score += 4;
      if (pathLower.includes(term)) score += 3;
      const idx = bodyLower.indexOf(term);
      if (idx >= 0) {
        score += 2;
        if (firstIdx < 0 || idx < firstIdx) firstIdx = idx;
      }
    }
    if (score <= 0) continue;
    const start = Math.max(0, firstIdx - 60);
    const snippet = firstIdx >= 0
      ? file.content.slice(start, start + 220).replace(/\s+/g, " ").trim()
      : file.content.slice(0, 180).replace(/\s+/g, " ").trim();
    scored.push({
      score,
      hit: {
        path: file.path,
        record_id: meta.record_id,
        type: meta.type,
        job_id: meta.job_id,
        title: meta.title,
        snippet,
        wikilink: toWikilink(file.path),
      },
    });
  }

  scored.sort((a, b) => b.score - a.score || (b.hit.record_id ?? 0) - (a.hit.record_id ?? 0));
  return {
    action: "search",
    query,
    total: scored.length,
    hits: scored.slice(0, limit).map((s) => s.hit),
  };
}
