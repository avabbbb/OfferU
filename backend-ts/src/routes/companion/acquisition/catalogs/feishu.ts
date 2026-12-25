// Seed Feishu Recruiting (ATSX) tenants derived from the curated live-probed
// industry directory. `slug` is the left part of `{slug}.jobs.feishu.cn`.
// Env override: OFFERU_FEISHU_TENANTS="slug:公司名,slug2:公司名2" (replaces the seed list).

import { INDUSTRY_DIRECTORY } from "./industry-directory";

export interface FeishuTenant {
  slug: string;
  name: string;
}

export const FEISHU_TENANTS: readonly FeishuTenant[] = INDUSTRY_DIRECTORY
  .filter((entry) => entry.source_id === "feishu")
  .map((entry) => ({ slug: entry.slug ?? entry.key, name: entry.name }));

const SLUG = /^[a-z0-9][a-z0-9-]*$/i;

export function loadFeishuTenants(raw = process.env.OFFERU_FEISHU_TENANTS): FeishuTenant[] {
  const value = String(raw ?? "").trim();
  if (!value) return FEISHU_TENANTS.map((tenant) => ({ ...tenant }));
  const out: FeishuTenant[] = [];
  const seen = new Set<string>();
  for (const entry of value.split(",")) {
    const [rawSlug, ...nameParts] = entry.split(":");
    const slug = rawSlug.trim().toLowerCase();
    if (!slug || !SLUG.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ slug, name: nameParts.join(":").trim() || slug });
  }
  return out;
}
