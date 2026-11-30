import { dataSafetyApi } from "@/lib/api";

/** Download every local record as offeru-data-<stamp>.json; returns how many records went out. */
export async function downloadUserDataExport(): Promise<number> {
  const payload = await dataSafetyApi.exportUserData();
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = window.URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  const stamp = new Date().toISOString().replace(/[T:.Z]/g, "-").replace(/-+$/, "");
  anchor.href = url;
  anchor.download = `offeru-data-${stamp}.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.URL.revokeObjectURL(url);
  return Object.values(payload.counts || {}).reduce((sum, count) => sum + Number(count || 0), 0);
}

/** localStorage keys that are this browser's pairing with a companion (offeru start / start --web), not a preference: never exported or restored. */
const DEVICE_KEYS = new Set(["offeru.ui_token", "offeru.local_bridge_token", "offeru.local_bridge_auth"]);
const isPref = (key: string) => (key.startsWith("offeru.") || key.startsWith("offeru_")) && !DEVICE_KEYS.has(key);

/** Interface preferences (jobs view, hints, panel widths, onboarding…) for 「导出全部数据」 → .offeru/config/ui.json. */
export function collectUiPrefs(storage: Storage | undefined = globalThis.localStorage): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; storage && i < storage.length; i += 1) {
      const key = storage.key(i);
      const value = key ? storage.getItem(key) : null;
      if (key && value !== null && isPref(key)) out[key] = value;
    }
  } catch {
    // private mode: no preferences to carry
  }
  return out;
}

/** Puts imported preferences back; returns how many. */
export function applyUiPrefs(prefs: Record<string, string> | null, storage: Storage | undefined = globalThis.localStorage): number {
  let count = 0;
  for (const [key, value] of Object.entries(prefs ?? {})) {
    if (!isPref(key)) continue;
    try {
      storage?.setItem(key, value);
      count += 1;
    } catch {
      // quota / private mode
    }
  }
  return count;
}

/** Hands a blob to the browser as a download. */
export function saveBlob(blob: Blob, name: string): void {
  const url = window.URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.URL.revokeObjectURL(url);
}
