/**
 * 一轮里 Agent 动了什么（纯函数）：给「改动回执 + 撤销」和「出错后能不能整轮重试」共用。
 *
 * - 写入：工具结果里带 change_id / change_ids / deadline_change_id 的，都记在 OfferU 的改动日志里，可以按 chg_<id> 撤销；
 * - 外发：发邮件、提交、发帖这类出了本机就收不回的，单独列出，标「不可撤销」；
 * - 半截：写类工具开始了但没等到结果（这一轮就失败了），算「结果未知」，按有改动处理。
 */
import type { ToolExecutionState } from "./embeddedAgentStream";
import { parseToolPayload } from "./agentToolPresentation";

export interface TurnWrite {
  /** 回执里的行 id（工具调用 id）。 */
  id: string;
  /** 这一行对应的改动，撤销时倒序撤。 */
  changeIds: number[];
  typeLabel: string;
  name: string;
  /** 简短 diff 计数：「改 2 个字段」「新建 · 3 个字段」「删除」「2 处改动」。 */
  diff: string;
  /** Agent 自己调的 undo 已经是撤销，不再给撤销按钮。 */
  undoable: boolean;
}

export interface TurnOutbound {
  id: string;
  label: string;
}

export interface TurnChanges {
  writes: TurnWrite[];
  outbound: TurnOutbound[];
  /** 写类工具开始了但没结果（失败时才会有）。 */
  uncertain: number;
}

const TYPE_LABEL: Record<string, string> = {
  profile: "档案",
  memory: "记忆",
  job: "岗位",
  event: "日程",
  doc: "文档",
};

/** 只读、不改数据的工具：跑到一半失败也不算副作用。 */
const READ_ONLY_TOOLS = new Set([
  "overview", "search", "list", "get", "changes", "read_file", "find_files", "web_search", "fetch_page",
  "tool_manual", "skill_read", "compact_context", "request_user_input",
]);

const OUTBOUND_LABEL: Array<[RegExp, string]> = [
  [/(^|_)(send|reply)_?(email|mail)|(^|_)(email|mail)_?(send|reply)/, "发送邮件"],
  [/(^|_)(submit|apply)_?(application|job)?$/, "提交申请"],
  [/(^|_)(post|publish)(_|$)/, "对外发布"],
  [/(^|_)send(_|$)/, "对外发送"],
];

function obj(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function clip(value: unknown, max = 24): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function recordName(rec: Record<string, any> | null): string {
  if (!rec) return "";
  if (rec.type === "job" || rec.company) return clip([rec.company, rec.title].filter(Boolean).join(" · "));
  return clip(rec.title || rec.name || (rec.id !== undefined ? `#${rec.id}` : ""));
}

function typeLabelOf(type: unknown, rec: Record<string, any> | null): string {
  if (type === "doc" && rec?.kind === "resume") return "简历";
  return TYPE_LABEL[String(type ?? "")] ?? "记录";
}

function outboundLabel(toolName: string, payload: Record<string, any> | null): string | null {
  const name = toolName.toLowerCase();
  const matched = OUTBOUND_LABEL.find(([pattern]) => pattern.test(name))?.[1];
  const sent = payload?.sent === true || payload?.submitted === true || payload?.published === true;
  if (!matched && !sent) return null;
  const what = clip(payload?.subject || payload?.title || payload?.to || "");
  return `${matched ?? "对外发送"}${what ? `：${what}` : ""}`;
}

function changeIdsOf(payload: Record<string, any>): number[] {
  const ids: number[] = [];
  if (typeof payload.change_id === "number" && payload.change_id > 0) ids.push(payload.change_id);
  if (Array.isArray(payload.change_ids)) for (const id of payload.change_ids) if (typeof id === "number" && id > 0) ids.push(id);
  if (typeof payload.deadline_change_id === "number" && payload.deadline_change_id > 0) ids.push(payload.deadline_change_id);
  return [...new Set(ids)];
}

export function extractTurnChanges(executions: readonly ToolExecutionState[]): TurnChanges {
  const writes: TurnWrite[] = [];
  const outbound: TurnOutbound[] = [];
  let uncertain = 0;
  for (const tool of executions) {
    const name = String(tool.operation || tool.toolName || "");
    if (tool.status === "running") {
      if (!READ_ONLY_TOOLS.has(name)) uncertain += 1;
      continue;
    }
    if (tool.status !== "done" || tool.isError) continue;
    const payload = parseToolPayload(tool.result);
    const sentLabel = outboundLabel(name, payload);
    if (sentLabel) {
      outbound.push({ id: tool.id, label: sentLabel });
      continue;
    }
    if (!payload) continue;
    const changeIds = changeIdsOf(payload);
    if (!changeIds.length) continue;
    const args = obj(tool.args) ?? {};
    const rec = obj(payload.record) ?? obj(payload.job);
    const type = rec?.type ?? args.type ?? (payload.job ? "job" : undefined);
    const data = obj(args.data);
    let diff: string;
    if (name === "undo") diff = `撤销了改动 #${payload.undone ?? args.change_id ?? ""}`.trim();
    else if (name === "delete") diff = "删除";
    else if (changeIds.length > 1) diff = `${changeIds.length} 处改动`;
    else if (data && payload.existed === false) diff = `新建 · ${Object.keys(data).length} 个字段`;
    else if (data) diff = `改 ${Object.keys(data).length} 个字段`;
    else diff = "1 处改动";
    writes.push({
      id: tool.id,
      changeIds,
      typeLabel: typeLabelOf(type, rec),
      name: recordName(rec) || (args.id !== undefined ? `#${args.id}` : ""),
      diff,
      undoable: name !== "undo",
    });
  }
  return { writes, outbound, uncertain };
}

/** 「本轮改了 4 处：岗位 ×2、日程 1、文档 1」；外发另起一句。没有就是空串。 */
export function summarizeTurnChanges(changes: TurnChanges): string {
  const parts: string[] = [];
  if (changes.writes.length) {
    const byType = new Map<string, number>();
    for (const item of changes.writes) byType.set(item.typeLabel, (byType.get(item.typeLabel) ?? 0) + 1);
    const detail = [...byType].map(([label, count]) => (count > 1 ? `${label} ×${count}` : `${label} 1`)).join("、");
    parts.push(`本轮改了 ${changes.writes.length} 处：${detail}`);
  }
  if (changes.outbound.length) parts.push(`外发 ${changes.outbound.length} 项（不可撤销）`);
  return parts.join("；");
}

export type RetryPlan =
  | { kind: "retry" }
  | { kind: "guarded"; writes: number; outbound: number; uncertain: number; canUndoThenRetry: boolean };

/**
 * 出错后能不能把这一轮原样再发一遍（借 Iris agentErrorRetry 的闸门）：
 * 有写入、外发或结果未知的写类工具时不给整轮重试，免得同一岗位被加两次、状态被改两次；
 * 只有全是可撤销写入时才给「先撤销再重试」。
 */
export function retryPlanFor(executions: readonly ToolExecutionState[]): RetryPlan {
  const changes = extractTurnChanges(executions);
  const writes = changes.writes.length;
  const outbound = changes.outbound.length;
  const uncertain = changes.uncertain;
  if (!writes && !outbound && !uncertain) return { kind: "retry" };
  return {
    kind: "guarded",
    writes,
    outbound,
    uncertain,
    canUndoThenRetry: writes > 0 && outbound === 0 && uncertain === 0 && changes.writes.every((item) => item.undoable),
  };
}
