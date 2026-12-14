import { describe, expect, it } from "vitest";

import { agentRecovery } from "./agentRecovery";

describe("agentRecovery 按错误类型给文案", () => {
  it.each([
    ["LLM 请求失败（HTTP 429，deepseek / deepseek-chat）：rate limit exceeded（已重试 2 次）", null, "模型服务限流了", false],
    ["模型 90 秒没有返回任何内容（已重试 2 次）", null, "模型服务响应超时", false],
    ["LLM 请求失败（HTTP 503，openai / gpt）：overloaded", null, "模型服务暂时不可用", false],
    ["当前模型可能不支持图片输入，请换一个支持视觉的模型", null, "当前模型不支持这类输入", true],
    ["LLM 认证失败（openai / gpt）：请检查 API Key 是否正确、是否过期。", null, "模型服务密钥不可用", true],
    ["当前激活的 LLM 配置缺少 Base URL（DeepSeek）。请在设置页面填写完整信息。", null, "模型服务还没配好", true],
    ["LLM provider「DeepSeek」已被禁用，请在设置中启用后再使用", null, "模型服务还没配好", true],
    // 后端给了 kind 就按 kind，不看文字
    ["模型返回了奇怪的东西", "rate_limit", "模型服务限流了", false],
  ])("%s", (message, kind, title, configure) => {
    const out = agentRecovery(message, kind);
    expect(out.title).toBe(title);
    expect(out.configure).toBe(configure);
  });
});
