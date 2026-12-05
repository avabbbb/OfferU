// SQLite persistence for Hark+ Background Tasks & Autonomy Daily Usage.
// Lives in the same offeru.db file as SqliteCoreStore & SqliteAgentRunStore (CREATE TABLE IF NOT EXISTS).

import type { BackgroundTask, BackgroundTaskStatus, BackgroundTaskStore } from "@offeru/core";
import { ACTIVE_TASK_STATUSES, taskNotificationPhase } from "@offeru/core";

import type { SqliteCoreStore } from "../../store";

const BACKGROUND_SCHEMA = `
CREATE TABLE IF NOT EXISTS background_tasks (
  id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL,
  status TEXT NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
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
    const columns = this.db.prepare("PRAGMA table_info(background_tasks)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "conversation_id")) {
      this.db.exec("ALTER TABLE background_tasks ADD COLUMN conversation_id TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS background_tasks_conv ON background_tasks(conversation_id, updated_at)");
  }

  async getTask(id: string): Promise<BackgroundTask | null> {
    const row = this.db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as DataRow | undefined;
    return row ? (JSON.parse(row.data) as BackgroundTask) : null;
  }

  async putTask(task: BackgroundTask): Promise<void> {
    this.db.prepare(`INSERT INTO background_tasks(id, dedup_key, status, conversation_id, updated_at, data)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET dedup_key=excluded.dedup_key, status=excluded.status,
        conversation_id=excluded.conversation_id, updated_at=excluded.updated_at, data=excluded.data`)
      .run(task.id, task.dedup_key, task.status, task.conversation_id || "", task.updated_at, JSON.stringify(task));
  }

  async listTasks(limit = 50): Promise<BackgroundTask[]> {
    const rows = this.db.prepare("SELECT data FROM background_tasks ORDER BY updated_at DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(1000, limit))) as DataRow[];
    return rows.map((row) => JSON.parse(row.data) as BackgroundTask);
  }

  async findActiveByDedupKey(dedupKey: string): Promise<BackgroundTask | null> {
    const active = [...ACTIVE_TASK_STATUSES];
    const placeholders = active.map(() => "?").join(",");
    const row = this.db.prepare(`SELECT data FROM background_tasks WHERE dedup_key=? AND status IN (${placeholders}) ORDER BY updated_at DESC LIMIT 1`)
      .get(dedupKey, ...active) as DataRow | undefined;
    return row ? (JSON.parse(row.data) as BackgroundTask) : null;
  }

  async claimQueuedTask(task: BackgroundTask): Promise<boolean> {
    const result = this.db.prepare(
      "UPDATE background_tasks SET status=?, conversation_id=?, updated_at=?, data=? WHERE id=? AND status='queued'",
    ).run(task.status, task.conversation_id || "", task.updated_at, JSON.stringify(task), task.id);
    return Number(result.changes) > 0;
  }

  async listTasksByConversation(conversationId: string, limit = 50): Promise<BackgroundTask[]> {
    const rows = this.db.prepare(
      "SELECT data FROM background_tasks WHERE conversation_id=? ORDER BY updated_at DESC, rowid DESC LIMIT ?",
    ).all(conversationId, Math.max(1, Math.min(1000, limit))) as DataRow[];
    return rows.map((row) => JSON.parse(row.data) as BackgroundTask);
  }

  async listTasksByStatus(statuses: BackgroundTaskStatus[], limit = 50): Promise<BackgroundTask[]> {
    if (!statuses.length) return [];
    const placeholders = statuses.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT data FROM background_tasks WHERE status IN (${placeholders}) ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
    ).all(...statuses, Math.max(1, Math.min(1000, limit))) as DataRow[];
    return rows.map((row) => JSON.parse(row.data) as BackgroundTask);
  }

  async listPendingNotifications(limit = 50): Promise<BackgroundTask[]> {
    const rows = this.db.prepare(
      "SELECT data FROM background_tasks WHERE json_extract(data,'$.notify.status') IN ('pending','delivering') ORDER BY updated_at DESC, rowid DESC",
    ).all() as DataRow[];
    return rows
      .map((row) => JSON.parse(row.data) as BackgroundTask)
      .sort((a, b) => {
        const aAt = a.notify?.next_attempt_at || a.updated_at;
        const bAt = b.notify?.next_attempt_at || b.updated_at;
        return aAt.localeCompare(bAt) || a.id.localeCompare(b.id);
      })
      .slice(0, Math.max(1, Math.min(1000, limit)));
  }

  async listTasksNeedingNotification(): Promise<BackgroundTask[]> {
    const rows = this.db.prepare(
      "SELECT data FROM background_tasks WHERE status IN ('completed','failed','waiting_user_action') AND conversation_id <> '' ORDER BY updated_at DESC, rowid DESC",
    ).all() as DataRow[];
    return rows
      .map((row) => JSON.parse(row.data) as BackgroundTask)
      .filter((task) => {
        const expected = taskNotificationPhase(task);
        return Boolean(expected && task.notify?.idempotency_key !== expected.key);
      });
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
