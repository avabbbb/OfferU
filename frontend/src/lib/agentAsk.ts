// =============================================
// Agent Ask（结构化提问）类型与归一化
// =============================================

export type AgentPermissionMode = "read_only" | "edit" | "full";

export interface ApprovalCardItem {
  tool_call_id: string;
  tool: string;
  args: Record<string, unknown>;
  rule?: string | null;
  action_label: string;
  preview_lines: string[];
  record_updated_at?: string | null;
  reason?: string;
}

export interface AgentInputOption {
  option_id: string;
  label: string;
  description?: string;
  /** 推荐项会被预选 */
  recommended?: boolean;
}

export type AgentInputSelectionMode = "single" | "multiple";

export interface AgentInputRequestView {
  request_id: string;
  run_id: string;
  status: "pending" | "answered" | "cancelled" | "expired" | string;
  kind: "ask" | "approval";
  question: string;
  reason?: string;
  options: AgentInputOption[];
  allow_free_text: boolean;
  /** 互斥选项为 single（默认），可同时成立的选项为 multiple */
  selection_mode: AgentInputSelectionMode;
  min_selections: number;
  /** 0 表示不限；single 恒为 1 */
  max_selections: number;
  allow_skip: boolean;
  approval?: ApprovalCardItem[];
  created_at?: string;
}

export interface AgentInputAnswerBody {
  answer_id: string;
  selected_option_ids: string[];
  free_text: string;
  skipped?: boolean;
  decisions?: Record<string, "allow" | "deny">;
  /** Per-call approved overrides, whitelisted by tool on the host. */
  action_overrides?: Record<string, { mode?: "save_as_copy"; edited_args?: Record<string, unknown> }>;
}

export interface AgentInputAnswerResult {
  ok: boolean;
  duplicate?: boolean;
  request?: {
    request_id?: string;
    status?: string;
    answer?: {
      selected_option_ids?: string[];
      free_text?: string;
      decisions?: Record<string, "allow" | "deny">;
    };
    answered_at?: string;
  };
  run?: { id?: string; status?: string } & Record<string, unknown>;
  continuation?: { ok?: boolean; assistant_message?: string; errors?: string[] };
  errors?: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : value == null ? fallback : String(value);
}

function normalizeApprovalItem(raw: unknown, index: number): ApprovalCardItem {
  const item = asRecord(raw);
  const preview = Array.isArray(item.preview_lines)
    ? item.preview_lines.map((line) => asString(line)).filter(Boolean)
    : [];
  const reason = asString(item.reason).trim();
  const rule = item.rule === null ? null : asString(item.rule).trim() || null;
  const updatedAt = item.record_updated_at === null ? null : asString(item.record_updated_at).trim() || null;
  const tool = asString(item.tool);
  return {
    tool_call_id: asString(item.tool_call_id, `call_${index + 1}`),
    tool,
    args: asRecord(item.args),
    rule,
    action_label: asString(item.action_label, tool ? `执行 ${tool}` : "需要确认的操作"),
    preview_lines: preview,
    record_updated_at: updatedAt,
    ...(reason ? { reason } : {}),
  };
}

export function normalizeInputRequest(raw: unknown): AgentInputRequestView {
  const record = asRecord(raw);
  const kind: "ask" | "approval" = record.kind === "approval" ? "approval" : "ask";
  const options = Array.isArray(record.options ?? record.options_json)
    ? ((record.options ?? record.options_json) as unknown[])
    : [];
  const rawApproval = Array.isArray(record.approval) ? record.approval : null;
  const approval = kind === "approval"
    ? (rawApproval ?? []).map(normalizeApprovalItem)
    : undefined;
  return {
    request_id: asString(record.request_id ?? record.id),
    run_id: asString(record.run_id),
    status: asString(record.status, "pending"),
    kind,
    question: asString(record.question, kind === "approval" ? "这一步需要你确认" : ""),
    reason: asString(record.reason) || undefined,
    options: options.map((option, index) => {
      const item = asRecord(option);
      return {
        option_id: asString(item.option_id ?? item.id, `option_${index + 1}`),
        label: asString(item.label ?? item.title ?? item.option_id ?? item.id, `选项 ${index + 1}`),
        description: asString(item.description) || undefined,
        recommended: item.recommended === true || undefined,
      };
    }),
    allow_free_text: kind === "approval" ? record.allow_free_text !== false : Boolean(record.allow_free_text),
    selection_mode: kind === "approval" ? "single" : record.selection_mode === "multiple" ? "multiple" : "single",
    min_selections: kind === "approval" ? 0 : Math.max(0, Number(record.min_selections) || 0),
    max_selections:
      kind === "approval"
        ? 0
        : record.selection_mode === "multiple"
          ? Math.max(0, Number(record.max_selections) || 0)
          : 1,
    allow_skip: kind === "approval" ? false : record.allow_skip !== false,
    ...(approval ? { approval } : {}),
    created_at: asString(record.created_at) || undefined,
  };
}
