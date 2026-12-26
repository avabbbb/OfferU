// Pure host-side high-risk classification and DB-authoritative approval preview.
// No node:*, React, or DOM imports: runs identically in Node companion and browser local-web.

import { DOC_KIND, EVENT_KIND, JOB_ORDER, JOB_STATUS, MEMORY_KIND, TYPE_LABEL, isRecordType, label } from "../labels";
import type { CoreStore, DocKind, EventKind, JobStatus, MemoryKind, RecordType, StoredRecord } from "../types";
import type { PermissionMode } from "./permission-mode";
import { normalizeArgs, type JsonSchema } from "../tools/schema";
import { TOOL_SPECS } from "../tools/specs";

export type HighRiskRule = "delete" | "job_status" | "main_resume" | "undo";
export type ApprovalPolicyKey = HighRiskRule | "external_send";

export interface ApprovalPolicyRow {
  label: string;
  highRisk: boolean;
  approval: { edit: boolean; full: boolean };
  summary: string;
}

/**
 * Single source of truth for permission policy (G09). Drives runtime classifyHighRisk /
 * needsApproval, prompt.ts permissionRules and AGENTS.md wording.
 */
export const APPROVAL_POLICY_TABLE: Record<ApprovalPolicyKey, ApprovalPolicyRow> = {
  delete: {
    label: "删除记录",
    highRisk: true,
    approval: { edit: true, full: true },
    summary: "edit / full 都弹确认卡",
  },
  main_resume: {
    label: "覆盖主简历",
    highRisk: true,
    approval: { edit: true, full: false },
    summary: "edit 弹确认卡，full 直接生效可撤销",
  },
  undo: {
    label: "撤销改动",
    highRisk: false,
    approval: { edit: false, full: false },
    summary: "直接执行并留可撤销回执，无需确认卡；助手只能撤销自己的改动",
  },
  job_status: {
    label: "投递状态",
    highRisk: true,
    approval: { edit: false, full: false },
    summary: "不弹确认卡：非终态向前直接生效，终态挂待确认项由用户确认；回退与终态解冻只有用户能做",
  },
  external_send: {
    label: "对外发送 / 提交网申",
    highRisk: true,
    approval: { edit: true, full: true },
    summary: "永远由用户本人确认",
  },
};

export function describePermissionRules(mode: PermissionMode): string {
  if (mode === "read_only") {
    return "- 当前权限档位：只读模式（read_only）。只允许读取与查证，不提供写工具；可结合 request_user_input 澄清问题，并把分析或建议文本直接放在回复里，等用户切到可修改权限后再执行写入。\n";
  }
  const row = APPROVAL_POLICY_TABLE;
  if (mode === "full") {
    return `- 当前权限档位：完全权限（full）。普通写入、修改岗位投递状态、覆盖主简历都直接生效（无需确认卡），用户可在「最近改动」里撤销，做完告诉用户改了什么；删除记录仍会弹确认卡（${row.delete.summary}），等用户批准后才执行；${row.undo.label}${row.undo.summary}；${row.external_send.label}：${row.external_send.summary}（不替用户直接对外发送邮件或提交网申）。\n`;
  }
  return `- 当前权限档位：可修改（edit）。普通写入会直接生效，用户可在「最近改动」里撤销，做完告诉用户改了什么；高风险操作中，删除记录会弹出确认卡，投递状态不弹确认卡（非终态向前直接生效，终态 offer / rejected / closed 只挂待确认项由用户确认，回退和终态解冻只有用户能做），覆盖主简历会弹出确认卡等待用户批准后才执行；助手 undo 直接生效并留可撤销回执，无需确认卡；对外发信 / 提交网申永远由用户确认。\n`;
}

export interface HighRiskClassification {
  highRisk: boolean;
  rule?: HighRiskRule;
  target?: StoredRecord | null;
}

export interface ApprovalPreview {
  tool: string;
  rule: HighRiskRule | null;
  action_label: string;
  preview_lines: string[];
  record_updated_at: string | null;
  reason?: string;
}

const DELETE_PREFIX: Record<RecordType, string> = {
  profile: "删除个人档案",
  memory: "删除记忆",
  job: "删除岗位",
  event: "删除事项",
  doc: "删除文档",
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasNumericId = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const trimReason = (args: Record<string, unknown>): string | undefined => {
  if (typeof args.reason !== "string") return undefined;
  const trimmed = args.reason.trim();
  return trimmed ? trimmed : undefined;
};

const compactText = (value: unknown, maxLen = 100): string => {
  const singleLine = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  const chars = [...singleLine];
  return chars.length > maxLen ? `${chars.slice(0, maxLen).join("")}…` : singleLine;
};

function formatValueSummary(value: unknown, maxLen = 80): string {
  if (value === null) return "null（清空）";
  if (typeof value === "string") return compactText(value, maxLen) || "（空字符串）";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return compactText(JSON.stringify(value), maxLen);
  } catch {
    return String(value);
  }
}

function formatJobStatusLabel(status: unknown): string {
  if (status === null) return "清空";
  if (typeof status !== "string" || !status) return "未设置";
  return JOB_STATUS[status as JobStatus] ?? status;
}

function formatJobStatusWithCode(status: unknown): string {
  if (status === null) return "已清空(null)";
  if (typeof status !== "string" || !status) return "未设置";
  const zh = JOB_STATUS[status as JobStatus];
  return zh ? `${zh}(${status})` : status;
}

function isMasterResume(record: StoredRecord | null): record is StoredRecord {
  return Boolean(record && record.kind === "resume" && (record.job_id === null || record.job_id === undefined));
}

async function lookupTarget(store: CoreStore, type: unknown, id: unknown): Promise<StoredRecord | null> {
  if (!isRecordType(type)) return null;
  if (hasNumericId(id)) return store.get(type, id);
  if (type === "profile") return store.first("profile");
  return null;
}

// The id fields of the gated TS-side tools (their full schemas live in tools/index, which imports half of core).
const nullableInt: JsonSchema = { anyOf: [{ type: "integer" }, { type: "null" }] };
const TS_GATED_SCHEMA: JsonSchema = { type: "object", properties: { id: nullableInt, doc_id: nullableInt } };

/** Classifier, preview, freshness and executor all read the schema-normalized args ("12" / " 12 " → 12). */
function gateArgs(toolName: string, rawArgs: unknown): Record<string, unknown> {
  const spec = TOOL_SPECS.find((item) => item.name === toolName);
  return normalizeArgs(spec?.inputSchema ?? TS_GATED_SCHEMA, isPlainObject(rawArgs) ? rawArgs : {});
}

const MEDIA_TOOLS = new Set(["set_resume_media", "import_media_asset"]);

/** The same lock set_resume_media honours: an untailored master resume. */
function isLockedOriginalResume(record: StoredRecord | null): record is StoredRecord {
  return isMasterResume(record)
    && !(typeof record.source_resume_id === "number" && record.source_resume_id > 0)
    && record.origin !== "tailored_copy";
}

/** The record a gated call acts on, read from the store (never from the model's words). */
async function gatedTarget(store: CoreStore, toolName: string, args: Record<string, unknown>): Promise<StoredRecord | null> {
  if (toolName === "career_schedule") return hasNumericId(args.id) ? store.get("doc", args.id) : null;
  if (MEDIA_TOOLS.has(toolName)) return hasNumericId(args.doc_id) ? store.get("doc", args.doc_id) : null;
  if (toolName === "undo") {
    const row = hasNumericId(args.change_id) ? await store.getChange(args.change_id) : null;
    return row ? store.get(row.type, row.record_id) : null;
  }
  return lookupTarget(store, args.type, args.id);
}

/** saved → applied → test → interview → offer, strictly forward; a job with no status counts as before saved. */
export function isForwardJobStatus(current: unknown, next: unknown): boolean {
  const nextIdx = JOB_ORDER.indexOf(next as JobStatus);
  if (nextIdx < 0) return false;
  if (current === undefined || current === null || current === "") return true;
  const curIdx = JOB_ORDER.indexOf(current as JobStatus);
  return curIdx >= 0 && nextIdx > curIdx;
}

/**
 * Whether a classified call waits for a card under this permission mode (AGENTS.md 权限原则, decided 2026-12-04):
 * internal writes apply directly with a change + undo; only deletes and overwriting the master resume ask.
 * edit (default) asks for delete / main_resume; full still asks before any delete; read_only never reaches a write.
 * job_status is still classified (so the card preview and inbox sync agree on direction) but never asks:
 * moving a job back, to rejected or to closed is an ordinary, undoable progress update.
 */
export function needsApproval(mode: PermissionMode, classified: HighRiskClassification): boolean {
  if (mode === "read_only" || !classified.rule) return false;
  const row = APPROVAL_POLICY_TABLE[classified.rule];
  if (!row) return false;
  return row.approval[mode];
}

/**
 * Determine whether a tool call is high risk (asks in `edit`; only `delete` still asks in `full`).
 * Only three host rules trigger confirmation:
 * 1. `delete` on any record type.
 * 2. `save` updating an existing `job` where `data.status` changes the stored status, except a forward move along
 *    saved → applied → test → interview → offer (the same direction inbox sync applies without a card).
 *    Moving to rejected / closed, moving backwards, or leaving offer / rejected / closed still asks.
 * 3. `save` overwriting an existing master resume (`doc` with `kind === "resume"` and no `job_id`, `id` provided).
 * The same effects reached through other tools ask too: `career_schedule action=delete` (delete),
 * `set_resume_media` / `import_media_asset` with `allow_original_edit` on the locked master resume
 * (main_resume), and every Agent `undo` (undo). Args are schema-normalized first ("12" → 12).
 */
export async function classifyHighRisk(
  store: CoreStore,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<HighRiskClassification> {
  const args = gateArgs(toolName, rawArgs);

  if (toolName === "delete" || (toolName === "career_schedule" && args.action === "delete")) {
    const target = await gatedTarget(store, toolName, args);
    return { highRisk: APPROVAL_POLICY_TABLE.delete.highRisk, rule: "delete", target };
  }

  if (toolName === "undo") {
    return { highRisk: APPROVAL_POLICY_TABLE.undo.highRisk, rule: "undo", target: await gatedTarget(store, toolName, args) };
  }

  if (MEDIA_TOOLS.has(toolName) && args.allow_original_edit === true) {
    const target = await gatedTarget(store, toolName, args);
    return isLockedOriginalResume(target) ? { highRisk: APPROVAL_POLICY_TABLE.main_resume.highRisk, rule: "main_resume", target } : { highRisk: false };
  }

  if (toolName !== "save") {
    return { highRisk: false };
  }

  const data = isPlainObject(args.data) ? args.data : {};
  const id = hasNumericId(args.id) ? args.id : undefined;

  if (args.type === "job") {
    if (id === undefined || !("status" in data) || data.status === undefined) {
      return { highRisk: false };
    }
    const target = await store.get("job", id);
    if (!target || data.status === target.status || isForwardJobStatus(target.status, data.status)) {
      return { highRisk: false };
    }
    return { highRisk: APPROVAL_POLICY_TABLE.job_status.highRisk, rule: "job_status", target };
  }

  if (args.type === "doc") {
    if (id === undefined) {
      return { highRisk: false };
    }
    const target = await store.get("doc", id);
    if (!isMasterResume(target)) {
      return { highRisk: false };
    }
    return { highRisk: APPROVAL_POLICY_TABLE.main_resume.highRisk, rule: "main_resume", target };
  }

  return { highRisk: false };
}

function recordSummaryLines(record: StoredRecord): string[] {
  const lines: string[] = [];
  if (record.type === "job") {
    lines.push(`岗位：${label(record)}`);
    if (record.status !== undefined) lines.push(`状态：${formatJobStatusWithCode(record.status)}`);
    if (typeof record.city === "string" && record.city.trim()) lines.push(`城市：${record.city.trim()}`);
    if (typeof record.url === "string" && record.url.trim()) lines.push(`链接：${compactText(record.url, 90)}`);
  } else if (record.type === "memory") {
    const kind = MEMORY_KIND[record.kind as MemoryKind] ?? (typeof record.kind === "string" ? record.kind : "记忆");
    lines.push(`类别：${kind}`);
    if (typeof record.title === "string" && record.title.trim()) lines.push(`标题：${compactText(record.title, 80)}`);
    if (typeof record.body === "string" && record.body.trim()) lines.push(`内容：${compactText(record.body, 100)}`);
    lines.push(`状态：${record.confirmed === false ? "待确认" : "已确认"}`);
  } else if (record.type === "doc") {
    const kind = DOC_KIND[record.kind as DocKind] ?? (typeof record.kind === "string" ? record.kind : "文档");
    lines.push(`类型：${kind}`);
    if (typeof record.title === "string" && record.title.trim()) lines.push(`标题：${compactText(record.title, 80)}`);
    lines.push(`归属：${record.job_id != null ? `岗位 #${record.job_id}` : "独立 / 主文档"}`);
    if (typeof record.body === "string" && record.body.trim()) lines.push(`正文摘要：${compactText(record.body, 100)}`);
  } else if (record.type === "event") {
    const kind = EVENT_KIND[record.kind as EventKind] ?? (typeof record.kind === "string" ? record.kind : "事项");
    lines.push(`类型：${kind}`);
    if (typeof record.title === "string" && record.title.trim()) lines.push(`标题：${compactText(record.title, 80)}`);
    if (typeof record.at === "string" && record.at.trim()) lines.push(`时间：${record.at.trim()}`);
    lines.push(`状态：${record.done ? "已完成" : "未完成"}`);
    if (record.job_id != null) lines.push(`关联岗位：#${record.job_id}`);
  } else if (record.type === "profile") {
    if (typeof record.name === "string" && record.name.trim()) lines.push(`姓名：${record.name.trim()}`);
    const edu = [record.school, record.major, record.degree].filter((v) => typeof v === "string" && v.trim()).join(" · ");
    if (edu) lines.push(`教育：${edu}`);
    if (typeof record.target === "string" && record.target.trim()) lines.push(`求职方向：${record.target.trim()}`);
    if (typeof record.city === "string" && record.city.trim()) lines.push(`城市：${record.city.trim()}`);
  }
  if (!lines.length) {
    lines.push(`记录：${TYPE_LABEL[record.type]} #${record.id}`);
  }
  return lines;
}

function buildDeletePreview(target: StoredRecord | null | undefined, args: Record<string, unknown>): { action_label: string; preview_lines: string[] } {
  const type = isRecordType(args.type) ? args.type : null;
  const id = hasNumericId(args.id) ? args.id : null;

  if (!target) {
    const typeText = type ? TYPE_LABEL[type] : String(args.type || "记录");
    const idSuffix = id !== null ? ` #${id}` : "";
    return {
      action_label: `删除${typeText}${id !== null ? `（#${id}）` : ""}`,
      preview_lines: [`目标记录不存在或已被移除（${typeText}${idSuffix}）`],
    };
  }

  const prefix = DELETE_PREFIX[target.type];
  if (target.type === "profile") {
    return {
      action_label: prefix,
      preview_lines: recordSummaryLines(target),
    };
  }

  const displayName = label(target);
  const fallbackName = target.type === "job" ? `岗位 #${target.id}` : `${TYPE_LABEL[target.type]} #${target.id}`;
  const actionLabel = displayName === fallbackName
    ? `${prefix}：#${target.id}`
    : `${prefix}：${displayName}（#${target.id}）`;

  return {
    action_label: actionLabel,
    preview_lines: recordSummaryLines(target),
  };
}

function buildJobStatusPreview(target: StoredRecord, data: Record<string, unknown>): { action_label: string; preview_lines: string[] } {
  const nameParts = [target.company, target.title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  const jobDisplay = nameParts.length ? `${nameParts.join(" · ")}（#${target.id}）` : `岗位（#${target.id}）`;

  const actionLabel = `把 ${jobDisplay} 的状态从 ${formatJobStatusLabel(target.status)} 改成 ${formatJobStatusLabel(data.status)}`;
  const lines = [`状态：${formatJobStatusWithCode(target.status)} → ${formatJobStatusWithCode(data.status)}`];

  const extraFields = Object.keys(data).filter((key) => key !== "status" && data[key] !== undefined);
  if (extraFields.length) {
    lines.push(`同时变更字段：${extraFields.join("、")}`);
  }
  return { action_label: actionLabel, preview_lines: lines };
}

function summarizeResumePatch(key: string, value: unknown): string {
  if (value === null) return `清空字段 ${key}（传入 null）`;
  if (key === "body" && typeof value === "string") {
    const chars = [...value].length;
    const snippet = compactText(value, 60) || "（空内容）";
    return `修改字段 body：${snippet}（共 ${chars} 字）`;
  }
  if (key === "resume" && isPlainObject(value)) {
    const sections = Array.isArray(value.sections) ? value.sections.length : null;
    return sections !== null
      ? `修改字段 resume（包含 ${sections} 个章节）`
      : `修改字段 resume：${formatValueSummary(value, 80)}`;
  }
  return `修改字段 ${key}：${formatValueSummary(value, 80)}`;
}

function buildMainResumePreview(target: StoredRecord, data: Record<string, unknown>): { action_label: string; preview_lines: string[] } {
  const title = typeof target.title === "string" && target.title.trim() ? target.title.trim() : DOC_KIND.resume;
  const actionLabel = `覆盖主简历：${title}（#${target.id}）`;
  const lines = Object.entries(data)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => summarizeResumePatch(key, value));

  if (!lines.length) {
    lines.push("未传入待修改字段（data 为空）");
  }
  return { action_label: actionLabel, preview_lines: lines };
}

async function buildUndoPreview(store: CoreStore, args: Record<string, unknown>): Promise<{ action_label: string; preview_lines: string[] }> {
  const id = hasNumericId(args.change_id) ? args.change_id : null;
  const row = id !== null ? await store.getChange(id) : null;
  if (!row) return { action_label: `撤销改动${id !== null ? ` #${id}` : ""}`, preview_lines: ["这条改动不存在"] };
  const what = `${TYPE_LABEL[row.type]} #${row.record_id}`;
  const effect = row.before === null ? `将删除${what}（撤销它的新建）`
    : row.after === null ? `将恢复已删除的${what}`
      : `将把${what}恢复到这次改动之前`;
  const lines = [`改动：${compactText(row.summary, 80)}（${row.actor}，${row.at}）`, effect];
  lines.push("助手只能撤销它自己做的改动；不是它做的，允许后也不会执行");
  if (row.undone_at) lines.push("这条改动已经撤销过了");
  return { action_label: `撤销改动 #${row.id}：${compactText(row.summary, 60)}`, preview_lines: lines };
}

function buildFallbackPreview(toolName: string, args: Record<string, unknown>): { action_label: string; preview_lines: string[] } {
  const safeName = toolName.trim() || "unknown";
  const entries = Object.entries(args).filter(([key, value]) => key !== "reason" && value !== undefined);
  const lines = entries.length
    ? entries.map(([key, value]) => `参数 ${key}：${formatValueSummary(value, 80)}`)
    : ["参数：（无）"];
  return {
    action_label: `执行工具：${safeName}`,
    preview_lines: lines,
  };
}

/**
 * Build a DB-authoritative preview for an approval card.
 * Record names, titles, and prior states are read exclusively from `store` so model arguments
 * or `reason` cannot spoof the host action label.
 */
export async function buildApprovalPreview(
  store: CoreStore,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<ApprovalPreview> {
  const args = gateArgs(toolName, rawArgs);
  const data = MEDIA_TOOLS.has(toolName)
    ? Object.fromEntries(Object.entries(args).filter(([key, value]) => !["doc_id", "allow_original_edit", "clone_title", "data_base64"].includes(key) && value !== null && value !== undefined))
    : isPlainObject(args.data) ? args.data : {};
  const reason = trimReason(args);
  const classified = await classifyHighRisk(store, toolName, args);

  let target: StoredRecord | null = classified.target ?? null;
  let content: { action_label: string; preview_lines: string[] };

  if (classified.rule === "delete") {
    content = buildDeletePreview(target, toolName === "career_schedule" ? { type: "doc", id: args.id } : args);
  } else if (classified.rule === "undo") {
    content = await buildUndoPreview(store, args);
  } else if (classified.rule === "job_status" && target) {
    content = buildJobStatusPreview(target, data);
  } else if (classified.rule === "main_resume" && target) {
    content = buildMainResumePreview(target, data);
  } else {
    if (!target) target = await gatedTarget(store, toolName, args);
    content = buildFallbackPreview(toolName, args);
  }

  return {
    tool: toolName,
    rule: classified.rule ?? null,
    action_label: content.action_label,
    preview_lines: content.preview_lines,
    record_updated_at: typeof target?.updated_at === "string" ? target.updated_at : null,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * Optimistic concurrency guard checked immediately before executing an approved high-risk call.
 * Reads the live record from `store` and rejects if it changed, was deleted, or appeared since card creation.
 */
export async function checkApprovalFreshness(
  store: CoreStore,
  toolName: string,
  rawArgs: Record<string, unknown>,
  expectedUpdatedAt: string | null,
): Promise<{ fresh: true } | { fresh: false; currentUpdatedAt: string | null; reason: string }> {
  const current = await gatedTarget(store, toolName, gateArgs(toolName, rawArgs));

  if (expectedUpdatedAt !== null) {
    if (!current) {
      return {
        fresh: false,
        currentUpdatedAt: null,
        reason: "目标记录在确认期间已被删除或不存在，请重新核对当前数据。",
      };
    }
    if (current.updated_at !== expectedUpdatedAt) {
      return {
        fresh: false,
        currentUpdatedAt: current.updated_at,
        reason: `目标记录在确认期间已被修改（版本由 ${expectedUpdatedAt} 变为 ${current.updated_at}），请重新读取最新记录后再决定。`,
      };
    }
    return { fresh: true };
  }

  if (current) {
    return {
      fresh: false,
      currentUpdatedAt: current.updated_at,
      reason: `目标记录在确认期间已被创建或恢复（当前版本 ${current.updated_at}），请重新读取最新记录后再决定。`,
    };
  }
  return { fresh: true };
}
