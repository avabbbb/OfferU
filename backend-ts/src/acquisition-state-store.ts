// SQLite implementation of the per-source acquisition state store. Always a
// separate table from records/changes: profile/risk state is runtime data and
// must never enter the user's records dump, vault export, or backups.

import type { DatabaseSync } from "node:sqlite";

import type {
  AcquisitionSourceId,
  AcquisitionState,
  AcquisitionStateStore,
  BoardTraffic,
  TenantHealth,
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

type TenantHealthRow = {
  key: string;
  failures: number;
  cooldown_until: string | null;
  last_error: string;
  updated_at: string;
};

type BoardTrafficRow = {
  source: string;
  daily_day: string;
  daily_ops: number;
  manual_resume_required: number;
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

function tenantHealthFromRow(row: TenantHealthRow): TenantHealth {
  return {
    key: row.key,
    failures: Number(row.failures) || 0,
    cooldown_until: row.cooldown_until,
    last_error: row.last_error ?? "",
    updated_at: row.updated_at,
  };
}

function boardTrafficFromRow(row: BoardTrafficRow): BoardTraffic {
  return {
    source: row.source as AcquisitionSourceId,
    daily_day: row.daily_day ?? "",
    daily_ops: Number(row.daily_ops) || 0,
    manual_resume_required: Number(row.manual_resume_required) !== 0,
    updated_at: row.updated_at,
  };
}

export class SqliteAcquisitionStateStore implements AcquisitionStateStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS acquisition_tenant_health (
        key TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        cooldown_until TEXT,
        last_error TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS acquisition_board_traffic (
        source TEXT PRIMARY KEY,
        daily_day TEXT NOT NULL DEFAULT '',
        daily_ops INTEGER NOT NULL DEFAULT 0,
        manual_resume_required INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);
  }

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

  async getTenantHealth(key: string): Promise<TenantHealth | null> {
    const row = this.db.prepare("SELECT * FROM acquisition_tenant_health WHERE key=?").get(key) as TenantHealthRow | undefined;
    return row ? tenantHealthFromRow(row) : null;
  }

  async putTenantHealth(health: TenantHealth): Promise<void> {
    this.db.prepare(`
      INSERT INTO acquisition_tenant_health (key, failures, cooldown_until, last_error, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        failures=excluded.failures,
        cooldown_until=excluded.cooldown_until,
        last_error=excluded.last_error,
        updated_at=excluded.updated_at
    `).run(
      health.key,
      health.failures,
      health.cooldown_until,
      health.last_error,
      health.updated_at,
    );
  }

  async getBoardTraffic(source: AcquisitionSourceId): Promise<BoardTraffic | null> {
    const row = this.db.prepare("SELECT * FROM acquisition_board_traffic WHERE source=?").get(source) as BoardTrafficRow | undefined;
    return row ? boardTrafficFromRow(row) : null;
  }

  async putBoardTraffic(record: BoardTraffic): Promise<void> {
    this.db.prepare(`
      INSERT INTO acquisition_board_traffic (source, daily_day, daily_ops, manual_resume_required, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        daily_day=excluded.daily_day,
        daily_ops=excluded.daily_ops,
        manual_resume_required=excluded.manual_resume_required,
        updated_at=excluded.updated_at
    `).run(
      record.source,
      record.daily_day,
      record.daily_ops,
      record.manual_resume_required ? 1 : 0,
      record.updated_at,
    );
  }
}
