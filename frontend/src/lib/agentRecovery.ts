import { classifyLlmMessage, type LlmErrorKind } from "@offeru/core";

export const MODEL_SETTINGS_ROUTE = "/settings?section=models";

export type AgentRecovery = { title: string; hint: string; configure: boolean };

// 后端在失败的 run 上带结构化的 error_kind；老后端或前端自己抛的错没有 kind 时，才按原文分类（限流 / 超时排在「模型 / Key」之前）。
const BY_KIND: Record<LlmErrorKind, AgentRecovery> = {
  config: { title: "模型服务还没配好", hint: "按上面的原因到「设置 › 模型服务」补全（Base URL、模型名、密钥或启用状态），测试连接后再试。你的任务内容已保留。", configure: true },
  auth: { title: "模型服务密钥不可用", hint: "密钥无效、过期、没有权限或余额不足。到「设置 › 模型服务」换一个能用的密钥并测试连接；这类错误不会自动重试。", configure: true },
  rate_limit: { title: "模型服务限流了", hint: "请求太频繁，等一会儿再试，或在模型配置里切换服务。任务不会自动重复执行。", configure: false },
  timeout: { title: "模型服务响应超时", hint: "这次等太久没有返回，稍后再试；一直超时可以换个更快的模型。任务不会自动重复执行。", configure: false },
  upstream: { title: "模型服务暂时不可用", hint: "模型服务那边出错或过载了，稍后再试，或在模型配置中切换服务。", configure: false },
  unsupported: { title: "当前模型不支持这类输入", hint: "换一个支持图片的模型，或去掉附件后再发。", configure: true },
  other: { title: "本次任务未完成", hint: "查看错误原因后再试；已保存的任务和操作记录会保留。", configure: false },
};

export function agentRecovery(message: string, kind?: string | null): AgentRecovery {
  if (/无法连接本地后端|Failed to fetch|NetworkError|本地服务|服务未启动/i.test(message)) {
    return { title: "OfferU 本地服务未连接", hint: "等待 Desktop 服务就绪后再试。你的任务内容已保留。", configure: false };
  }
  const known = kind && kind in BY_KIND ? (kind as LlmErrorKind) : null;
  return BY_KIND[known ?? classifyLlmMessage(message)];
}
