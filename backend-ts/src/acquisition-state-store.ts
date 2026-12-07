// SQLite implementation of the per-source acquisition state store. Always a
// separate table from records/changes: profile/risk state is runtime data and
// must never enter the user's records dump, vault export, or backups.

import type { DatabaseSync } from "node:sqlite";

import type {
  AcquisitionSourceId,
  AcquisitionState,
  AcquisitionStateStore,
} from "@offeru/core";

type StateRow = {
  source: string;
  consecutive_failures: number;
  risk_locked_until: string | null;
  cursor: string | null;
  last_error: string;
  last_attempt_at: string | null;
  last_success_at: string | null;
  updated_at: string;
};

function fromRow(row: StateRow): AcquisitionState {
  return {
    source: row.source as AcquisitionSourceId,
    consecutive_failures: Number(row.consecutive_failures) || 0,
    risk_locked_until: row.risk_locked_until,
    cursor: row.cursor,
    last_error: row.last_error ?? "",
    last_attempt_at: row.last_attempt_at,
    last_success_at: row.last_success_at,
    updated_at: row.updated_at,
  };
}

export class SqliteAcquisitionStateStore implements AcquisitionStateStore {
  constructor(private readonly db: DatabaseSync) {}

  async get(source: AcquisitionSourceId): Promise<AcquisitionState | null> {
    const row = this.db.prepare("SELECT * FROM acquisition_source_state WHERE source=?").get(source) as StateRow | undefined;
    return row ? fromRow(row) : null;
  }

  async put(state: AcquisitionState): Promise<void> {
    this.db.prepare(`
      INSERT INTO acquisition_source_state
        (source, consecutive_failures, risk_locked_until, cursor, last_error, last_attempt_at, last_success_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        consecutive_failures=excluded.consecutive_failures,
        risk_locked_until=excluded.risk_locked_until,
        cursor=excluded.cursor,
        last_error=excluded.last_error,
        last_attempt_at=excluded.last_attempt_at,
        last_success_at=excluded.last_success_at,
        updated_at=excluded.updated_at
    `).run(
      state.source,
      state.consecutive_failures,
      state.risk_locked_until,
      state.cursor,
      state.last_error,
      state.last_attempt_at,
      state.last_success_at,
      state.updated_at,
    );
  }

  async list(): Promise<AcquisitionState[]> {
    const rows = this.db.prepare("SELECT * FROM acquisition_source_state ORDER BY source").all() as StateRow[];
    return rows.map(fromRow);
  }

  async delete(source: AcquisitionSourceId): Promise<void> {
    this.db.prepare("DELETE FROM acquisition_source_state WHERE source=?").run(source);
  }
}
