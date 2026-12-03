import useSWR from "swr";
import { request } from "./api";

/** 系统配置读写（内置 Agent 默认权限等设置项共用）。 */
export const configApi = {
  get: () => request<any>("/api/config/"),
  update: (data: unknown) => request<any>("/api/config/", { method: "PUT", body: JSON.stringify(data) }),
};

/** 获取系统配置 */
export function useConfig() {
  return useSWR<any>("/api/config/", (path: string) => request<any>(path));
}

/** 更新系统配置 */
export async function updateConfig(data: unknown) {
  return request<any>("/api/config/", {
    method: "PUT",
    body: JSON.stringify(data),
  });
}
