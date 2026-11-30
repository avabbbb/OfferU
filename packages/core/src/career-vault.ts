// P4 Career Vault — Obsidian-compatible Lossless Markdown Projection & Writeback (MASTER GOAL V3):
// Single source of truth remains the 5 core record types (profile / memory / job / event / doc)
// + undoable `changes`. Career Vault exports every record as human-readable Markdown with YAML
// frontmatter + lossless structured payload, allows human edits in Obsidian or any editor, and
// imports edits back via normal undoable `saveRecord` transactions with zero known data loss.
// Pure TypeScript: ZERO node:* imports so it works identically in browser local-web & Node companion.

import { epochCached } from "./concurrency";
import { label } from "./labels";
import { RECORD_TYPES, dumpRows, recordRow, type RecordRow } from "./data";
import { saveRecordInTx, USER_ACTOR } from "./operations";
import { CoreError, type CoreContext, type CoreStore, type Json, type RecordType } from "./types";

export const CAREER_VAULT_FORMAT = "offeru-vault-md";
export const CAREER_VAULT_VERSION = 1;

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

const PRIMARY_BODY_FIELD: Record<RecordType, string> = {
  profile: "summary",
  memory: "body",
  job: "jd",
  event: "notes",
  doc: "body",
};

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
  // doc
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

/** Serialize one RecordRow into Obsidian-friendly Markdown with lossless frontmatter. */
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

  // Apply human-edited top-level frontmatter scalar overrides cleanly
  if (meta.title !== undefined) extraData.title = String(parseJsonValue(meta.title, extraData.title ?? ""));
  if (meta.company !== undefined) extraData.company = String(parseJsonValue(meta.company, extraData.company ?? ""));
  if (meta.status !== undefined) extraData.status = String(parseJsonValue(meta.status, extraData.status ?? ""));
  if (meta.kind !== undefined) extraData.kind = String(parseJsonValue(meta.kind, extraData.kind ?? ""));
  if (meta.confirmed !== undefined) {
    const parsedBool = parseJsonValue(meta.confirmed, meta.confirmed);
    extraData.confirmed = parsedBool === true || String(parsedBool).toLowerCase() === "true";
  }

  // Restore primary Markdown body field (always write when body_field is declared so clearing body works!)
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

/** Parse a Career Vault Markdown file back into a RecordRow, honoring human edits to YAML & body. */
export function parseVaultMarkdown(content: string, path = "unknown.md"): RecordRow {
  return parseVaultMarkdownWithMeta(content, path).row;
}

/** Export the entire CoreStore as an Obsidian-compatible Career Vault bundle (epoch-cached per store mutation). */
export async function exportCareerVault(store: CoreStore, exportedAt: string): Promise<VaultExportBundle> {
  const cached = await epochCached(store, "vault:bundle", async () => {
    const rows = await dumpRows(store);
    const jobSlugById = new Map<number, string>();
    for (const row of rows.records) {
      if (row.type === "job") {
        const slug = `${row.id}-${safeSlug(row.data.company, "company")}-${safeSlug(row.data.title, "role")}`;
        jobSlugById.set(row.id, slug);
      }
    }

    const bodyFiles: CareerVaultFile[] = [];
    const indexBodyLines: string[] = [];

    for (const type of RECORD_TYPES) {
      const ofType = rows.records.filter((r) => r.type === type);
      if (!ofType.length) continue;
      indexBodyLines.push(`## ${type} (${ofType.length})`);
      for (const row of ofType) {
        const path = vaultPathForRow(row, jobSlugById);
        bodyFiles.push({ path, content: serializeRecordToMarkdown(row) });
        const display = label({ id: row.id, type: row.type, job_id: row.job_id, ...row.data } as any);
        indexBodyLines.push(`- [[${path.replace(/\.md$/, "")}|#${row.id} ${display}]]`);
      }
      indexBodyLines.push("");
    }

    return { record_count: rows.records.length, bodyFiles, indexBody: indexBodyLines.join("\n") };
  });

  const indexContent = [
    "# OfferU Career Vault",
    `> Exported at: ${exportedAt} · Records: ${cached.record_count}`,
    "> Single source of truth: edit Markdown bodies or frontmatter (`title`/`status`/`confirmed`), then write back into OfferU.",
    "",
    cached.indexBody,
  ].join("\n");

  return {
    format: CAREER_VAULT_FORMAT,
    version: CAREER_VAULT_VERSION,
    exported_at: exportedAt,
    record_count: cached.record_count,
    files: [{ path: "Vault-Index.md", content: indexContent }, ...cached.bodyFiles],
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/**
 * Write back edited Obsidian Vault Markdown files into CoreStore via undoable `saveRecord`.
 * - User-only (`USER_ACTOR`) to preserve memory confirmation & data safety invariants.
 * - Detects optimistic concurrency conflicts if `updated_at` in store is newer than the Vault file
 *   (unless `force: true`), reporting them cleanly without silent overwrites!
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

  const parsedRows: Array<{ path: string; row: RecordRow; base_hash: string | null }> = [];
  for (const file of files) {
    if (!file.path.endsWith(".md") || file.path === "Vault-Index.md") continue;
    const parsed = parseVaultMarkdownWithMeta(file.content, file.path);
    parsedRows.push({ path: file.path, row: parsed.row, base_hash: parsed.base_hash });
  }

  // Import jobs & profiles first so job_id foreign keys exist before events/docs/memories
  const order: Record<RecordType, number> = { profile: 0, job: 1, memory: 2, event: 3, doc: 4 };
  parsedRows.sort((a, b) => order[a.row.type] - order[b.row.type] || a.row.id - b.row.id);

  let updated = 0;
  let created = 0;
  let unchanged = 0;
  const changeIds: number[] = [];
  const conflicts: VaultImportSummary["conflicts"] = [];
  const createdJobIdMap = new Map<number, number>();

  // Wrap entire Vault import in one atomic transaction & remap newly created job IDs for child FKs!
  await store.transaction(async () => {
    for (const { path, row, base_hash } of parsedRows) {
      const resolvedJobId = row.job_id !== null ? (createdJobIdMap.get(row.job_id) ?? row.job_id) : null;
      const existing = await store.get(row.type, row.id);
      const nextData: Json = { ...row.data, job_id: resolvedJobId };

      if (!existing) {
        const saved = await saveRecordInTx(store, { type: row.type, data: nextData }, ctx);
        if (row.type === "job") createdJobIdMap.set(row.id, saved.record.id);
        created += 1;
        if (saved.change_id) changeIds.push(saved.change_id);
        continue;
      }

      const existingRow = recordRow(existing);
      if (stableJson(existingRow.data) === stableJson(row.data) && existingRow.job_id === resolvedJobId) {
        unchanged += 1;
        continue;
      }

      const currentHash = quickHash(stableJson(existingRow.data));
      const diverged = (row.updated_at && existingRow.updated_at > row.updated_at) || (base_hash && currentHash !== base_hash);
      if (!options.force && diverged) {
        conflicts.push({
          path,
          record_id: row.id,
          reason: `存储中记录 #${row.id} 已被修改（当前版本 ${existingRow.updated_at} / ${currentHash}，Vault 基线 ${row.updated_at} / ${base_hash ?? "none"}），已跳过避免静默覆盖。`,
        });
        continue;
      }

      const saved = await saveRecordInTx(store, { type: row.type, id: existing.id, data: nextData }, ctx);
      updated += 1;
      if (saved.change_id) changeIds.push(saved.change_id);
    }
  });

  return {
    imported_records: parsedRows.length,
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

function vaultMetaFromFile(file: CareerVaultFile): { record_id: number | null; type: RecordType | "index"; job_id: number | null; title: string } {
  if (file.path === "Vault-Index.md") return { record_id: null, type: "index", job_id: null, title: "OfferU Career Vault Index" };
  try {
    const { row } = parseVaultMarkdownWithMeta(file.content, file.path);
    const title = String(row.data.title ?? (row.data.company ? `${row.data.company} · ${row.data.title ?? ""}` : row.data.name ?? file.path)).trim();
    return { record_id: row.id, type: row.type, job_id: row.job_id, title };
  } catch {
    return { record_id: null, type: "index", job_id: null, title: file.path };
  }
}

function toWikilink(path: string): string {
  return `[[${path.replace(/\.md$/i, "")}]]`;
}

/**
 * Obsidian-style Career Vault read-only query (list / plain keyword search / on-demand read + backlinks).
 * Uses plain search & on-demand file reading over the single-source CoreStore projection (zero vector DB).
 */
export async function queryCareerVault(
  store: CoreStore,
  input: { action: "list" | "search" | "read"; query?: string | null; path?: string | null; job_id?: number | null; limit?: number },
  now = new Date().toISOString().slice(0, 19),
): Promise<CareerVaultQueryResult> {
  const bundle = await exportCareerVault(store, now);
  const limit = Math.max(1, Math.min(50, Math.trunc(input.limit ?? 20)));
  const metas = bundle.files.map((file) => ({ file, meta: vaultMetaFromFile(file) }));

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

  // Plain keyword search (supports space-separated multi-term AND/OR scoring, zero vector DB).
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
