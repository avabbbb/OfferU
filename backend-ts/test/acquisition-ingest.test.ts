import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { registerCompanionRoutes } from "../src/routes/companion";
import { SqliteCoreStore } from "../src/store";

const TOKEN = "ingest-token-1234567890abcdef";

function appWith(token: string | null) {
  const store = new SqliteCoreStore(":memory:");
  const app = createApp({
    store,
    runtime: "node",
    storage: "sqlite",
    pairingToken: () => "pairing-token-1234567890abcdef",
    ingestToken: token === null ? undefined : () => token,
  });
  registerCompanionRoutes(app);
  return { app, store };
}

describe("companion job ingest token", () => {
  it("rejects a missing or wrong token", async () => {
    const { app, store } = appWith(TOKEN);
    const body = JSON.stringify({ type: "job", data: { company: "字节", title: "AI 产品经理" } });

    const missing = await app.request("/api/companion/ingest/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(missing.status).toBe(403);

    const wrong = await app.request("/api/companion/ingest/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-offeru-ingest-token": "nope" },
      body,
    });
    expect(wrong.status).toBe(403);
    store.close();
  });

  it("saves a captured job with the right token", async () => {
    const { app, store } = appWith(TOKEN);
    const res = await app.request("/api/companion/ingest/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-offeru-ingest-token": TOKEN },
      body: JSON.stringify({ type: "job", data: { company: "字节", title: "AI 产品经理", url: "https://jobs.example.com/1" } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { record: { type: string; title: string } };
    expect(body.record).toMatchObject({ type: "job", title: "AI 产品经理" });
    expect((await store.all("job")).length).toBe(1);
    store.close();
  });

  it("job + deadline land in one batch; a bad deadline stores nothing (W2-3)", async () => {
    const { app, store } = appWith(TOKEN);
    const post = (deadline: string) => app.request("/api/companion/ingest/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-offeru-ingest-token": TOKEN, "x-offeru-actor": encodeURIComponent("插件") },
      body: JSON.stringify({ type: "job", data: { company: "字节", title: "AI 产品经理" }, deadline }),
    });
    expect((await post("下周")).status).toBe(400);
    expect((await store.all("job")).length).toBe(0);
    const ok = await post("2099-01-01");
    expect(ok.status).toBe(200);
    const [deadline] = await store.all("event");
    expect(deadline).toMatchObject({ kind: "deadline", at: "2099-01-01" });
    const ops = (await store.changes(10)).map((row) => row.op);
    expect(ops.length).toBe(2);
    expect(new Set(ops).size).toBe(1);
    store.close();
  });

  it("only accepts job payloads", async () => {
    const { app, store } = appWith(TOKEN);
    const res = await app.request("/api/companion/ingest/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-offeru-ingest-token": TOKEN },
      body: JSON.stringify({ type: "doc", data: { title: "x" } }),
    });
    expect(res.status).toBe(400);
    store.close();
  });

  it("enforces the token for every chrome-extension write", async () => {
    const { app, store } = appWith(TOKEN);
    const body = JSON.stringify({ type: "job", data: { company: "字节", title: "后端" } });
    const blocked = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "chrome-extension://abc" },
      body,
    });
    expect(blocked.status).toBe(403);
    // W4-4：插件首次使用 token 为空时，403 带上 needs_pairing 和恢复办法（旧代码只有「请求被拒绝」）。
    expect(await blocked.json()).toMatchObject({ reason: "needs_pairing", detail: expect.stringContaining("打开") });

    // A valid token imports jobs directly; a generic save waits for the user's yes (202) and writes nothing yet.
    const outOfScope = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "chrome-extension://abc", "x-offeru-ingest-token": TOKEN },
      body,
    });
    expect(outOfScope.status).toBe(202);

    // The one generic write the extension makes: the deadline event under a job it just saved.
    const deadline = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "chrome-extension://abc", "x-offeru-ingest-token": TOKEN },
      body: JSON.stringify({ type: "event", data: { title: "截止：后端", kind: "deadline", at: "2027-01-31" } }),
    });
    expect(deadline.status).toBe(200);
    store.close();
  });

  it("rejects cross-site writes to the legacy tools route", async () => {
    const { app, store } = appWith(TOKEN);
    const body = JSON.stringify({ type: "job", data: { company: "字节", title: "后端" } });
    const blocked = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body,
    });
    expect(blocked.status).toBe(403);

    const local = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:7410" },
      body,
    });
    expect(local.status).toBe(200);
    store.close();
  });

  it("rejects cross-site writes to task control and legacy BOSS login", async () => {
    const { app, store } = appWith(TOKEN);
    for (const path of ["/api/applications/boss-login/start", "/api/agent/background/tasks/bgt_000000000000/resume"]) {
      const res = await app.request(path, {
        method: "POST",
        headers: { "content-type": "text/plain", origin: "https://evil.example" },
        body: "{}",
      });
      expect(res.status).toBe(403);
    }
    store.close();
  });

  it("returns the ingest token only to a local page", async () => {
    const { app, store } = appWith(TOKEN);
    const local = await app.request("/api/pairing", { headers: { host: "127.0.0.1:8766" } });
    expect(local.status).toBe(200);
    expect((await local.json() as { ingest_token: string }).ingest_token).toBe(TOKEN);

    const remote = await app.request("/api/pairing", { headers: { origin: "https://evil.example" } });
    expect(remote.status).toBe(403);
    expect((await app.request("/api/pairing", { headers: { origin: "chrome-extension://abc" } })).status).toBe(403);
    store.close();
  });

  it("「检查连接」的只读探针：token 对才算连好，空的或错的返回 needs_pairing", async () => {
    const { app, store } = appWith(TOKEN);
    const check = (token: string) => app.request("/api/companion/ingest/check", { headers: { origin: "chrome-extension://abc", "x-offeru-ingest-token": token } });
    // 旧代码：没有这个探针（404），「检查连接」只看 /api/health，token 为空也显示「连接正常」。
    expect(await (await check(TOKEN)).json()).toEqual({ ok: true });
    for (const bad of await Promise.all(["", "wrong-token-000000000000000000"].map(check))) {
      expect(bad.status).toBe(403);
      expect(await bad.json()).toMatchObject({ ok: false, reason: "needs_pairing" });
    }
    store.close();
  });

  it("answers 501 when the runtime has no ingest token", async () => {
    const { app, store } = appWith(null);
    const res = await app.request("/api/companion/ingest/jobs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-offeru-ingest-token": TOKEN },
      body: JSON.stringify({ type: "job", data: { title: "x" } }),
    });
    expect(res.status).toBe(501);
    store.close();
  });
});
