import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dbPath } from "./paths";

let cached: string | null = null;
let cachedIngest: string | null = null;

export function tokenPath(): string {
  return join(dirname(dbPath()), "bridge_token");
}

export function ingestTokenPath(): string {
  return join(dirname(dbPath()), "ingest_token");
}

function readOrCreate(path: string): string {
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing.length >= 24) return existing;
  } catch {
    // create below
  }
  const token = randomBytes(32).toString("base64url");
  writeFileSync(path, token, { encoding: "utf8", mode: 0o600 });
  return token;
}

/** Local secret for the static showcase bridge; never an account credential. */
export function pairingToken(): string {
  cached ??= readOrCreate(tokenPath());
  return cached;
}

/** Separate local secret for browser-extension job ingestion; never an account credential. */
export function ingestToken(): string {
  cachedIngest ??= readOrCreate(ingestTokenPath());
  return cachedIngest;
}
