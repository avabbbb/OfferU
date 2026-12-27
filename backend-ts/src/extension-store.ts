// SQLite persistence for browser extension approvals, structural SmartFill cache,
// feedback notes, and idempotent submission receipts. Self-initializes on store.db
// via CREATE TABLE IF NOT EXISTS so backend-ts/src/store.ts stays untouched.

import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { SmartFillAiMapping } from "@offeru/core";
import type {
  ExtensionApproval,
  ExtensionStorePort,
  SmartFillCacheRow,
  SubmissionReceiptRow,
} from "./extension-gate";
import type { SqliteCoreStore } from "./store";

export type { ExtensionStorePort, SmartFillCacheRow, SubmissionReceiptRow };

const EXTENSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS extension_approvals (
  id TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL,
  action_label TEXT NOT NULL,
  preview_lines TEXT NOT NULL,
  record_updated_at TEXT,
  http_status INTEGER,
  error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS extension_approvals_status ON extension_approvals(status, expires_at);

CREATE TABLE IF NOT EXISTS smartfill_cache (
  cache_key TEXT PRIMARY KEY,
  adapter_id TEXT NOT NULL,
  model_signature TEXT NOT NULL,
  mappings_json TEXT NOT NULL,
  channel TEXT NOT NULL,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  expires_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS smartfill_cache_lru ON smartfill_cache(last_accessed_at);

CREATE TABLE IF NOT EXISTS extension_feedback (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS submission_receipts (
  idempotency_key TEXT PRIMARY KEY,
  job_id INTEGER NOT NULL,
  applied_resume_id INTEGER,
  source_url TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  application_id TEXT NOT NULL DEFAULT '',
  occurred_at INTEGER NOT NULL,
  change_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS submission_receipts_job ON submission_receipts(job_id);
`;

export const MAX_SMARTFILL_CACHE_ROWS = 500;

export class SqliteExtensionStore implements ExtensionStorePort {
  private readonly db: DatabaseSync;
  private readonly stmts = new Map<string, StatementSync>();

  constructor(core: SqliteCoreStore) {
    this.db = core.db;
    this.db.exec(EXTENSION_SCHEMA);
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  loadAllApprovals(): ExtensionApproval[] {
    const rows = this.stmt(
      "SELECT id, method, path, body, created_at, expires_at, status, action_label, preview_lines, record_updated_at, http_status, error FROM extension_approvals ORDER BY created_at ASC",
    ).all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      method: String(r.method),
      path: String(r.path),
      body: String(r.body),
      created_at: String(r.created_at),
      expires_at: String(r.expires_at),
      status: String(r.status) as ExtensionApproval["status"],
      action_label: String(r.action_label),
      preview_lines: (() => {
        try {
          const p = JSON.parse(String(r.preview_lines || "[]"));
          return Array.isArray(p) ? p.map(String) : [];
        } catch {
          return [];
        }
      })(),
      record_updated_at: r.record_updated_at === null || r.record_updated_at === undefined ? null : String(r.record_updated_at),
      ...(r.http_status === null || r.http_status === undefined ? {} : { http_status: Number(r.http_status) }),
      ...(r.error === null || r.error === undefined ? {} : { error: String(r.error) }),
    }));
  }

  saveApproval(item: ExtensionApproval, updatedAtMs: number = Date.now()): void {
    this.stmt(`
      INSERT INTO extension_approvals (id, method, path, body, created_at, expires_at, status, action_label, preview_lines, record_updated_at, http_status, error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        expires_at = excluded.expires_at,
        status = excluded.status,
        http_status = excluded.http_status,
        error = excluded.error,
        updated_at = excluded.updated_at
    `).run(
      item.id,
      item.method,
      item.path,
      item.body,
      item.created_at,
      item.expires_at,
      item.status,
      item.action_label,
      JSON.stringify(item.preview_lines ?? []),
      item.record_updated_at ?? null,
      item.http_status ?? null,
      item.error ?? null,
      updatedAtMs,
    );
  }

  deleteApproval(id: string): void {
    this.stmt("DELETE FROM extension_approvals WHERE id = ?").run(id);
  }

  getCache(cacheKey: string, adapterId: string, modelSignature: string, nowMs: number): SmartFillCacheRow | null {
    const row = this.stmt(
      "SELECT cache_key, adapter_id, model_signature, mappings_json, channel, fallback_used, run_id, expires_at FROM smartfill_cache WHERE cache_key = ? AND adapter_id = ? AND model_signature = ?",
    ).get(cacheKey, adapterId, modelSignature) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (Number(row.expires_at) <= nowMs) {
      this.stmt("DELETE FROM smartfill_cache WHERE cache_key = ?").run(cacheKey);
      return null;
    }
    this.stmt("UPDATE smartfill_cache SET last_accessed_at = ? WHERE cache_key = ?").run(nowMs, cacheKey);
    let mappings: SmartFillAiMapping[] = [];
    try {
      const parsed = JSON.parse(String(row.mappings_json || "[]"));
      mappings = Array.isArray(parsed) ? (parsed as SmartFillAiMapping[]) : [];
    } catch {
      mappings = [];
    }
    const ch = String(row.channel);
    return {
      cacheKey: String(row.cache_key),
      adapterId: String(row.adapter_id),
      modelSignature: String(row.model_signature),
      mappings,
      channel: ch === "plugin-direct" || ch === "backend" ? ch : "none",
      fallbackUsed: Boolean(row.fallback_used),
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      expiresAt: Number(row.expires_at),
    };
  }

  setCache(entry: SmartFillCacheRow, nowMs: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmt("DELETE FROM smartfill_cache WHERE expires_at <= ?").run(nowMs);
      this.stmt(`
        INSERT INTO smartfill_cache (cache_key, adapter_id, model_signature, mappings_json, channel, fallback_used, run_id, expires_at, last_accessed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          adapter_id = excluded.adapter_id,
          model_signature = excluded.model_signature,
          mappings_json = excluded.mappings_json,
          channel = excluded.channel,
          fallback_used = excluded.fallback_used,
          run_id = excluded.run_id,
          expires_at = excluded.expires_at,
          last_accessed_at = excluded.last_accessed_at
      `).run(
        entry.cacheKey,
        entry.adapterId,
        entry.modelSignature,
        JSON.stringify(entry.mappings),
        entry.channel,
        entry.fallbackUsed ? 1 : 0,
        entry.runId ?? null,
        entry.expiresAt,
        nowMs,
      );
      const countRow = this.stmt("SELECT COUNT(*) AS cnt FROM smartfill_cache").get() as { cnt: number } | undefined;
      const excess = Number(countRow?.cnt ?? 0) - MAX_SMARTFILL_CACHE_ROWS;
      if (excess > 0) {
        this.stmt(
          "DELETE FROM smartfill_cache WHERE cache_key IN (SELECT cache_key FROM smartfill_cache ORDER BY last_accessed_at ASC, rowid ASC LIMIT ?)",
        ).run(excess);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  countCacheRows(): number {
    const row = this.stmt("SELECT COUNT(*) AS cnt FROM smartfill_cache").get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  insertFeedback(id: string, content: string, contact: string, createdAt: string): void {
    this.stmt("INSERT INTO extension_feedback (id, content, contact, created_at) VALUES (?, ?, ?, ?)").run(id, content, contact, createdAt);
  }

  getReceipt(idempotencyKey: string): SubmissionReceiptRow | null {
    const row = this.stmt(
      "SELECT idempotency_key, job_id, applied_resume_id, source_url, company, role, application_id, occurred_at, change_id, created_at FROM submission_receipts WHERE idempotency_key = ?",
    ).get(idempotencyKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      idempotency_key: String(row.idempotency_key),
      job_id: Number(row.job_id),
      applied_resume_id: row.applied_resume_id === null || row.applied_resume_id === undefined ? null : Number(row.applied_resume_id),
      source_url: String(row.source_url),
      company: String(row.company),
      role: String(row.role),
      application_id: String(row.application_id),
      occurred_at: Number(row.occurred_at),
      change_id: row.change_id === null || row.change_id === undefined ? null : Number(row.change_id),
      created_at: String(row.created_at),
    };
  }

  insertReceipt(row: SubmissionReceiptRow): boolean {
    const res = this.stmt(`
      INSERT INTO submission_receipts (idempotency_key, job_id, applied_resume_id, source_url, company, role, application_id, occurred_at, change_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(idempotency_key) DO NOTHING
    `).run(
      row.idempotency_key,
      row.job_id,
      row.applied_resume_id,
      row.source_url,
      row.company,
      row.role,
      row.application_id,
      row.occurred_at,
      row.change_id,
      row.created_at,
    );
    return Number(res.changes ?? 0) > 0;
  }

  updateReceiptResult(idempotencyKey: string, changeId: number | null, appliedResumeId: number | null): void {
    this.stmt("UPDATE submission_receipts SET change_id = ?, applied_resume_id = ? WHERE idempotency_key = ?").run(changeId, appliedResumeId, idempotencyKey);
  }

  deleteReceipt(idempotencyKey: string): void {
    this.stmt("DELETE FROM submission_receipts WHERE idempotency_key = ?").run(idempotencyKey);
  }
}
