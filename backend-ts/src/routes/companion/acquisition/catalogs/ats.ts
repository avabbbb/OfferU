// Seed catalogs for the six international ATS platforms, derived from the
// curated live-probed industry directory. Each platform has a different
// identifier shape; env overrides replace the seed list per platform.

import { INDUSTRY_DIRECTORY, type IndustryDirectoryEntry } from "./industry-directory";

export type AtsPlatform =
  | "ats_greenhouse"
  | "ats_lever"
  | "ats_ashby"
  | "ats_workable"
  | "ats_smartrecruiters"
  | "ats_workday";

export const ATS_PLATFORMS: readonly AtsPlatform[] = [
  "ats_greenhouse",
  "ats_lever",
  "ats_ashby",
  "ats_workable",
  "ats_smartrecruiters",
  "ats_workday",
];

export interface AtsTenant {
  platform: AtsPlatform;
  /** Board/account/company slug, or the Workday tenant id. */
  slug: string;
  name: string;
  /** Workday only. */
  host?: string;
  site?: string;
  /** Lever only: EU boards use api.eu.lever.co. */
  region?: "us" | "eu";
}

// Keep the historically seeded boards first on platforms where older tests and
// stored cursor indexes assume them at the head of the default list. Every
// entry still comes from the curated directory; obsolete seeds whose live
// probe failed (figma, fuseenergy, Visa, ...) are intentionally absent.
const LEGACY_FIRST: Partial<Record<AtsPlatform, readonly string[]>> = {
  ats_greenhouse: ["stripe"],
  ats_lever: [],
  ats_ashby: ["openai"],
  ats_workable: [],
  ats_smartrecruiters: ["Ubisoft2"],
  ats_workday: ["nvidia"],
};

function atsTenantsFor(platform: AtsPlatform): AtsTenant[] {
  const entries = INDUSTRY_DIRECTORY.filter((entry) => entry.source_id === platform);
  const legacy = LEGACY_FIRST[platform] ?? [];
  const ordered: IndustryDirectoryEntry[] = [];
  for (const key of legacy) {
    const match = entries.find((entry) => entry.key === key || entry.slug === key);
    if (match && !ordered.includes(match)) ordered.push(match);
  }
  for (const entry of entries) {
    if (!ordered.includes(entry)) ordered.push(entry);
  }
  return ordered.map((entry) => {
    const tenant: AtsTenant = {
      platform,
      slug: entry.slug ?? entry.key,
      name: entry.name,
    };
    if (entry.host !== undefined) tenant.host = entry.host;
    if (entry.site !== undefined) tenant.site = entry.site;
    if (entry.region !== undefined) tenant.region = entry.region;
    return tenant;
  });
}

export const ATS_TENANTS: Record<AtsPlatform, readonly AtsTenant[]> = {
  ats_greenhouse: atsTenantsFor("ats_greenhouse"),
  ats_lever: atsTenantsFor("ats_lever"),
  ats_ashby: atsTenantsFor("ats_ashby"),
  ats_workable: atsTenantsFor("ats_workable"),
  ats_smartrecruiters: atsTenantsFor("ats_smartrecruiters"),
  ats_workday: atsTenantsFor("ats_workday"),
};

const ENV_KEYS: Record<AtsPlatform, string> = {
  ats_greenhouse: "OFFERU_GREENHOUSE_BOARDS",
  ats_lever: "OFFERU_LEVER_TENANTS",
  ats_ashby: "OFFERU_ASHBY_ORGS",
  ats_workable: "OFFERU_WORKABLE_ACCOUNTS",
  ats_smartrecruiters: "OFFERU_SMARTRECRUITERS_COMPANIES",
  ats_workday: "OFFERU_WORKDAY_TENANTS",
};

const SLUG = /^[a-z0-9][a-z0-9._-]*$/i;
const HOST = /^[a-z0-9.-]+\.[a-z]{2,}$/i;
const SITE = /^[a-z0-9_-]+$/i;

export function loadAtsTenants(platform: AtsPlatform, env: NodeJS.ProcessEnv = process.env): AtsTenant[] {
  const raw = String(env[ENV_KEYS[platform]] ?? "").trim();
  if (!raw) return ATS_TENANTS[platform].map((tenant) => ({ ...tenant }));
  const out: AtsTenant[] = [];
  const seen = new Set<string>();
  for (const entry of raw.split(",")) {
    const parts = entry.split(":").map((part) => part.trim());
    const slug = parts[0] ?? "";
    if (!slug || !SLUG.test(slug) || seen.has(slug)) continue;
    if (platform === "ats_workday") {
      // slug:Name:host:site
      if (parts.length > 4) continue;
      const name = parts[1] || slug;
      const host = parts[2] || `${slug}.wd1.myworkdayjobs.com`;
      const site = parts[3] || "External";
      if (!HOST.test(host) || !SITE.test(site)) continue;
      seen.add(slug);
      out.push({ platform, slug, name, host, site });
    } else if (platform === "ats_lever") {
      const region = parts.length > 2 && (parts[parts.length - 1] === "eu" || parts[parts.length - 1] === "us")
        ? parts.pop() as "us" | "eu"
        : "us";
      seen.add(slug);
      out.push({ platform, slug, name: parts.slice(1).join(":") || slug, region });
    } else {
      seen.add(slug);
      out.push({ platform, slug, name: parts.slice(1).join(":") || slug });
    }
  }
  return out;
}
