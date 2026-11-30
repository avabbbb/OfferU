// SQLite persistence for Hark+ Background Tasks & Autonomy Daily Usage.
// Lives in the same offeru.db file as SqliteCoreStore & SqliteAgentRunStore (CREATE TABLE IF NOT EXISTS).

import type { BackgroundTask, BackgroundTaskStore } from "@offeru/core";
import { ACTIVE_TASK_STATUSES } from "@offeru/core";

import type { SqliteCoreStore } from "../../store";

const BACKGROUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS background_tasks (
  id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS background_tasks_status ON background_tasks(status, updated_at);
CREATE INDEX IF NOT EXISTS background_tasks_dedup ON background_tasks(dedup_key, status);
CREATE TABLE IF NOT EXISTS autonomy_daily_usage (
  day TEXT PRIMARY KEY,
  runs INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0
);
`;

type DataRow = { data: string };
type UsageRow = { day: string; runs: number; tokens: number };

export class SqliteBackgroundTaskStore implements BackgroundTaskStore {
  private readonly db: SqliteCoreStore["db"];

  constructor(core: SqliteCoreStore) {
    this.db = core.db;
    this.db.exec(BACKGROUND_SCHEMA);
  }

  async getTask(id: string): Promise<BackgroundTask | null> {
    const row = this.db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as DataRow | undefined;
    return row ? (JSON.parse(row.data) as BackgroundTask) : null;
  }

  async putTask(task: BackgroundTask): Promise<void> {
    this.db.prepare(`INSERT INTO background_tasks(id, dedup_key, status, updated_at, data)
      VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET dedup_key=excluded.dedup_key, status=excluded.status,
        updated_at=excluded.updated_at, data=excluded.data`)
      .run(task.id, task.dedup_key, task.status, task.updated_at, JSON.stringify(task));
  }

  async listTasks(limit = 50): Promise<BackgroundTask[]> {
    const rows = this.db.prepare("SELECT data FROM background_tasks ORDER BY updated_at DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(200, limit))) as DataRow[];
    return rows.map((row) => JSON.parse(row.data) as BackgroundTask);
  }

  async findActiveByDedupKey(dedupKey: string): Promise<BackgroundTask | null> {
    const active = [...ACTIVE_TASK_STATUSES];
    const placeholders = active.map(() => "?").join(",");
    const row = this.db.prepare(`SELECT data FROM background_tasks WHERE dedup_key=? AND status IN (${placeholders}) ORDER BY updated_at DESC LIMIT 1`)
      .get(dedupKey, ...active) as DataRow | undefined;
    return row ? (JSON.parse(row.data) as BackgroundTask) : null;
  }

  async getDailyUsage(day: string): Promise<{ day: string; runs: number; tokens: number }> {
    const row = this.db.prepare("SELECT day, runs, tokens FROM autonomy_daily_usage WHERE day=?").get(day) as UsageRow | undefined;
    return row ? { day: row.day, runs: Number(row.runs), tokens: Number(row.tokens) } : { day, runs: 0, tokens: 0 };
  }

  async addDailyUsage(day: string, runsDelta: number, tokensDelta: number): Promise<{ day: string; runs: number; tokens: number }> {
    this.db.prepare(`INSERT INTO autonomy_daily_usage(day, runs, tokens) VALUES (?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET runs = runs + excluded.runs, tokens = tokens + excluded.tokens`)
      .run(day, Math.max(0, Math.trunc(runsDelta)), Math.max(0, Math.trunc(tokensDelta)));
    return this.getDailyUsage(day);
  }
}
