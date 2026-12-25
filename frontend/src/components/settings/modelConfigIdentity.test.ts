import { describe, expect, it } from "vitest";
import { displayNameForModel, formatModelTitle, initialDisplayName, isSameModelIdentity, providerIdForNewConfig } from "./modelConfigIdentity";

describe("模型配置的显示名称与服务标识", () => {
  it("显示名称跟随模型：有服务商显示名用显示名，否则用模型 ID，没选模型为空", () => {
    expect(displayNameForModel("deepseek-v4.1-flash", "DeepSeek V4.1 Flash")).toBe("DeepSeek V4.1 Flash");
    expect(displayNameForModel(" deepseek-chat ", "")).toBe("deepseek-chat");
    expect(displayNameForModel("deepseek-chat")).toBe("deepseek-chat");
    expect(displayNameForModel("", "DeepSeek")).toBe("");
  });

  it("打开已有配置：名称就是模型（忽略大小写与分隔符）时保留，旧的自定义名称换成模型 ID", () => {
    expect(initialDisplayName({ service_name: "DeepSeek-Chat", model: "deepseek_chat" })).toBe("DeepSeek-Chat");
    expect(initialDisplayName({ service_name: "api.deepseek.com", model: "deepseek-chat" })).toBe("deepseek-chat");
    expect(initialDisplayName({ service_name: "我的服务", model: "" })).toBe("我的服务");
  });

  it("新配置的服务标识取接口域名，不随模型显示名变化（与 Iris 以 Key 的 host 作分组一致）", () => {
    // 回归：PR #256 让 provider_id 跟着显示名（= 模型名）走，同一服务换模型就成了不同 provider，
    // 「禁用服务」、旧版按服务商映射 Key 都会错位。
    expect(providerIdForNewConfig("https://api.deepseek.com/v1")).toBe("api-deepseek-com");
    expect(providerIdForNewConfig("https://opencode.ai/inference/go/openai/v1")).toBe("opencode-ai");
    expect(providerIdForNewConfig("not a url")).toBe("custom");
    expect(providerIdForNewConfig("")).toBe("custom");
  });

  it("标题去重：显示名称与模型 ID 相同（忽略大小写与分隔符）时只渲染一次", () => {
    expect(isSameModelIdentity("deepseek-v4.1-flash", "deepseek-v4.1-flash")).toBe(true);
    expect(isSameModelIdentity("DeepSeek V4.1 Flash", "deepseek-v4.1-flash")).toBe(true);
    expect(isSameModelIdentity("OpenCode Go", "deepseek-v4.1-flash")).toBe(false);
    expect(formatModelTitle("deepseek-v4.1-flash", "deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash");
    expect(formatModelTitle("DeepSeek V4.1 Flash", "deepseek-v4.1-flash")).toBe("DeepSeek V4.1 Flash");
    expect(formatModelTitle("OpenCode Go", "deepseek-v4.1-flash")).toBe("OpenCode Go · deepseek-v4.1-flash");
    expect(formatModelTitle("", "deepseek-v4.1-flash")).toBe("deepseek-v4.1-flash");
    expect(formatModelTitle("OpenCode Go", "")).toBe("OpenCode Go");
  });
});
