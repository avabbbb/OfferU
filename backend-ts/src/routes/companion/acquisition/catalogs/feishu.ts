// Seed Feishu Recruiting (ATSX) tenants. `slug` is the left part of
// `{slug}.jobs.feishu.cn`. Env override:
// OFFERU_FEISHU_TENANTS="slug:公司名,slug2:公司名2" (replaces the seed list).

export interface FeishuTenant {
  slug: string;
  name: string;
}

export const FEISHU_TENANTS: readonly FeishuTenant[] = [
  { slug: "xiaopeng", name: "小鹏汽车" },
  { slug: "nio", name: "蔚来" },
  { slug: "lilithgames", name: "莉莉丝游戏" },
  { slug: "agirobot", name: "智元机器人" },
];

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
