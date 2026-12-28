// Intent-based source selection. Explicit sources always win (the service
// still reports enable/consent/login actions for them); auto mode only adds
// login-gated boards that the user has enabled, consented to, logged into and
// not risk-locked.

import { SOURCE_DEFINITIONS } from "./registry";
import type { AcquisitionSourceId, HireCategory } from "./types";

export interface RouterAvailability {
  enabled(id: AcquisitionSourceId): boolean;
  ready(id: AcquisitionSourceId): boolean;
  consent: boolean;
  riskLocked(id: AcquisitionSourceId): boolean;
}

export interface RouterInput {
  source_ids?: AcquisitionSourceId[];
  hire_type: HireCategory;
  include_login_sources: boolean;
}

const PUBLIC_BY_INTENT: Record<HireCategory, AcquisitionSourceId[]> = {
  intern: ["shixiseng", "beisen", "feishu", "moka"],
  campus: ["beisen", "feishu", "moka", "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"],
  experienced: ["beisen", "feishu", "moka", "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"],
  any: ["shixiseng", "beisen", "feishu", "moka", "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday"],
};
const LOGIN_BY_INTENT: Record<HireCategory, AcquisitionSourceId[]> = {
  intern: ["boss", "zhilian"],
  campus: ["boss", "zhilian", "job51"],
  experienced: ["boss", "zhilian", "job51", "liepin"],
  any: ["boss", "zhilian", "job51", "liepin"],
};

function publicSources(intent: HireCategory): AcquisitionSourceId[] {
  const wanted = new Set(PUBLIC_BY_INTENT[intent]);
  return SOURCE_DEFINITIONS
    .filter((source) => !source.requires_login && wanted.has(source.id))
    .filter((source) => source.capabilities.hires.includes(intent) || source.capabilities.hires.includes("any"))
    .map((source) => source.id);
}

export function routeAcquisitionSources(input: RouterInput, availability: RouterAvailability): AcquisitionSourceId[] {
  if (input.source_ids?.length) return [...new Set(input.source_ids)];

  const publicReady = publicSources(input.hire_type)
    .filter((id) => availability.enabled(id) && availability.ready(id));

  if (!input.include_login_sources || !availability.consent) return publicReady;

  const loginReady = LOGIN_BY_INTENT[input.hire_type].filter((id) => {
    if (!availability.enabled(id) || !availability.ready(id) || availability.riskLocked(id)) return false;
    return true;
  });

  return [...publicReady, ...loginReady];
}

// ---------------------------------------------------------------------------
// Two-tier tenant routing (industry preferences + custom/pinned companies).
//
// Tier 1 (highest priority): custom/pinned tenants first, then tenants whose
// industry is in `preferred_industries`, round-robin across industry groups.
// Tier 2 (cross-industry expansion, only when `expand_cross_industry` is true):
// remaining tenants, round-robin across the remaining industry groups.
// `ordered` is the bounded per-run slice from [tier1..., tier2...] starting at
// the decoded cursor offset; `next_cursor` resumes exactly where it stopped.
// ---------------------------------------------------------------------------

export interface TierTenant {
  /** Stable tenant key inside a source (slug, org/siteId or slug:site). */
  key: string;
  source_id?: string;
  name?: string;
  industry?: string;
  /** User-subscribed/pinned company: always Tier 1. */
  custom?: boolean;
  pinned?: boolean;
}

export interface TierRoutingOptions {
  preferred_industries: readonly string[];
  expand_cross_industry: boolean;
  /** Maximum number of tenants executed per run slice. */
  budget: number;
  /** Opaque continuation cursor from a previous call (null/undefined = start). */
  cursor?: string | null;
}

export interface TierRoutingResult<T> {
  /** Full Tier 1 plan: custom/pinned first, then preferred-industry round-robin. */
  tier1: T[];
  /** Full Tier 2 plan: cross-industry round-robin; empty when expansion is off. */
  tier2: T[];
  /** Current run slice: up to `budget` tenants from [tier1..., tier2...] at cursor. */
  ordered: T[];
  /** Cursor for the next slice, or null when the plan is exhausted. */
  next_cursor: string | null;
  /** Total planned tenants across both tiers. */
  total: number;
  tier1_count: number;
  tier2_count: number;
}

const TIER_CURSOR_PREFIX = "tier-v1:";

function encodeTierCursor(offset: number): string {
  return `${TIER_CURSOR_PREFIX}${offset}`;
}

function decodeTierCursor(cursor: string | null | undefined, total: number): number {
  if (typeof cursor !== "string") return 0;
  const trimmed = cursor.trim();
  if (!trimmed) return 0;
  if (!trimmed.startsWith(TIER_CURSOR_PREFIX)) return 0;
  const raw = trimmed.slice(TIER_CURSOR_PREFIX.length);
  if (!/^\d+$/.test(raw)) return 0;
  const offset = Number(raw);
  if (!Number.isSafeInteger(offset) || offset < 0) return 0;
  // A well-formed cursor beyond a shrunken plan means "already exhausted";
  // never rewind to 0 and replay tenants the caller already processed.
  return Math.min(offset, total);
}

function sortTierGroup<T extends TierTenant>(group: T[]): T[] {
  return group.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

function tierRoundRobin<T extends TierTenant>(groups: T[][]): T[] {
  const out: T[] = [];
  if (!groups.length) return out;
  let index = 0;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const group of groups) {
      if (index < group.length) {
        out.push(group[index]);
        progressed = true;
      }
    }
    index += 1;
  }
  return out;
}

export function routeTenantTiers<T extends TierTenant>(
  tenants: readonly T[],
  options: TierRoutingOptions,
): TierRoutingResult<T> {
  const unique: T[] = [];
  const seen = new Set<string>();
  for (const tenant of Array.isArray(tenants) ? tenants : []) {
    if (!tenant || typeof tenant.key !== "string" || !tenant.key) continue;
    const identity = tenant.source_id ? `${tenant.source_id}::${tenant.key}` : tenant.key;
    if (seen.has(identity)) continue;
    seen.add(identity);
    unique.push(tenant);
  }

  const preferredOrder: string[] = [];
  const preferredSet = new Set<string>();
  for (const raw of options.preferred_industries ?? []) {
    if (typeof raw !== "string" || !raw) continue;
    if (preferredSet.has(raw)) continue;
    preferredSet.add(raw);
    preferredOrder.push(raw);
  }

  const pinned: T[] = [];
  const tier1Groups = new Map<string, T[]>();
  const tier2Groups = new Map<string, T[]>();

  for (const tenant of unique) {
    if (tenant.custom === true || tenant.pinned === true) {
      pinned.push(tenant);
      continue;
    }
    const industry = typeof tenant.industry === "string" ? tenant.industry : "";
    if (industry && preferredSet.has(industry)) {
      const group = tier1Groups.get(industry) ?? [];
      group.push(tenant);
      tier1Groups.set(industry, group);
      continue;
    }
    if (!options.expand_cross_industry) continue;
    const group = tier2Groups.get(industry) ?? [];
    group.push(tenant);
    tier2Groups.set(industry, group);
  }

  sortTierGroup(pinned);
  for (const group of tier1Groups.values()) sortTierGroup(group);
  for (const group of tier2Groups.values()) sortTierGroup(group);

  const tier1GroupsInPreferenceOrder = preferredOrder
    .map((industry) => tier1Groups.get(industry))
    .filter((group): group is T[] => Array.isArray(group) && group.length > 0);
  const tier1 = [...pinned, ...tierRoundRobin(tier1GroupsInPreferenceOrder)];

  const tier2 = options.expand_cross_industry
    ? tierRoundRobin(
      [...tier2Groups.keys()]
        .sort()
        .map((industry) => tier2Groups.get(industry)!)
        .filter((group) => group.length > 0),
    )
    : [];

  const combined = [...tier1, ...tier2];
  const total = combined.length;
  const offset = decodeTierCursor(options.cursor, total);
  const rawBudget = Number(options.budget);
  const budget = Number.isFinite(rawBudget) ? Math.max(0, Math.floor(rawBudget)) : total;
  const end = Math.min(total, offset + budget);
  const ordered = combined.slice(offset, end);
  const next_cursor = end < total ? encodeTierCursor(end) : null;

  return {
    tier1,
    tier2,
    ordered,
    next_cursor,
    total,
    tier1_count: tier1.length,
    tier2_count: tier2.length,
  };
}
