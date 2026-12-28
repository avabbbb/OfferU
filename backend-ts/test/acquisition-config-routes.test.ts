// Part B-4a: SQLite acquisition config store + companion /api/acquisition/* routes.
// Covers the pinned HTTP contract (GET config shape, source toggles + consent gate,
// preferences, parse-url, tenant directory overrides, manual board resume), restart
// persistence, env override precedence, live runtime unblocking, and 501 off-companion.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AcquisitionResilienceGuard,
  CONSENT_VERSION,
  consentStatus,
  listAcquisitionSources,
  type AcquisitionInput,
  type AcquisitionSource,
  type ConsentRecord,
  type ConsentStore,
  type JobSourceAdapter,
} from "@offeru/core";
import { createApp, type AppDeps } from "../src/app";
import { createAcquisitionRuntime } from "../src/routes/companion/acquisition";
import {
  createAcquisitionConfigService,
  effectiveSourceEnabled,
  envSourceOverride,
  SqliteAcquisitionConfigStore,
  type AcquisitionCatalogProvider,
} from "../src/routes/companion/acquisition/config-store";
import { SqliteAcquisitionStateStore } from "../src/acquisition-state-store";
import { registerCompanionRoutes } from "../src/routes/companion";
import { SqliteCoreStore } from "../src/store";

type MemoryConsent = ConsentStore & { agree(): Promise<void>; revoke(): Promise<void> };

function memoryConsent(initial: ConsentRecord | null = null): MemoryConsent {
  let record: ConsentRecord | null = initial;
  return {
    async load() {
      return record ? { ...record } : null;
    },
    async save(next) {
      record = next ? { ...next } : null;
    },
    async agree() {
      record = { version: CONSENT_VERSION, agreed_at: "2026-12-25T00:00:00.000Z" };
    },
    async revoke() {
      record = null;
    },
  };
}

const FAKE_CATALOG: AcquisitionCatalogProvider = {
  industries: () => [
    { id: "ai_llm", label: "AI / 大模型" },
    { id: "fintech", label: "金融科技" },
  ],
  entries: () => [
    {
      source_id: "beisen",
      key: "dreame",
      name: "追觅科技",
      industry: "ai_llm",
      last_verified_at: "2026-12-24T00:00:00.000Z",
      slug: "dreame",
    },
    {
      source_id: "ats_greenhouse",
      key: "stripe",
      name: "Stripe",
      industry: "fintech",
      last_verified_at: "2026-12-23T00:00:00.000Z",
      slug: "stripe",
    },
  ],
  parseUrl: (url: string) => {
    if (url.startsWith("https://dreame.zhiye.com/")) {
      return { source_id: "beisen", key: "dreame", name: "追觅科技", tenant: { slug: "dreame" } };
    }
    if (/^https:\/\/boards\.greenhouse\.io\/[a-z0-9-]+/i.test(url)) {
      const slug = new URL(url).pathname.split("/").filter(Boolean)[0] ?? "";
      return slug ? { source_id: "ats_greenhouse", key: slug, name: slug, tenant: { slug } } : null;
    }
    return null;
  },
};

const tempDirs: string[] = [];
const closers: Array<() => void> = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "offeru-acq-config-"));
  tempDirs.push(dir);
  return join(dir, "offeru.db");
}

afterEach(() => {
  for (const close of closers.splice(0).reverse()) {
    try {
      close();
    } catch {
      // already closed explicitly in a restart test
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can keep the sqlite file locked briefly; temp dir cleanup is best-effort.
    }
  }
});

interface HarnessOptions {
  dbPath: string;
  catalog?: AcquisitionCatalogProvider;
  sourceList?: () => AcquisitionSource[];
  env?: NodeJS.ProcessEnv;
}

function createHarness(options: HarnessOptions) {
  const coreStore = new SqliteCoreStore(options.dbPath);
  const state = new SqliteAcquisitionStateStore(coreStore.db);
  const consent = memoryConsent();
  const service = createAcquisitionConfigService({
    db: coreStore.db,
    // Explicitly pass undefined env unless a test supplies one: the service then
    // reads process.env live (matching the server wiring).
    ...(options.env ? { env: options.env } : {}),
    consent,
    state,
    catalog: options.catalog,
    sourceList: options.sourceList,
  });
  const app = createApp({
    store: coreStore,
    runtime: "node",
    storage: "sqlite",
    consent,
    acquisitionConfig: service,
  });
  registerCompanionRoutes(app);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    coreStore.close();
  };
  closers.push(close);
  return { coreStore, state, consent, service, app, close };
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function api(
  app: ReturnType<typeof createApp>,
  method: Method,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const res = await app.request(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

function configSource(config: any, id: string): any {
  return config.sources.find((source: any) => source.id === id);
}

async function withEnv(vars: Record<string, string>, work: () => Promise<void> | void): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await work();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("GET /api/acquisition/config", () => {
  it("returns the 14 sources, defaults, catalog industries/tenants, and honest badges", async () => {
    const h = createHarness({
      dbPath: tempDbPath(),
      catalog: FAKE_CATALOG,
      sourceList: () => listAcquisitionSources().map((source) => ({
        ...source,
        ready: source.id === "beisen" || source.id === "shixiseng",
      })),
    });
    const res = await api(h.app, "GET", "/api/acquisition/config");
    expect(res.status).toBe(200);
    expect(res.data.sources).toHaveLength(14);

    const shixiseng = configSource(res.data, "shixiseng");
    expect(shixiseng).toMatchObject({
      enabled: true,
      default_enabled: true,
      requires_login: false,
      ready: true,
      consent_required: false,
      consent_agreed: false,
      manual_resume_required: false,
      locked_until: null,
      daily_ops: 0,
      daily_day: "",
      daily_limit: 0,
      badges: [],
    });
    expect(shixiseng.verification_status).toBeUndefined();
    expect(configSource(res.data, "beisen").ready).toBe(true);

    const boss = configSource(res.data, "boss");
    expect(boss).toMatchObject({
      enabled: false,
      default_enabled: false,
      requires_login: true,
      ready: false,
      verification_status: "verified",
      badges: [],
      consent_required: true,
      consent_agreed: false,
      manual_resume_required: false,
      locked_until: null,
      daily_limit: 120,
    });

    for (const id of ["zhilian", "job51", "liepin"]) {
      expect(configSource(res.data, id)).toMatchObject({
        enabled: false,
        default_enabled: false,
        requires_login: true,
        verification_status: "pending_verification",
        badges: ["仅列表摘要 · 待真机校准"],
        daily_limit: 120,
      });
    }
    for (const id of ["shixiseng", "beisen", "feishu", "moka", "ats_greenhouse", "ats_workday"]) {
      expect(configSource(res.data, id).daily_limit, id).toBe(0);
    }

    expect(res.data.preferences).toEqual({ preferred_industries: [], expand_cross_industry: true });
    expect(res.data.industries).toEqual([
      { id: "ai_llm", label: "AI / 大模型" },
      { id: "fintech", label: "金融科技" },
    ]);
    expect(res.data.consent).toEqual({ agreed: false });
    expect(res.data.tenants).toEqual([
      {
        source_id: "beisen",
        key: "dreame",
        name: "追觅科技",
        industry: "ai_llm",
        custom: false,
        enabled: true,
        last_verified_at: "2026-12-24T00:00:00.000Z",
        slug: "dreame",
      },
      {
        source_id: "ats_greenhouse",
        key: "stripe",
        name: "Stripe",
        industry: "fintech",
        custom: false,
        enabled: true,
        last_verified_at: "2026-12-23T00:00:00.000Z",
        slug: "stripe",
      },
    ]);
  });

  it("falls back to the fixed 9 industries, empty tenants, and null URL parsing without a catalog", async () => {
    const h = createHarness({ dbPath: tempDbPath() });
    const res = await api(h.app, "GET", "/api/acquisition/config");
    expect(res.status).toBe(200);
    expect(res.data.sources).toHaveLength(14);
    expect(res.data.industries.map((item: { id: string }) => item.id)).toEqual([
      "ai_llm",
      "internet",
      "semiconductor_hardware",
      "ev_robotics",
      "gaming_media",
      "fintech",
      "advanced_manufacturing",
      "consumer_retail",
      "enterprise_saas",
    ]);
    expect(res.data.tenants).toEqual([]);
    expect(res.data.preferences).toEqual({ preferred_industries: [], expand_cross_industry: true });

    const parsed = await api(h.app, "POST", "/api/acquisition/tenants/parse-url", {
      url: "https://boards.greenhouse.io/acme",
    });
    expect(parsed.status).toBe(400);
    expect(parsed.data.code).toBe("invalid");
  });
});

describe("PUT /api/acquisition/sources/:id", () => {
  it("persists public source toggles, validates input, and survives restart", async () => {
    const dbPath = tempDbPath();
    const h1 = createHarness({ dbPath, catalog: FAKE_CATALOG });

    const disabled = await api(h1.app, "PUT", "/api/acquisition/sources/shixiseng", { enabled: false });
    expect(disabled.status).toBe(200);
    expect(disabled.data.source).toMatchObject({ id: "shixiseng", enabled: false });
    expect(h1.service.isSourceEnabled("shixiseng")).toBe(false);

    const on = await api(h1.app, "PUT", "/api/acquisition/sources/beisen", { enabled: true });
    expect(on.status).toBe(200);
    expect(on.data.source.enabled).toBe(true);

    expect((await api(h1.app, "PUT", "/api/acquisition/sources/nope", { enabled: true })).status).toBe(400);
    expect((await api(h1.app, "PUT", "/api/acquisition/sources/shixiseng", { enabled: "false" })).status).toBe(400);
    expect((await api(h1.app, "PUT", "/api/acquisition/sources/shixiseng", {})).status).toBe(400);

    h1.close();
    const h2 = createHarness({ dbPath, catalog: FAKE_CATALOG });
    await h2.consent.agree();
    const config = await api(h2.app, "GET", "/api/acquisition/config");
    expect(configSource(config.data, "shixiseng").enabled).toBe(false);
    expect(configSource(config.data, "beisen").enabled).toBe(true);
    await h2.consent.revoke();
    const configAfterRevoke = await api(h2.app, "GET", "/api/acquisition/config");
    expect(configSource(configAfterRevoke.data, "shixiseng").enabled).toBe(false);
  });

  it("requires risk consent for login boards and immediately unblocks runtime acquisition afterwards", async () => {
    const dbPath = tempDbPath();
    const dir = join(dbPath, "..");
    const coreStore = new SqliteCoreStore(dbPath);
    const consent = memoryConsent();
    const configStore = new SqliteAcquisitionConfigStore(coreStore.db);
    const sourceEnabled = (id: any) => effectiveSourceEnabled(id, configStore);
    const runtime = createAcquisitionRuntime({
      store: coreStore,
      db: coreStore.db,
      fetcher: null,
      sourceEnabled,
      consent: async () => consentStatus(await consent.load()).agreed === true,
      dataDir: dir,
    });
    const calls = { count: 0 };
    const fakeBoss: JobSourceAdapter = {
      id: "boss",
      label: "BOSS 直聘",
      capabilities: {
        hires: ["intern", "campus", "experienced", "any"],
        coverage: "national",
        supports_keywords: true,
        supports_pagination: true,
        max_pages: 10,
        requests_per_minute: 2,
      },
      async fetch() {
        calls.count += 1;
        return { items: [], status: "completed", warnings: ["没有找到匹配岗位"] };
      },
    };
    runtime.registry.register(fakeBoss);
    const service = createAcquisitionConfigService({
      db: coreStore.db,
      store: configStore,
      consent,
      state: runtime.state,
      sourceEnabled,
      sourceList: () => runtime.sources(),
    });
    const app = createApp({
      store: coreStore,
      runtime: "node",
      storage: "sqlite",
      consent,
      acquisitionConfig: service,
    });
    registerCompanionRoutes(app);
    closers.push(() => coreStore.close());

    const input: AcquisitionInput = {
      source_ids: ["boss"],
      keywords: ["AI 产品经理"],
      location: "北京",
      max_results: 5,
      hire_type: "any",
      include_login_sources: true,
      include_boss: true,
    };
    const ctx = { actor: "你", now: "2026-12-25T04:00:00.000Z", today: "2026-12-25" };

    // Before enabling: the service gate blocks the source without calling the adapter.
    const blocked = await runtime.service.executeInput(input, ctx);
    expect(blocked.outcome_status).toBe("waiting_user_action");
    expect(blocked.source_results[0].actions_required.map((action) => action.kind)).toContain("source_enable_required");
    expect(calls.count).toBe(0);
    expect(runtime.sources().find((source) => source.id === "boss")?.enabled).toBe(false);

    // Enabling a login board before consent is rejected and not persisted.
    const forbidden = await api(app, "PUT", "/api/acquisition/sources/boss", { enabled: true });
    expect(forbidden.status).toBe(403);
    expect(forbidden.data.code).toBe("forbidden");
    expect(configSource((await api(app, "GET", "/api/acquisition/config")).data, "boss").enabled).toBe(false);

    // After consent, the same PUT immediately unblocks acquisition with no env vars.
    await consent.agree();
    const enabled = await api(app, "PUT", "/api/acquisition/sources/boss", { enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.data.source.enabled).toBe(true);
    expect(runtime.sources().find((source) => source.id === "boss")?.enabled).toBe(true);
    expect(configSource((await api(app, "GET", "/api/acquisition/config")).data, "boss")).toMatchObject({
      enabled: true,
      ready: true,
      consent_agreed: true,
      verification_status: "verified",
    });

    const unblocked = await runtime.service.executeInput(input, ctx);
    expect(calls.count).toBe(1);
    expect(unblocked.outcome_status).toBe("completed");
    expect(unblocked.source_results[0].actions_required.map((action) => action.kind)).not.toContain("source_enable_required");

    // Disabling from the config route takes effect live too.
    expect((await api(app, "PUT", "/api/acquisition/sources/boss", { enabled: false })).status).toBe(200);
    const blockedAgain = await runtime.service.executeInput(input, ctx);
    expect(blockedAgain.source_results[0].actions_required.map((action) => action.kind)).toContain("source_enable_required");
    expect(calls.count).toBe(1);
  });

  it("lets explicit OFFERU_ENABLE_* env vars win over persisted/default toggles", async () => {
    const h = createHarness({ dbPath: tempDbPath() });
    expect(envSourceOverride("boss", {})).toBeNull();
    expect(envSourceOverride("boss", { OFFERU_ENABLE_BOSS: "1" })).toBe(true);
    expect(envSourceOverride("boss", { OFFERU_ENABLE_BOSS: "0" })).toBe(false);
    expect(envSourceOverride("shixiseng", { OFFERU_ENABLE_SHIXISENG: "false" })).toBe(false);

    await withEnv({ OFFERU_ENABLE_SHIXISENG: "false", OFFERU_ENABLE_BOSS: "1" }, async () => {
      expect(h.service.isSourceEnabled("shixiseng")).toBe(false);
      expect(h.service.isSourceEnabled("boss")).toBe(true);
      const config = await api(h.app, "GET", "/api/acquisition/config");
      expect(configSource(config.data, "shixiseng").enabled).toBe(false);
      expect(configSource(config.data, "boss").enabled).toBe(true);
    });

    await api(h.app, "PUT", "/api/acquisition/sources/shixiseng", { enabled: false });
    expect(h.service.isSourceEnabled("shixiseng")).toBe(false);
    await withEnv({ OFFERU_ENABLE_SHIXISENG: "1" }, async () => {
      expect(h.service.isSourceEnabled("shixiseng")).toBe(true);
      const config = await api(h.app, "GET", "/api/acquisition/config");
      expect(configSource(config.data, "shixiseng").enabled).toBe(true);
    });
    expect(h.service.isSourceEnabled("shixiseng")).toBe(false);

    await h.consent.agree();
    expect((await api(h.app, "PUT", "/api/acquisition/sources/boss", { enabled: true })).status).toBe(200);
    expect(h.service.isSourceEnabled("boss")).toBe(true);
    await withEnv({ OFFERU_ENABLE_BOSS: "0" }, async () => {
      expect(h.service.isSourceEnabled("boss")).toBe(false);
      const config = await api(h.app, "GET", "/api/acquisition/config");
      expect(configSource(config.data, "boss").enabled).toBe(false);
    });
    expect(h.service.isSourceEnabled("boss")).toBe(true);
  });
});

describe("PUT /api/acquisition/preferences", () => {
  it("validates, dedupes, persists, and returns the stored preferences", async () => {
    const h = createHarness({ dbPath: tempDbPath(), catalog: FAKE_CATALOG });

    const saved = await api(h.app, "PUT", "/api/acquisition/preferences", {
      preferred_industries: ["ai_llm", "fintech", "ai_llm"],
      expand_cross_industry: false,
    });
    expect(saved.status).toBe(200);
    expect(saved.data).toEqual({
      preferences: { preferred_industries: ["ai_llm", "fintech"], expand_cross_industry: false },
    });

    const config = await api(h.app, "GET", "/api/acquisition/config");
    expect(config.data.preferences).toEqual({
      preferred_industries: ["ai_llm", "fintech"],
      expand_cross_industry: false,
    });

    // All fixed 9 default industry ids are accepted even if the provider lists only a subset.
    const fixed = await api(h.app, "PUT", "/api/acquisition/preferences", {
      preferred_industries: ["internet", "enterprise_saas"],
      expand_cross_industry: true,
    });
    expect(fixed.status).toBe(200);
    expect(fixed.data.preferences).toEqual({
      preferred_industries: ["internet", "enterprise_saas"],
      expand_cross_industry: true,
    });

    for (const invalid of [
      { preferred_industries: ["crypto"], expand_cross_industry: true },
      { preferred_industries: "ai_llm", expand_cross_industry: true },
      { preferred_industries: ["ai_llm", 7], expand_cross_industry: true },
      { preferred_industries: ["ai_llm"], expand_cross_industry: "false" },
      { preferred_industries: ["ai_llm"] },
      [],
    ]) {
      const res = await api(h.app, "PUT", "/api/acquisition/preferences", invalid);
      expect(res.status).toBe(400);
      expect(res.data.code).toBe("invalid");
    }
    // Failed writes never clobber the persisted preferences.
    const unchanged = await api(h.app, "GET", "/api/acquisition/config");
    expect(unchanged.data.preferences).toEqual({
      preferred_industries: ["internet", "enterprise_saas"],
      expand_cross_industry: true,
    });
  });
});

describe("POST /api/acquisition/tenants/parse-url", () => {
  it("parses known URLs through the catalog without network access and rejects bad input", async () => {
    const h = createHarness({ dbPath: tempDbPath(), catalog: FAKE_CATALOG });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be used"));
    try {
      const parsed = await api(h.app, "POST", "/api/acquisition/tenants/parse-url", {
        url: "https://dreame.zhiye.com/campus",
      });
      expect(parsed.status).toBe(200);
      expect(parsed.data).toEqual({
        parsed: {
          source_id: "beisen",
          key: "dreame",
          name: "追觅科技",
          tenant: { slug: "dreame" },
        },
      });

      const alt = await api(h.app, "POST", "/api/acquisition/tenants/parse-url", {
        url: "https://boards.greenhouse.io/acme/jobs/1",
      });
      expect(alt.status).toBe(200);
      expect(alt.data.parsed).toMatchObject({ source_id: "ats_greenhouse", key: "acme", tenant: { slug: "acme" } });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    for (const body of [
      { url: 123 },
      { url: "" },
      { url: "   " },
      { url: "not-a-url" },
      { url: "ftp://example.com/jobs" },
      { url: "http://127.0.0.1:8766/api/health" },
      { url: "https://unknown.example/jobs" },
      {},
      [],
    ]) {
      const res = await api(h.app, "POST", "/api/acquisition/tenants/parse-url", body);
      expect(res.status).toBe(400);
      expect(res.data.code).toBe("invalid");
    }
  });

  it("rejects a parsed result with an unknown source_id or empty key", async () => {
    const badSource = createHarness({
      dbPath: tempDbPath(),
      catalog: {
        industries: () => [],
        entries: () => [],
        parseUrl: () => ({ source_id: "not_a_source", key: "x", tenant: {} }),
      },
    });
    const res1 = await api(badSource.app, "POST", "/api/acquisition/tenants/parse-url", {
      url: "https://example.com/jobs",
    });
    expect(res1.status).toBe(400);
    expect(res1.data.code).toBe("invalid");

    const badKey = createHarness({
      dbPath: tempDbPath(),
      catalog: {
        industries: () => [],
        entries: () => [],
        parseUrl: () => ({ source_id: "beisen", key: "   ", tenant: {} }),
      },
    });
    const res2 = await api(badKey.app, "POST", "/api/acquisition/tenants/parse-url", {
      url: "https://example.com/jobs",
    });
    expect(res2.status).toBe(400);
    expect(res2.data.code).toBe("invalid");
  });
});

describe("tenant subscriptions (POST / PATCH / DELETE /api/acquisition/tenants)", () => {
  it("adds, derives keys, updates, toggles catalog entries, and deletes custom tenants", async () => {
    const h = createHarness({ dbPath: tempDbPath(), catalog: FAKE_CATALOG });

    const added = await api(h.app, "POST", "/api/acquisition/tenants", {
      source_id: "beisen",
      key: "myco",
      name: "我的公司",
      industry: "ai_llm",
      slug: "myco",
    });
    expect(added.status).toBe(200);
    expect(added.data.tenant).toEqual({
      source_id: "beisen",
      key: "myco",
      name: "我的公司",
      industry: "ai_llm",
      custom: true,
      enabled: true,
      last_verified_at: null,
      slug: "myco",
    });

    // Duplicate custom and duplicate catalog entries are conflicts.
    expect((await api(h.app, "POST", "/api/acquisition/tenants", { source_id: "beisen", key: "myco", name: "重复" })).status).toBe(409);
    expect((await api(h.app, "POST", "/api/acquisition/tenants", { source_id: "beisen", key: "dreame", name: "追觅" })).status).toBe(409);

    // Key derivation: workday slug:site, smartrecruiters org/siteId.
    const workday = await api(h.app, "POST", "/api/acquisition/tenants", {
      source_id: "ats_workday",
      name: "NVIDIA",
      slug: "nvidia",
      site: "NVIDIAExternalCareerSite",
      host: "nvidia.wd5.myworkdayjobs.com",
    });
    expect(workday.status).toBe(200);
    expect(workday.data.tenant).toMatchObject({
      source_id: "ats_workday",
      key: "nvidia:NVIDIAExternalCareerSite",
      custom: true,
      enabled: true,
    });

    const sr = await api(h.app, "POST", "/api/acquisition/tenants", {
      source_id: "ats_smartrecruiters",
      name: "Visa",
      slug: "Visa",
    });
    expect(sr.status).toBe(200);
    expect(sr.data.tenant).toMatchObject({
      source_id: "ats_smartrecruiters",
      key: "Visa",
      custom: true,
      enabled: true,
      slug: "Visa",
    });
    const moka = await api(h.app, "POST", "/api/acquisition/tenants", {
      source_id: "moka",
      name: "Moka Co",
      org: "acme-org",
      siteId: "12345",
      site: "social",
    });
    expect(moka.status).toBe(200);
    expect(moka.data.tenant).toMatchObject({
      source_id: "moka",
      key: "acme-org/12345",
      custom: true,
      enabled: true,
      org: "acme-org",
      siteId: "12345",
      site: "social",
    });
    const encodedKey = encodeURIComponent("acme-org/12345");
    const patchedSlash = await api(h.app, "PATCH", `/api/acquisition/tenants/moka/${encodedKey}`, {
      enabled: false,
      name: "Moka Inc",
    });
    expect(patchedSlash.status).toBe(200);
    expect(patchedSlash.data.tenant).toMatchObject({ key: "acme-org/12345", name: "Moka Inc", enabled: false });
    const deletedSlash = await api(h.app, "DELETE", `/api/acquisition/tenants/moka/${encodedKey}`);
    expect(deletedSlash.status).toBe(200);
    expect(deletedSlash.data).toEqual({ ok: true });
    expect((await api(h.app, "DELETE", `/api/acquisition/tenants/moka/${encodedKey}`)).status).toBe(404);

    // PATCH custom tenant (toggle + rename), validation, and 404s.
    const renamed = await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/myco", { name: "改名公司", enabled: false });
    expect(renamed.status).toBe(200);
    expect(renamed.data.tenant).toMatchObject({ key: "myco", name: "改名公司", enabled: false, custom: true });
    let config = await api(h.app, "GET", "/api/acquisition/config");
    expect(config.data.tenants.find((t: any) => t.source_id === "beisen" && t.key === "myco")).toMatchObject({
      name: "改名公司",
      enabled: false,
      custom: true,
    });
    expect((await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/myco", { enabled: true })).data.tenant.enabled).toBe(true);
    expect((await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/myco", { enabled: "yes" })).status).toBe(400);
    expect((await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/myco", {})).status).toBe(400);
    expect((await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/ghost", { enabled: true })).status).toBe(404);

    // Catalog entry overrides merge into config tenants without losing catalog metadata.
    const catalogPatch = await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/dreame", { enabled: false, name: "追觅" });
    expect(catalogPatch.status).toBe(200);
    expect(catalogPatch.data.tenant).toMatchObject({
      source_id: "beisen",
      key: "dreame",
      name: "追觅",
      custom: false,
      enabled: false,
      industry: "ai_llm",
      last_verified_at: "2026-12-24T00:00:00.000Z",
      slug: "dreame",
    });
    config = await api(h.app, "GET", "/api/acquisition/config");
    expect(config.data.tenants.find((t: any) => t.source_id === "beisen" && t.key === "dreame")).toMatchObject({
      name: "追觅",
      enabled: false,
      custom: false,
      last_verified_at: "2026-12-24T00:00:00.000Z",
    });
    expect(config.data.tenants.find((t: any) => t.source_id === "ats_greenhouse" && t.key === "stripe").enabled).toBe(true);
    const reenabledCatalog = await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/dreame", { enabled: true });
    expect(reenabledCatalog.data.tenant).toMatchObject({ enabled: true, name: "追觅", custom: false });

    // DELETE on a catalog entry disables it (stays listed for re-enable) and returns ok.
    const deleteCatalog = await api(h.app, "DELETE", "/api/acquisition/tenants/beisen/dreame");
    expect(deleteCatalog.status).toBe(200);
    expect(deleteCatalog.data).toEqual({ ok: true });
    config = await api(h.app, "GET", "/api/acquisition/config");
    expect(config.data.tenants.find((t: any) => t.source_id === "beisen" && t.key === "dreame")).toMatchObject({
      enabled: false,
      custom: false,
    });
    expect((await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/dreame", { enabled: true })).data.tenant.enabled).toBe(true);

    // DELETE custom tenant removes it from the directory; PATCH after delete is 404.
    expect((await api(h.app, "DELETE", "/api/acquisition/tenants/beisen/myco")).data).toEqual({ ok: true });
    config = await api(h.app, "GET", "/api/acquisition/config");
    expect(config.data.tenants.some((t: any) => t.source_id === "beisen" && t.key === "myco")).toBe(false);
    expect((await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/myco", { enabled: true })).status).toBe(404);
    expect((await api(h.app, "DELETE", "/api/acquisition/tenants/beisen/myco")).status).toBe(404);

    // Input validation.
    expect((await api(h.app, "POST", "/api/acquisition/tenants", { source_id: "nope", key: "x" })).status).toBe(400);
    expect((await api(h.app, "POST", "/api/acquisition/tenants", { source_id: "beisen", name: "无标识" })).status).toBe(400);
    expect((await api(h.app, "POST", "/api/acquisition/tenants", { source_id: "beisen", key: "k", name: 3 })).status).toBe(400);
    expect((await api(h.app, "PATCH", "/api/acquisition/tenants/nope/x", { enabled: true })).status).toBe(400);
  });
});

describe("custom tenant SSRF/input validation (P0 hardening)", () => {
  it("rejects private hosts, credential-shaped slugs, unsupported fields, bad metadata and invalid keys", async () => {
    const h = createHarness({ dbPath: tempDbPath(), catalog: FAKE_CATALOG });
    const invalidBodies: Array<Record<string, unknown>> = [
      { source_id: "ats_workday", slug: "evil", site: "External", host: "169.254.169.254" },
      { source_id: "ats_workday", slug: "evil", site: "External", host: "evil.wd1.myworkdayjobs.com.evil.example" },
      { source_id: "ats_workday", slug: "evil", site: "External", host: "EVIL.WD1.MYWORKDAYJOBS.COM" },
      { source_id: "ats_workday", slug: "other", site: "External", host: "evil.wd1.myworkdayjobs.com" },
      { source_id: "ats_workday", slug: "evil", site: "External", host: "169.254.169.254:8766" },
      { source_id: "beisen", slug: "x@127.0.0.1:8766/api/health#" },
      { source_id: "feishu", slug: "x@127.0.0.1:8766/api/health#" },
      { source_id: "beisen", key: "evil", slug: "evil", host: "127.0.0.1" },
      { source_id: "feishu", slug: "evil", org: "acme" },
      { source_id: "beisen", slug: "www" },
      { source_id: "ats_greenhouse", slug: "evil", host: "127.0.0.1:8766" },
      { source_id: "ats_greenhouse", slug: "../evil" },
      { source_id: "ats_greenhouse", slug: "evil..co" },
      { source_id: "ats_greenhouse", slug: "evil." },
      { source_id: "ats_lever", slug: "good", region: "eu.evil" },
      { source_id: "ats_smartrecruiters", slug: "good", org: "Visa", siteId: "Visa" },
      { source_id: "moka", org: "acme", siteId: "12345", site: "evil" },
      { source_id: "moka", org: "../evil", siteId: "12345", site: "social" },
      { source_id: "moka", org: "acme", siteId: "12/34", site: "social" },
      { source_id: "moka", org: "acme", siteId: "12345", site: "social", slug: "evil" },
      { source_id: "ats_greenhouse", slug: "good", name: "x".repeat(121) },
      { source_id: "ats_greenhouse", slug: "good", industry: "not_an_industry" },
      { source_id: "shixiseng", slug: "good" },
    ];
    for (const body of invalidBodies) {
      const res = await api(h.app, "POST", "/api/acquisition/tenants", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.data.code, JSON.stringify(body)).toBe("invalid");
    }
    const config = await api(h.app, "GET", "/api/acquisition/config");
    expect(config.data.tenants.every((tenant: any) => tenant.custom !== true)).toBe(true);

    // PATCH/DELETE reuse the tenant-key validator (control chars/whitespace rejected).
    const badPatch = await api(h.app, "PATCH", "/api/acquisition/tenants/beisen/bad%20key", { enabled: true });
    expect(badPatch.status).toBe(400);
    const badDelete = await api(h.app, "DELETE", "/api/acquisition/tenants/beisen/bad%20key");
    expect(badDelete.status).toBe(400);

    // parse-url route rejects http before delegating.
    const httpParse = await api(h.app, "POST", "/api/acquisition/tenants/parse-url", { url: "http://example.com/jobs" });
    expect(httpParse.status).toBe(400);
    expect(httpParse.data.code).toBe("invalid");
  });

  it("accepts a valid Workday custom tenant and valid standard ATS slugs", async () => {
    const h = createHarness({ dbPath: tempDbPath(), catalog: FAKE_CATALOG });
    const workday = await api(h.app, "POST", "/api/acquisition/tenants", {
      source_id: "ats_workday",
      slug: "acme",
      site: "External_Career",
      host: "acme.wd3.myworkdayjobs.com",
      name: "Acme",
    });
    expect(workday.status).toBe(200);
    expect(workday.data.tenant).toMatchObject({ key: "acme:External_Career", host: "acme.wd3.myworkdayjobs.com", site: "External_Career" });
    const lever = await api(h.app, "POST", "/api/acquisition/tenants", {
      source_id: "ats_lever",
      slug: "Acme.Co",
      region: "eu",
      name: "Acme EU",
    });
    expect(lever.status).toBe(200);
    expect(lever.data.tenant).toMatchObject({ key: "Acme.Co", region: "eu", slug: "Acme.Co" });
  });
});

describe("restart persistence", () => {
  it("keeps source toggles, preferences, custom tenants, and catalog overrides across a new store/service/app on the same DB", async () => {
    const dbPath = tempDbPath();
    const h1 = createHarness({ dbPath, catalog: FAKE_CATALOG });
    await h1.consent.agree();
    expect((await api(h1.app, "PUT", "/api/acquisition/sources/shixiseng", { enabled: false })).status).toBe(200);
    expect((await api(h1.app, "PUT", "/api/acquisition/sources/boss", { enabled: true })).status).toBe(200);
    expect((await api(h1.app, "PUT", "/api/acquisition/preferences", {
      preferred_industries: ["gaming_media", "internet"],
      expand_cross_industry: false,
    })).status).toBe(200);
    expect((await api(h1.app, "POST", "/api/acquisition/tenants", {
      source_id: "feishu",
      key: "acme",
      name: "Acme",
      slug: "acme",
      industry: "internet",
    })).status).toBe(200);
    expect((await api(h1.app, "PATCH", "/api/acquisition/tenants/beisen/dreame", { enabled: false })).status).toBe(200);
    h1.close();

    const h2 = createHarness({ dbPath, catalog: FAKE_CATALOG });
    await h2.consent.agree();
    const config = await api(h2.app, "GET", "/api/acquisition/config");
    expect(config.status).toBe(200);
    expect(configSource(config.data, "shixiseng").enabled).toBe(false);
    expect(configSource(config.data, "boss").enabled).toBe(true);
    expect(config.data.preferences).toEqual({
      preferred_industries: ["gaming_media", "internet"],
      expand_cross_industry: false,
    });
    expect(config.data.tenants).toEqual([
      expect.objectContaining({ source_id: "beisen", key: "dreame", enabled: false, custom: false }),
      expect.objectContaining({ source_id: "ats_greenhouse", key: "stripe", enabled: true, custom: false }),
      expect.objectContaining({ source_id: "feishu", key: "acme", name: "Acme", enabled: true, custom: true, industry: "internet", slug: "acme" }),
    ]);
    expect(h2.service.isSourceEnabled("shixiseng")).toBe(false);
    expect(h2.service.isSourceEnabled("boss")).toBe(true);
  });
});

describe("POST /api/acquisition/boards/:id/resume", () => {
  it("clears manual rate-limit hold and risk lock, preserves daily counters/cursor, and leaves other boards alone", async () => {
    const h = createHarness({ dbPath: tempDbPath() });
    await h.state.putBoardTraffic({
      source: "boss",
      daily_day: "2026-12-25",
      daily_ops: 5,
      manual_resume_required: true,
      updated_at: "2026-12-25T01:00:00.000Z",
    });
    await h.state.put({
      source: "boss",
      consecutive_failures: 3,
      risk_locked_until: "2099-01-01T00:00:00.000Z",
      cursor: "cursor-1",
      last_error: "触发风控",
      last_attempt_at: "2026-12-25T01:00:00.000Z",
      last_success_at: "2026-12-24T01:00:00.000Z",
      updated_at: "2026-12-25T01:00:00.000Z",
    });
    await h.state.putBoardTraffic({
      source: "zhilian",
      daily_day: "2026-12-25",
      daily_ops: 2,
      manual_resume_required: true,
      updated_at: "2026-12-25T01:00:00.000Z",
    });
    await h.state.put({
      source: "zhilian",
      consecutive_failures: 1,
      risk_locked_until: "2099-01-01T00:00:00.000Z",
      cursor: null,
      last_error: "验证",
      last_attempt_at: "2026-12-25T01:00:00.000Z",
      last_success_at: null,
      updated_at: "2026-12-25T01:00:00.000Z",
    });

    const before = await api(h.app, "GET", "/api/acquisition/config");
    expect(configSource(before.data, "boss")).toMatchObject({
      manual_resume_required: true,
      locked_until: "2099-01-01T00:00:00.000Z",
      daily_ops: 5,
      daily_day: "2026-12-25",
      daily_limit: 120,
    });
    const now = new Date().toISOString();
    const guard = new AcquisitionResilienceGuard(h.state);
    expect((await guard.beforeRun("boss", now)).allowed).toBe(false);

    const resumed = await api(h.app, "POST", "/api/acquisition/boards/boss/resume");
    expect(resumed.status).toBe(200);
    expect(resumed.data).toMatchObject({
      ok: true,
      source: {
        id: "boss",
        manual_resume_required: false,
        locked_until: null,
        daily_ops: 5,
        daily_day: "2026-12-25",
      },
    });

    const traffic = await h.state.getBoardTraffic("boss");
    expect(traffic).toMatchObject({
      source: "boss",
      daily_day: "2026-12-25",
      daily_ops: 5,
      manual_resume_required: false,
    });
    const savedState = await h.state.get("boss");
    expect(savedState).toMatchObject({
      source: "boss",
      consecutive_failures: 0,
      risk_locked_until: null,
      cursor: "cursor-1",
    });
    expect((await guard.beforeRun("boss", now)).allowed).toBe(true);

    // Other boards are untouched.
    expect((await h.state.getBoardTraffic("zhilian"))?.manual_resume_required).toBe(true);
    expect((await h.state.get("zhilian"))?.risk_locked_until).toBe("2099-01-01T00:00:00.000Z");

    const after = await api(h.app, "GET", "/api/acquisition/config");
    expect(configSource(after.data, "boss")).toMatchObject({ manual_resume_required: false, locked_until: null });
    expect(configSource(after.data, "zhilian")).toMatchObject({
      manual_resume_required: true,
      locked_until: "2099-01-01T00:00:00.000Z",
      daily_ops: 2,
    });

    // Idempotent even when no traffic row existed yet, and invalid ids are rejected.
    const liepin = await api(h.app, "POST", "/api/acquisition/boards/liepin/resume");
    expect(liepin.status).toBe(200);
    expect((await h.state.getBoardTraffic("liepin"))?.manual_resume_required).toBe(false);
    expect((await api(h.app, "POST", "/api/acquisition/boards/shixiseng/resume")).status).toBe(400);
    expect((await api(h.app, "POST", "/api/acquisition/boards/nope/resume")).status).toBe(400);
  });
});

describe("501 outside companion", () => {
  it("returns 501 unsupported for every /api/acquisition/* route on worker and browser apps", async () => {
    const workerStore = new SqliteCoreStore(":memory:");
    closers.push(() => workerStore.close());
    const worker = createApp({ store: workerStore, runtime: "worker", storage: "none" });
    const browserStore = new SqliteCoreStore(":memory:");
    closers.push(() => browserStore.close());
    const browser = createApp({ store: browserStore, runtime: "browser", storage: "indexeddb" });

    const calls: Array<[Method, string, unknown?]> = [
      ["GET", "/api/acquisition/config"],
      ["PUT", "/api/acquisition/sources/boss", { enabled: true }],
      ["PUT", "/api/acquisition/preferences", { preferred_industries: [], expand_cross_industry: true }],
      ["POST", "/api/acquisition/tenants/parse-url", { url: "https://example.com/jobs" }],
      ["POST", "/api/acquisition/tenants", { source_id: "beisen", key: "x" }],
      ["PATCH", "/api/acquisition/tenants/beisen/x", { enabled: false }],
      ["DELETE", "/api/acquisition/tenants/beisen/x"],
      ["POST", "/api/acquisition/boards/boss/resume"],
    ];
    for (const [method, path, body] of calls) {
      const w = await api(worker, method, path, body);
      expect(w.status).toBe(501);
      expect(w.data).toMatchObject({ code: "unsupported" });
      expect(typeof w.data.detail).toBe("string");
    }
    for (const [method, path, body] of [calls[0], calls[1], calls[7]] as Array<[Method, string, unknown?]>) {
      const b = await api(browser, method, path, body);
      expect(b.status).toBe(501);
      expect(b.data).toMatchObject({ code: "unsupported" });
    }
  });

  it("returns 501 when a node companion app has no deps.acquisitionConfig service", async () => {
    const store = new SqliteCoreStore(":memory:");
    closers.push(() => store.close());
    const deps: AppDeps = { store, runtime: "node", storage: "sqlite" };
    const app = createApp(deps);
    registerCompanionRoutes(app);
    for (const [method, path, body] of [
      ["GET", "/api/acquisition/config"],
      ["PUT", "/api/acquisition/sources/boss", { enabled: true }],
      ["PUT", "/api/acquisition/preferences", { preferred_industries: [], expand_cross_industry: true }],
      ["POST", "/api/acquisition/tenants/parse-url", { url: "https://example.com/jobs" }],
      ["POST", "/api/acquisition/tenants", { source_id: "beisen", key: "x" }],
      ["PATCH", "/api/acquisition/tenants/beisen/x", { enabled: false }],
      ["DELETE", "/api/acquisition/tenants/beisen/x"],
      ["POST", "/api/acquisition/boards/boss/resume"],
    ] as Array<[Method, string, unknown?]>) {
      const res = await api(app, method, path, body);
      expect(res.status).toBe(501);
      expect(res.data).toMatchObject({ code: "unsupported" });
    }
  });
});
