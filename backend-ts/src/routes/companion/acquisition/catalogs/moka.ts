// Seed Moka (mokahr.com) tenants derived from the curated live-probed industry
// directory. The public board URL carries orgId + numeric siteId:
// /social-recruitment/{org}/{siteId} or /campus-recruitment/...
// Env override: OFFERU_MOKA_TENANTS="org:siteId:Name,..." (replaces the seeds).

import { INDUSTRY_DIRECTORY } from "./industry-directory";

export interface MokaTenant {
  org: string;
  siteId: string;
  name: string;
  site: "social" | "campus";
}

export const MOKA_TENANTS: readonly MokaTenant[] = INDUSTRY_DIRECTORY
  .filter((entry) => entry.source_id === "moka")
  .map((entry) => ({
    org: entry.org ?? "",
    siteId: entry.siteId ?? "",
    name: entry.name,
    site: entry.site === "campus" ? "campus" : "social",
  }));

const ORG = /^[a-z0-9][a-z0-9-]*$/i;

export function loadMokaTenants(raw = process.env.OFFERU_MOKA_TENANTS): MokaTenant[] {
  const value = String(raw ?? "").trim();
  if (!value) return MOKA_TENANTS.map((tenant) => ({ ...tenant }));
  const out: MokaTenant[] = [];
  const seen = new Set<string>();
  for (const entry of value.split(",")) {
    const parts = entry.split(":").map((part) => part.trim());
    const org = parts[0] ?? "";
    const siteId = parts[1] ?? "";
    if (!org || !ORG.test(org) || !/^\d+$/.test(siteId) || seen.has(`${org}/${siteId}`)) continue;
    seen.add(`${org}/${siteId}`);
    const site = parts[parts.length - 1] === "campus" ? "campus" : "social";
    const name = (site === "campus" ? parts.slice(2, -1) : parts.slice(2)).join(":") || org;
    out.push({ org, siteId, name, site });
  }
  return out;
}
