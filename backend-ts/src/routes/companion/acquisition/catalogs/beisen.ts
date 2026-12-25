// Seed Beisen tenant catalog derived from the curated live-probed industry
// directory. `slug` is the `{slug}.zhiye.com` subdomain.
// Env override: OFFERU_BEISEN_TENANTS="slug:公司名,slug2:公司名2" (replaces the seed list).

import { INDUSTRY_DIRECTORY } from "./industry-directory";

export interface BeisenTenant {
  slug: string;
  name: string;
}

export const BEISEN_TENANTS: readonly BeisenTenant[] = INDUSTRY_DIRECTORY
  .filter((entry) => entry.source_id === "beisen")
  .map((entry) => ({ slug: entry.slug ?? entry.key, name: entry.name }));

const SLUG = /^[a-z0-9][a-z0-9-]*$/i;

export function loadBeisenTenants(raw = process.env.OFFERU_BEISEN_TENANTS): BeisenTenant[] {
  const value = String(raw ?? "").trim();
  if (!value) return BEISEN_TENANTS.map((tenant) => ({ ...tenant }));
  const out: BeisenTenant[] = [];
  const seen = new Set<string>();
  for (const entry of value.split(",")) {
    const [rawSlug, ...nameParts] = entry.split(":");
    const slug = rawSlug.trim().toLowerCase();
    if (!slug || !SLUG.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ slug, name: nameParts.join(":").trim() || slug });
  }
  // A non-empty override with zero valid entries means "no tenants", not
  // "silently scrape the seed companies".
  return out;
}
