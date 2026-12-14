import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CoreStore } from "@offeru/core";
import {
  RemoteRepo,
  S3BlobStore,
  SyncEngine,
  SyncError,
  isSyncError,
  pairingUrl,
  sealPairing,
  type FetchLike,
  type S3Config,
  type SyncResult,
  type SyncState,
  type SyncStateStore,
} from "@offeru/sync";

import { restoredSyncSettings, type SyncController, type SyncSettings, type SyncStatusView } from "./routes/sync";

/**
 * Node companion side of sync: settings and state live next to the SQLite
 * file, never anywhere else. sync.json holds the bucket credentials and the
 * passphrase (chmod 600); sync-state.json holds the three-way base and id map.
 */
type StoredConfig = S3Config & { passphrase: string };

/** tmp + rename: a process killed mid-write (desktop window closed) leaves the old file, never half of one. */
function writeAtomic(path: string, body: string, mode?: number): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, body, mode === undefined ? undefined : { mode });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

class FileStateStore implements SyncStateStore {
  constructor(private readonly path: string) {}

  /**
   * A damaged state file (written by an older version that was killed mid-write) is moved aside
   * and sync starts from an empty baseline: the first-sync path matches records by content and
   * never turns "not in the base" into deletions, so nothing is lost on either side.
   */
  async load(): Promise<SyncState | null> {
    if (!existsSync(this.path)) return null;
    const raw = readFileSync(this.path, "utf8");
    try {
      const state = JSON.parse(raw) as SyncState;
      if (state && typeof state === "object" && typeof state.device === "string" && state.uids && state.base) return state;
    } catch {
      // fall through
    }
    renameSync(this.path, `${this.path}.corrupt-${Date.now()}`);
    return null;
  }

  async save(state: SyncState): Promise<void> {
    writeAtomic(this.path, JSON.stringify(state));
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function mask(value: string): string {
  return value.length <= 6 ? "••••" : `${value.slice(0, 4)}••••${value.slice(-2)}`;
}

export class CompanionSync implements SyncController {
  private readonly configPath: string;
  private readonly state: FileStateStore;
  private running: Promise<{ result: unknown; status: SyncStatusView }> | null = null;
  private engine: { key: string; engine: SyncEngine } | null = null;
  private lastResult: SyncResult | null = null;
  private lastError: SyncStatusView["last_error"] = null;

  constructor(
    private readonly store: CoreStore,
    dir: string,
    private readonly options: { fetch?: FetchLike; kdfIterations?: number } = {},
  ) {
    mkdirSync(dir, { recursive: true });
    this.configPath = join(dir, "sync.json");
    this.state = new FileStateStore(join(dir, "sync-state.json"));
  }

  private readConfig(): StoredConfig | null {
    if (!existsSync(this.configPath)) return null;
    try {
      return JSON.parse(readFileSync(this.configPath, "utf8")) as StoredConfig;
    } catch {
      // Kept as it is (it holds the bucket secret): the user re-enters the settings to overwrite it.
      throw new SyncError("config", `同步设置文件 ${this.configPath} 已损坏，读不出来：请在设置里重新填写存储桶和口令`);
    }
  }

  private writeConfig(config: StoredConfig): void {
    writeAtomic(this.configPath, JSON.stringify(config, null, 2), 0o600);
    try {
      chmodSync(this.configPath, 0o600);
    } catch {
      // Windows: ACLs, not modes
    }
  }

  private blobs(config: StoredConfig): S3BlobStore {
    return new S3BlobStore(config, this.options.fetch);
  }

  private engineFor(config: StoredConfig): SyncEngine {
    const key = JSON.stringify(config);
    if (this.engine?.key !== key) {
      this.engine = {
        key,
        engine: new SyncEngine({
          store: this.store,
          blobs: this.blobs(config),
          state: this.state,
          passphrase: config.passphrase,
          kdfIterations: this.options.kdfIterations,
        }),
      };
    }
    return this.engine.engine;
  }

  async status(): Promise<SyncStatusView> {
    const config = this.readConfig();
    const state = await this.state.load();
    let pending: number | null = null;
    if (config) pending = (await this.engineFor(config).status()).pending;
    return {
      configured: Boolean(config),
      config: config
        ? {
          endpoint: config.endpoint ?? "",
          bucket: config.bucket,
          region: config.region,
          prefix: config.prefix ?? "",
          pathStyle: config.pathStyle ?? Boolean(config.endpoint),
          accessKeyId: mask(config.accessKeyId),
        }
        : null,
      syncing: Boolean(this.running),
      device: state?.device ?? null,
      last_sync_at: state?.last_sync_at ?? null,
      pending,
      last_result: this.lastResult,
      last_error: this.lastError,
    };
  }

  /** Validates by opening the repo (initializes an empty bucket, checks the passphrase on an existing one). */
  async configure(input: Record<string, unknown>): Promise<SyncStatusView> {
    if (input.clear === true) {
      rmSync(this.configPath, { force: true });
      this.engine = null;
      this.lastError = null;
      return this.status();
    }
    let previous: StoredConfig | null = null;
    try {
      previous = this.readConfig();
    } catch {
      // a damaged file is replaced by what the user enters now
    }
    const config: StoredConfig = {
      endpoint: text(input.endpoint) || undefined,
      bucket: text(input.bucket),
      region: text(input.region) || "auto",
      accessKeyId: text(input.accessKeyId) || previous?.accessKeyId || "",
      secretAccessKey: text(input.secretAccessKey) || previous?.secretAccessKey || "",
      prefix: text(input.prefix) || "offeru",
      pathStyle: typeof input.pathStyle === "boolean" ? input.pathStyle : undefined,
      passphrase: typeof input.passphrase === "string" && input.passphrase ? input.passphrase : previous?.passphrase ?? "",
    };
    if (config.passphrase.length < 8) throw new SyncError("config", "同步口令至少 8 个字符；它加密你的全部数据，丢了就解不开");
    await RemoteRepo.open(this.blobs(config), config.passphrase, { iterations: this.options.kdfIterations });
    this.writeConfig(config);
    this.engine = null;
    this.lastError = null;
    return this.status();
  }

  /**
   * `offeru sync pair`: a link for the web version carrying this bucket's settings, sealed with
   * the sync passphrase (packages/sync/src/pair.ts). Offline: configure already checked the bucket.
   * null when sync is not set up yet.
   */
  async pairing(origin: string, options: { now?: Date; ttlMs?: number } = {}): Promise<{ url: string; expires_at: string } | null> {
    const config = this.readConfig();
    if (!config) return null;
    const { passphrase, sessionToken: _token, ...bucket } = config;
    const { code, expires_at } = await sealPairing(bucket, passphrase, { ...options, iterations: this.options.kdfIterations });
    return { url: pairingUrl(origin, code), expires_at };
  }

  async exportSettings(): Promise<SyncSettings | null> {
    return this.readConfig();
  }

  async importSettings(input: Record<string, unknown>): Promise<void> {
    const config = restoredSyncSettings(input);
    this.writeConfig(config);
    this.engine = null;
    this.lastError = null;
  }

  syncNow(): Promise<{ result: unknown; status: SyncStatusView }> {
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(): Promise<{ result: unknown; status: SyncStatusView }> {
    const config = this.readConfig();
    if (!config) throw new SyncError("config", "还没有设置同步：先填存储桶和口令");
    try {
      this.lastResult = await this.engineFor(config).sync();
      this.lastError = null;
    } catch (error) {
      if (isSyncError(error)) this.lastError = { code: error.code, message: error.message, at: new Date().toISOString() };
      throw error;
    }
    const result = this.lastResult;
    this.running = null;
    return { result, status: await this.status() };
  }
}
