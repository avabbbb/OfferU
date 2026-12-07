// Seed catalogs for the six international ATS platforms. Each platform has a
// different identifier shape; env overrides replace the seed list per platform.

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

export const ATS_TENANTS: Record<AtsPlatform, readonly AtsTenant[]> = {
  ats_greenhouse: [
    { platform: "ats_greenhouse", slug: "stripe", name: "Stripe" },
    { platform: "ats_greenhouse", slug: "figma", name: "Figma" },
  ],
  ats_lever: [
    { platform: "ats_lever", slug: "lever", name: "Lever", region: "eu" },
  ],
  ats_ashby: [
    { platform: "ats_ashby", slug: "openai", name: "OpenAI" },
    { platform: "ats_ashby", slug: "ramp", name: "Ramp" },
    { platform: "ats_ashby", slug: "linear", name: "Linear" },
  ],
  ats_workable: [
    { platform: "ats_workable", slug: "fuseenergy", name: "Fuse Energy" },
  ],
  ats_smartrecruiters: [
    { platform: "ats_smartrecruiters", slug: "Ubisoft2", name: "Ubisoft" },
    { platform: "ats_smartrecruiters", slug: "Visa", name: "Visa" },
  ],
  ats_workday: [
    {
      platform: "ats_workday",
      slug: "nvidia",
      name: "NVIDIA",
      host: "nvidia.wd5.myworkdayjobs.com",
      site: "NVIDIAExternalCareerSite",
    },
  ],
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
