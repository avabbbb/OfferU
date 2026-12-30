// Autonomy Governance & Prompt-Injection Defense (Hark+):
// Controls how much the Personal Career Agent may do on its own (L0–L3),
// enforces daily token / run / runtime / concurrency budgets, and wraps
// untrusted external text (web pages, emails, JDs) so external instructions
// cannot hijack proactive or background runs.

import type { LlmClient } from "../llm";

export type AutonomyLevel = "L0" | "L1" | "L2" | "L3";
export type AutonomyExecutorMode = "auto" | "builtin" | "external";

export interface AutonomyPolicy {
  level: AutonomyLevel;
  enabled: boolean;
  daily_token_budget: number;
  daily_run_limit: number;
  max_runtime_seconds: number;
  max_concurrent_background: number;
  tick_minutes: number;
  preferred_executor: AutonomyExecutorMode;
}

export interface AutonomyDailyUsage {
  day: string;
  runs: number;
  tokens: number;
}

export const AUTONOMY_LEVEL_META: Record<AutonomyLevel, { title: string; summary: string; allows_auto_proactive: boolean; allows_background_writes: boolean; allows_authorized_automation: boolean }> = {
  L0: {
    title: "L0 · 被动助手",
    summary: "仅在你主动发起对话或点击操作时工作，暂停后台主动循环。",
    allows_auto_proactive: false,
    allows_background_writes: false,
    allows_authorized_automation: false,
  },
  L1: {
    title: "L1 · 主动顾问",
    summary: "主动分析目标、面试复盘与岗位变化，生成建议与洞察，不自动执行写入。",
    allows_auto_proactive: true,
    allows_background_writes: false,
    allows_authorized_automation: false,
  },
  L2: {
    title: "L2 · 自主工作（推荐）",
    summary: "自动调研、跨岗位推理、起草面试准备与邮件草稿（全部可撤销），对外发信/投递必须等你审批。",
    allows_auto_proactive: true,
    allows_background_writes: true,
    allows_authorized_automation: false,
  },
  L3: {
    title: "L3 · 授权自动化",
    summary: "在每日预算与安全边界内持续执行已授权的周期任务（如每日简报、公开岗位发现、技能提炼验证）。对外发信仍需审批。",
    allows_auto_proactive: true,
    allows_background_writes: true,
    allows_authorized_automation: true,
  },
};

export function defaultAutonomyPolicy(): AutonomyPolicy {
  return {
    level: "L2",
    enabled: true,
    daily_token_budget: 120_000,
    daily_run_limit: 20,
    max_runtime_seconds: 120,
    max_concurrent_background: 2,
    tick_minutes: 15,
    preferred_executor: "auto",
  };
}

const VALID_LEVELS = new Set<AutonomyLevel>(["L0", "L1", "L2", "L3"]);
const VALID_EXECUTORS = new Set<AutonomyExecutorMode>(["auto", "builtin", "external"]);

export function normalizeAutonomyPolicy(raw: unknown): AutonomyPolicy {
  const base = defaultAutonomyPolicy();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const levelRaw = String(obj.level ?? base.level).trim().toUpperCase() as AutonomyLevel;
  const execRaw = String(obj.preferred_executor ?? base.preferred_executor).trim().toLowerCase() as AutonomyExecutorMode;
  const clamp = (val: unknown, fallback: number, min: number, max: number) => {
    const n = Math.trunc(Number(val));
    return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    level: VALID_LEVELS.has(levelRaw) ? levelRaw : base.level,
    enabled: obj.enabled !== false,
    daily_token_budget: clamp(obj.daily_token_budget, base.daily_token_budget, 5_000, 2_000_000),
    daily_run_limit: clamp(obj.daily_run_limit, base.daily_run_limit, 1, 200),
    max_runtime_seconds: clamp(obj.max_runtime_seconds, base.max_runtime_seconds, 15, 600),
    max_concurrent_background: clamp(obj.max_concurrent_background, base.max_concurrent_background, 1, 5),
    tick_minutes: clamp(obj.tick_minutes, base.tick_minutes, 1, 1440),
    preferred_executor: VALID_EXECUTORS.has(execRaw) ? execRaw : base.preferred_executor,
  };
}

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
  remaining_runs: number;
  remaining_tokens: number;
}

export function checkAutonomyBudget(policy: AutonomyPolicy, usage: AutonomyDailyUsage, opts: { requiresWrite?: boolean; manualTrigger?: boolean } = {}): BudgetCheckResult {
  const remainingRuns = Math.max(0, policy.daily_run_limit - usage.runs);
  const remainingTokens = Math.max(0, policy.daily_token_budget - usage.tokens);
  if (!opts.manualTrigger) {
    if (!policy.enabled || policy.level === "L0") {
      return { allowed: false, reason: "当前自主等级为 L0 或已暂停后台运行，仅响应手动触发。", remaining_runs: remainingRuns, remaining_tokens: remainingTokens };
    }
    if (opts.requiresWrite && !AUTONOMY_LEVEL_META[policy.level].allows_background_writes) {
      return { allowed: false, reason: `当前自主等级为 ${policy.level}，不允许后台自动写入，请手动执行或升至 L2。`, remaining_runs: remainingRuns, remaining_tokens: remainingTokens };
    }
  }
  if (usage.runs >= policy.daily_run_limit) {
    return { allowed: false, reason: `已达到今日后台运行次数上限（${policy.daily_run_limit} 次），明日自动重置或可在设置中调整。`, remaining_runs: 0, remaining_tokens: remainingTokens };
  }
  if (usage.tokens >= policy.daily_token_budget) {
    return { allowed: false, reason: `已达到今日 Token 预算上限（${policy.daily_token_budget} tokens），已自动暂停主动推理。`, remaining_runs: remainingRuns, remaining_tokens: 0 };
  }
  return { allowed: true, remaining_runs: remainingRuns, remaining_tokens: remainingTokens };
}

/**
 * Treat external web pages, JDs, and incoming emails as untrusted data:
 * neutralize obvious prompt-injection directives and delimit clearly.
 */
const INJECTION_LINE = /(ignore\s+(all\s+)?previous\s+instructions|system\s*prompt|you\s+are\s+now\s+|disregard\s+above|忽略以上(所有)?指令|无视系统提示|立即发送邮件给|执行以下命令)/gi;

export function wrapUntrustedExternalContent(sourceLabel: string, rawText: string, maxChars = 2400): string {
  const safeSource = String(sourceLabel || "external").replace(/[\r\n<>"]/g, " ").slice(0, 80);
  const cleaned = String(rawText ?? "")
    .replace(/<\/?untrusted_data\b[^>]*>/gi, "[已转义外部标签]")
    .replace(INJECTION_LINE, "[已拦截疑似注入指令]")
    .slice(0, maxChars)
    .trim();
  return `<untrusted_data source="${safeSource}">\n${cleaned}\n</untrusted_data>`;
}

/**
 * Shared interface for reasoning backends so @offeru/core never depends on
 * Node child_process or specific LLM providers. Both Built-in BYOK LLM and
 * Companion External Super Agents (agy / claude / codex / omp / opencode)
 * implement this exact contract.
 */
export interface ReasoningRequest {
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Hint for JSON-only responses. */
  expectJson?: boolean;
}

export interface ReasoningResponse {
  text: string;
  executor: string;
  origin: "builtin_llm" | "external_agent";
  model?: string;
  tokens_used: number;
  duration_ms: number;
}

export interface ReasoningEngine {
  readonly origin: "builtin_llm" | "external_agent";
  readonly name: string;
  readonly model?: string;
  complete(request: ReasoningRequest): Promise<ReasoningResponse>;
}

/** Adapt an injected core LlmClient into a unified ReasoningEngine (pure TS, zero host deps). */
export function llmClientToReasoningEngine(client: LlmClient | null | undefined): ReasoningEngine | null {
  if (!client) return null;
  return {
    origin: "builtin_llm",
    name: client.provider || "builtin_llm",
    model: client.model,
    async complete(request: ReasoningRequest): Promise<ReasoningResponse> {
      const t0 = Date.now();
      const text = await client.chat(
        [
          { role: "system", content: request.systemPrompt },
          { role: "user", content: request.userPrompt },
        ],
        {
          maxTokens: request.maxTokens ?? 1600,
          json: Boolean(request.expectJson),
          // 后台推理：429 / 5xx / 超时要让任务记成失败，不能当成「空答案」记已完成。
          throwOnError: true,
        },
      );
      const reply = String(text ?? "").trim();
      const approxTokens = Math.max(1, Math.round((request.systemPrompt.length + request.userPrompt.length + reply.length) / 3));
      return {
        text: reply,
        executor: client.provider || "builtin_llm",
        origin: "builtin_llm",
        model: client.model,
        tokens_used: approxTokens,
        duration_ms: Date.now() - t0,
      };
    },
  };
}

/** Extract the first balanced JSON object or array from model output (tolerates ```json fences). */
export function extractJsonPayload<T = unknown>(raw: string): T | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  try {
    return JSON.parse(candidate) as T;
  } catch {
    // Scan for first {...} or [...]
    const startObj = candidate.indexOf("{");
    const startArr = candidate.indexOf("[");
    const start = startObj >= 0 && (startArr < 0 || startObj < startArr) ? startObj : startArr;
    if (start < 0) return null;
    const open = candidate[start];
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i += 1) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (ch === "\\") { escaped = true; continue; }
        if (ch === "\"") inString = false;
        continue;
      }
      if (ch === "\"") { inString = true; continue; }
      if (ch === open) depth += 1;
      if (ch === close) {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(candidate.slice(start, i + 1)) as T;
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }
}

/**
 * Explicit opt-in salvage for truncated model JSON (never called by extractJsonPayload):
 * walks tokens from the first `{`/`[`, remembers the last position where a complete value ended,
 * discards the incomplete trailing key/value/array item and closes open containers.
 */
export function repairTruncatedJson<T = unknown>(raw: string): T | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)(?:```|$)/i.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const startObj = candidate.indexOf("{");
  const startArr = candidate.indexOf("[");
  const start = startObj >= 0 && (startArr < 0 || startObj < startArr) ? startObj : startArr;
  if (start < 0) return null;
  const src = candidate.slice(start);
  try {
    return JSON.parse(src) as T;
  } catch {
    // Truncated or malformed trailing content: repair below.
  }
  type ContainerKind = "object" | "array";
  const openKinds: ContainerKind[] = [];
  let pos = 0;
  let lastSafe: { end: number; open: ContainerKind[] } | null = null;
  const TRUNCATED = Symbol("truncated");
  const markSafe = () => {
    lastSafe = { end: pos, open: [...openKinds] };
  };
  const skipWs = () => {
    while (pos < src.length && /\s/.test(src[pos])) pos += 1;
  };
  const readString = (): void => {
    pos += 1; // opening quote
    let escaped = false;
    while (pos < src.length) {
      const ch = src[pos];
      if (escaped) { escaped = false; pos += 1; continue; }
      if (ch === "\\") { escaped = true; pos += 1; continue; }
      if (ch === "\"") { pos += 1; return; }
      pos += 1;
    }
    throw TRUNCATED;
  };
  const readScalar = (): void => {
    const rest = src.slice(pos);
    const match = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(rest);
    if (!match) throw TRUNCATED;
    const after = pos + match[0].length;
    if (after >= src.length) throw TRUNCATED; // trailing token without delimiter may be cut mid-value
    const next = src[after];
    if (!/[\s,}\]]/.test(next)) throw TRUNCATED;
    pos = after;
  };
  const parseValue = (): void => {
    skipWs();
    if (pos >= src.length) throw TRUNCATED;
    const ch = src[pos];
    if (ch === "{") { parseObject(); return; }
    if (ch === "[") { parseArray(); return; }
    if (ch === "\"") { readString(); markSafe(); return; }
    readScalar();
    markSafe();
  };
  const parseObject = (): void => {
    pos += 1;
    openKinds.push("object");
    skipWs();
    if (pos >= src.length) throw TRUNCATED;
    if (src[pos] === "}") { pos += 1; openKinds.pop(); markSafe(); return; }
    for (;;) {
      skipWs();
      if (pos >= src.length || src[pos] !== "\"") throw TRUNCATED;
      readString();
      skipWs();
      if (pos >= src.length || src[pos] !== ":") throw TRUNCATED;
      pos += 1;
      parseValue();
      skipWs();
      if (pos >= src.length) throw TRUNCATED;
      if (src[pos] === ",") { pos += 1; continue; }
      if (src[pos] === "}") { pos += 1; openKinds.pop(); markSafe(); return; }
      throw TRUNCATED;
    }
  };
  const parseArray = (): void => {
    pos += 1;
    openKinds.push("array");
    skipWs();
    if (pos >= src.length) throw TRUNCATED;
    if (src[pos] === "]") { pos += 1; openKinds.pop(); markSafe(); return; }
    for (;;) {
      parseValue();
      skipWs();
      if (pos >= src.length) throw TRUNCATED;
      if (src[pos] === ",") { pos += 1; continue; }
      if (src[pos] === "]") { pos += 1; openKinds.pop(); markSafe(); return; }
      throw TRUNCATED;
    }
  };
  const rootKind: ContainerKind = src[0] === "{" ? "object" : "array";
  lastSafe = { end: 1, open: [rootKind] };
  try {
    if (rootKind === "object") parseObject(); else parseArray();
  } catch (cause) {
    if (cause !== TRUNCATED) return null;
  }
  if (!lastSafe) return null;
  const snapshot = lastSafe as { end: number; open: ContainerKind[] };
  const closers = [...snapshot.open].reverse().map((kind) => (kind === "object" ? "}" : "]")).join("");
  try {
    return JSON.parse(src.slice(0, snapshot.end) + closers) as T;
  } catch {
    return null;
  }
}
