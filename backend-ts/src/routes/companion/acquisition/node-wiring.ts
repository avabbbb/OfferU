// Node companion wiring between the B-4a SQLite config store and B-4b's
// curated directory / URL parser / two-tier tenant router. Pure adapters so
// server.ts stays a thin composition root and integration tests can exercise
// the live catalog + persisted preferences/tenants without HTTP.

import { isAcquisitionSourceId, type AcquisitionSourceId } from "@offeru/core";

import { INDUSTRIES, listIndustryDirectory } from "./catalogs/industry-directory";
import { parseCareerPortalUrl } from "./catalogs/url-parser";
import type { AcquisitionCatalogProvider, SqliteAcquisitionConfigStore } from "./config-store";
import { DEFAULT_PER_RUN_TENANT_BUDGET, type TenantRoutingConfig, type TenantRoutingCustomTenant } from "./index";

export const TENANT_BUDGET_ENV = "OFFERU_ACQUISITION_TENANT_BUDGET";

/** Per-run tenant budget: positive integer from env, else the detected-safe default (10). */
export function resolveNodeTenantBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env[TENANT_BUDGET_ENV] ?? "").trim();
  if (!raw) return DEFAULT_PER_RUN_TENANT_BUDGET;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_PER_RUN_TENANT_BUDGET;
}

/** Injects B-4b's 60-company directory, 9 industries, and 9-ATS URL parser into B-4a's config service. */
export function createNodeAcquisitionCatalogProvider(): AcquisitionCatalogProvider {
  return {
    industries: () => INDUSTRIES.map((industry) => ({ id: industry.id, label: industry.label })),
    entries: () => listIndustryDirectory().map((entry) => ({
      source_id: entry.source_id,
      key: entry.key,
      name: entry.name,
      industry: entry.industry,
      last_verified_at: entry.last_verified_at,
      ...(entry.slug ? { slug: entry.slug } : {}),
      ...(entry.org ? { org: entry.org } : {}),
      ...(entry.siteId ? { siteId: entry.siteId } : {}),
      ...(entry.site ? { site: entry.site } : {}),
      ...(entry.host ? { host: entry.host } : {}),
      ...(entry.region ? { region: entry.region } : {}),
    })),
    parseUrl: (url) => {
      const parsed = parseCareerPortalUrl(url);
      if (!parsed) return null;
      return {
        source_id: parsed.source_id,
        key: parsed.key,
        ...(parsed.name ? { name: parsed.name } : {}),
        tenant: { ...parsed.tenant },
      };
    },
  };
}

/** Reads persisted preferences + tenant overrides from SQLite as runtime routing config. */
export function readNodeTenantRoutingConfig(
  store: Pick<SqliteAcquisitionConfigStore, "getPreferences" | "listTenantRows">,
  env: NodeJS.ProcessEnv = process.env,
): TenantRoutingConfig {
  const preferences = store.getPreferences();
  const custom: Partial<Record<AcquisitionSourceId, TenantRoutingCustomTenant[]>> = {};
  const disabled: Partial<Record<AcquisitionSourceId, string[]>> = {};
  for (const row of store.listTenantRows()) {
    if (!isAcquisitionSourceId(row.source_id)) continue;
    const sourceId: AcquisitionSourceId = row.source_id;
    if (row.data.custom === true) {
      // Soft-deleted or explicitly disabled custom tenants stay visible in Settings
      // but are excluded from acquisition runs.
      if (row.deleted || row.enabled === false) continue;
      const tenant: TenantRoutingCustomTenant = {
        key: row.key,
        custom: true,
        pinned: true,
        ...(row.name ? { name: row.name } : {}),
      };
      const data = row.data;
      if (typeof data.industry === "string" && data.industry) tenant.industry = data.industry;
      if (typeof data.slug === "string" && data.slug) tenant.slug = data.slug;
      if (typeof data.org === "string" && data.org) tenant.org = data.org;
      if (typeof data.siteId === "string" && data.siteId) tenant.siteId = data.siteId;
      if (typeof data.site === "string" && data.site) tenant.site = data.site;
      if (typeof data.host === "string" && data.host) tenant.host = data.host;
      if (data.region === "us" || data.region === "eu") tenant.region = data.region;
      (custom[sourceId] ??= []).push(tenant);
      continue;
    }
    // Built-in directory tenant toggled off (DELETE disables instead of deleting).
    if (!row.deleted && row.enabled === false) {
      (disabled[sourceId] ??= []).push(row.key);
    }
  }
  return {
    preferred_industries: preferences.preferred_industries,
    expand_cross_industry: preferences.expand_cross_industry,
    budget: resolveNodeTenantBudget(env),
    ...(Object.keys(custom).length ? { custom_tenants: custom } : {}),
    ...(Object.keys(disabled).length ? { disabled_tenants: disabled } : {}),
  };
}
