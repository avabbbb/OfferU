// Seed Beisen tenant catalog. `slug` is the `{slug}.zhiye.com` subdomain.
// Env override: OFFERU_BEISEN_TENANTS="slug:公司名,slug2:公司名2" (replaces the seed list).

export interface BeisenTenant {
  slug: string;
  name: string;
}

export const BEISEN_TENANTS: readonly BeisenTenant[] = [
  { slug: "haige", name: "海格通信" },
  { slug: "cnnc", name: "中国核工业集团" },
  { slug: "dreame", name: "追觅科技" },
  { slug: "cafedecoral", name: "大家乐" },
];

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
