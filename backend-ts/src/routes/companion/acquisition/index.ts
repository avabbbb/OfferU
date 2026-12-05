// Companion wiring for multi-source acquisition. Each slice registers its
// adapters here; the registry/service stay source-agnostic.

import type { DatabaseSync } from "node:sqlite";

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
import { FeishuAdapter } from "./adapters/feishu";
import { MokaAdapter } from "./adapters/moka";
import { ShixisengAdapter } from "./adapters/shixiseng";
import { sharedBrowserPool } from "./browser/pool";
import { ATS_PLATFORMS } from "./catalogs/ats";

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
}

export interface AcquisitionRuntime {
  registry: AcquisitionSourceRegistry;
  state: SqliteAcquisitionStateStore;
  service: AcquisitionService;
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
  for (const adapter of options.adapters ?? []) registry.register(adapter);

  const state = new SqliteAcquisitionStateStore(options.db);
  const service = new AcquisitionService({
    store: options.store,
    registry,
    state,
    consent: options.consent,
    sourceEnabled: options.sourceEnabled,
    now: options.now,
  });

  return {
    registry,
    state,
    service,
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
