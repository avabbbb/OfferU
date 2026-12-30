import { isTauri } from "@tauri-apps/api/core";

import { resolveApiBase } from "@/lib/apiBase";
import { isCompanionServedRuntime } from "@/lib/local/mode";

const TOKEN_KEY = "offeru.ui_token";

/** Workbench served by an `offeru start` companion (same origin, probed /api/health or legacy port 8766). */
export function isLiteRuntime(): boolean {
  return !isTauri() && typeof window !== "undefined" && (isCompanionServedRuntime() || window.location.port === "8766");
}

export function liteToken(): string {
  return isLiteRuntime() ? window.localStorage.getItem(TOKEN_KEY) || "" : "";
}

export function saveLiteToken(token: string): void {
  window.localStorage.setItem(TOKEN_KEY, token);
}

/** Pre-auth code exchange for `offeru start` lite pairing (`#/pair/<code>`). */
export async function exchangeLitePairCode(code: string): Promise<string> {
  const res = await fetch(`${resolveApiBase()}/api/ui/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
    redirect: "error",
  });
  if (!res.ok) throw new Error("配对码无效或已过期");
  const data = (await res.json()) as { token?: string };
  if (!data?.token) throw new Error("配对响应缺少 token");
  return data.token;
}
