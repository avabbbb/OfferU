import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { saveRecord, USER_ACTOR, type CoreContext, type PageRenderer } from "@offeru/core";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { APPROVAL_TTL_MS, EXPIRED_RETENTION_MS, ExtensionApprovals } from "../src/extension-gate";
import { SqliteExtensionStore } from "../src/extension-store";
import { SqliteCoreStore } from "../src/store";

const TOKEN = "ingest-token-1234567890abcdef";
const EXT = { "content-type": "application/json", origin: "chrome-extension://ext", "x-offeru-ingest-token": TOKEN };
const LOCAL = { "content-type": "application/json" };

const ctx = (actor = USER_ACTOR): CoreContext => ({ actor, now: new Date().toISOString(), today: "2026-12-27" });
const json = (body: unknown) => JSON.stringify(body);
const post = (app: ReturnType<typeof buildApp>["app"], path: string, headers: Record<string, string>, body?: unknown) =>
  app.request(path, { method: "POST", headers, body: body === undefined ? undefined : json(body) });

const fakeRenderer: PageRenderer = {
  pdf: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  png: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  pageCount: async () => 1,
};

function buildApp(options: { extensionStore?: boolean; ingestToken?: boolean; storage?: "sqlite" | "none" | "indexeddb"; renderer?: PageRenderer | null; db?: SqliteCoreStore } = {}) {
  const store = options.db ?? new SqliteCoreStore(":memory:");
  const extensionStore = options.extensionStore === false ? null : new SqliteExtensionStore(store);
  const llmCalls = { count: 0 };
  const app = createApp({
    store,
    runtime: "node",
    storage: options.storage ?? "sqlite",
    pairingToken: () => "pairing-token-1234567890abcdef",
    ingestToken: options.ingestToken === false ? undefined : () => TOKEN,
    extensionStore,
    renderer: options.renderer === undefined ? fakeRenderer : options.renderer,
    llm: () => {
      llmCalls.count += 1;
      return null;
    },
  });
  return { app, store, extensionStore, llmCalls };
}

describe("extension profile / SmartFill routes", () => {
  it("projects the real TS profile/memory schema (target, about, school, start/end, mode, confirmed !== false)", async () => {
    const { app, store } = buildApp();
    try {
      await saveRecord(store, {
        type: "profile",
        data: {
          name: "张三", phone: "13800000000", email: "z@x.cn", city: "上海",
          target: "后端工程师", about: "喜欢做系统", school: "复旦大学", major: "计算机", degree: "本科", grad_year: 2027,
        },
      }, ctx());
      await saveRecord(store, {
        type: "memory",
        data: { kind: "experience", title: "某公司 | 后端开发", mode: "全职", start: "2025-01", end: "2025-06", body: "做了 X\n- 做了 Y" },
      }, ctx()); // legacy row without confirmed counts as confirmed
      await saveRecord(store, {
        type: "memory",
        data: { kind: "experience", title: "某厂 | 实习生", mode: "实习", start: "2024-07", end: "2024-09", body: "写测试", confirmed: true },
      }, ctx());
      await saveRecord(store, {
        type: "memory",
        data: { kind: "project", title: "离线评测框架", start: "2025-02", end: "2025-04", body: "准确率提升 10%", confirmed: true },
      }, ctx());
      await saveRecord(store, {
        type: "memory",
        data: { kind: "project", title: "Agent 草稿项目", confirmed: false },
      }, ctx());
      await saveRecord(store, {
        type: "memory",
        data: { kind: "project", title: "练习项目", tags: ["practice"], confirmed: true },
      }, ctx());

      const res = await app.request("/api/profile/?_ts=1", { headers: { origin: "chrome-extension://ext" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("chrome-extension://ext");
      const p = await res.json() as any;
      expect(p.basic).toMatchObject({ fullName: "张三", targetRole: "后端工程师", summary: "喜欢做系统" });
      expect(p.basic.available_count).toBeUndefined();
      expect(p.available_count).toBeGreaterThan(0);
      expect(p.resumeArchive.education[0]).toMatchObject({ schoolName: "复旦大学", major: "计算机", degree: "本科", endDate: "2027" });
      expect(p.resumeArchive.workExperiences).toHaveLength(1);
      expect(p.resumeArchive.workExperiences[0]).toMatchObject({ companyName: "某公司", jobTitle: "后端开发", startDate: "2025-01", endDate: "2025-06" });
      expect(p.resumeArchive.internshipExperiences).toHaveLength(1);
      expect(p.resumeArchive.internshipExperiences[0]).toMatchObject({ internshipCompany: "某厂", startDate: "2024-07", endDate: "2024-09" });
      expect(p.resumeArchive.projects).toHaveLength(1);
      expect(p.resumeArchive.projects[0]).toMatchObject({ projectName: "离线评测框架", startDate: "2025-02", endDate: "2025-04" });
      expect(JSON.stringify(p.resumeArchive.projects)).not.toContain("草稿");
      expect(JSON.stringify(p.resumeArchive.projects)).not.toContain("练习");
    } finally {
      store.close();
    }
  });

  it("never leaks legacy syncSettings or raw profile sections", async () => {
    const { app, store } = buildApp();
    try {
      await saveRecord(store, {
        type: "profile",
        data: {
          name: "张三",
          base_info_json: {
            personal_archive: {
              schemaVersion: "legacy",
              syncSettings: { accessKeyId: "AKIA-SECRET", secretAccessKey: "SK-SECRET", passphrase: "PASS-SECRET" },
            },
          },
          sections: [{ section_type: "custom", content_json: { secret: "SECTION-SECRET" } }],
        },
      }, ctx());
      const res = await app.request("/api/profile/", { headers: { origin: "chrome-extension://ext" } });
      expect(res.status).toBe(200);
      expect((await app.request("/api/profile")).status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("AKIA-SECRET");
      expect(text).not.toContain("SK-SECRET");
      expect(text).not.toContain("PASS-SECRET");
      expect(text).not.toContain("SECTION-SECRET");
      const profile = JSON.parse(text) as { syncSettings: unknown; sections: unknown };
      expect(profile.syncSettings).toEqual({});
      expect(profile.sections).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("serves SmartFill routes with exact extension schemas and zero LLM calls", async () => {
    const { app, store, llmCalls } = buildApp();
    try {
      await saveRecord(store, {
        type: "profile",
        data: { name: "张三", email: "z@x.cn", phone: "13800000000", target: "后端", about: "简介", school: "复旦", major: "计算机" },
      }, ctx());
      const ping = await post(app, "/api/profile/smart-fill/ping", EXT, { mode: "smart-fill" });
      expect(ping.status).toBe(200);
      expect(await ping.json()).toMatchObject({ ok: true, mode: "deterministic" });

      const catalog = await app.request("/api/profile/smart-fill/catalog", { headers: { origin: "chrome-extension://ext" } });
      expect(catalog.status).toBe(200);
      const cat = await catalog.json() as { catalog: Array<{ path: string }> };
      expect(cat.catalog.map((i) => i.path)).toEqual(expect.arrayContaining(["basic.fullName", "resumeArchive.education.0.schoolName"]));

      const map = await post(app, "/api/profile/smart-fill/map", EXT, { fields: [{ fieldId: "f1", label: "姓名" }, { fieldId: "f2", label: "密码", inputType: "password" }] });
      expect(map.status).toBe(200);
      const mapped = await map.json() as { mappings: Array<{ fieldId: string; profilePath: string }>; runId: string };
      expect(mapped.mappings).toHaveLength(1);
      expect(mapped.mappings[0]).toMatchObject({ fieldId: "f1", profilePath: "basic.fullName" });
      expect(mapped.runId).toBeTruthy();

      const fieldMap = await post(app, "/api/profile/smart-fill/field-map", EXT, { fragments: [{ module_name: "教育经历", field_label: "学校名称", item_index: 1 }] });
      expect(fieldMap.status).toBe(200);
      expect(await fieldMap.json()).toMatchObject({ ok: true, mappings: [{ match_type: "EXACT", value: "复旦", archive_path: "resumeArchive.education.0.schoolName" }] });

      const sensitiveMap = await post(app, "/api/profile/smart-fill/field-map", EXT, {
        fragments: [
          { module_name: "", field_label: "紧急联系人电话", item_index: 1 },
          { module_name: "基本信息", field_label: "身份证号", item_index: 1 },
          { module_name: "基本信息", field_label: "联系电话", item_index: 1 },
        ],
      });
      expect(sensitiveMap.status).toBe(200);
      const sensitiveMappings = (await sensitiveMap.json() as { mappings: Array<{ value: string | null; match_type: string }> }).mappings;
      expect(sensitiveMappings.slice(0, 2)).toEqual([
        expect.objectContaining({ value: null, match_type: "NONE" }),
        expect.objectContaining({ value: null, match_type: "NONE" }),
      ]);
      // A normal applicant phone label still maps (the sensitive guard must not over-block it).
      expect(sensitiveMappings[2]).toMatchObject({ value: "13800000000", match_type: "ALIAS" });

      const moduleCount = await post(app, "/api/profile/smart-fill/module-count", EXT, {});
      expect(moduleCount.status).toBe(200);
      expect(await moduleCount.json()).toMatchObject({ ok: true, modules: [expect.objectContaining({ module_name: "教育经历", field_name: "education", count: 1 })] });

      const opt = await post(app, "/api/profile/smart-fill/option-match", EXT, { candidates: ["本科", "硕士"], resume_value: "本科", level1_title: "教育", level2_title: "学历" });
      expect(opt.status).toBe(200);
      expect(await opt.json()).toMatchObject({ ok: true, value: "本科", matchType: "EXACT", confidence: 1 });
      expect(llmCalls.count).toBe(0);
    } finally {
      store.close();
    }
  });

  it("rejects malformed / unbounded input instead of 500 or unbounded work", async () => {
    const { app, store } = buildApp();
    try {
      const cases: Array<[string, unknown]> = [
        ["/api/profile/smart-fill/map", { fields: [null] }],
        ["/api/profile/smart-fill/map", { fields: [{ fieldId: "f" }], catalog: [null] }],
        ["/api/profile/smart-fill/map", { fields: Array.from({ length: 201 }, () => ({ fieldId: "f" })) }],
        ["/api/profile/smart-fill/field-map", { fragments: [null] }],
        ["/api/profile/smart-fill/option-match", { candidates: ["本科", 1] }],
        ["/api/profile/smart-fill/cache/set", {}],
        ["/api/profile/smart-fill/cache/set", { cacheKey: "big", mappings: [{ fieldId: "f", profilePath: "basic.fullName", padding: "x".repeat(260 * 1024) }] }],
        ["/api/profile/smart-fill/runs/log", { logs: Array.from({ length: 101 }, () => ({ message: "x" })) }],
        ["/api/profile/smart-fill/runs/log", { logs: [{ message: "x".repeat(65 * 1024) }] }],
        ["/api/feedback", { content: "" }],
      ];
      for (const [path, body] of cases) {
        const res = await post(app, path, EXT, body);
        expect(res.status, `${path} ${json(body).slice(0, 60)}`).toBe(400);
      }
      expect((await post(app, "/api/profile/smart-fill/option-match", EXT, "not-an-object")).status).toBe(400);
    } finally {
      store.close();
    }
  });

  it("caches only structural mappings (no PII, transform preserved) and enforces 400/401-free extension auth boundary", async () => {
    const { app, store, extensionStore } = buildApp();
    try {
      const setRes = await post(app, "/api/profile/smart-fill/cache/set", EXT, {
        cacheKey: "cache-key-1",
        adapterId: "greenhouse",
        modelSignature: "sig-1",
        ttlSeconds: 30,
        mappings: [
          {
            fieldId: "f1",
            profilePath: "basic.fullName",
            catalogKey: "basic.fullName",
            confidence: 0.9,
            intent: "张三 13800000000",
            category: "secret@x.com",
            reason: "用户手机号 13800000000",
            transform: { type: "date_part", part: "month" },
            source: "plugin-direct",
          },
          { fieldId: "f2", profilePath: "张三 13800000000", catalogKey: "secret@x.com", confidence: 0.8, source: "backend" },
        ],
      });
      expect(setRes.status).toBe(200);
      expect(await setRes.json()).toEqual({ ok: true });
      const getRes = await post(app, "/api/profile/smart-fill/cache/get", EXT, { cacheKey: "cache-key-1", adapterId: "greenhouse", modelSignature: "sig-1" });
      expect(getRes.status).toBe(200);
      const body = await getRes.json() as { hit: boolean; mappings: Array<Record<string, unknown>> };
      expect(body.hit).toBe(true);
      expect(body.mappings).toHaveLength(1);
      expect(body.mappings[0]).toMatchObject({ fieldId: "f1", profilePath: "basic.fullName", transform: { type: "date_part", part: "month" } });
      expect(JSON.stringify(body)).not.toContain("13800000000");
      expect(JSON.stringify(body)).not.toContain("secret@x.com");
      const raw = extensionStore!.countCacheRows!();
      expect(raw).toBe(1);
      const stored = store.db.prepare("SELECT mappings_json, expires_at FROM smartfill_cache").get() as { mappings_json: string; expires_at: number };
      expect(stored.mappings_json).not.toContain("13800000000");
      expect(stored.mappings_json).not.toContain("secret@x.com");
      // ttlSeconds=30 is clamped up to 60s; 604800s is the hard ceiling.
      expect(stored.expires_at).toBeGreaterThan(Date.now() + 55_000);
      await post(app, "/api/profile/smart-fill/cache/set", EXT, { cacheKey: "cache-key-2", adapterId: "a", modelSignature: "m", ttlSeconds: 9_999_999, mappings: [] });
      const long = store.db.prepare("SELECT expires_at FROM smartfill_cache WHERE cache_key = ?").get("cache-key-2") as { expires_at: number };
      expect(long.expires_at).toBeLessThanOrEqual(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1000);
      // adapter/model mismatch misses
      const miss = await post(app, "/api/profile/smart-fill/cache/get", EXT, { cacheKey: "cache-key-1", adapterId: "lever", modelSignature: "sig-1" });
      expect((await miss.json() as { hit: boolean }).hit).toBe(false);

      // extension origin requires the ingest token
      const noToken = await app.request("/api/profile/smart-fill/cache/get", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "chrome-extension://ext", host: "127.0.0.1:18810" },
        body: json({ cacheKey: "cache-key-1", adapterId: "greenhouse", modelSignature: "sig-1" }),
      });
      expect(noToken.status).toBe(403);
      const denied = await noToken.json() as { reason: string; detail: string };
      expect(denied.reason).toBe("needs_pairing");
      expect(denied.detail).toContain("http://127.0.0.1:18810");
      expect(denied.detail).not.toContain("8766");
    } finally {
      store.close();
    }
  });

  it("is honest on runtimes without extensionStore (cache/set + feedback 501; cache/get miss)", async () => {
    const { app, store } = buildApp({ extensionStore: false });
    try {
      expect((await post(app, "/api/profile/smart-fill/cache/set", LOCAL, { cacheKey: "k", mappings: [] })).status).toBe(501);
      expect((await post(app, "/api/feedback", LOCAL, { content: "反馈" })).status).toBe(501);
      const get = await post(app, "/api/profile/smart-fill/cache/get", LOCAL, { cacheKey: "k", adapterId: "", modelSignature: "" });
      expect(get.status).toBe(200);
      expect(await get.json()).toMatchObject({ hit: false, channel: "none" });
    } finally {
      store.close();
    }
  });

  it("handles option matching without 1-char / short-Latin alias false positives", async () => {
    const { app, store } = buildApp();
    try {
      const postOpt = async (resume_value: string, candidates: string[]) =>
        (await post(app, "/api/profile/smart-fill/option-match", LOCAL, { candidates, resume_value })).json();
      expect(await postOpt("男", ["男女不限", "男", "女"])).toMatchObject({ value: "男", matchType: "EXACT" });
      expect(await postOpt("女", ["男女不限"])).toMatchObject({ value: "", matchType: "NONE" });
      expect(await postOpt("no", ["not applicable", "no"])).toMatchObject({ value: "no", matchType: "EXACT" });
      expect(await postOpt("no", ["not applicable"])).toMatchObject({ value: "", matchType: "NONE" });
      expect(await postOpt("本科及以上", ["本科", "硕士"])).toMatchObject({ value: "本科", matchType: "ALIAS" });
    } finally {
      store.close();
    }
  });
});

describe("extension CORS & gate", () => {
  it("adds extension CORS on OPTIONS and actual /api responses, never on /api/pairing", async () => {
    const { app, store } = buildApp();
    try {
      const preflight = await app.request("/api/profile/smart-fill/ping", {
        method: "OPTIONS",
        headers: { origin: "chrome-extension://ext", "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-offeru-ingest-token" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("chrome-extension://ext");
      expect(preflight.headers.get("vary")).toContain("Origin");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("X-OfferU-Ingest-Token");

      const actual = await post(app, "/api/profile/smart-fill/ping", EXT, {});
      expect(actual.headers.get("access-control-allow-origin")).toBe("chrome-extension://ext");
      expect(actual.headers.get("vary")).toContain("Origin");
      const denied = await app.request("/api/profile/smart-fill/ping", { method: "POST", headers: { "content-type": "application/json", origin: "chrome-extension://ext" }, body: "{}" });
      expect(denied.status).toBe(403);
      expect(denied.headers.get("access-control-allow-origin")).toBe("chrome-extension://ext");

      const pairingPreflight = await app.request("/api/pairing", { method: "OPTIONS", headers: { origin: "chrome-extension://ext" } });
      expect(pairingPreflight.headers.get("access-control-allow-origin")).toBeNull();
      const pairing = await app.request("/api/pairing", { headers: { origin: "chrome-extension://ext" } });
      expect(pairing.status).toBe(403);
      expect(pairing.headers.get("access-control-allow-origin")).toBeNull();
      // local page pairing still works
      const local = await app.request("/api/pairing", { headers: { host: "127.0.0.1:8766" } });
      expect(local.status).toBe(200);
    } finally {
      store.close();
    }
  });

  it("allows the bounded auxiliary extension paths with a token and keeps everything else denied", async () => {
    const { app, store } = buildApp();
    try {
      expect((await post(app, "/api/feedback", { ...EXT }, { content: "不错" })).status).toBe(200);
      expect((await post(app, "/api/feedback", { ...EXT, "x-offeru-ingest-token": "wrong" }, { content: "不错" })).status).toBe(403);
      expect((await post(app, "/api/settings", EXT, { a: 1 })).status).toBe(403);
      expect((await post(app, "/api/companion/submit/receipt", EXT, { job_id: 999, idempotency_key: "k", source_url: "https://x" })).status).toBe(404);
    } finally {
      store.close();
    }
  });
});

describe("extension approvals persistence, 24h TTL & retry/dismiss", () => {
  it("uses the 24h TTL and 7d expired retention constants", () => {
    expect(APPROVAL_TTL_MS).toBe(24 * 60 * 60_000);
    expect(EXPIRED_RETENTION_MS).toBe(7 * 24 * 60 * 60_000);
  });

  it("persists approvals and statuses across SQLite reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "offeru-f1-approvals-"));
    const dbPath = join(dir, "test.db");
    try {
      let store = new SqliteCoreStore(dbPath);
      let app = buildApp({ db: store }).app;
      const queued = await post(app, "/api/tools/save", EXT, { type: "memory", data: { kind: "note", title: "持久化的", body: "x" } });
      expect(queued.status).toBe(202);
      const { approval } = await queued.json() as { approval: { id: string } };
      store.close();

      store = new SqliteCoreStore(dbPath);
      app = buildApp({ db: store }).app;
      const list = await (await app.request("/api/companion/extension-approvals")).json() as { items: Array<{ id: string }> };
      expect(list.items.map((i) => i.id)).toEqual([approval.id]);
      const ok = await post(app, `/api/companion/extension-approvals/${approval.id}/approve`, LOCAL);
      expect(ok.status).toBe(200);
      store.close();

      store = new SqliteCoreStore(dbPath);
      app = buildApp({ db: store }).app;
      const status = await (await app.request(`/api/companion/extension-approvals/${approval.id}`)).json() as { status: string };
      expect(status.status).toBe("approved");
      expect((await post(app, `/api/companion/extension-approvals/${approval.id}/approve`, LOCAL)).status).toBe(409);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists expired/failed items, retries them (preserving record_updated_at), and dismisses them", async () => {
    const { app, store, extensionStore } = buildApp();
    try {
      await saveRecord(store, { type: "job", data: { title: "后端", company: "字节" } }, ctx());
      const job = (await store.all("job"))[0];
      const queued = await post(app, "/api/tools/save", EXT, { type: "job", id: job.id, data: { title: "后端改" } });
      expect(queued.status).toBe(202);
      const { approval } = await queued.json() as { approval: { id: string; record_updated_at: string } };
      expect(approval.record_updated_at).toBeTruthy();
      // Force it into the expired state as if 24h passed and a new process started.
      store.db.prepare("UPDATE extension_approvals SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), approval.id);
      const second = buildApp({ db: store }).app;
      const expiredList = await (await second.request("/api/companion/extension-approvals?include_expired=1")).json() as {
        items: unknown[]; expired: Array<{ id: string; status: string; record_updated_at: string }>;
      };
      expect(expiredList.items).toEqual([]);
      expect(expiredList.expired.map((i) => i.id)).toContain(approval.id);
      expect(expiredList.expired.find((i) => i.id === approval.id)?.status).toBe("expired");
      expect(expiredList.expired.find((i) => i.id === approval.id)?.record_updated_at).toBe(approval.record_updated_at);

      // Extension origin can never retry/dismiss.
      expect((await post(second, `/api/companion/extension-approvals/${approval.id}/retry`, EXT, {})).status).toBe(403);
      expect((await second.request(`/api/companion/extension-approvals/${approval.id}`, { method: "DELETE", headers: EXT })).status).toBe(403);

      // Retry keeps the original record_updated_at: after a user edit the stale gate must still reject execution.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await post(second, "/api/tools/save", LOCAL, { type: "job", id: job.id, data: { title: "用户自己改的" } });
      const staleRetry = await post(second, `/api/companion/extension-approvals/${approval.id}/retry`, LOCAL, { execute: true });
      expect(staleRetry.status).toBe(409);
      expect((await staleRetry.json() as { status: string }).status).toBe("stale");

      // A fresh failed approval can be retried -> pending -> dismissed only when expired/failed.
      const failQueue = await post(second, "/api/companion/board-login/boss/start", EXT, {});
      expect(failQueue.status).toBe(202);
      const { approval: login } = await failQueue.json() as { approval: { id: string } };
      const failedOutcome = await post(second, `/api/companion/extension-approvals/${login.id}/approve`, LOCAL);
      expect(failedOutcome.status).toBe(409);
      expect((await failedOutcome.json() as { status: string }).status).toBe("failed");
      expect((await post(second, `/api/companion/extension-approvals/${login.id}/retry`, LOCAL, {})).status).toBe(200);
      expect((await post(second, `/api/companion/extension-approvals/${login.id}/retry`, LOCAL, {})).status).toBe(409); // pending cannot retry
      expect((await second.request(`/api/companion/extension-approvals/${login.id}`, { method: "DELETE", headers: LOCAL })).status).toBe(409); // pending cannot dismiss
      const rejected = await post(second, `/api/companion/extension-approvals/${login.id}/reject`, LOCAL);
      expect(rejected.status).toBe(200);
      expect((await post(second, `/api/companion/extension-approvals/${login.id}/retry`, LOCAL, {})).status).toBe(409);
      expect((await second.request(`/api/companion/extension-approvals/${login.id}`, { method: "DELETE", headers: LOCAL })).status).toBe(409);

      // A failed item can be dismissed outright.
      const failQueue2 = await post(second, "/api/companion/board-login/boss/start", EXT, {});
      const { approval: login2 } = await failQueue2.json() as { approval: { id: string } };
      expect((await post(second, `/api/companion/extension-approvals/${login2.id}/approve`, LOCAL)).status).toBe(409);
      const dismissed = await second.request(`/api/companion/extension-approvals/${login2.id}`, { method: "DELETE", headers: LOCAL });
      expect(dismissed.status).toBe(200);
      expect(await dismissed.json()).toMatchObject({ ok: true, removed: true });
      expect((await second.request(`/api/companion/extension-approvals/${login2.id}`)).status).toBe(404);

      // An expired item with no stale edit can be retried and executed in one call.
      const memQueue = await post(second, "/api/tools/save", EXT, { type: "memory", data: { kind: "note", title: "重试成功", body: "x" } });
      const { approval: mem } = await memQueue.json() as { approval: { id: string } };
      store.db.prepare("UPDATE extension_approvals SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), mem.id);
      const third = buildApp({ db: store }).app;
      const retried = await post(third, `/api/companion/extension-approvals/${mem.id}/retry`, LOCAL, { execute: true });
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({ id: mem.id, status: "approved" });
      expect((await store.all("memory")).some((m) => m.title === "重试成功")).toBe(true);
      expect(extensionStore).toBeTruthy();
    } finally {
      store.close();
    }
  });

  it("returns 501 stubs and empty expired shape when approvals are absent (web / Worker)", async () => {
    const { app, store } = buildApp({ ingestToken: false });
    try {
      const list = await app.request("/api/companion/extension-approvals?include_expired=1");
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ items: [], expired: [] });
      const plain = await app.request("/api/companion/extension-approvals");
      expect(await plain.json()).toEqual({ items: [] });
      expect((await post(app, "/api/companion/extension-approvals/x/retry", LOCAL, {})).status).toBe(501);
      expect((await app.request("/api/companion/extension-approvals/x", { method: "DELETE", headers: LOCAL })).status).toBe(501);
      expect((await post(app, "/api/companion/extension-approvals/x/approve", LOCAL)).status).toBe(501);
    } finally {
      store.close();
    }
  });

  it("sweeps expired loaded rows to expired, then deletes them only after the 7d retention", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const persistence = new SqliteExtensionStore(store);
      let now = 1_000_000;
      const a = new ExtensionApprovals(store, () => now, persistence);
      const item = await a.create("POST", "/api/companion/board-login/boss/start", "{}");
      expect(item).not.toBeNull();
      now += APPROVAL_TTL_MS + 1;
      const reloaded = new ExtensionApprovals(store, () => now, persistence);
      expect(reloaded.get(item!.id)?.status).toBe("expired");
      expect(reloaded.listExpired().map((i) => i.id)).toEqual([item!.id]);
      now += EXPIRED_RETENTION_MS + 1;
      const pruned = new ExtensionApprovals(store, () => now, persistence);
      expect(pruned.get(item!.id)).toBeNull();
      expect(persistence.loadAllApprovals()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("persists the approved claim before replay; a throwing replay never re-runs after restart", async () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const persistence = new SqliteExtensionStore(store);
      const a = new ExtensionApprovals(store, Date.now, persistence);
      const item = await a.create("POST", "/api/tools/save", JSON.stringify({ type: "memory", data: { kind: "note", title: "x" } }));
      expect(item).not.toBeNull();
      const first = await a.approve(item!.id, async () => { throw new Error("boom"); });
      expect(first?.ran).toBe(false);
      expect(first?.item.status).toBe("failed");
      expect(persistence.loadAllApprovals().find((row) => row.id === item!.id)?.status).toBe("failed");
      const reloaded = new ExtensionApprovals(store, Date.now, persistence);
      let runs = 0;
      const second = await reloaded.approve(item!.id, async () => { runs += 1; return { status: 200, body: {} }; });
      expect(second?.ran).toBe(false);
      expect(runs).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe("submit receipt writeback", () => {
  async function seed(store: SqliteCoreStore) {
    const mainResume = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", body: "# 张三\n\n## 教育\n\n### 复旦大学 | 计算机\n" } }, ctx())).record;
    const job = (await saveRecord(store, { type: "job", data: { title: "后端", company: "字节", url: "https://jobs.example.com/1" } }, ctx())).record;
    const otherJob = (await saveRecord(store, { type: "job", data: { title: "前端", company: "别家", url: "https://jobs.example.com/2" } }, ctx())).record;
    const otherResume = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "别家定制", job_id: otherJob.id, body: "# 张三\n" } }, ctx())).record;
    return { mainResume, job, otherJob, otherResume };
  }

  it("advances saved/ready -> applied, binds resume, dedupes idempotency and is undoable", async () => {
    const { app, store, extensionStore } = buildApp();
    try {
      const { mainResume, job } = await seed(store);
      const body = {
        job_id: job.id, applied_resume_id: mainResume.id, source_url: "https://jobs.example.com/1",
        company: "字节", role: "后端", application_id: "APP-1", occurred_at: 1700000000000, idempotency_key: "idem-1",
      };
      const res = await post(app, "/api/companion/submit/receipt", EXT, body);
      expect(res.status).toBe(200);
      const out = await res.json() as { status: string; job_status: string; applied_resume_id: number; change_id: number };
      expect(out).toMatchObject({ status: "processed", job_status: "applied", applied_resume_id: mainResume.id });
      expect(out.change_id).toBeGreaterThan(0);
      const updated = await store.get("job", job.id);
      expect(updated).toMatchObject({ status: "applied", applied_resume_id: mainResume.id });
      expect((updated as any).submission_receipt).toMatchObject({ idempotency_key: "idem-1", source_url: "https://jobs.example.com/1", application_id: "APP-1" });
      const changesAfter = (await store.changes(100)).length;
      expect(extensionStore!.getReceipt("idem-1")).toMatchObject({ job_id: job.id, change_id: out.change_id });

      const dup = await post(app, "/api/companion/submit/receipt", EXT, body);
      expect(dup.status).toBe(200);
      expect(await dup.json()).toMatchObject({ status: "already-processed", change_id: out.change_id });
      expect((await store.changes(100)).length).toBe(changesAfter);

      // Reusing the same idempotency key for another job is a conflict, never mixed job/status data.
      const secondJob = (await saveRecord(store, { type: "job", data: { title: "别岗", company: "别家", url: "https://jobs.example.com/2" } }, ctx())).record;
      const changesBeforeConflict = (await store.changes(100)).length;
      const conflict = await post(app, "/api/companion/submit/receipt", EXT, {
        ...body,
        job_id: secondJob.id,
        applied_resume_id: undefined,
        source_url: "https://jobs.example.com/2",
      });
      expect(conflict.status).toBe(409);
      const untouched = await store.get("job", secondJob.id);
      expect(untouched?.status).toBe("saved");
      expect((await store.changes(100)).length).toBe(changesBeforeConflict);

      const undo = await post(app, "/api/tools/undo", LOCAL, { change_id: out.change_id });
      expect(undo.status).toBe(200);
      const reverted = await store.get("job", job.id);
      expect(reverted?.status).toBe("saved");
      expect((reverted as any).applied_resume_id).toBeUndefined();
      expect((reverted as any).submission_receipt).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("records evidence without regressing later terminal statuses", async () => {
    const { app, store } = buildApp();
    try {
      const { mainResume } = await seed(store);
      for (const status of ["applied", "test", "interview", "offer", "rejected", "closed"] as const) {
        const job = (await saveRecord(store, { type: "job", data: { title: `岗-${status}`, company: "公司" } }, ctx())).record;
        await saveRecord(store, { type: "job", id: job.id, data: { status } }, ctx());
        const res = await post(app, "/api/companion/submit/receipt", EXT, {
          job_id: job.id, applied_resume_id: mainResume.id, source_url: `https://jobs.example.com/${status}`, idempotency_key: `idem-${status}`,
        });
        expect(res.status, status).toBe(200);
        expect(await res.json()).toMatchObject({ status: "processed", job_status: status });
        const after = await store.get("job", job.id);
        expect(after?.status).toBe(status);
        expect((after as any).submission_receipt?.idempotency_key).toBe(`idem-${status}`);
      }
    } finally {
      store.close();
    }
  });

  it("validates missing job, cross-job resume, bad body and storage-none", async () => {
    const { app, store } = buildApp();
    try {
      const { job, otherResume, mainResume } = await seed(store);
      expect((await post(app, "/api/companion/submit/receipt", EXT, { job_id: 99999, source_url: "https://x", idempotency_key: "k" })).status).toBe(404);
      expect((await post(app, "/api/companion/submit/receipt", EXT, { job_id: job.id, applied_resume_id: otherResume.id, source_url: "https://x", idempotency_key: "k" })).status).toBe(400);
      expect((await post(app, "/api/companion/submit/receipt", EXT, { job_id: job.id, applied_resume_id: 99999, source_url: "https://x", idempotency_key: "k" })).status).toBe(400);
      expect((await post(app, "/api/companion/submit/receipt", EXT, { job_id: job.id, source_url: "", idempotency_key: "k" })).status).toBe(400);
      expect((await post(app, "/api/companion/submit/receipt", EXT, { job_id: "x", source_url: "https://x", idempotency_key: "k" })).status).toBe(400);
      const ok = await post(app, "/api/companion/submit/receipt", EXT, { job_id: job.id, applied_resume_id: mainResume.id, source_url: "https://x", idempotency_key: "k-valid" });
      expect(ok.status).toBe(200);
    } finally {
      store.close();
    }
    const worker = buildApp({ storage: "none", extensionStore: false });
    try {
      const res = await post(worker.app, "/api/companion/submit/receipt", EXT, { job_id: 1, source_url: "https://x", idempotency_key: "k" });
      expect(res.status).toBe(501);
    } finally {
      worker.store.close();
    }
  });

  it("works on local-web (no extensionStore) with job-record idempotency", async () => {
    const { app, store } = buildApp({ extensionStore: false, storage: "indexeddb" });
    try {
      const { mainResume, job } = await seed(store);
      const body = { job_id: job.id, applied_resume_id: mainResume.id, source_url: "https://jobs.example.com/1", idempotency_key: "web-1" };
      const first = await post(app, "/api/companion/submit/receipt", EXT, body);
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ status: "processed", job_status: "applied", applied_resume_id: mainResume.id });
      const dup = await post(app, "/api/companion/submit/receipt", EXT, body);
      expect(await dup.json()).toMatchObject({ status: "already-processed" });
    } finally {
      store.close();
    }
  });
});

describe("extension resume + feedback + version", () => {
  it("serves /api/resume list/detail/export image and validates scale/renderer", async () => {
    const { app, store } = buildApp();
    try {
      await saveRecord(store, { type: "profile", data: { name: "张三" } }, ctx());
      const doc = (await saveRecord(store, { type: "doc", data: { kind: "resume", title: "主简历", body: "# 张三\n\n## 个人简介\n\n做过系统\n\n## 教育\n\n### 复旦大学 | 计算机\n\n- GPA 3.8" } }, ctx())).record;
      const list = await app.request("/api/resume/");
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual([expect.objectContaining({ id: doc.id, title: "主简历", user_name: "张三", job_id: null })]);
      expect((await app.request("/api/resume")).status).toBe(200);

      const detailRes = await app.request(`/api/resume/${doc.id}`);
      expect(detailRes.status).toBe(200);
      const detail = await detailRes.json() as { summary: string; sections: Array<{ section_type: string; title: string; visible: boolean; content_json: Array<Record<string, unknown>> }> };
      expect(detail.summary).toContain("做过系统");
      expect(detail.sections.every((s) => s.section_type !== "summary")).toBe(true);
      expect(detail.sections).toEqual(expect.arrayContaining([expect.objectContaining({ section_type: "education", title: expect.any(String), visible: true })]));

      const img = await app.request(`/api/resume/${doc.id}/export/image?scale=1.5`);
      expect(img.status).toBe(200);
      expect(img.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await img.arrayBuffer())[0]).toBe(0x89);
      expect((await app.request(`/api/resume/${doc.id}/export/image?scale=3`)).status).toBe(400);
      expect((await app.request(`/api/resume/${doc.id}/export/image?scale=abc`)).status).toBe(400);
      expect((await app.request("/api/resume/99999")).status).toBe(404);
    } finally {
      store.close();
    }
    const noRenderer = buildApp({ renderer: null });
    try {
      const doc = (await saveRecord(noRenderer.store, { type: "doc", data: { kind: "resume", title: "主简历", body: "# 张三" } }, ctx())).record;
      expect((await noRenderer.app.request(`/api/resume/${doc.id}/export/image`)).status).toBe(501);
    } finally {
      noRenderer.store.close();
    }
  });

  it("persists validated feedback and returns bounded version metadata", async () => {
    const { app, store } = buildApp();
    try {
      const res = await post(app, "/api/feedback", EXT, { content: "希望支持更多站点", contact: "me@example.com", created_at: "2026-12-27T00:00:00.000Z" });
      expect(res.status).toBe(200);
      const out = await res.json() as { ok: boolean; id: string };
      expect(out.ok).toBe(true);
      expect(out.id).toMatch(/^fb-/);
      const row = store.db.prepare("SELECT content, contact, created_at FROM extension_feedback WHERE id = ?").get(out.id) as { content: string; contact: string; created_at: string };
      expect(row).toEqual({ content: "希望支持更多站点", contact: "me@example.com", created_at: "2026-12-27T00:00:00.000Z" });
      expect((await post(app, "/api/feedback", EXT, { content: "x".repeat(4001) })).status).toBe(400);
      expect((await post(app, "/api/feedback", EXT, { content: "ok", created_at: "not-a-date" })).status).toBe(200);

      const version = await app.request("/api/extension/version");
      expect(await version.json()).toEqual({
        version: "0.2.0", latest_version: "0.2.0", min_supported_version: "0.1.0", download_url: null,
      });
    } finally {
      store.close();
    }
  });
});

describe("SqliteExtensionStore cache & receipts", () => {
  it("enforces TTL, adapter/model match and 500-row LRU with deterministic eviction", () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const ext = new SqliteExtensionStore(store);
      const row = (key: string) => ({
        cacheKey: key, adapterId: "a", modelSignature: "m", mappings: [], channel: "backend" as const,
        fallbackUsed: false, expiresAt: 10_000, runId: key,
      });
      ext.setCache(row("k0"), 1);
      expect(ext.getCache("k0", "a", "m", 2)).not.toBeNull();
      expect(ext.getCache("k0", "a", "m", 10_000)).toBeNull(); // expires_at <= now
      ext.setCache(row("k1"), 10);
      for (let i = 0; i < 505; i += 1) ext.setCache(row(`k-${i}`), 100 + i);
      expect(ext.countCacheRows!()).toBeLessThanOrEqual(500);
      expect(ext.getCache("k1", "a", "m", 1000)).toBeNull(); // oldest evicted
      expect(ext.getCache("k-504", "a", "m", 1000)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("keeps submission receipts insert-once and updates result", () => {
    const store = new SqliteCoreStore(":memory:");
    try {
      const ext = new SqliteExtensionStore(store);
      const base = {
        idempotency_key: "r1", job_id: 1, applied_resume_id: 2, source_url: "https://x",
        company: "c", role: "r", application_id: "a", occurred_at: 123, change_id: null, created_at: "2026-12-27T00:00:00.000Z",
      };
      expect(ext.insertReceipt(base)).toBe(true);
      expect(ext.insertReceipt(base)).toBe(false);
      ext.updateReceiptResult("r1", 7, 3);
      expect(ext.getReceipt("r1")).toMatchObject({ change_id: 7, applied_resume_id: 3 });
      ext.deleteReceipt("r1");
      expect(ext.getReceipt("r1")).toBeNull();
    } finally {
      store.close();
    }
  });
});
