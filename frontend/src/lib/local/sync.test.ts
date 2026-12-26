// @vitest-environment node
// (MemoryS3 checks `body instanceof Uint8Array`; jsdom has its own Uint8Array.)
import { describe, expect, it } from "vitest";
import { MemoryCoreStore, MemoryS3, MemoryStateStore, S3BlobStore, SyncEngine } from "@offeru/sync";
import { saveRecord } from "@offeru/core";

import { BrowserSyncController } from "./sync";

function memoryBox() {
  const items = new Map<string, unknown>();
  return {
    getItem: async (key: string) => (items.has(key) ? structuredClone(items.get(key)) : null),
    setItem: async (key: string, value: unknown) => { items.set(key, structuredClone(value)); return value; },
    removeItem: async (key: string) => { items.delete(key); },
  } as unknown as LocalForage;
}

const PASS = "a long sync passphrase";

describe("web build /api/sync controller", () => {
  it("pulls what another device (the Agent's CLI) pushed, keeps secrets out of status, survives a reload", async () => {
    const s3 = new MemoryS3();
    const bucket = { endpoint: "https://s3.mock.local", bucket: s3.bucket, region: "auto", accessKeyId: s3.accessKeyId, secretAccessKey: "the-secret-key", prefix: "offeru" };
    const agentStore = new MemoryCoreStore();
    await saveRecord(agentStore, { type: "job", data: { company: "飞书", title: "产品经理实习生" } }, { actor: "agent", now: "2026-11-26T12:00:00Z", today: "2026-11-26" });
    await new SyncEngine({ store: agentStore, blobs: new S3BlobStore(bucket, s3.fetch), state: new MemoryStateStore(), passphrase: PASS, kdfIterations: 1000 }).sync();

    const box = memoryBox();
    const page = new MemoryCoreStore();
    const sync = new BrowserSyncController(page, { fetch: s3.fetch, kdfIterations: 1000, box });
    await expect(sync.configure({ ...bucket, passphrase: "wrong passphrase" })).rejects.toMatchObject({ code: "passphrase" });
    const status = await sync.configure({ ...bucket, passphrase: PASS });
    expect(JSON.stringify(status)).not.toContain("the-secret-key");
    expect(status).toMatchObject({ configured: true, config: { bucket: s3.bucket, accessKeyId: expect.stringContaining("••••") } });
    const { result } = await sync.syncNow();
    expect(result.pulled).toBe(1);

    const reloaded = new BrowserSyncController(page, { fetch: s3.fetch, kdfIterations: 1000, box });
    expect(await reloaded.configured()).toBe(true);
    await expect(reloaded.syncNow()).resolves.toMatchObject({ result: { pulled: 0 } });
  });

  it("exposes unresolved sync conflicts and resolves them with undoable writes", async () => {
    const s3 = new MemoryS3();
    const bucket = { endpoint: "https://s3.mock.local", bucket: s3.bucket, region: "auto", accessKeyId: s3.accessKeyId, secretAccessKey: "the-secret-key", prefix: "offeru" };
    const agentStore = new MemoryCoreStore();
    const agentEngine = new SyncEngine({ store: agentStore, blobs: new S3BlobStore(bucket, s3.fetch), state: new MemoryStateStore(), passphrase: PASS, kdfIterations: 1000 });
    const job = (await saveRecord(agentStore, { type: "job", data: { company: "飞书", title: "产品经理", city: "北京" } }, { actor: "你", now: "2026-12-20T10:00:00.000Z", today: "2026-12-20" })).record;
    await agentEngine.sync();

    const box = memoryBox();
    const page = new MemoryCoreStore();
    const sync = new BrowserSyncController(page, { fetch: s3.fetch, kdfIterations: 1000, box });
    await sync.configure({ ...bucket, passphrase: PASS });
    await sync.syncNow();
    const pageJob = (await page.all("job"))[0];
    await saveRecord(page, { type: "job", id: pageJob.id, data: { city: "上海" } }, { actor: "你", now: "2026-12-20T10:05:00.000Z", today: "2026-12-20" });
    await saveRecord(agentStore, { type: "job", id: job.id, data: { city: "深圳" } }, { actor: "你", now: "2026-12-20T10:10:00.000Z", today: "2026-12-20" });
    await agentEngine.sync();
    const pulled = await sync.syncNow();
    expect(pulled.result.conflicts).toBe(1);
    const status = await sync.status();
    expect(status.unresolved_conflicts).toHaveLength(1);
    const conflict = status.unresolved_conflicts![0];
    expect(conflict.fields).toContain("city");
    expect((await page.get("job", pageJob.id))?.city).toBe("深圳");

    const resolved = await sync.resolveConflict(conflict.uid, "local") as { record?: { city?: string }; status?: { unresolved_conflicts?: unknown[] } };
    expect(resolved.record?.city).toBe("上海");
    expect(resolved.status?.unresolved_conflicts).toEqual([]);
    expect((await page.get("job", pageJob.id))?.city).toBe("上海");
    expect((await page.changes(20)).some((row) => row.summary.includes("解决同步冲突") && row.actor === "你")).toBe(true);
  });

  it("diagnoses CORS from the browser with a simple GET (no forbidden OPTIONS headers) and returns origin-bound templates", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const sync = new BrowserSyncController(new MemoryCoreStore(), {
      fetch: async (url, init) => {
        calls.push({ url, init });
        // S3/R2 answer an unsigned bucket GET with 403 AccessDenied once CORS lets the origin read it.
        return new Response("AccessDenied", { status: 403 });
      },
      box: memoryBox(),
    });
    const result = await sync.diagnoseCors({
      endpoint: "https://acc.r2.cloudflarestorage.com",
      bucket: "offeru-bucket",
      origin: "http://127.0.0.1:7410",
      pathStyle: true,
    }) as { ok: boolean; probe?: string; status: number | null; request_url: string; cors: { cloudflare_r2: unknown[]; aws_s3: unknown[] } };
    expect(result.ok).toBe(true);
    expect(result.probe).toBe("browser_get");
    expect(result.status).toBe(403);
    expect(result.request_url).toBe("https://acc.r2.cloudflarestorage.com/offeru-bucket");
    expect(calls[0].init).toMatchObject({ method: "GET", mode: "cors", cache: "no-store" });
    expect(calls[0].init?.headers).toBeUndefined();
    expect(JSON.stringify(result.cors.cloudflare_r2)).toContain("http://127.0.0.1:7410");
    expect(JSON.stringify(result.cors.aws_s3)).toContain("http://127.0.0.1:7410");
  });

  it("reports a browser CORS/network rejection honestly as ok:false while still returning templates", async () => {
    const sync = new BrowserSyncController(new MemoryCoreStore(), {
      fetch: async () => { throw new TypeError("Failed to fetch"); },
      box: memoryBox(),
    });
    const result = await sync.diagnoseCors({
      endpoint: "https://acc.r2.cloudflarestorage.com",
      bucket: "offeru-bucket",
      origin: "http://127.0.0.1:7410",
      pathStyle: true,
    }) as { ok: boolean; probe?: string; status: number | null; error: string | null; cors: { cloudflare_r2: unknown[] } };
    expect(result.ok).toBe(false);
    expect(result.probe).toBe("browser_get");
    expect(result.status).toBeNull();
    expect(result.error).toBe("Failed to fetch");
    expect(JSON.stringify(result.cors.cloudflare_r2)).toContain("http://127.0.0.1:7410");
  });
});
