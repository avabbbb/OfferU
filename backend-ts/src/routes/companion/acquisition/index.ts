// Companion wiring for multi-source acquisition. Each slice registers its
// adapters here; the registry/service stay source-agnostic.

import type { DatabaseSync } from "node:sqlite";
import { defaultDataRoot } from "../../../paths";

import {
  AcquisitionService,
  AcquisitionSourceRegistry,
  routeTenantTiers,
  type AcquisitionRunContext,
  type AcquisitionSource,
  type AcquisitionSourceId,
  type ActionRequired,
  type AdapterFetchInput,
  type AdapterFetchResult,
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
import { validateTenantFields } from "./catalogs/url-parser";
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

/** Default per-run tenant budget so a large subscribed list cannot scan forever in one run. */
export const DEFAULT_PER_RUN_TENANT_BUDGET = 10;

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
  const candidate: Record<string, unknown> = {};
  if (sourceId === "beisen" || sourceId === "feishu") {
    candidate.slug = String(slugInput ?? "").trim();
  } else if (sourceId === "moka") {
    candidate.org = String(orgInput ?? "").trim();
    candidate.siteId = String(siteIdInput ?? "").trim();
    if (siteInput !== undefined && siteInput !== null) candidate.site = String(siteInput).trim();
  } else if (sourceId.startsWith("ats_")) {
    const keyParts = keyText.split(":");
    const slug = String(slugInput ?? "").trim()
      || (sourceId === "ats_workday" ? (keyParts[0] ?? "").trim() : keyText);
    candidate.slug = slug;
    if (hostInput !== undefined && hostInput !== null) candidate.host = String(hostInput).trim();
    if (sourceId === "ats_workday") {
      const site = String(siteInput ?? (keyParts.length > 1 ? keyParts.slice(1).join(":") : "")).trim();
      candidate.site = site;
    }
    if (regionInput !== undefined && regionInput !== null) candidate.region = regionInput;
  } else {
    return null;
  }
  // Validate persisted/dirty rows with the same strict platform rules used by
  // POST /api/acquisition/tenants; malformed SSRF-shaped tenants are dropped.
  const validationInput: Record<string, unknown> = { ...raw, ...nested, ...candidate };
  if (raw.name !== undefined) validationInput.name = raw.name;
  if (raw.industry !== undefined) validationInput.industry = raw.industry;
  const validated = validateTenantFields(sourceId, validationInput);
  if (!validated.ok) return null;
  const fields = validated.value.fields;
  let tenant: LooseTenant;
  const tenantName = validated.value.name ?? keyText ?? fields.slug ?? fields.org ?? "";
  if (sourceId === "beisen" || sourceId === "feishu") {
    if (!fields.slug) return null;
    tenant = { slug: fields.slug, name: tenantName || fields.slug };
  } else if (sourceId === "moka") {
    if (!fields.org || !fields.siteId) return null;
    tenant = {
      org: fields.org,
      siteId: fields.siteId,
      name: tenantName || `${fields.org}/${fields.siteId}`,
      site: fields.site === "campus" ? "campus" : "social",
    };
  } else {
    if (!fields.slug) return null;
    tenant = {
      platform: sourceId as AtsPlatform,
      slug: fields.slug,
      name: tenantName || fields.slug,
    };
    if (sourceId === "ats_workday") {
      if (!fields.host || !fields.site) return null;
      tenant.host = fields.host;
      tenant.site = fields.site;
    }
    if (sourceId === "ats_lever" && fields.region) tenant.region = fields.region;
  }
  const derivedKey = catalogTenantKey(sourceId, tenant);
  const key = keyText || derivedKey;
  if (!key) return null;
  const custom = raw.custom !== false;
  const pinned = raw.pinned !== false;
  return {
    key,
    source_id: sourceId,
    name: validated.value.name ?? key,
    ...(validated.value.industry ? { industry: validated.value.industry } : {}),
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

// Composite cursor used ONLY while tier routing is active with a Tier 2 slice
// in the current tenant budget window. It preserves each stage's raw adapter
// cursor independently so a deferred Tier 2 never loses pagination progress
// when Tier 1 satisfies max_results on an earlier run.
const ROUTED_CURSOR_PREFIX = "tiered-v1:";

interface RoutedCursorState {
  t1: string | null;
  t2: string | null;
  /** Tier-slice cursor (tier-v1:N) to resume on the next run. */
  r: string | null;
  /** True when `r` was explicitly stored (including null) by a routed run. */
  hasRoute: boolean;
}

function encodeRoutedCursor(state: { t1: string | null; t2: string | null; r: string | null }): string {
  const payload = JSON.stringify({ v: 1, t1: state.t1, t2: state.t2, r: state.r });
  return `${ROUTED_CURSOR_PREFIX}${Buffer.from(payload, "utf8").toString("base64url")}`;
}

function decodeRoutedCursor(raw: string | null | undefined): RoutedCursorState | null {
  if (typeof raw !== "string" || !raw.startsWith(ROUTED_CURSOR_PREFIX)) return null;
  const encoded = raw.slice(ROUTED_CURSOR_PREFIX.length);
  if (!encoded) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const t1 = typeof record.t1 === "string" && record.t1.length > 0 ? record.t1 : null;
    const t2 = typeof record.t2 === "string" && record.t2.length > 0 ? record.t2 : null;
    const hasRoute = Object.prototype.hasOwnProperty.call(record, "r");
    const r = typeof record.r === "string" && record.r.length > 0 ? record.r : null;
    return { t1, t2, r, hasRoute };
  } catch {
    return null;
  }
}

function nonEmptyCursor(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function deadlineReached(ctx: AcquisitionRunContext): boolean {
  const deadline = ctx.deadline_at;
  return typeof deadline === "number" && Number.isFinite(deadline) && Date.now() >= deadline;
}

function listActions(value: AdapterFetchResult["action_required"]): ActionRequired[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function mergeActions(first: ActionRequired[], second: ActionRequired[]): ActionRequired[] {
  const out: ActionRequired[] = [];
  const seen = new Set<string>();
  for (const action of [...first, ...second]) {
    if (!action || typeof action !== "object") continue;
    const key = `${action.source}\u0000${action.kind}\u0000${action.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(action);
  }
  return out;
}

function mergeStageStatus(
  first: AdapterFetchResult["status"] | null,
  second: AdapterFetchResult["status"],
): AdapterFetchResult["status"] {
  if (!first) return second;
  if (first === "failed" && second === "failed") return "failed";
  if (first === "waiting_user_action" || second === "waiting_user_action") return "waiting_user_action";
  if (first === "failed" || second === "failed" || first === "partial" || second === "partial") return "partial";
  return "completed";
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
      : DEFAULT_PER_RUN_TENANT_BUDGET;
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
  /**
   * Wrap a tenant-routed adapter with two-stage dispatch. Tier 1 tenants from
   * the current budget slice always run first; Tier 2 tenants are staged only
   * when Tier 1 underfills `max_results` and a deadline/signal still permits.
   * The shared stage list is safe because `fetch` calls are serialized per
   * wrapper; a dynamic provider still resolves normally outside a fetch.
   */
  const createTenantRoutedAdapter = <T>(
    sourceId: AcquisitionSourceId,
    build: (tenants: () => T[]) => JobSourceAdapter,
  ): JobSourceAdapter => {
    let stageTenants: LooseTenant[] | null = null;
    const defaultTenants = (): T[] =>
      routeFor(sourceId).ordered.map((entry) => entry.tenant as unknown as T);
    const tenants = (): T[] =>
      stageTenants !== null ? (stageTenants as unknown as T[]) : defaultTenants();
    const inner = build(tenants);
    let queue: Promise<void> = Promise.resolve();

    const fetchRouted = async (
      input: AdapterFetchInput,
      ctx: AcquisitionRunContext,
    ): Promise<AdapterFetchResult> => {
      const { configured, config } = readRoutingConfig(options);
      if (!configured) {
        // Legacy unconfigured routing: preserve the raw adapter cursor passthrough.
        const route = routeFor(sourceId);
        stageTenants = route.ordered.map((entry) => entry.tenant);
        try {
          return await inner.fetch(input, ctx);
        } finally {
          stageTenants = null;
        }
      }

      const decodedInput = decodeRoutedCursor(input.cursor);
      const startRouteCursor = decodedInput?.hasRoute
        ? decodedInput.r
        : routingCursorFor(sourceId, config);
      const route = routeFor(sourceId, startRouteCursor);
      const tier1Keys = new Set(route.tier1.map((entry) => entry.key));
      const orderedTier1 = route.ordered.filter((entry) => tier1Keys.has(entry.key));
      const orderedTier2 = route.ordered.filter((entry) => !tier1Keys.has(entry.key));
      const decodedT1 = decodedInput
        ? decodedInput.t1
        : (typeof input.cursor === "string" && input.cursor.length > 0 ? input.cursor : null);
      const decodedT2 = decodedInput ? decodedInput.t2 : null;

      const rawMax = Number(input.max_results);
      const maxResults = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 0;

      let tier1Ran = false;
      let tier1Result: AdapterFetchResult;
      if (orderedTier1.length > 0) {
        stageTenants = orderedTier1.map((entry) => entry.tenant);
        try {
          tier1Result = await inner.fetch({
            ...input,
            max_results: maxResults,
            cursor: decodedT1,
          }, ctx);
        } finally {
          stageTenants = null;
        }
        tier1Ran = true;
      } else {
        // Budget slice starts inside Tier 2; Tier 1 progress is untouched.
        tier1Result = { items: [], status: "completed", warnings: [], cursor: decodedT1 };
      }

      const tier1Items = Array.isArray(tier1Result.items) ? tier1Result.items.slice(0, maxResults) : [];
      const remaining = Math.max(0, maxResults - tier1Items.length);
      const signalAborted = Boolean(input.signal?.aborted || ctx.signal?.aborted);
      const deadlineHit = deadlineReached(ctx);
      let tier2Result: AdapterFetchResult | null = null;
      let tier2Skipped = false;
      if (remaining > 0 && orderedTier2.length > 0) {
        if (!signalAborted && !deadlineHit) {
          stageTenants = orderedTier2.map((entry) => entry.tenant);
          try {
            tier2Result = await inner.fetch({
              ...input,
              max_results: remaining,
              cursor: decodedT2,
            }, ctx);
          } finally {
            stageTenants = null;
          }
        } else {
          tier2Skipped = true;
        }
      }

      const tier1Cursor = nonEmptyCursor(tier1Result.cursor);
      const tier2Cursor = tier2Result ? nonEmptyCursor(tier2Result.cursor) : decodedT2;
      let finalResult: AdapterFetchResult;

      if (!tier2Result) {
        finalResult = {
          ...tier1Result,
          items: tier1Items,
        };
        if (tier2Skipped) {
          const baseStatus = tier1Result.status;
          finalResult.status = baseStatus === "failed"
            ? "failed"
            : baseStatus === "waiting_user_action"
              ? "waiting_user_action"
              : "partial";
          finalResult.has_more = true;
          if (deadlineHit) {
            const warnings = [...(finalResult.warnings ?? [])];
            if (!warnings.some((warning) => warning.includes("已接近本次采集时限"))) {
              warnings.push("已接近本次采集时限，提前返回已采集结果");
            }
            finalResult.warnings = warnings;
          }
        }
      } else {
        const tier2Items = Array.isArray(tier2Result.items) ? tier2Result.items.slice(0, remaining) : [];
        const items = [...tier1Items, ...tier2Items].slice(0, maxResults);
        const status = mergeStageStatus(tier1Ran ? tier1Result.status : null, tier2Result.status);
        const warnings: string[] = [];
        const warningSeen = new Set<string>();
        for (const warning of [...(tier1Result.warnings ?? []), ...(tier2Result.warnings ?? [])]) {
          if (typeof warning !== "string" || warningSeen.has(warning)) continue;
          warningSeen.add(warning);
          warnings.push(warning);
        }
        const errors = [tier1Ran ? tier1Result.error : "", tier2Result.error]
          .filter((value): value is string => typeof value === "string" && value.length > 0);
        let error: string | undefined;
        if (status === "failed") {
          error = errors.join("；") || undefined;
        } else {
          // A failed stage alongside a yielding stage degrades to partial; keep
          // its error visible as a warning instead of failing the merged run.
          for (const item of errors) {
            if (warningSeen.has(item)) continue;
            warningSeen.add(item);
            warnings.push(item);
          }
        }
        const actions = mergeActions(listActions(tier1Result.action_required), listActions(tier2Result.action_required));
        const hasMoreDefined = (tier1Ran && tier1Result.has_more !== undefined) || tier2Result.has_more !== undefined;
        const hasMore = Boolean((tier1Ran && tier1Result.has_more) || tier2Result.has_more);
        finalResult = {
          items,
          status,
          warnings,
          ...(error ? { error } : {}),
          ...(actions.length > 0 ? { action_required: actions.length === 1 ? actions[0] : actions } : {}),
          ...(hasMoreDefined ? { has_more: hasMore } : {}),
        };
      }

      // Tier-slice cursor persistence: stay on the current slice while stage
      // cursors / skipped Tier 2 / waiting actions need to resume it; advance
      // to route.next_cursor only after the slice completed. Once both tiers
      // finish (route.next_cursor null and no stage cursors) clear the cursor.
      const keepSlice = Boolean(tier1Cursor || tier2Cursor)
        || tier2Skipped
        || finalResult.status === "waiting_user_action";
      const nextRouteCursor = keepSlice ? startRouteCursor : route.next_cursor;
      const shouldEncode = Boolean(tier1Cursor || tier2Cursor || nextRouteCursor)
        || tier2Skipped
        || finalResult.status === "waiting_user_action";
      finalResult.cursor = shouldEncode
        ? encodeRoutedCursor({ t1: tier1Cursor, t2: tier2Cursor, r: nextRouteCursor })
        : null;
      return finalResult;
    };

    return {
      id: inner.id,
      label: inner.label,
      capabilities: inner.capabilities,
      ready: () => (typeof inner.ready === "function" ? inner.ready() : true),
      fetch: async (input, ctx) => {
        const previous = queue;
        let release!: () => void;
        queue = new Promise<void>((resolve) => { release = resolve; });
        await previous.catch(() => undefined);
        try {
          return await fetchRouted(input, ctx);
        } finally {
          release();
        }
      },
    };
  };

  const registry = new AcquisitionSourceRegistry();
  if (options.fetcher) registry.register(new ShixisengAdapter(options.fetcher));
  registry.register(createTenantRoutedAdapter<BeisenTenant>("beisen", (tenants) =>
    new BeisenAdapter({ tenants })));
  registry.register(createTenantRoutedAdapter<MokaTenant>("moka", (tenants) =>
    new MokaAdapter({ tenants })));
  registry.register(createTenantRoutedAdapter<FeishuTenant>("feishu", (tenants) =>
    new FeishuAdapter({ tenants, browserPool: sharedBrowserPool() })));
  for (const platform of ATS_PLATFORMS) {
    registry.register(createTenantRoutedAdapter<AtsTenant>(platform, (tenants) =>
      new AtsAdapter(platform, {
        tenants,
        ...(platform === "ats_workday" ? { browserPool: sharedBrowserPool() } : {}),
      })));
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
