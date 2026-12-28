import { describe, expect, it, vi } from "vitest";

import {
  routeAcquisitionSources,
  routeTenantTiers,
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type TierRoutingResult,
  type TierTenant,
} from "@offeru/core";

import { createAcquisitionRuntime, DEFAULT_PER_RUN_TENANT_BUDGET } from "../src/routes/companion/acquisition";
import { SqliteCoreStore } from "../src/store";

interface TestTenant extends TierTenant {
  key: string;
  name?: string;
  industry?: string;
  custom?: boolean;
  pinned?: boolean;
}

function tierTenant(key: string, industry: string, extra: Partial<TestTenant> = {}): TestTenant {
  return { key, source_id: "test", name: key, industry, ...extra };
}

function keysOf(tenants: readonly TierTenant[]): string[] {
  return tenants.map((tenant) => tenant.key);
}

function runtimeWith(store: SqliteCoreStore, options: Record<string, unknown> = {}) {
  return createAcquisitionRuntime({
    store,
    db: store.db,
    fetcher: null,
    sourceEnabled: () => true,
    consent: () => true,
    ...options,
  });
}

const ROUTED_CTX: AcquisitionRunContext = {
  actor: "agent",
  now: "2026-12-25T00:00:00.000Z",
  today: "2026-12-25",
};

function routedInput(overrides: Partial<AdapterFetchInput> = {}): AdapterFetchInput {
  return {
    keywords: [],
    location: "",
    max_results: 3,
    hire_type: "any",
    cursor: null,
    ...overrides,
  };
}

/** Stub Greenhouse boards API: returns `count` full-JD jobs per requested slug. */
function stubGreenhouse(
  jobCounts: Record<string, number>,
  options: { delayMs?: number; onRequest?: (slug: string) => void } = {},
) {
  const requests: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const match = /\/v1\/boards\/([^/]+)\/jobs/.exec(String(input));
    const slug = match ? decodeURIComponent(match[1]) : "unknown";
    requests.push(slug);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      options.onRequest?.(slug);
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const count = jobCounts[slug] ?? 0;
      const jobs = Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        title: `${slug} 工程师 ${index + 1}`,
        content: `<p>${slug} 岗位职责：负责核心系统研发与维护，要求具备扎实的工程基础与协作能力。</p>`,
        absolute_url: `https://boards.greenhouse.io/${slug}/jobs/${index + 1}`,
        location: { name: "Remote" },
        updated_at: "2026-12-25T00:00:00Z",
        departments: [{ name: "Engineering" }],
      }));
      return new Response(JSON.stringify({ jobs }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } finally {
      inFlight -= 1;
    }
  });
  return {
    fetchMock,
    requests,
    maxInFlight: () => maxInFlight,
  };
}

function decodeTestTierCursor(cursor: string | null | undefined): { t1: string | null; t2: string | null; r: string | null } {
  expect(typeof cursor).toBe("string");
  expect(cursor!.startsWith("tiered-v1:")).toBe(true);
  return JSON.parse(
    Buffer.from(cursor!.slice("tiered-v1:".length), "base64url").toString("utf8"),
  ) as { t1: string | null; t2: string | null; r: string | null };
}

describe("routeAcquisitionSources (legacy source ordering)", () => {
  it("still honors explicit sources and consent gating", () => {
    const availability = {
      enabled: () => true,
      ready: () => true,
      consent: true,
      riskLocked: () => false,
    } as never;
    expect(routeAcquisitionSources({ source_ids: ["boss", "beisen"], hire_type: "any", include_login_sources: false }, availability))
      .toEqual(["boss", "beisen"]);
    expect(routeAcquisitionSources({ hire_type: "any", include_login_sources: false }, availability))
      .not.toContain("boss");
  });
});

describe("routeTenantTiers", () => {
  const mixed: TestTenant[] = [
    tierTenant("a1", "ai_llm"),
    tierTenant("i1", "internet"),
    tierTenant("f1", "fintech"),
    tierTenant("a2", "ai_llm"),
    tierTenant("i2", "internet"),
    tierTenant("g1", "gaming_media"),
    tierTenant("f2", "fintech"),
    tierTenant("i3", "internet"),
  ];

  it("keeps every Tier 1 tenant strictly before Tier 2", () => {
    const result = routeTenantTiers(mixed, {
      preferred_industries: ["ai_llm", "fintech"],
      expand_cross_industry: true,
      budget: 20,
    });

    expect(keysOf(result.tier1)).toEqual(["a1", "f1", "a2", "f2"]);
    expect(keySet(result.tier2)).toEqual(new Set(["i1", "i2", "i3", "g1"]));
    expect(result.tier1_count).toBe(4);
    expect(result.tier2_count).toBe(4);
    expect(result.total).toBe(8);
    expect(result.ordered).toHaveLength(8);
    expect(result.ordered.slice(0, result.tier1.length)).toEqual(result.tier1);
    const lastTier1Index = Math.max(...result.tier1.map((tenant) => result.ordered.indexOf(tenant)));
    const firstTier2Index = Math.min(...result.tier2.map((tenant) => result.ordered.indexOf(tenant)));
    expect(lastTier1Index).toBeLessThan(firstTier2Index);
  });

  it("round-robins Tier 1 across preferred industry groups", () => {
    const tenants = [
      tierTenant("a2", "ai_llm"),
      tierTenant("a1", "ai_llm"),
      tierTenant("a3", "ai_llm"),
      tierTenant("f2", "fintech"),
      tierTenant("f1", "fintech"),
      tierTenant("i1", "internet"),
    ];
    const result = routeTenantTiers(tenants, {
      preferred_industries: ["ai_llm", "fintech"],
      expand_cross_industry: false,
      budget: 10,
    });
    expect(keysOf(result.tier1)).toEqual(["a1", "f1", "a2", "f2", "a3"]);
    expect(result.tier2).toEqual([]);
    expect(result.tier2_count).toBe(0);
    expect(result.total).toBe(5);
    // internet was not preferred and expansion is disabled.
    expect(keysOf(result.ordered)).not.toContain("i1");
  });

  it("puts custom/pinned tenants first in Tier 1 and never duplicates them in industry groups", () => {
    const tenants = [
      tierTenant("b1", "internet"),
      tierTenant("p1", "internet", { pinned: true }),
      tierTenant("a1", "ai_llm"),
      tierTenant("c1", "ai_llm", { custom: true }),
      tierTenant("a2", "ai_llm"),
    ];
    const result = routeTenantTiers(tenants, {
      preferred_industries: ["ai_llm"],
      expand_cross_industry: false,
      budget: 10,
    });
    expect(keysOf(result.tier1)).toEqual(["c1", "p1", "a1", "a2"]);
    expect(keysOf(result.ordered)).toEqual(["c1", "p1", "a1", "a2"]);
    expect(result.ordered.filter((tenant) => tenant.key === "c1")).toHaveLength(1);
    expect(result.tier2).toEqual([]);
  });

  it("round-robins Tier 2 across remaining industries only when expansion is enabled", () => {
    const tenants = [
      tierTenant("f2", "fintech"),
      tierTenant("i1", "internet"),
      tierTenant("f1", "fintech"),
      tierTenant("i2", "internet"),
      tierTenant("i3", "internet"),
      tierTenant("a1", "ai_llm"),
    ];
    const expanded = routeTenantTiers(tenants, {
      preferred_industries: ["ai_llm"],
      expand_cross_industry: true,
      budget: 10,
    });
    expect(keysOf(expanded.tier1)).toEqual(["a1"]);
    expect(keysOf(expanded.tier2)).toEqual(["f1", "i1", "f2", "i2", "i3"]);
    expect(keysOf(expanded.ordered)).toEqual(["a1", "f1", "i1", "f2", "i2", "i3"]);

    const contracted = routeTenantTiers(tenants, {
      preferred_industries: ["ai_llm"],
      expand_cross_industry: false,
      budget: 10,
    });
    expect(keysOf(contracted.tier1)).toEqual(["a1"]);
    expect(contracted.tier2).toEqual([]);
    expect(keysOf(contracted.ordered)).toEqual(["a1"]);
    expect(contracted.total).toBe(1);
  });

  it("keeps unknown-industry tenants in Tier 2 only when expansion is enabled", () => {
    const tenants = [
      tierTenant("a1", "ai_llm"),
      { key: "unknown", source_id: "test", name: "unknown" },
    ];
    const expanded = routeTenantTiers(tenants, {
      preferred_industries: ["ai_llm"],
      expand_cross_industry: true,
      budget: 10,
    });
    expect(keysOf(expanded.tier1)).toEqual(["a1"]);
    expect(keysOf(expanded.tier2)).toEqual(["unknown"]);
    const contracted = routeTenantTiers(tenants, {
      preferred_industries: ["ai_llm"],
      expand_cross_industry: false,
      budget: 10,
    });
    expect(keysOf(contracted.ordered)).toEqual(["a1"]);
  });

  it("bounds per-run budget and resumes via cursor exactly once without dropping or duplicating", () => {
    const tenants = [
      tierTenant("a3", "ai_llm"),
      tierTenant("i4", "internet"),
      tierTenant("f1", "fintech"),
      tierTenant("a1", "ai_llm"),
      tierTenant("i2", "internet"),
      tierTenant("f2", "fintech"),
      tierTenant("a2", "ai_llm"),
      tierTenant("i1", "internet"),
      tierTenant("i3", "internet"),
    ];
    const base = {
      preferred_industries: ["ai_llm", "fintech"],
      expand_cross_industry: true,
    };
    const full = routeTenantTiers(tenants, { ...base, budget: 100 });
    expect(keysOf(full.tier1)).toEqual(["a1", "f1", "a2", "f2", "a3"]);
    expect(keysOf(full.tier2)).toEqual(["i1", "i2", "i3", "i4"]);
    expect(full.total).toBe(9);
    expect(full.next_cursor).toBeNull();

    const first = routeTenantTiers(tenants, { ...base, budget: 2, cursor: null });
    expect(keysOf(first.ordered)).toEqual(["a1", "f1"]);
    expect(first.ordered).toHaveLength(2);
    expect(first.next_cursor).not.toBeNull();

    const collected: string[] = [];
    let cursor: string | null = null;
    let slices = 0;
    do {
      const slice: TierRoutingResult<TestTenant> = routeTenantTiers(tenants, { ...base, budget: 2, cursor });
      expect(slice.ordered.length).toBeLessThanOrEqual(2);
      collected.push(...keysOf(slice.ordered));
      cursor = slice.next_cursor;
      slices += 1;
      expect(slices).toBeLessThan(20);
    } while (cursor);

    expect(slices).toBe(5);
    expect(collected).toEqual(keysOf(full.ordered));
    expect(new Set(collected).size).toBe(9);
    expect(collected).toContain("a3");
    expect(collected).toContain("i1");
    expect(cursor).toBeNull();
  });

  it("crosses the Tier 1 -> Tier 2 boundary without reordering tiers", () => {
    const tenants = [
      tierTenant("a1", "ai_llm"),
      tierTenant("f1", "fintech"),
      tierTenant("i1", "internet"),
      tierTenant("i2", "internet"),
    ];
    const base = {
      preferred_industries: ["ai_llm", "fintech"],
      expand_cross_industry: true,
      budget: 3,
    };
    const first = routeTenantTiers(tenants, { ...base, cursor: null });
    expect(keysOf(first.ordered)).toEqual(["a1", "f1", "i1"]);
    const second = routeTenantTiers(tenants, { ...base, cursor: first.next_cursor });
    expect(keysOf(second.ordered)).toEqual(["i2"]);
    expect(second.next_cursor).toBeNull();
    expect([...first.ordered, ...second.ordered].every((tenant) => tenant.key !== "a1" || first.ordered.includes(tenant))).toBe(true);
  });

  it("resets invalid cursors safely and handles zero/oversized budgets", () => {
    const tenants = [
      tierTenant("a1", "ai_llm"),
      tierTenant("a2", "ai_llm"),
      tierTenant("i1", "internet"),
      tierTenant("i2", "internet"),
    ];
    const base = {
      preferred_industries: ["ai_llm"],
      expand_cross_industry: true,
      budget: 2,
    };
    const fresh = routeTenantTiers(tenants, { ...base, cursor: null });
    for (const cursor of ["garbage", "", "tier-v1:", "tier-v1:abc", "tier-v1:-1", "tier-v1:1.5", "{}", "tier-v1: 1"]) {
      const invalid = routeTenantTiers(tenants, { ...base, cursor });
      expect(keysOf(invalid.ordered), cursor).toEqual(keysOf(fresh.ordered));
      expect(invalid.next_cursor).toBe(fresh.next_cursor);
    }
    const zero = routeTenantTiers(tenants, { ...base, budget: 0, cursor: null });
    expect(zero.ordered).toEqual([]);
    expect(zero.next_cursor).toBe("tier-v1:0");
    const resumed = routeTenantTiers(tenants, { ...base, budget: 2, cursor: zero.next_cursor });
    expect(keysOf(resumed.ordered)).toEqual(keysOf(fresh.ordered));

    const exhausted = routeTenantTiers(tenants, { ...base, budget: 2, cursor: "tier-v1:999" });
    expect(exhausted.ordered).toEqual([]);
    expect(exhausted.next_cursor).toBeNull();

    const oversized = routeTenantTiers(tenants, { ...base, budget: 100, cursor: null });
    expect(keysOf(oversized.ordered)).toEqual(["a1", "a2", "i1", "i2"]);
    expect(oversized.next_cursor).toBeNull();
  });

  it("is deterministic across input orders and duplicate keys", () => {
    const a: TestTenant[] = [
      tierTenant("i2", "internet"),
      tierTenant("a2", "ai_llm"),
      tierTenant("f1", "fintech"),
      tierTenant("i1", "internet"),
      tierTenant("a1", "ai_llm"),
    ];
    const b: TestTenant[] = [
      tierTenant("a1", "ai_llm"),
      tierTenant("f1", "fintech"),
      tierTenant("i1", "internet"),
      tierTenant("i2", "internet"),
      tierTenant("a2", "ai_llm"),
      tierTenant("a1", "ai_llm"),
      tierTenant("i1", "internet"),
    ];
    const opts = { preferred_industries: ["ai_llm", "fintech"], expand_cross_industry: true, budget: 10 };
    const left = routeTenantTiers(a, opts);
    const right = routeTenantTiers(b, opts);
    expect(keysOf(left.tier1)).toEqual(keysOf(right.tier1));
    expect(keysOf(left.tier2)).toEqual(keysOf(right.tier2));
    expect(keysOf(left.ordered)).toEqual(keysOf(right.ordered));
    expect(left.total).toBe(5);
    expect(right.total).toBe(5);
  });
});

describe("acquisition runtime two-tier tenant wiring", () => {
  it("keeps legacy catalog order and exposes all tenants when no routing is configured", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = runtimeWith(store);
    const beisen = runtime.tenantRoute("beisen");
    expect(beisen.total).toBe(9);
    expect(beisen.tier1_count).toBe(9);
    expect(beisen.tier2_count).toBe(0);
    expect(beisen.next_cursor).toBeNull();
    expect(beisen.ordered[0]).toMatchObject({
      source_id: "beisen",
      key: "iflytek",
      industry: "ai_llm",
      name: expect.stringContaining("科大讯飞"),
    });
    expect(runtime.orderedTenants("moka")).toHaveLength(5);
    expect(runtime.orderedTenants("moka")[0]).toMatchObject({
      org: "high-flyer",
      siteId: "140576",
      site: "social",
    });
    expect(runtime.orderedTenants("ats_workday")).toHaveLength(3);
    expect(runtime.orderedTenants("ats_workday")[0]).toMatchObject({
      slug: "nvidia",
      host: "nvidia.wd5.myworkdayjobs.com",
      site: "NVIDIAExternalCareerSite",
    });
    expect(runtime.tenantRoute("shixiseng").total).toBe(0);
    store.close();
  });

  it("applies preferred industries, cross-industry expansion and bounded tenant slices", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = runtimeWith(store, {
      tenantRouting: {
        preferred_industries: ["ai_llm"],
        expand_cross_industry: true,
        budget: 4,
      },
    });
    const first = runtime.tenantRoute("moka");
    expect(keysOf(first.tier1)).toEqual(["high-flyer/140576", "moonshot/148506", "zphz/148983"]);
    // Tier 2 industry groups are ordered deterministically by industry id.
    expect(keysOf(first.tier2)).toEqual(["trinasolar/126157", "cambricon/1113"]);
    expect(keysOf(first.ordered)).toEqual([
      "high-flyer/140576",
      "moonshot/148506",
      "zphz/148983",
      "trinasolar/126157",
    ]);
    expect(first.next_cursor).toBe("tier-v1:4");

    const second = runtime.tenantRoute("moka", first.next_cursor);
    expect(keysOf(second.ordered)).toEqual(["cambricon/1113"]);
    expect(second.next_cursor).toBeNull();
    const resumedKeys = [...keysOf(first.ordered), ...keysOf(second.ordered)];
    expect(new Set(resumedKeys).size).toBe(5);

    expect(runtime.orderedTenants("moka")).toHaveLength(4);
    expect(runtime.orderedTenants("moka").map((tenant) => tenant.org)).toEqual([
      "high-flyer",
      "moonshot",
      "zphz",
      "trinasolar",
    ]);
    store.close();
  });

  it("reads routing config from a live provider and respects expand_cross_industry=false", () => {
    const store = new SqliteCoreStore(":memory:");
    let industry = "ai_llm";
    const runtime = runtimeWith(store, {
      tenantRouting: () => ({
        preferred_industries: [industry],
        expand_cross_industry: false,
        budget: 2,
      }),
    });
    const ai = runtime.tenantRoute("moka");
    expect(keysOf(ai.tier1)).toEqual(["high-flyer/140576", "moonshot/148506", "zphz/148983"]);
    expect(ai.tier2).toEqual([]);
    expect(keysOf(ai.ordered)).toEqual(["high-flyer/140576", "moonshot/148506"]);
    expect(ai.next_cursor).toBe("tier-v1:2");

    industry = "semiconductor_hardware";
    const semi = runtime.tenantRoute("moka");
    expect(keysOf(semi.tier1)).toEqual(["cambricon/1113"]);
    expect(semi.tier2).toEqual([]);
    expect(keysOf(semi.ordered)).toEqual(["cambricon/1113"]);
    expect(semi.total).toBe(1);
    store.close();
  });

  it("merges custom/pinned tenants into Tier 1 and filters disabled tenant keys", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = runtimeWith(store, {
      tenantRouting: {
        preferred_industries: ["ai_llm", "ev_robotics"],
        expand_cross_industry: false,
        budget: 10,
        customTenants: {
          beisen: [{ key: "custom-co", slug: "custom-co", name: "Custom Co", industry: "ai_llm" }],
        },
        disabledTenantKeys: {
          beisen: ["haige", "beisen:cnnc"],
        },
      },
    });
    const routed = runtime.tenantRoute("beisen");
    expect(keysOf(routed.tier1)).toEqual(["custom-co", "iflytek", "dobot", "unitree"]);
    expect(routed.ordered[0]).toMatchObject({
      key: "custom-co",
      custom: true,
      pinned: true,
      tenant: { slug: "custom-co", name: "Custom Co" },
    });
    const allKeys = keysOf(routed.ordered);
    expect(allKeys).not.toContain("haige");
    expect(allKeys).not.toContain("cnnc");
    expect(routed.tier2).toEqual([]);
    expect(routed.next_cursor).toBeNull();

    // Custom tenants also feed the dynamic adapter tenant provider payloads.
    expect(runtime.orderedTenants("beisen")[0]).toEqual({ slug: "custom-co", name: "Custom Co" });
    store.close();
  });

  it("accepts nested parser-shaped custom tenants (e.g. Workday) from paste-URL subscription", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = runtimeWith(store, {
      tenantRouting: {
        preferred_industries: ["ai_llm"],
        expand_cross_industry: false,
        customTenants: {
          ats_workday: [{
            key: "acme:External",
            name: "Acme",
            industry: "ai_llm",
            tenant: {
              slug: "acme",
              host: "acme.wd1.myworkdayjobs.com",
              site: "External",
            },
          }],
        },
      },
    });
    expect(runtime.orderedTenants("ats_workday")[0]).toEqual({
      platform: "ats_workday",
      slug: "acme",
      name: "Acme",
      host: "acme.wd1.myworkdayjobs.com",
      site: "External",
    });
    expect(runtime.tenantRoute("ats_workday").ordered[0]).toMatchObject({
      key: "acme:External",
      custom: true,
      pinned: true,
      industry: "ai_llm",
    });
    store.close();
  });

  it("supports a budget-only runtime config and still covers the whole catalog", () => {
    const store = new SqliteCoreStore(":memory:");
    const runtime = runtimeWith(store, { tenantBudget: 2 });
    const first = runtime.tenantRoute("beisen");
    expect(first.total).toBe(9);
    expect(first.ordered).toHaveLength(2);
    expect(first.next_cursor).toBe("tier-v1:2");
    const seen = [...keysOf(first.ordered)];
    let cursor = first.next_cursor;
    let guard = 0;
    while (cursor && guard < 10) {
      const slice = runtime.tenantRoute("beisen", cursor);
      seen.push(...keysOf(slice.ordered));
      cursor = slice.next_cursor;
      guard += 1;
    }
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9);
    store.close();
  });

  it("feeds routed, budgeted tenants into the registered adapter's dynamic provider", async () => {
    const store = new SqliteCoreStore(":memory:");
    const requestedHosts: string[] = [];
    const fakeFetch = async (input: string | URL | Request) => {
      const host = new URL(String(input)).hostname;
      requestedHosts.push(host);
      return new Response(JSON.stringify({ Code: 200, Count: 0, Data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    vi.stubGlobal("fetch", fakeFetch);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["semiconductor_hardware"],
          expand_cross_industry: false,
          budget: 1,
        },
      });
      const adapter = runtime.registry.get("beisen");
      expect(adapter).not.toBeNull();
      expect(adapter!.ready?.()).toBe(true);
      const result = await adapter!.fetch({
        keywords: [],
        location: "",
        max_results: 5,
        hire_type: "any",
        cursor: null,
      }, {
        actor: "agent",
        now: "2026-12-25T00:00:00.000Z",
        today: "2026-12-25",
      });
      expect(result.status).toBe("completed");
      expect(requestedHosts.length).toBeGreaterThan(0);
      // With budget=1 only the first sorted semiconductor tenant ("haige") is
      // exposed to the adapter; other catalog tenants are never contacted.
      expect(new Set(requestedHosts)).toEqual(new Set(["haige.zhiye.com"]));
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });
});

describe("acquisition runtime tiered dispatch gating (P1 regression)", () => {
  it("keeps Tier 2 uncontacted and un-emitted when Tier 1 alone satisfies max_results", async () => {
    const store = new SqliteCoreStore(":memory:");
    const stub = stubGreenhouse({ anthropic: 5, formlabs: 5, deliveroo: 5, cloudflare: 5 });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: true,
          budget: 10,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse");
      expect(adapter).not.toBeNull();
      expect(adapter).toMatchObject({ id: "ats_greenhouse", label: "Greenhouse" });
      expect(adapter!.capabilities.max_pages).toBeGreaterThan(0);
      expect(adapter!.ready?.()).toBe(true);
      // The routing plan still exposes Tier 1 + Tier 2 for previews/budgeting.
      expect(runtime.tenantRoute("ats_greenhouse").ordered.map((entry) => entry.key)).toEqual(
        expect.arrayContaining(["anthropic", "formlabs", "deliveroo"]),
      );

      const result = await adapter!.fetch(routedInput({ max_results: 3 }), ROUTED_CTX);

      // Tier 1 (anthropic) yields >= max_results, so Tier 2 boards are never requested.
      expect(stub.requests).toEqual(["anthropic"]);
      expect(result.items).toHaveLength(3);
      expect(result.items.every((item) => item.company === "Anthropic")).toBe(true);
      expect(result.items.every((item) => item.source_job_id?.startsWith("anthropic:"))).toBe(true);
      expect(typeof result.cursor).toBe("string");
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });

  it("runs Tier 2 only after Tier 1 underfills, with remaining slots and capped total", async () => {
    const store = new SqliteCoreStore(":memory:");
    const stub = stubGreenhouse({ anthropic: 1, formlabs: 5, deliveroo: 5, cloudflare: 5, xometry: 5 });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: true,
          budget: 10,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;

      const result = await adapter.fetch(routedInput({ max_results: 4 }), ROUTED_CTX);

      // Tier 1 anthropic returns 1, so Tier 2 runs with max_results=3 and stops there.
      expect(stub.requests).toEqual(["anthropic", "formlabs", "deliveroo", "cloudflare"]);
      expect(result.items).toHaveLength(4);
      expect(result.items.map((item) => item.source_job_id)).toEqual([
        "anthropic:1",
        "formlabs:1",
        "deliveroo:1",
        "cloudflare:1",
      ]);
      expect(result.items.every((item) => (item.jd ?? "").trim().length >= 15)).toBe(true);
      expect(typeof result.cursor).toBe("string");
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });

  it("restricts Tier 2 to the current budget slice when Tier 1 underfills", async () => {
    const store = new SqliteCoreStore(":memory:");
    const stub = stubGreenhouse({ anthropic: 1, formlabs: 5, deliveroo: 5, cloudflare: 5 });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: true,
          budget: 2,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;
      // Budget 2 slice = [anthropic (Tier 1), formlabs (Tier 2)].
      const result = await adapter.fetch(routedInput({ max_results: 3 }), ROUTED_CTX);

      expect(stub.requests).toEqual(["anthropic", "formlabs"]);
      expect(result.items.map((item) => item.source_job_id)).toEqual([
        "anthropic:1",
        "formlabs:1",
        "formlabs:2",
      ]);
      expect(result.items).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });

  it("never runs Tier 2 when expand_cross_industry is false", async () => {
    const store = new SqliteCoreStore(":memory:");
    const stub = stubGreenhouse({ anthropic: 1, formlabs: 5, deliveroo: 5 });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: false,
          budget: 10,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;

      const result = await adapter.fetch(routedInput({ max_results: 3 }), ROUTED_CTX);

      expect(stub.requests).toEqual(["anthropic"]);
      expect(result.items.map((item) => item.source_job_id)).toEqual(["anthropic:1"]);
      // No Tier 2 slice => raw adapter cursor passthrough (not composite).
      expect(result.cursor).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });

  it("persists the tier slice cursor in the composite cursor even when the budget slice has no Tier 2", async () => {
    const store = new SqliteCoreStore(":memory:");
    const stub = stubGreenhouse({ anthropic: 5, formlabs: 5 });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: true,
          // Budget 1 slice = [anthropic] only, even though Tier 2 exists later.
          budget: 1,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;

      const partial = await adapter.fetch(routedInput({ max_results: 3 }), {
        ...ROUTED_CTX,
        deadline_at: Date.now() - 1,
      });

      expect(partial.status).toBe("partial");
      expect(partial.items).toHaveLength(0);
      expect(stub.requests).toEqual([]);
      const composite = decodeTestTierCursor(partial.cursor);
      expect(composite.r).toBeNull(); // resuming the same first slice while its adapter cursor is active
      expect(composite.t1).toBeTruthy();
      const rawCursor = JSON.parse(composite.t1!) as { v: number; tenants: Array<{ slug: string }> };
      expect(rawCursor.v).toBe(1);
      expect(rawCursor.tenants[0].slug).toBe("anthropic");
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });

  it("composes a cursor across a Tier 1 run, later Tier 2 underfill, and preserves Tier 2 cursor when deferred", async () => {
    const store = new SqliteCoreStore(":memory:");
    const jobCounts: Record<string, number> = {
      anthropic: 1,
      formlabs: 5,
      deliveroo: 5,
      cloudflare: 5,
    };
    const ctx: AcquisitionRunContext = { ...ROUTED_CTX };
    const stub = stubGreenhouse(jobCounts, {
      onRequest: (slug) => {
        // Force Tier 2's first paginated run (inside stage 2) to stop at the
        // deadline after emitting one formlabs item, producing a real Tier 2 cursor.
        if (slug === "formlabs" && jobCounts.anthropic === 1) {
          ctx.deadline_at = Date.now() - 1;
        }
      },
    });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: true,
          budget: 10,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;

      // Run 1: Tier 1 underfills (1 job); Tier 2 emits one job then times out,
      // returning a composite cursor carrying a non-empty Tier 2 raw cursor.
      const first = await adapter.fetch(routedInput({ max_results: 5 }), ctx);
      expect(first.status).toBe("partial");
      expect(first.items.map((item) => item.source_job_id)).toEqual(["anthropic:1", "formlabs:1"]);
      const firstCursor = decodeTestTierCursor(first.cursor);
      expect(firstCursor.t2).not.toBeNull();

      // Run 2: Tier 1 now has enough unseen jobs and satisfies max_results=3,
      // so Tier 2 is deferred; the composite cursor must retain its Tier 2 cursor.
      jobCounts.anthropic = 5;
      const knownRun2 = new Set(["anthropic:1", "formlabs:1"]);
      const requestsBeforeRun2 = stub.requests.length;
      const second = await adapter.fetch(routedInput({ max_results: 3, cursor: first.cursor }), {
        ...ROUTED_CTX,
        known_keys: knownRun2,
      });
      expect(second.items.map((item) => item.source_job_id)).toEqual(["anthropic:2", "anthropic:3", "anthropic:4"]);
      expect(second.items.every((item) => item.company === "Anthropic")).toBe(true);
      const run2Requests = stub.requests.slice(requestsBeforeRun2);
      expect(run2Requests).toEqual(["anthropic"]);
      const secondCursor = decodeTestTierCursor(second.cursor);
      expect(secondCursor.t2).toBe(firstCursor.t2);

      // Run 3: Tier 1 has no unseen jobs; Tier 2 resumes from its preserved
      // raw cursor row (formlabs row 1 => formlabs:2, not formlabs:1).
      const knownRun3 = new Set(["anthropic:1", "anthropic:2", "anthropic:3", "anthropic:4", "anthropic:5"]);
      const third = await adapter.fetch(routedInput({ max_results: 2, cursor: second.cursor }), {
        ...ROUTED_CTX,
        known_keys: knownRun3,
      });
      expect(third.items.map((item) => item.source_job_id)).toEqual(["formlabs:2", "deliveroo:1"]);
      expect(third.items.map((item) => item.company)).toEqual(["Formlabs", "Deliveroo"]);
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });

  it("serializes concurrent routed fetches per wrapper so stage tenant lists never mix", async () => {
    const store = new SqliteCoreStore(":memory:");
    const stub = stubGreenhouse({ anthropic: 1, formlabs: 5, deliveroo: 5 }, { delayMs: 15 });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: true,
          budget: 10,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;

      const [left, right] = await Promise.all([
        adapter.fetch(routedInput({ max_results: 2 }), ROUTED_CTX),
        adapter.fetch(routedInput({ max_results: 2 }), ROUTED_CTX),
      ]);

      expect(stub.maxInFlight()).toBe(1);
      for (const result of [left, right]) {
        expect(result.items.map((item) => item.source_job_id)).toEqual(["anthropic:1", "formlabs:1"]);
      }
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });

  it("skips Tier 2 when the run deadline is already exhausted", async () => {
    const store = new SqliteCoreStore(":memory:");
    const stub = stubGreenhouse({ anthropic: 1, formlabs: 5, deliveroo: 5 });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: true,
          budget: 10,
        },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;

      const result = await adapter.fetch(routedInput({ max_results: 3 }), {
        ...ROUTED_CTX,
        deadline_at: Date.now() - 1,
      });

      expect(result.status).toBe("partial");
      expect(result.items).toHaveLength(0);
      expect(stub.requests).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });
});

describe("acquisition runtime tier slice budget + cursor persistence (review fix P1-4)", () => {
  it("uses a bounded default per-run tenant budget when routing is configured without an explicit budget", () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: { preferred_industries: ["ai_llm"], expand_cross_industry: true },
      });
      const route = runtime.tenantRoute("ats_greenhouse");
      expect(route.total).toBeGreaterThan(DEFAULT_PER_RUN_TENANT_BUDGET);
      expect(route.ordered).toHaveLength(DEFAULT_PER_RUN_TENANT_BUDGET);
      expect(route.next_cursor).toBe(`tier-v1:${DEFAULT_PER_RUN_TENANT_BUDGET}`);
    } finally {
      store.close();
    }
  });

  it("advances the persisted tier slice cursor across runs without duplicate tenants and clears it after both tiers finish", async () => {
    const store = new SqliteCoreStore(":memory:");
    const requests: string[] = [];
    const fetchMock = async (raw: string | URL | Request) => {
      const url = String(raw);
      const slug = decodeURIComponent(/\/boards\/([^/]+)\/jobs/.exec(url)?.[1] ?? "");
      requests.push(slug);
      return new Response(JSON.stringify({
        jobs: [{
          id: `${slug}-1`,
          title: `Engineer ${slug}`,
          location: { name: "Remote" },
          content: `<p>Long enough job description for ${slug} engineering role.</p>`,
          absolute_url: `https://example.com/${slug}/1`,
          updated_at: "2026-12-25T10:00:00Z",
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    vi.stubGlobal("fetch", fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: { preferred_industries: ["ai_llm"], expand_cross_industry: true, budget: 2 },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;
      const total = runtime.tenantRoute("ats_greenhouse").total;
      expect(total).toBeGreaterThan(4);

      let cursor: string | null = null;
      let guard = 0;
      let itemCount = 0;
      while (guard < 40) {
        guard += 1;
        const result = await adapter.fetch(routedInput({ max_results: 5, cursor }), ROUTED_CTX);
        itemCount += result.items.length;
        if (!result.cursor) {
          cursor = null;
          break;
        }
        const decoded = decodeTestTierCursor(result.cursor);
        expect(decoded.r).toBe(`tier-v1:${guard * 2}`);
        cursor = result.cursor;
      }
      expect(cursor).toBeNull();
      expect(requests).toHaveLength(total);
      expect(new Set(requests).size).toBe(total);
      expect(itemCount).toBe(total);
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  }, 20000);

  it("filters dirty persisted custom tenants with the strict platform validator before routing", () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: {
          preferred_industries: ["ai_llm"],
          expand_cross_industry: false,
          budget: 10,
          customTenants: {
            ats_workday: [{
              key: "evil:External",
              slug: "evil",
              host: "169.254.169.254",
              site: "External",
              name: "Evil",
              industry: "ai_llm",
            }],
            beisen: [
              { key: "bad", slug: "x@127.0.0.1:8766/api/health#", name: "Bad" },
              { key: "good", slug: "good", name: "Good", industry: "ai_llm" },
            ],
          },
        },
      });
      const workday = runtime.orderedTenants("ats_workday");
      expect(workday.some((tenant) => tenant.slug === "evil")).toBe(false);
      const beisen = runtime.orderedTenants("beisen");
      expect(beisen.some((tenant) => tenant.slug === "x@127.0.0.1:8766/api/health#")).toBe(false);
      expect(beisen.some((tenant) => tenant.slug === "good")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("returns partial + has_more when Tier 1 underfills but deadline skips eligible Tier 2 tenants", async () => {
    const store = new SqliteCoreStore(":memory:");
    const ctx: AcquisitionRunContext = { ...ROUTED_CTX };
    const stub = stubGreenhouse({ anthropic: 1, formlabs: 5, deliveroo: 5 }, {
      onRequest: (slug) => {
        if (slug === "anthropic") ctx.deadline_at = Date.now() - 1;
      },
    });
    vi.stubGlobal("fetch", stub.fetchMock);
    try {
      const runtime = runtimeWith(store, {
        tenantRouting: { preferred_industries: ["ai_llm"], expand_cross_industry: true, budget: 10 },
      });
      const adapter = runtime.registry.get("ats_greenhouse")!;
      const result = await adapter.fetch(routedInput({ max_results: 4 }), ctx);
      expect(result.status).toBe("partial");
      expect(result.has_more).toBe(true);
      expect(result.items.map((item) => item.source_job_id)).toEqual(["anthropic:1"]);
      expect(stub.requests).toEqual(["anthropic"]);
      expect(result.warnings?.join("\n") ?? "").toMatch(/时限/);
      const decoded = decodeTestTierCursor(result.cursor);
      expect(decoded.r).toBeNull(); // stay on the same slice so Tier 2 can run next time
    } finally {
      vi.unstubAllGlobals();
      store.close();
    }
  });
});

function keySet(tenants: readonly TierTenant[]): Set<string> {
  return new Set(keysOf(tenants));
}
