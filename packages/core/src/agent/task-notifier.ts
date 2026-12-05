// Durable terminal notification for background tasks. Deterministic template,
// zero LLM calls: a completed/failed task writes one assistant message into the
// originating conversation and the model-context entry stream in one transaction.
// Idempotent across retries/restarts by notification_id + deterministic entry id.

import { CoreError, type Json } from "../types";
import {
  type BackgroundTask,
  type BackgroundTaskLedger,
  type TaskNotificationState,
} from "./background-tasks";
import { safeRedact } from "./safe-redact";
import { sourceLabel } from "./acquisition/registry";
import {
  cleanConversationMessages,
  type AgentRunStore,
  type ConversationMessage,
} from "./run-state";

export interface TaskNotifierDeps {
  ledger: BackgroundTaskLedger;
  runs: AgentRunStore;
  /** True when a user turn / approval / Ask is active for this conversation. */
  isConversationBusy(conversationId: string): Promise<boolean>;
  now?: () => string;
  maxBusyRetries?: number;
  maxDeliveryAttempts?: number;
  busyDelaysMs?: number[];
}

const DEFAULT_BUSY_DELAYS = [2_000, 4_000, 8_000, 15_000, 30_000];

const asObject = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

const asNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : [];

/** The creating Agent run already reported this exact task with counts/status. */
function agentAlreadyReported(messages: ConversationMessage[], task: BackgroundTask): boolean {
  const result = asObject(task.result);
  const batchTag = typeof result.batch_tag === "string" ? result.batch_tag : "";
  const batchSuffix = batchTag.includes("-") ? batchTag.slice(batchTag.lastIndexOf("-") + 1) : "";
  return messages.some((message) => {
    if (message.role !== "assistant") return false;
    // Our own wait/final notifications are not Agent reports; a wait message
    // must never suppress the eventual final message.
    if (message.background_task_id === task.id) return false;
    if (message.notification_id?.startsWith("bg_notify:")) return false;
    const identity = message.content.includes(task.id)
      || Boolean(batchTag && message.content.includes(batchTag))
      || Boolean(batchSuffix && message.content.includes(batchSuffix));
    return identity && /抓取|入库|新增|新建|跳过|没有找到|失败/.test(message.content);
  });
}

/** Deterministic, already-safe summary. Never includes raw JD / credentials. */
export function formatTaskNotification(task: BackgroundTask): string {
  const result = asObject(task.result);
  const payload = asObject(task.payload);
  const outcome = typeof result.outcome_status === "string"
    ? result.outcome_status
    : task.status;
  const waiting = task.status === "waiting_user_action" || outcome === "waiting_user_action";
  const statusLabel = waiting
    ? "等待你的操作"
    : outcome === "completed"
      ? "已完成"
      : outcome === "partial"
        ? "部分完成"
        : outcome === "failed" || task.status === "failed"
          ? "失败"
          : outcome;
  const sources = asStrings(payload.source_ids);
  const sourceNames = sources.length ? sources.map((source) => sourceLabel(source)).join("、") : "实习僧";
  const rawActions = Array.isArray(result.actions_required)
    ? result.actions_required
    : result.action_required !== undefined
      ? [result.action_required]
      : [];
  const actions = rawActions.filter((action): action is Json => Boolean(action) && typeof action === "object" && !Array.isArray(action));
  const keywords = asStrings(payload.keywords).join("、")
    || asStrings(payload.query).join("、")
    || (typeof payload.query === "string" ? payload.query : "");
  const location = typeof payload.location === "string" ? payload.location.trim() : "";
  const total = asNumber(result.total_fetched);
  const created = asNumber(result.created_count);
  const updated = asNumber(result.updated_count);
  const skipped = asNumber(result.skipped_count);
  const batch = typeof result.batch_tag === "string" ? result.batch_tag.trim() : "";
  const warnings = asStrings(result.warnings);
  const error = String(task.error || result.error || "").trim();
  const nextStep = waiting
    ? "处理完后在对话里说「继续」，会重新运行本次来源。"
    : outcome === "failed"
      ? "请检查失败原因后重试，或调整关键词/城市再试。"
      : "可去岗位页 Inbox 查看新岗位，或让助手继续筛选。";
  const actionLines = actions.map((action) => {
    const source = String(action.source ?? "");
    const message = String(action.message ?? "").trim();
    return `${sourceLabel(source)}：${message || "需要你处理"}`;
  });

  return safeRedact([
    `后台采集${statusLabel}：${sourceNames}`,
    keywords ? `关键词：${keywords}` : "",
    location ? `城市：${location}` : "",
    actionLines.length ? `需要你处理：\n${actionLines.join("\n")}` : "",
    !waiting ? `总抓取：${total}｜新增：${created}${updated ? `｜更新：${updated}` : ""}｜跳过：${skipped}` : "",
    batch ? `批次：${batch}` : "",
    warnings.length ? `警告：${warnings.join("；")}` : "",
    error ? `错误：${error}` : "",
    nextStep,
  ].filter(Boolean).join("\n"));
}

export class TaskNotifier {
  private readonly now: () => string;
  private readonly maxBusyRetries: number;
  private readonly maxDeliveryAttempts: number;
  private readonly busyDelays: number[];

  constructor(private readonly deps: TaskNotifierDeps) {
    this.now = deps.now ?? (() => new Date().toISOString());
    this.maxBusyRetries = Math.max(1, deps.maxBusyRetries ?? 20);
    this.maxDeliveryAttempts = Math.max(1, deps.maxDeliveryAttempts ?? 3);
    this.busyDelays = deps.busyDelaysMs?.length ? deps.busyDelaysMs : DEFAULT_BUSY_DELAYS;
  }

  /** Terminal hook: prepare the durable notification, then attempt one delivery. */
  async onTaskTerminal(task: BackgroundTask): Promise<BackgroundTask | null> {
    if (task.kind !== "job_acquisition" || !task.conversation_id) return null;
    if (task.status !== "completed" && task.status !== "failed" && task.status !== "waiting_user_action") return null;
    const pending = await this.deps.ledger.markNotificationPending(task.id);
    if (!pending) return null;
    return this.deliverTask(pending);
  }

  /** Retry due notifications. Safe to call from every scheduler tick / restart. */
  async deliverPending(now = this.now()): Promise<BackgroundTask[]> {
    const tasks = await this.deps.ledger.store.listPendingNotifications(50);
    const out: BackgroundTask[] = [];
    for (const task of tasks) {
      if (task.notify?.next_attempt_at && task.notify.next_attempt_at > now) {
        out.push(task);
        continue;
      }
      const next = await this.deliverTask(task, now);
      if (next) out.push(next);
    }
    return out;
  }

  async deliverTask(task: BackgroundTask, now = this.now()): Promise<BackgroundTask | null> {
    const notify = task.notify;
    if (!notify || !task.conversation_id) return task;
    if (notify.status === "delivered" || notify.status === "failed_permanent") return task;

    let busy = false;
    try {
      busy = await this.deps.isConversationBusy(task.conversation_id);
    } catch {
      // Unknown state: never interrupt a possibly active user turn.
      busy = true;
    }
    if (busy) {
      const busyRetries = notify.busy_retries + 1;
      if (busyRetries > this.maxBusyRetries) {
        return this.deps.ledger.patchNotification(task.id, {
          status: "failed_permanent",
          busy_retries: busyRetries,
          last_error: "session_busy_retry_exhausted",
        });
      }
      const delay = this.busyDelays[Math.min(busyRetries - 1, this.busyDelays.length - 1)];
      return this.deps.ledger.patchNotification(task.id, {
        status: "pending",
        busy_retries: busyRetries,
        next_attempt_at: new Date(Date.parse(now) + delay).toISOString(),
        last_error: "session_busy",
      });
    }

    const notificationTask = notify.phase && notify.payload
      ? {
        ...task,
        status: notify.phase === "wait" ? "waiting_user_action" as const : task.status,
        result: notify.payload,
        ...(notify.phase === "wait" ? { error: "" } : {}),
      }
      : task;
    const content = formatTaskNotification(notificationTask);
    const notificationId = notify.idempotency_key || `bg_notify:v1:${task.id}`;
    const entryId = notify.entry_id || `entry_bg_notify_${task.id}`;
    const conversationId = task.conversation_id;

    try {
      await this.deps.runs.transaction(async () => {
        const conversation = await this.deps.runs.getConversation(conversationId);
        if (!conversation) throw new CoreError("目标会话已删除", "not_found");
        const entries = await this.deps.runs.listConversationEntries(conversationId);
        const entryExists = entries.some((entry) => entry.id === entryId);
        const messages = cleanConversationMessages(conversation.messages);
        const messageExists = messages.some((message) => message.notification_id === notificationId);
        const agentReported = task.status !== "waiting_user_action" && agentAlreadyReported(messages, task);

        // Four-branch repair: entry-only, message-only, both, or neither.
        // Skip entirely when the creating Agent run already reported this task.
        if (!agentReported) {
          if (!entryExists) {
            await this.deps.runs.appendConversationEntry(conversationId, {
              id: entryId,
              kind: "message",
              created_at: now,
              data: { role: "assistant", content },
            });
          }
          if (!messageExists) {
            const nextMessage: ConversationMessage = {
              role: "assistant",
              content,
              notification_id: notificationId,
              background_task_id: task.id,
            };
            await this.deps.runs.putConversation({
              ...conversation,
              updated_at: now,
              messages: cleanConversationMessages([...messages, nextMessage]),
            });
          }
        }
      });

      return this.deps.ledger.patchNotification(task.id, {
        status: "delivered",
        delivered_at: now,
        next_attempt_at: null,
        last_error: "",
      } satisfies Partial<TaskNotificationState>);
    } catch (cause) {
      const message = safeRedact(cause instanceof Error ? cause.message : String(cause)).slice(0, 400);
      const attempts = notify.delivery_attempts + 1;
      const missingConversation = cause instanceof CoreError && cause.code === "not_found";
      if (missingConversation || attempts >= this.maxDeliveryAttempts) {
        return this.deps.ledger.patchNotification(task.id, {
          status: "failed_permanent",
          delivery_attempts: attempts,
          last_error: message,
        });
      }
      const delay = this.busyDelays[Math.min(attempts - 1, this.busyDelays.length - 1)];
      return this.deps.ledger.patchNotification(task.id, {
        status: "pending",
        delivery_attempts: attempts,
        next_attempt_at: new Date(Date.parse(now) + delay).toISOString(),
        last_error: message,
      });
    }
  }
}
