// Companion wiring for multi-source acquisition. Each slice registers its
// adapters here; the registry/service stay source-agnostic.

import type { DatabaseSync } from "node:sqlite";
import { defaultDataRoot } from "../../../paths";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  type AcquisitionSource,
  type AcquisitionSourceId,
  type CoreStore,
  type JobAcquisitionFetcher,
  type JobSourceAdapter,
} from "@offeru/core";

import { SqliteAcquisitionStateStore } from "../../../acquisition-state-store";
import { AtsAdapter } from "./adapters/ats";
import { BeisenAdapter } from "./adapters/beisen";
import { BossAdapter } from "./adapters/boss";
import { FeishuAdapter } from "./adapters/feishu";
import { MokaAdapter } from "./adapters/moka";
import { ShixisengAdapter } from "./adapters/shixiseng";
import { sharedBrowserPool } from "./browser/pool";
import { ATS_PLATFORMS } from "./catalogs/ats";
import { LoginStateBoardAdapter } from "./board/login-state-adapter";
import { BOSS_SITE_PROFILE } from "./board/profiles/boss";
import { JOB51_SITE_PROFILE } from "./board/profiles/job51";
import { LIEPIN_SITE_PROFILE } from "./board/profiles/liepin";
import { ZHILIAN_SITE_PROFILE } from "./board/profiles/zhilian";
import { BoardBrowserSidecar, PlaywrightBoardDriver } from "./board/sidecar";
import type { BoardSiteProfile, BoardSourceId } from "./board/types";

export interface AcquisitionRuntimeOptions {
  store: CoreStore;
  db: DatabaseSync;
  /** Present = Shixiseng is available in this deploy. */
  fetcher?: JobAcquisitionFetcher | null;
  /** Adapters registered by later slices (Beisen, Feishu, BOSS, ...). */
  adapters?: readonly JobSourceAdapter[];
  sourceEnabled: (id: AcquisitionSourceId) => boolean;
  consent: () => boolean | Promise<boolean>;
  now?: () => string;
  /** Per-source timeout; login boards with 10 paced pages need > 180s. */
  sourceTimeoutMs?: number;
  /** Root for profiles/ (default OFFERU_DATA_DIR, else the same default data directory as the database). */
  dataDir?: string;
  /** Test seam; defaults to a Playwright persistent-context sidecar. */
  boardSidecar?: BoardBrowserSidecar;
}

export interface AcquisitionRuntime {
  registry: AcquisitionSourceRegistry;
  state: SqliteAcquisitionStateStore;
  service: AcquisitionService;
  sidecar: BoardBrowserSidecar;
  boardProfile(source: BoardSourceId): BoardSiteProfile | null;
  sources(): AcquisitionSource[];
}

export function createAcquisitionRuntime(options: AcquisitionRuntimeOptions): AcquisitionRuntime {
  const registry = new AcquisitionSourceRegistry();
  if (options.fetcher) registry.register(new ShixisengAdapter(options.fetcher));
  registry.register(new BeisenAdapter());
  registry.register(new MokaAdapter());
  registry.register(new FeishuAdapter({ browserPool: sharedBrowserPool() }));
  for (const platform of ATS_PLATFORMS) {
    registry.register(new AtsAdapter(platform, platform === "ats_workday" ? { browserPool: sharedBrowserPool() } : {}));
  }
  const dataDir = options.dataDir ?? process.env.OFFERU_DATA_DIR ?? defaultDataRoot();
  const sidecar = options.boardSidecar ?? new BoardBrowserSidecar(dataDir, {
    // Liepin's search XHR body is not retained by CDP's Network domain; its
    // Playwright path is still the reliable one and did not trip a challenge.
    driverFor: (source) => source === "liepin" ? new PlaywrightBoardDriver() : undefined,
  });
  const profiles: Record<BoardSourceId, BoardSiteProfile> = {
    boss: BOSS_SITE_PROFILE,
    zhilian: ZHILIAN_SITE_PROFILE,
    job51: JOB51_SITE_PROFILE,
    liepin: LIEPIN_SITE_PROFILE,
  };
  registry.register(new BossAdapter(sidecar));
  registry.register(new LoginStateBoardAdapter(ZHILIAN_SITE_PROFILE, { sidecar }));
  registry.register(new LoginStateBoardAdapter(JOB51_SITE_PROFILE, { sidecar }));
  registry.register(new LoginStateBoardAdapter(LIEPIN_SITE_PROFILE, { sidecar }));
  for (const adapter of options.adapters ?? []) registry.register(adapter);

  const state = new SqliteAcquisitionStateStore(options.db);
  const service = new AcquisitionService({
    store: options.store,
    registry,
    state,
    consent: options.consent,
    sourceEnabled: options.sourceEnabled,
    now: options.now,
    sourceTimeoutMs: options.sourceTimeoutMs,
  });

  return {
    registry,
    state,
    service,
    sidecar,
    boardProfile: (source) => profiles[source] ?? null,
    sources: () => registry.list({ enabled: options.sourceEnabled }),
  };
}

/** Env switch reader shared by server/tests: default is the caller's default. */
export function envSourceEnabled(
  id: AcquisitionSourceId,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (id === "boss" || id === "zhilian" || id === "job51" || id === "liepin") {
    const key = `OFFERU_ENABLE_${id.toUpperCase()}`;
    const value = String(env[key] ?? "").trim().toLowerCase();
    return value === "1" || value === "true" || value === "on" || value === "yes";
  }
  if (id === "shixiseng") {
    const value = String(env.OFFERU_ENABLE_SHIXISENG ?? "").trim().toLowerCase();
    return value !== "0" && value !== "false" && value !== "off";
  }
  // Public sources are on by default, but each can still be switched off.
  const key = `OFFERU_ENABLE_${id.toUpperCase()}`;
  const value = String(env[key] ?? "").trim().toLowerCase();
  return !value || (value !== "0" && value !== "false" && value !== "off");
}
