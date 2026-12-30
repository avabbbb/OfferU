// Wave 2 integration: B-4b live catalog + 9-ATS parser + persisted B-4a config
// are wired into the node server and the two-tier acquisition runtime.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SqliteAcquisitionStateStore } from "../src/acquisition-state-store";
import { createAcquisitionRuntime } from "../src/routes/companion/acquisition";
import { createAcquisitionConfigService, SqliteAcquisitionConfigStore } from "../src/routes/companion/acquisition/config-store";
import { createNodeAcquisitionCatalogProvider, readNodeTenantRoutingConfig, resolveNodeTenantBudget, TENANT_BUDGET_ENV } from "../src/routes/companion/acquisition/node-wiring";
import { DEFAULT_PER_RUN_TENANT_BUDGET } from "../src/routes/companion/acquisition";
import { listIndustryDirectory } from "../src/routes/companion/acquisition/catalogs/industry-directory";
import { createAppServer } from "../src/server";
import { SqliteCoreStore } from "../src/store";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) {
    const fn = cleanup.pop();
    if (fn) await fn();
  }
});

describe("Wave 2 node acquisition wiring", () => {
  it("injects B-4b's 60-company 9-industry directory and strict 9-ATS URL parser", () => {
    const provider = createNodeAcquisitionCatalogProvider();
    const industries = provider.industries();
    expect(industries).toHaveLength(9);
    expect(new Set(industries.map((industry) => industry.id)).size).toBe(9);

    const entries = provider.entries();
    expect(entries.length).toBeGreaterThanOrEqual(40);
    expect(entries.length).toBeLessThanOrEqual(60);
    expect(entries.every((entry) => Boolean(entry.last_verified_at))).toBe(true);
    expect(new Set(entries.map((entry) => entry.source_id)).size).toBe(9);
    expect(new Set(entries.map((entry) => `${entry.source_id}:${entry.key}`)).size).toBe(entries.length);
    expect(entries.find((entry) => entry.source_id === "ats_greenhouse" && entry.key === "anthropic"))
      .toMatchObject({ name: "Anthropic", industry: "ai_llm", last_verified_at: "2026-12-25" });

    expect(provider.parseUrl("https://boards.greenhouse.io/figma")).toEqual({
      source_id: "ats_greenhouse",
      key: "figma",
      name: "figma",
      tenant: { slug: "figma" },
    });
    expect(provider.parseUrl("https://high-flyer.mokahr.com/social-recruitment/high-flyer/140576")).toBeNull();
    expect(provider.parseUrl("https://app.mokahr.com/social-recruitment/high-flyer/140576")).toMatchObject({
      source_id: "moka",
      key: "high-flyer/140576",
      tenant: { org: "high-flyer", siteId: "140576", site: "social" },
    });
    expect(provider.parseUrl("http://boards.greenhouse.io/figma")).toBeNull();
    expect(provider.parseUrl("https://127.0.0.1/figma")).toBeNull();
  });

  it("persisted preferences, custom tenants and catalog disables drive two-tier runtime routing", async () => {
    const core = new SqliteCoreStore(":memory:");
    cleanup.push(() => core.close());
    const state = new SqliteAcquisitionStateStore(core.db);
    const configStore = new SqliteAcquisitionConfigStore(core.db);
    const provider = createNodeAcquisitionCatalogProvider();
    const config = createAcquisitionConfigService({
      db: core.db,
      store: configStore,
      consent: () => true,
      state,
      catalog: provider,
    });

    const initial = await config.view();
    expect(initial.industries).toHaveLength(9);
    expect(initial.tenants.length).toBe(provider.entries().length);

    const parsed = config.parseUrl("https://boards.greenhouse.io/figma");
    expect(parsed).toMatchObject({ source_id: "ats_greenhouse", key: "figma", tenant: { slug: "figma" } });
    // Client flow flattens parsed.tenant (B-5 drawer behavior); persisted custom tenant.
    await config.addTenant({ ...(parsed?.tenant ?? {}), source_id: parsed!.source_id, key: parsed!.key, name: "Figma" });
    await config.addTenant({ source_id: "beisen", key: "acme", slug: "acme", industry: "ai_llm", name: "Acme" });
    await config.setPreferences({ preferred_industries: ["ai_llm"], expand_cross_industry: false });
    await config.deleteTenant("ats_greenhouse", "anthropic");
    await config.deleteTenant("beisen", "acme");

    expect(resolveNodeTenantBudget({} as NodeJS.ProcessEnv)).toBe(DEFAULT_PER_RUN_TENANT_BUDGET);
    expect(resolveNodeTenantBudget({ [TENANT_BUDGET_ENV]: "3" } as NodeJS.ProcessEnv)).toBe(3);
    expect(resolveNodeTenantBudget({ [TENANT_BUDGET_ENV]: "nope" } as NodeJS.ProcessEnv)).toBe(DEFAULT_PER_RUN_TENANT_BUDGET);
    const routing = readNodeTenantRoutingConfig(configStore);
    expect(routing.budget).toBe(DEFAULT_PER_RUN_TENANT_BUDGET);
    expect(routing.preferred_industries).toEqual(["ai_llm"]);
    expect(routing.expand_cross_industry).toBe(false);
    expect(routing.custom_tenants?.ats_greenhouse?.map((tenant) => tenant.key)).toEqual(["figma"]);
    expect(routing.custom_tenants?.beisen).toBeUndefined();
    expect(routing.disabled_tenants?.ats_greenhouse).toContain("anthropic");

    const runtime = createAcquisitionRuntime({
      store: core,
      db: core.db,
      fetcher: null,
      sourceEnabled: () => true,
      consent: () => true,
      tenantRouting: () => readNodeTenantRoutingConfig(configStore),
    });
    const greenhouse = runtime.tenantRoute("ats_greenhouse");
    expect(greenhouse.ordered[0]).toMatchObject({ key: "figma", name: "Figma", custom: true });
    expect(greenhouse.ordered.map((tenant) => tenant.key)).not.toContain("anthropic");
    expect(greenhouse.ordered.every((tenant) => tenant.custom === true || tenant.industry === "ai_llm")).toBe(true);

    // Disabling a custom tenant removes it from routing but keeps it in Settings.
    await config.updateTenant("ats_greenhouse", "figma", { enabled: false });
    expect(readNodeTenantRoutingConfig(configStore).custom_tenants?.ats_greenhouse).toBeUndefined();
    expect((await config.view()).tenants.some((tenant) => tenant.custom && tenant.key === "figma" && !tenant.enabled)).toBe(true);
  });

  it("node HTTP server exposes the real catalog and parser through /api/acquisition/*", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-wave2-int-"));
    const savedEnv = {
      OFFERU_DATA_DIR: process.env.OFFERU_DATA_DIR,
      OFFERU_DB_PATH: process.env.OFFERU_DB_PATH,
    };
    process.env.OFFERU_DATA_DIR = dir;
    process.env.OFFERU_DB_PATH = join(dir, "offeru.db");
    const store = new SqliteCoreStore(":memory:");
    const server = createAppServer(store);
    cleanup.push(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      if (savedEnv.OFFERU_DATA_DIR === undefined) delete process.env.OFFERU_DATA_DIR;
      else process.env.OFFERU_DATA_DIR = savedEnv.OFFERU_DATA_DIR;
      if (savedEnv.OFFERU_DB_PATH === undefined) delete process.env.OFFERU_DB_PATH;
      else process.env.OFFERU_DB_PATH = savedEnv.OFFERU_DB_PATH;
      rmSync(dir, { recursive: true, force: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const base = `http://127.0.0.1:${address.port}`;

    const configResponse = await fetch(`${base}/api/acquisition/config`);
    expect(configResponse.status).toBe(200);
    const config = await configResponse.json() as {
      industries: Array<{ id: string }>;
      tenants: Array<{ source_id: string; key: string; last_verified_at: string | null }>;
      sources: Array<{ id: string; enabled: boolean; requires_login: boolean }>;
    };
    expect(config.industries).toHaveLength(9);
    expect(config.tenants.length).toBe(60);
    expect(config.tenants).toContainEqual(expect.objectContaining({
      source_id: "ats_greenhouse",
      key: "anthropic",
      last_verified_at: "2026-12-25",
    }));
    expect(config.sources.find((source) => source.id === "boss")).toMatchObject({ enabled: false, requires_login: true });

    const parsedResponse = await fetch(`${base}/api/acquisition/tenants/parse-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://boards.greenhouse.io/figma" }),
    });
    expect(parsedResponse.status).toBe(200);
    const parsed = await parsedResponse.json() as { parsed: { source_id: string; key: string; tenant: Record<string, unknown> } };
    expect(parsed.parsed).toMatchObject({ source_id: "ats_greenhouse", key: "figma", tenant: { slug: "figma" } });

    const rejected = await fetch(`${base}/api/acquisition/tenants/parse-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "http://boards.greenhouse.io/figma" }),
    });
    expect(rejected.status).toBe(400);
  });

  it("applies persisted preferences/custom company + per-run budget + slice cursor continuation through createAppServer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-wave2-server-routing-"));
    const savedEnv = {
      OFFERU_DATA_DIR: process.env.OFFERU_DATA_DIR,
      OFFERU_DB_PATH: process.env.OFFERU_DB_PATH,
      [TENANT_BUDGET_ENV]: process.env[TENANT_BUDGET_ENV],
    };
    process.env.OFFERU_DATA_DIR = dir;
    process.env.OFFERU_DB_PATH = join(dir, "offeru.db");
    process.env[TENANT_BUDGET_ENV] = "2";
    const store = new SqliteCoreStore(":memory:");
    const originalFetch = globalThis.fetch;
    const boardRequests: string[] = [];
    // Install the fetch stub BEFORE createAppServer: AtsAdapter captures the
    // global fetch function at construction time.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://boards-api.greenhouse.io/")) {
        const slug = decodeURIComponent(/\/boards\/([^/?]+)\/jobs/.exec(url)?.[1] ?? "");
        boardRequests.push(slug);
        return new Response(JSON.stringify({
          jobs: [{
            id: `${slug}-1`,
            title: `Engineer ${slug}`,
            location: { name: "Remote" },
            content: `<p>Long enough job description for ${slug} role to pass the gate.</p>`,
            absolute_url: `https://example.com/${slug}/1`,
            updated_at: "2026-12-25T10:00:00Z",
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return originalFetch(input as string | URL | Request, init);
    }) as typeof fetch;
    const server = createAppServer(store);
    cleanup.push(async () => {
      globalThis.fetch = originalFetch;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      if (savedEnv.OFFERU_DATA_DIR === undefined) delete process.env.OFFERU_DATA_DIR;
      else process.env.OFFERU_DATA_DIR = savedEnv.OFFERU_DATA_DIR;
      if (savedEnv.OFFERU_DB_PATH === undefined) delete process.env.OFFERU_DB_PATH;
      else process.env.OFFERU_DB_PATH = savedEnv.OFFERU_DB_PATH;
      if (savedEnv[TENANT_BUDGET_ENV] === undefined) delete process.env[TENANT_BUDGET_ENV];
      else process.env[TENANT_BUDGET_ENV] = savedEnv[TENANT_BUDGET_ENV];
      rmSync(dir, { recursive: true, force: true });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const base = `http://127.0.0.1:${address.port}`;

    const prefs = await fetch(`${base}/api/acquisition/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preferred_industries: ["ai_llm"], expand_cross_industry: true }),
    });
    expect(prefs.status).toBe(200);
    const custom = await fetch(`${base}/api/acquisition/tenants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_id: "ats_greenhouse", slug: "zzcustom", name: "ZZ Custom", industry: "ai_llm" }),
    });
    expect(custom.status).toBe(200);

    const runOnce = async (key: string) => {
      const enqueued = await fetch(`${base}/api/agent/background/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "job_acquisition",
          title: key,
          trigger: "manual",
          dedup_key: key,
          payload: {
            source_ids: ["ats_greenhouse"],
            keywords: ["Engineer"],
            query: "Engineer",
            location: "",
            max_results: 5,
            hire_type: "any",
            include_login_sources: false,
            include_boss: false,
          },
        }),
      });
      expect(enqueued.status).toBe(200);
      const { task } = await enqueued.json() as { task: { id: string } };
      const ran = await fetch(`${base}/api/agent/background/tasks/${task.id}/run`, { method: "POST" });
      expect(ran.status).toBe(200);
      return await ran.json();
    };

    await runOnce("wave2-routing-1");
    const expectedAi = listIndustryDirectory({ source_id: "ats_greenhouse", industry: "ai_llm" }).map((entry) => entry.key).sort();
    expect(boardRequests).toHaveLength(2);
    expect(boardRequests[0]).toBe("zzcustom");
    expect(expectedAi).toContain(boardRequests[1]);

    const firstSlice = new Set(boardRequests);
    const beforeSecond = boardRequests.length;
    await runOnce("wave2-routing-2");
    const secondSlice = boardRequests.slice(beforeSecond);
    expect(secondSlice).toHaveLength(2);
    expect(secondSlice.every((slug) => !firstSlice.has(slug))).toBe(true);
  }, 15000);

});
