import useSWR from "swr";
import { request } from "./api";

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
