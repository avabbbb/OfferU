// Per-source browser profile directories. Always under the OfferU data dir,
// always 0700 where the OS supports it, and never inside the repo.

import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import type { BoardSourceId } from "./types";

export function boardProfileDir(dataDir: string, source: BoardSourceId): string {
  return join(dataDir, "profiles", source);
}

export function ensureBoardProfileDir(dataDir: string, source: BoardSourceId): string {
  const dir = boardProfileDir(dataDir, source);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows may ignore POSIX modes; ACL hardening is best-effort below.
  }
  if (process.platform === "win32") {
    try {
      const user = process.env.USERNAME;
      if (user) execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], { stdio: "ignore" });
    } catch {
      // Best-effort; the profile remains inside the user's data directory.
    }
  }
  return dir;
}

export function profileMode(dir: string): number {
  try {
    return statSync(dir).mode & 0o777;
  } catch {
    return 0;
  }
}

export function removeBoardProfileDir(dataDir: string, source: BoardSourceId): void {
  rmSync(boardProfileDir(dataDir, source), { recursive: true, force: true });
}
