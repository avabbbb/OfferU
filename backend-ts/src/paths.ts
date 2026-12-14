import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** frontend/src-tauri/tauri.conf.json `identifier`: the desktop app keeps its data under this name. */
const APP_IDENTIFIER = "com.offeru.app";

/** Tauri's app_data_dir(): the OS data directory + the app identifier (what the packaged desktop app uses). */
export function appDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", APP_IDENTIFIER);
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), APP_IDENTIFIER);
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), APP_IDENTIFIER);
}

/**
 * Where data lives when OFFERU_DATA_DIR is not set, never relative to the cwd (a Lite user starting
 * `offeru start` from another folder, or an external Agent running `offeru tool` in its project,
 * must open the same database). Same choice as the desktop shell (lib.rs resolve_data_root):
 * a source checkout uses <repo>/backend-ts/.data (the desktop debug build), a bundled build
 * (offeru-lite, sidecar bundle) the OS app data directory (the packaged desktop app).
 */
export function defaultDataRoot(moduleFile: string = fileURLToPath(import.meta.url)): string {
  return /[\\/]backend-ts[\\/]src[\\/]paths\.ts$/.test(moduleFile) ? resolve(dirname(moduleFile), "../.data") : appDataDir();
}

/** The companion's data directory (Python store.data_dir): OFFERU_DATA_DIR, created on demand. */
export function dataDir(...parts: string[]): string {
  const dir = join(process.env.OFFERU_DATA_DIR || defaultDataRoot(), ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function dbPath(): string {
  if (process.env.OFFERU_DB_PATH) return process.env.OFFERU_DB_PATH;
  return join(dataDir(), "offeru.db");
}
