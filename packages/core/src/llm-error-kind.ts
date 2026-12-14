// 模型调用失败的结构化分类：{kind, detail}。前端按 kind 分支给文案，不再拿中文提示做正则。
//
// kind：
//   config      没配好（缺 Base URL / 缺模型名 / env: 变量没解析 / provider 被禁用 / 根本没配）→ 去设置
//   auth        Key 无效、过期、没权限、余额不足（401/403）→ 去设置换 Key；不重试
//   rate_limit  限流 429 → 稍后再试
//   timeout     超时、长时间没返回 → 稍后再试
//   upstream    模型服务 5xx / 过载 / 网关报错 → 稍后再试或换服务
//   unsupported 当前模型不支持这类输入（图片等）→ 换模型或去掉附件
//   other       其他
// 判定优先看结构（错误上带的 kind、HTTP 状态、CoreError code），最后才看文字，且限流 / 超时排在配置之前。

import { CoreError, isCoreError } from "./types";

export const LLM_ERROR_KINDS = ["config", "auth", "rate_limit", "timeout", "upstream", "unsupported", "other"] as const;
export type LlmErrorKind = (typeof LLM_ERROR_KINDS)[number];
export type LlmErrorInfo = { kind: LlmErrorKind; detail: string };

/** 配置层面的错误（解析设置失败），带着具体原因；kind 固定为 config。 */
export class LlmConfigError extends CoreError {
  readonly llmErrorKind = "config" as const;
  constructor(message: string) {
    super(message, "not_configured");
  }
}

const isKind = (value: unknown): value is LlmErrorKind => typeof value === "string" && (LLM_ERROR_KINDS as readonly string[]).includes(value);

function statusKind(status: number): LlmErrorKind | null {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "upstream";
  return null;
}

/** 只看文字时的兜底；顺序要紧：限流、超时、过载先于「模型 / Key」这类泛词。 */
export function classifyLlmMessage(message: string): LlmErrorKind {
  const text = String(message ?? "");
  if (/\b429\b|rate.?limit|too many requests|限流|请求过于频繁/i.test(text)) return "rate_limit";
  if (/timed? ?out|timeout|超时|秒没有返回|秒没有新内容|ETIMEDOUT/i.test(text)) return "timeout";
  if (/\b50[0-9]\b|\b52[0-9]\b|overloaded|过载|bad gateway|service unavailable|upstream/i.test(text)) return "upstream";
  if (/不支持图片|不支持(?:这种|该)?(?:输入|附件)|image input|vision|does not support image/i.test(text)) return "unsupported";
  if (/已被禁用|缺少\s*Base URL|Base URL 未配置|缺少模型名称|环境变量未解析|没配模型|还没有配置模型|not configured|未配置/i.test(text)) return "config";
  if (/\b40[13]\b|API.?Key 无效|认证失败|invalid.?api.?key|unauthori[sz]ed|forbidden|没有权限|Key 是否正确|余额不足|insufficient.?(?:balance|quota)|quota|billing/i.test(text)) return "auth";
  return "other";
}

/** 任意错误 → {kind, detail}。detail 是原始消息（调用方负责脱敏）。 */
export function classifyLlmError(cause: unknown): LlmErrorInfo {
  const detail = cause instanceof Error ? cause.message : String(cause ?? "");
  if (cause && typeof cause === "object") {
    const tagged = (cause as { llmErrorKind?: unknown }).llmErrorKind;
    if (isKind(tagged)) return { kind: tagged, detail };
    const status = (cause as { status?: unknown }).status;
    if (typeof status === "number") {
      const byStatus = statusKind(status);
      if (byStatus) return { kind: byStatus, detail };
    }
  }
  const byText = classifyLlmMessage(detail);
  if (byText !== "other") return { kind: byText, detail };
  if (isCoreError(cause)) {
    if (cause.code === "forbidden") return { kind: "auth", detail };
    if (cause.code === "not_configured") return { kind: "config", detail };
  }
  return { kind: "other", detail };
}

/** 不该重试、不该接着跑下一步的失败：Key 不对或者配置不对，重试只会一样失败。 */
export const isFatalLlmError = (cause: unknown): boolean => {
  const { kind } = classifyLlmError(cause);
  return kind === "auth" || kind === "config";
};
