// Pure host-side high-risk classification and DB-authoritative approval preview.
// No node:*, React, or DOM imports: runs identically in Node companion and browser local-web.

import { DOC_KIND, EVENT_KIND, JOB_ORDER, JOB_STATUS, MEMORY_KIND, TYPE_LABEL, isRecordType, label } from "../labels";
import { isOriginalMasterResume } from "../resume/master";
import { baseName, resolveStyle } from "../resume/style";

import type { CoreStore, DocKind, EventKind, JobStatus, MemoryKind, RecordType, StoredRecord } from "../types";
import type { PermissionMode } from "./permission-mode";

import { normalizeArgs, type JsonSchema } from "../tools/schema";
import { TOOL_SPECS } from "../tools/specs";

export type HighRiskRule = "delete" | "job_status" | "main_resume" | "acquisition" | "undo";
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
  acquisition: {
    label: "多来源采集",
    highRisk: true,
    approval: { edit: true, full: true },
    summary: "采集前确认来源与参数",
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

/**
 * Same id coercion as the tool argument validator (`tools/schema.ts`): integer-looking
 * strings, including "1.0", are accepted by the schema before the tool runs. Classification
 * must agree, otherwise a decimal-suffixed id skips the approval card. Ids are deliberately
 * stricter than the raw schema (positive and safe) because store ids are autoincrement.
 */
const NUMERIC_ID = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** Same numeric-string coercion as `tools/schema.ts` for number fields (photo_width / logo_height). */
const numberLike = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!NUMERIC_ID.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};
const normalizeId = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!NUMERIC_ID.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
};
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
  return isOriginalMasterResume(record);
}

async function lookupTarget(store: CoreStore, type: unknown, id: unknown): Promise<StoredRecord | null> {
  if (!isRecordType(type)) return null;
  const recordId = normalizeId(id);
  if (recordId !== null) return store.get(type, recordId);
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

/** The record a gated call acts on, read from the store (never from the model's words). */
async function gatedTarget(store: CoreStore, toolName: string, args: Record<string, unknown>): Promise<StoredRecord | null> {
  if (toolName === "career_schedule") return hasNumericId(args.id) ? store.get("doc", args.id) : null;
  if (MEDIA_TOOLS.has(toolName)) return hasNumericId(args.doc_id) ? store.get("doc", args.doc_id) : null;
  if (toolName === "undo") {
    const row = hasNumericId(args.change_id) ? await store.getChange(args.change_id) : null;
    return row ? store.get(row.type, row.record_id) : null;
  }
  if (toolName === "run_job_acquisition") return null;
  return lookupTarget(store, args.type, args.id);
}

/**
 * The record whose version guards an approval. Tools whose first argument is not a record
 * (`run_job_acquisition`) have no single target and skip the freshness check.
 */
export async function lookupTargetForTool(
  store: CoreStore,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<StoredRecord | null> {
  return gatedTarget(store, toolName, gateArgs(toolName, rawArgs));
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

  if (toolName === "run_job_acquisition") {
    return { highRisk: true, rule: "acquisition", target: null };
  }

  if (MEDIA_TOOLS.has(toolName) && args.allow_original_edit === true) {
    if (toolName === "import_media_asset" && args.kind !== "photo" && args.kind !== "school_logo") return { highRisk: false };
    const target = await gatedTarget(store, toolName, args);
    if (!isMasterResume(target) || !mediaWouldChange(target, toolName, args)) return { highRisk: false };
    return { highRisk: APPROVAL_POLICY_TABLE.main_resume.highRisk, rule: "main_resume", target };
  }

  if (toolName !== "save") {
    return { highRisk: false };
  }

  const data = isPlainObject(args.data) ? args.data : {};
  const id = normalizeId(args.id);

  if (args.type === "job") {
    if (id === null || !("status" in data) || data.status === undefined) {
      return { highRisk: false };
    }
    const target = await store.get("job", id);
    if (!target || data.status === target.status || isForwardJobStatus(target.status, data.status)) {
      return { highRisk: false };
    }
    return { highRisk: APPROVAL_POLICY_TABLE.job_status.highRisk, rule: "job_status", target };
  }

  if (args.type === "doc") {
    if (id === null) {
      return { highRisk: false };
    }
    const target = await store.get("doc", id);
    if (!isOriginalMasterResume(target)) {
      return { highRisk: false };
    }
    return { highRisk: APPROVAL_POLICY_TABLE.main_resume.highRisk, rule: "main_resume", target };
  }

  return { highRisk: false };
}

const SCHEDULE_CADENCE: Record<string, string> = {
  daily: "每天",
  weekdays: "工作日",
  weekly: "每周",
  interval_hours: "按小时",
};

function formatScheduleCadence(spec: Record<string, unknown>): string {
  const cadence = String(spec.cadence ?? "daily");
  const label = SCHEDULE_CADENCE[cadence] ?? cadence;
  if (cadence === "interval_hours") return `${label} · 每 ${Number(spec.interval_hours) || 6} 小时`;
  return `${label} · ${String(spec.time_of_day ?? "09:00")}`;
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
    if (record.kind === "note" && record.schedule_spec && typeof record.schedule_spec === "object") {
      const spec = record.schedule_spec as Record<string, unknown>;
      lines.push(`定时任务：${compactText(record.title ?? spec.instruction, 80)}`);
      lines.push(`频率：${formatScheduleCadence(spec)}`);
      lines.push(`状态：${spec.enabled === false ? "已暂停" : "启用"}`);
      return lines;
    }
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

const ACQUISITION_HIRE: Record<string, string> = { intern: "实习", campus: "校招", experienced: "社招", any: "不限" };

function buildAcquisitionPreview(args: Record<string, unknown>): { action_label: string; preview_lines: string[] } {
  const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : "（未填关键词）";
  const location = typeof args.location === "string" && args.location.trim() ? args.location.trim() : "不限城市";
  const hire = ACQUISITION_HIRE[String(args.hire_type ?? "any")] ?? "不限";
  const maxValue = numberLike(args.max_results);
  const max = maxValue !== null ? Math.trunc(maxValue) : 30;
  const ids = Array.isArray(args.source_ids) ? args.source_ids.map(String).filter(Boolean) : [];
  const includesLogin = ids.some((id) => ["boss", "zhilian", "job51", "liepin"].includes(id));
  return {
    action_label: `启动多来源岗位采集：${query}`,
    preview_lines: [
      `关键词：${query}`,
      `城市：${location} · 招聘类型：${hire}`,
      `来源：${ids.length ? ids.join("、") : "自动选源"} · 每个来源最多 ${max} 条`,
      ...(includesLogin ? ["登录态 / 风控来源：需要已开启并同意风险条款"] : []),
    ],
  };
}

function buildDeletePreview(target: StoredRecord | null | undefined, args: Record<string, unknown>): { action_label: string; preview_lines: string[] } {
  const type = isRecordType(args.type) ? args.type : null;
  const id = normalizeId(args.id);

  if (!target) {
    const typeText = type ? TYPE_LABEL[type] : String(args.type || "记录");
    const idSuffix = id !== null ? ` #${id}` : "";
    return {
      action_label: `删除${typeText}${id !== null ? `（#${id}）` : ""}`,
      preview_lines: [`目标记录不存在或已被移除（${typeText}${idSuffix}）`],
    };
  }

  const prefix = target.type === "doc" && target.kind === "note" && target.schedule_spec
    ? "删除定时任务"
    : DELETE_PREFIX[target.type];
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

const RESUME_FIELD_LABEL: Record<string, string> = {
  title: "标题",
  body: "正文",
  style: "样式",
  template: "模板",
  photo: "证件照",
  photo_file: "证件照文件",
  photo_shape: "证件照形状",
  photo_width: "证件照宽度（mm）",
  logo: "校徽",
  school_query: "校徽（按学校匹配）",
  school_logo_file: "校徽文件",
  logo_position: "校徽位置",
  logo_height: "校徽高度（mm）",
  link_style: "链接样式",
  kind: "素材类型",
  file_name: "文件名",
  url: "图片链接",
  data_base64: "内嵌图片数据",
};

const RESUME_STYLE_KEYS: Record<string, string> = {
  photo: "photo",
  photo_shape: "photoShape",
  photo_width: "photoWidth",
  logo: "logo",
  logo_position: "logoPosition",
  logo_height: "logoHeight",
  template: "template",
  link_style: "linkStyle",
};

function mediaWouldChange(target: StoredRecord, toolName: string, args: Record<string, unknown>): boolean {
  if (toolName === "import_media_asset") return args.kind === "photo" || args.kind === "school_logo";
  const style = resolveStyle(target.style, target.template);
  if (typeof args.template === "string" && args.template !== style.template) return true;
  if (typeof args.photo === "boolean" && args.photo !== style.photo) return true;
  if (typeof args.photo_file === "string" && args.photo_file.trim()) return true;
  if (typeof args.photo_shape === "string" && args.photo_shape !== style.photoShape) return true;
  const photoWidth = numberLike(args.photo_width);
  if (photoWidth !== null && photoWidth !== style.photoWidth) return true;
  if (typeof args.logo_position === "string" && args.logo_position !== style.logoPosition) return true;
  const logoHeight = numberLike(args.logo_height);
  if (logoHeight !== null && logoHeight !== style.logoHeight) return true;
  if (typeof args.link_style === "string" && args.link_style !== style.linkStyle) return true;
  if (typeof args.school_query === "string" && args.school_query.trim()) return true;
  if (args.logo === null || typeof args.logo === "string") {
    const next = typeof args.logo === "string" && args.logo.trim() ? baseName(args.logo.trim()) : null;
    const current = typeof style.logo === "string" && style.logo ? style.logo : null;
    if (next !== current) return true;
  }
  return false;
}

function buildMediaResumePreview(
  target: StoredRecord,
  toolName: string,
  args: Record<string, unknown>,
  profilePhoto: string | null,
): { action_label: string; preview_lines: string[] } {
  const title = typeof target.title === "string" && target.title.trim() ? target.title.trim() : DOC_KIND.resume;
  const actionLabel = `修改主简历：${title}（#${target.id}）`;
  const style = resolveStyle(target.style, target.template);
  const currentPhoto = typeof style.photoFile === "string" && style.photoFile ? style.photoFile : profilePhoto;
  const show = (value: unknown) => value === undefined || value === null || value === "" ? "未设置" : formatValueSummary(value, 80);
  const lines: string[] = [];
  const pair = (label: string, oldValue: unknown, newValue: unknown, force = false) => {
    const a = oldValue === undefined ? null : oldValue;
    const b = newValue === undefined ? null : newValue;
    if (!force && Object.is(a, b)) return;
    lines.push(`- 旧 ${label}：${show(oldValue)}`, `+ 新 ${label}：${show(newValue)}`);
  };

  if (toolName === "import_media_asset") {
    const kind = args.kind;
    const fileName = typeof args.file_name === "string" ? baseName(args.file_name.trim()) : "";
    if (kind === "photo") {
      pair("证件照", currentPhoto, fileName || "（导入的新照片）", true);
    } else if (kind === "school_logo") {
      const explicit = typeof args.school_logo_file === "string" && args.school_logo_file.trim() ? baseName(args.school_logo_file.trim()) : "";
      const nextLogo = explicit
        || fileName
        || (typeof args.school_query === "string" && args.school_query.trim() ? `按「${args.school_query.trim()}」从内置库匹配` : "（导入的新校徽）");
      pair("校徽", style.logo, nextLogo, true);
    }
    return { action_label: actionLabel, preview_lines: lines.length ? lines : ["未识别到可绑定的简历变更"] };
  }

  if (typeof args.template === "string") pair("模板", style.template, args.template);
  if (typeof args.photo === "boolean") pair("证件照显示", style.photo ? "显示" : "隐藏", args.photo ? "显示" : "隐藏");
  if (typeof args.photo_file === "string" && args.photo_file.trim()) pair("证件照", currentPhoto, baseName(args.photo_file.trim()));
  if (typeof args.photo_shape === "string") pair("证件照形状", style.photoShape ?? "默认", args.photo_shape);
  const photoWidth = numberLike(args.photo_width);
  if (photoWidth !== null) pair("证件照宽度（mm）", style.photoWidth ?? "默认", photoWidth);
  if (typeof args.school_query === "string" && args.school_query.trim()) {
    pair("校徽", style.logo, `按「${args.school_query.trim()}」从内置库匹配`, true);
  } else if (args.logo === null || typeof args.logo === "string") {
    const currentLogo = typeof style.logo === "string" && style.logo ? style.logo : null;
    const nextLogo = typeof args.logo === "string" && args.logo.trim() ? baseName(args.logo.trim()) : null;
    if (nextLogo !== null || currentLogo !== null) pair("校徽", currentLogo, nextLogo ?? "（移除校徽）");
  }
  if (typeof args.logo_position === "string") pair("校徽位置", style.logoPosition ?? "默认", args.logo_position);
  const logoHeight = numberLike(args.logo_height);
  if (logoHeight !== null) pair("校徽高度（mm）", style.logoHeight ?? "默认", logoHeight);
  if (typeof args.link_style === "string") pair("链接样式", style.linkStyle ?? "默认", args.link_style);

  return { action_label: actionLabel, preview_lines: lines.length ? lines : ["未传入待修改字段（参数为空）"] };
}

function buildMainResumePreview(target: StoredRecord, data: Record<string, unknown>): { action_label: string; preview_lines: string[] } {
  const title = typeof target.title === "string" && target.title.trim() ? target.title.trim() : DOC_KIND.resume;
  const actionLabel = `修改主简历：${title}（#${target.id}）`;
  const style = isPlainObject(target.style) ? target.style : {};
  const show = (value: unknown) => value === undefined ? "未设置" : formatValueSummary(value, 80);
  const lines = Object.entries(data)
    .filter(([, value]) => value !== undefined)
    .flatMap(([key, value]) => {
      const styleKey = RESUME_STYLE_KEYS[key];
      const oldValue = styleKey ? style[styleKey] : target[key];
      const fieldLabel = RESUME_FIELD_LABEL[key] ?? key;
      const shown = key === "data_base64" && typeof value === "string" && value.length > 0 ? "（内嵌图片数据）" : show(value);
      return [
        `- 旧 ${fieldLabel}：${show(oldValue)}`,
        `+ 新 ${fieldLabel}：${shown}`,
      ];
    });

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

  if (classified.rule === "acquisition") {
    content = buildAcquisitionPreview(args);
  } else if (classified.rule === "delete") {
    content = buildDeletePreview(target, toolName === "career_schedule" ? { type: "doc", id: args.id } : args);
  } else if (classified.rule === "undo") {
    content = await buildUndoPreview(store, args);
  } else if (classified.rule === "job_status" && target) {
    content = buildJobStatusPreview(target, data);
  } else if (classified.rule === "main_resume" && target) {
    if (toolName === "set_resume_media" || toolName === "import_media_asset") {
      const profile = await store.first("profile");
      content = buildMediaResumePreview(target, toolName, args, typeof profile?.photo === "string" ? profile.photo : null);
    } else {
      content = buildMainResumePreview(target, data);
    }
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
