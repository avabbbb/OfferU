// Companion wiring for multi-source acquisition. Each slice registers its
// adapters here; the registry/service stay source-agnostic.

import type { DatabaseSync } from "node:sqlite";
import { defaultDataRoot } from "../../../paths";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  routeTenantTiers,
  type AcquisitionSource,
  type AcquisitionSourceId,
  type CoreStore,
  type JobAcquisitionFetcher,
  type JobSourceAdapter,
  type TierRoutingResult,
  type TierTenant,
} from "@offeru/core";

import { SqliteAcquisitionStateStore } from "../../../acquisition-state-store";
import { AtsAdapter } from "./adapters/ats";
import { BeisenAdapter } from "./adapters/beisen";
import { BossAdapter } from "./adapters/boss";
import { FeishuAdapter } from "./adapters/feishu";
import { MokaAdapter } from "./adapters/moka";
import { ShixisengAdapter } from "./adapters/shixiseng";
import { sharedBrowserPool } from "./browser/pool";
import { ATS_PLATFORMS, loadAtsTenants, type AtsPlatform, type AtsTenant } from "./catalogs/ats";
import { loadBeisenTenants, type BeisenTenant } from "./catalogs/beisen";
import { loadFeishuTenants, type FeishuTenant } from "./catalogs/feishu";
import { INDUSTRY_DIRECTORY } from "./catalogs/industry-directory";
import { loadMokaTenants, type MokaTenant } from "./catalogs/moka";
import { LoginStateBoardAdapter } from "./board/login-state-adapter";
import { BOSS_SITE_PROFILE } from "./board/profiles/boss";
import { JOB51_SITE_PROFILE } from "./board/profiles/job51";
import { LIEPIN_SITE_PROFILE } from "./board/profiles/liepin";
import { ZHILIAN_SITE_PROFILE } from "./board/profiles/zhilian";
import { BoardBrowserSidecar, PlaywrightBoardDriver } from "./board/sidecar";
import type { BoardSiteProfile, BoardSourceId } from "./board/types";

/** User-subscribed/pasted-URL tenant, shaped per source like the catalog rows. */
export interface TenantRoutingCustomTenant {
  key?: string;
  slug?: string;
  org?: string;
  siteId?: string;
  /** Moka: "social" | "campus"; Workday: career-site id. */
  site?: string;
  host?: string;
  region?: "us" | "eu";
  name?: string;
  industry?: string;
  custom?: boolean;
  pinned?: boolean;
  /** Nested parser output shape accepted as an alternative to flattened fields. */
  tenant?: {
    slug?: string;
    org?: string;
    siteId?: string;
    site?: string;
    host?: string;
    region?: "us" | "eu";
  };
}

export type TenantRoutingCursor =
  | string
  | null
  | Partial<Record<AcquisitionSourceId, string | null>>
  | ((sourceId: AcquisitionSourceId) => string | null | undefined);

export interface TenantRoutingConfig {
  preferred_industries?: readonly string[];
  expand_cross_industry?: boolean;
  /** Max tenants per source per run slice (default: all routed tenants). */
  budget?: number;
  tenant_budget?: number;
  custom_tenants?: Partial<Record<AcquisitionSourceId, readonly TenantRoutingCustomTenant[]>>;
  customTenants?: Partial<Record<AcquisitionSourceId, readonly TenantRoutingCustomTenant[]>>;
  disabled_tenants?: Partial<Record<AcquisitionSourceId, readonly string[]>>;
  disabledTenantKeys?: Partial<Record<AcquisitionSourceId, readonly string[]>>;
  /** Optional continuation cursor(s), e.g. backed by the config store. */
  cursor?: TenantRoutingCursor;
}

export type TenantRoutingConfigSource = TenantRoutingConfig | (() => TenantRoutingConfig);

export type TenantPreferencesConfig = Pick<
  TenantRoutingConfig,
  "preferred_industries" | "expand_cross_industry" | "budget" | "tenant_budget"
>;

export interface RoutedTenant extends TierTenant {
  key: string;
  source_id: AcquisitionSourceId;
  name: string;
  industry?: string;
  custom?: boolean;
  pinned?: boolean;
  /** Adapter-shaped tenant payload (catalog-specific fields only). */
  tenant: Record<string, unknown>;
}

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
  /** Optional two-tier tenant routing / industry preferences / per-run budget. */
  tenantRouting?: TenantRoutingConfigSource;
  /** Shorthand source for preferred industries + cross-industry expansion. */
  tenantPreferences?: TenantPreferencesConfig | (() => TenantPreferencesConfig);
  /** Shorthand per-run tenant budget per source (overrides config.budget). */
  tenantBudget?: number;
}

export interface AcquisitionRuntime {
  registry: AcquisitionSourceRegistry;
  state: SqliteAcquisitionStateStore;
  service: AcquisitionService;
  sidecar: BoardBrowserSidecar;
  boardProfile(source: BoardSourceId): BoardSiteProfile | null;
  sources(): AcquisitionSource[];
  /** Pure preview/computation of routed tenants for a source; cursor resumes slices. */
  tenantRoute(sourceId: AcquisitionSourceId, cursor?: string | null): TierRoutingResult<RoutedTenant>;
  /** Adapter-shaped tenants in routed order for the current slice. */
  orderedTenants(sourceId: AcquisitionSourceId, cursor?: string | null): Record<string, unknown>[];
}

type LooseTenant = Record<string, unknown>;

const PUBLIC_TENANT_SOURCES = new Set<AcquisitionSourceId>([
  "beisen",
  "feishu",
  "moka",
  ...ATS_PLATFORMS,
]);

const DIRECTORY_INDUSTRY_BY_SOURCE_KEY = new Map<string, string>();
for (const entry of INDUSTRY_DIRECTORY) {
  DIRECTORY_INDUSTRY_BY_SOURCE_KEY.set(`${entry.source_id}:${entry.key}`, entry.industry);
}

function catalogTenantKey(sourceId: AcquisitionSourceId, tenant: LooseTenant): string {
  const slug = typeof tenant.slug === "string" ? tenant.slug.trim() : "";
  const org = typeof tenant.org === "string" ? tenant.org.trim() : "";
  const siteId = typeof tenant.siteId === "string" ? tenant.siteId.trim() : "";
  const site = typeof tenant.site === "string" ? tenant.site.trim() : "";
  if (sourceId === "moka") return org && siteId ? `${org}/${siteId}` : "";
  if (sourceId === "ats_workday") return slug && site ? `${slug}:${site}` : "";
  return slug || org;
}

function defaultCatalogTenants(sourceId: AcquisitionSourceId): LooseTenant[] {
  switch (sourceId) {
    case "beisen":
      return loadBeisenTenants() as unknown as LooseTenant[];
    case "feishu":
      return loadFeishuTenants() as unknown as LooseTenant[];
    case "moka":
      return loadMokaTenants() as unknown as LooseTenant[];
    case "ats_greenhouse":
    case "ats_lever":
    case "ats_ashby":
    case "ats_workable":
    case "ats_smartrecruiters":
    case "ats_workday":
      return loadAtsTenants(sourceId as AtsPlatform) as unknown as LooseTenant[];
    default:
      return [];
  }
}

function fromCatalogTenant(sourceId: AcquisitionSourceId, tenant: LooseTenant): RoutedTenant | null {
  const key = catalogTenantKey(sourceId, tenant);
  if (!key) return null;
  const rawName = typeof tenant.name === "string" ? tenant.name.trim() : "";
  const industry = DIRECTORY_INDUSTRY_BY_SOURCE_KEY.get(`${sourceId}:${key}`);
  return {
    key,
    source_id: sourceId,
    name: rawName || key,
    ...(industry ? { industry } : {}),
    tenant,
  };
}

function normalizeCustomTenant(sourceId: AcquisitionSourceId, raw: TenantRoutingCustomTenant): RoutedTenant | null {
  if (!raw || typeof raw !== "object") return null;
  const keyText = String(raw.key ?? "").trim();
  const nested = raw.tenant && typeof raw.tenant === "object" ? raw.tenant : {};
  const slugInput = raw.slug ?? nested.slug;
  const orgInput = raw.org ?? nested.org;
  const siteIdInput = raw.siteId ?? nested.siteId;
  const siteInput = raw.site ?? nested.site;
  const hostInput = raw.host ?? nested.host;
  const regionInput = raw.region ?? nested.region;
  let tenant: LooseTenant;
  if (sourceId === "beisen" || sourceId === "feishu") {
    const slug = String(slugInput ?? keyText).trim();
    if (!slug) return null;
    tenant = { slug, name: String(raw.name ?? slug) };
  } else if (sourceId === "moka") {
    const org = String(orgInput ?? "").trim();
    const siteId = String(siteIdInput ?? "").trim();
    if (!org || !/^\d{1,20}$/.test(siteId)) return null;
    tenant = {
      org,
      siteId,
      name: String(raw.name ?? (keyText || `${org}/${siteId}`)),
      site: siteInput === "campus" ? "campus" : "social",
    };
  } else if (sourceId.startsWith("ats_")) {
    const keyParts = keyText.split(":");
    const slug = String(slugInput ?? "").trim()
      || (sourceId === "ats_workday" ? (keyParts[0] ?? "").trim() : keyText);
    if (!slug) return null;
    tenant = {
      platform: sourceId as AtsPlatform,
      slug,
      name: String(raw.name ?? slug),
    };
    if (hostInput) tenant.host = String(hostInput);
    if (sourceId === "ats_workday") {
      const site = String(siteInput ?? (keyParts.length > 1 ? keyParts.slice(1).join(":") : "")).trim();
      if (site) tenant.site = site;
      if (!tenant.host || !tenant.site) return null;
    }
    if (regionInput === "us" || regionInput === "eu") tenant.region = regionInput;
  } else {
    return null;
  }
  const derivedKey = catalogTenantKey(sourceId, tenant);
  const key = keyText || derivedKey;
  if (!key) return null;
  const custom = raw.custom !== false;
  const pinned = raw.pinned !== false;
  return {
    key,
    source_id: sourceId,
    name: String(raw.name ?? key),
    ...(raw.industry ? { industry: raw.industry } : {}),
    ...(custom ? { custom: true } : {}),
    ...(pinned ? { pinned: true } : {}),
    tenant,
  };
}

function readRoutingConfig(options: AcquisitionRuntimeOptions): { configured: boolean; config: TenantRoutingConfig } {
  const routing = typeof options.tenantRouting === "function" ? options.tenantRouting() : options.tenantRouting;
  const prefs = typeof options.tenantPreferences === "function" ? options.tenantPreferences() : options.tenantPreferences;
  const config: TenantRoutingConfig = {
    ...(prefs ?? {}),
    ...(routing ?? {}),
    preferred_industries: routing?.preferred_industries ?? prefs?.preferred_industries,
    expand_cross_industry: routing?.expand_cross_industry ?? prefs?.expand_cross_industry,
  };
  if (options.tenantBudget !== undefined) config.budget = options.tenantBudget;
  const configured = config.preferred_industries !== undefined
    || config.expand_cross_industry !== undefined
    || config.budget !== undefined
    || config.tenant_budget !== undefined
    || config.custom_tenants !== undefined
    || config.customTenants !== undefined
    || config.disabled_tenants !== undefined
    || config.disabledTenantKeys !== undefined;
  return { configured, config };
}

function disabledTenantSet(sourceId: AcquisitionSourceId, config: TenantRoutingConfig): Set<string> {
  const raw = config.disabled_tenants?.[sourceId] ?? config.disabledTenantKeys?.[sourceId] ?? [];
  const out = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

function isTenantDisabled(sourceId: AcquisitionSourceId, key: string, disabled: ReadonlySet<string>): boolean {
  if (!disabled.size) return false;
  return disabled.has(key) || disabled.has(`${sourceId}:${key}`);
}

function mergeCustomWithExisting(
  raw: TenantRoutingCustomTenant,
  existing: RoutedTenant | undefined,
): TenantRoutingCustomTenant {
  if (!existing) return raw;
  const tenant = existing.tenant;
  const textValue = (value: unknown): string | undefined => (
    typeof value === "string" && value.length > 0 ? value : undefined
  );
  return {
    ...raw,
    slug: raw.slug ?? textValue(tenant.slug),
    org: raw.org ?? textValue(tenant.org),
    siteId: raw.siteId ?? textValue(tenant.siteId),
    site: raw.site ?? textValue(tenant.site),
    host: raw.host ?? textValue(tenant.host),
    region: raw.region ?? (tenant.region === "us" || tenant.region === "eu" ? tenant.region : undefined),
    name: raw.name ?? existing.name,
    industry: raw.industry ?? existing.industry,
  };
}

function buildRoutedCatalog(sourceId: AcquisitionSourceId, config: TenantRoutingConfig): RoutedTenant[] {
  if (!PUBLIC_TENANT_SOURCES.has(sourceId)) return [];
  const disabled = disabledTenantSet(sourceId, config);
  const map = new Map<string, RoutedTenant>();
  for (const base of defaultCatalogTenants(sourceId)) {
    const item = fromCatalogTenant(sourceId, base);
    if (!item || isTenantDisabled(sourceId, item.key, disabled) || map.has(item.key)) continue;
    map.set(item.key, item);
  }
  const customList = config.custom_tenants?.[sourceId] ?? config.customTenants?.[sourceId] ?? [];
  for (const raw of customList) {
    const rawKey = typeof raw?.key === "string" ? raw.key.trim() : "";
    const existingForRaw = rawKey ? map.get(rawKey) : undefined;
    const item = normalizeCustomTenant(sourceId, mergeCustomWithExisting(raw, existingForRaw));
    if (!item || isTenantDisabled(sourceId, item.key, disabled)) continue;
    const existing = map.get(item.key);
    if (existing && !item.industry && existing.industry) item.industry = existing.industry;
    map.set(item.key, item);
  }
  return [...map.values()];
}

function routingCursorFor(
  sourceId: AcquisitionSourceId,
  config: TenantRoutingConfig,
  override?: string | null,
): string | null {
  if (override !== undefined) return override;
  const cursor = config.cursor;
  if (typeof cursor === "function") return cursor(sourceId) ?? null;
  if (typeof cursor === "string" || cursor === null) return cursor;
  if (cursor && typeof cursor === "object") return cursor[sourceId] ?? null;
  return null;
}

export function createAcquisitionRuntime(options: AcquisitionRuntimeOptions): AcquisitionRuntime {
  const routeFor = (sourceId: AcquisitionSourceId, cursorOverride?: string | null): TierRoutingResult<RoutedTenant> => {
    const { configured, config } = readRoutingConfig(options);
    const catalog = buildRoutedCatalog(sourceId, config);
    if (!configured) {
      // No routing configured: preserve the legacy catalog order with all
      // tenants available (adapters still receive a dynamic provider).
      return {
        tier1: [...catalog],
        tier2: [],
        ordered: [...catalog],
        next_cursor: null,
        total: catalog.length,
        tier1_count: catalog.length,
        tier2_count: 0,
      };
    }
    const rawBudget = config.budget ?? config.tenant_budget;
    const budget = typeof rawBudget === "number" && Number.isFinite(rawBudget)
      ? Math.max(0, Math.floor(rawBudget))
      : catalog.length;
    const preferredIndustries = config.preferred_industries ?? [];
    // With no explicit expansion flag, an empty preference list (e.g. only a
    // per-run budget or disabled tenant keys configured) still includes all
    // eligible catalog tenants through Tier 2 instead of starving the run.
    const expandCrossIndustry = config.expand_cross_industry === true
      || (config.expand_cross_industry === undefined && preferredIndustries.length === 0);
    return routeTenantTiers(catalog, {
      preferred_industries: preferredIndustries,
      expand_cross_industry: expandCrossIndustry,
      budget,
      cursor: routingCursorFor(sourceId, config, cursorOverride),
    });
  };
  const providerFor = <T>(sourceId: AcquisitionSourceId): (() => T[]) => () =>
    routeFor(sourceId).ordered.map((entry) => entry.tenant as T);

  const registry = new AcquisitionSourceRegistry();
  if (options.fetcher) registry.register(new ShixisengAdapter(options.fetcher));
  registry.register(new BeisenAdapter({ tenants: providerFor<BeisenTenant>("beisen") }));
  registry.register(new MokaAdapter({ tenants: providerFor<MokaTenant>("moka") }));
  registry.register(new FeishuAdapter({
    tenants: providerFor<FeishuTenant>("feishu"),
    browserPool: sharedBrowserPool(),
  }));
  for (const platform of ATS_PLATFORMS) {
    registry.register(new AtsAdapter(platform, {
      tenants: providerFor<AtsTenant>(platform),
      ...(platform === "ats_workday" ? { browserPool: sharedBrowserPool() } : {}),
    }));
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
    tenantRoute: (sourceId, cursor) => routeFor(sourceId, cursor),
    orderedTenants: (sourceId, cursor) => routeFor(sourceId, cursor).ordered.map((entry) => entry.tenant),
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
