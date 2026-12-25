import { normalizeProviderId } from "@offeru/core";

// BYOK 模型配置的「显示名称」与「服务标识」（provider_id）。
// - 显示名称跟随当前模型：有服务商返回的显示名就用，否则用模型 ID（PR #256）。
// - 服务标识取接口域名，与显示名称无关：同一个服务换模型仍是同一个 provider，
//   「禁用服务」和旧版按服务商映射 Key 才不会错位（对齐 Iris：Key 以 host 分组，模型单列）。

const compact = (value: string) => value.replace(/[\s._-]+/g, "").toLowerCase();

export function displayNameForModel(model: string, modelName?: string): string {
  const id = model.trim();
  if (!id) return "";
  return (modelName || "").trim() || id;
}

/** 打开已有配置时的显示名称：名称本来就是模型就保留，旧的自定义名称换成模型 ID（模型列表加载后会换成服务商显示名）。 */
export function initialDisplayName(config: { service_name: string; model: string }): string {
  const model = config.model.trim();
  if (!model || compact(config.service_name) === compact(model)) return config.service_name;
  return model;
}

export function isSameModelIdentity(serviceName?: string, model?: string): boolean {
  const name = (serviceName || "").trim();
  const id = (model || "").trim();
  if (!name || !id) return false;
  return compact(name) === compact(id);
}

/** 模型卡片/状态摘要标题：显示名称与模型 ID 相同（忽略大小写与分隔符）时只渲染一次。 */
export function formatModelTitle(serviceName?: string, model?: string): string {
  const name = (serviceName || "").trim();
  const id = (model || "").trim();
  if (!name) return id;
  if (!id) return name;
  return isSameModelIdentity(name, id) ? name : `${name} · ${id}`;
}

export function providerIdForNewConfig(baseUrl: string): string {
  try {
    return normalizeProviderId(new URL(baseUrl.trim()).hostname);
  } catch {
    return "custom";
  }
}
