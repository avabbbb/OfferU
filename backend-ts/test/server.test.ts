import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createApp, type AppDeps } from "../src/app";
import type { StartupRecovery } from "../src/app-context";
import { createAppServer, EXIT_PORT_IN_USE, trackStartupRecovery } from "../src/server";
import { SqliteCoreStore } from "../src/store";

let store: SqliteCoreStore | null = null;
let server: Server | null = null;

afterEach(async () => {
  const closed = Promise.withResolvers<void>();
  if (server) server.close(() => closed.resolve()); else closed.resolve();
  await closed.promise;
  store?.close();
  store = null;
  server = null;
});

async function start(overrides: Partial<AppDeps> = {}): Promise<{ base: string; store: SqliteCoreStore }> {
  const nextStore = new SqliteCoreStore(":memory:");
  const nextServer = createAppServer(nextStore, overrides);
  const listening = Promise.withResolvers<void>();
  nextServer.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = nextServer.address();
  if (!address || typeof address === "string") throw new Error("no port");
  store = nextStore;
  server = nextServer;
  return { base: `http://127.0.0.1:${address.port}`, store: nextStore };
}

describe("TS backend HTTP", () => {
  it("serves health and the tools surface", async () => {
    const { base } = await start();
    const health = await fetch(`${base}/api/health`).then((response) => response.json()) as { status: string; service: string; runtime: string };
    expect(health).toMatchObject({ status: "ok", service: "OfferU", runtime: "node" });
    const tools = await fetch(`${base}/api/tools`).then((response) => response.json()) as { tools: Array<{ name: string; description: string; input: object }> };
    expect(tools.tools.map((tool) => tool.name)).toContain("overview");
    expect(tools.tools[0]).toEqual({ name: "overview", description: expect.stringContaining("先调这个"), input: expect.any(Object) });
  });

  it("writes and reads through /api/tools", async () => {
    const { base } = await start();
    const saved = await fetch(`${base}/api/tools/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:7410" },
      body: JSON.stringify({ type: "job", data: { company: "飞书", title: "产品实习" } }),
    });
    expect(saved.status).toBe(200);
    expect(saved.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:7410");
    const listed = await fetch(`${base}/api/tools/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "job" }),
    }).then((response) => response.json()) as { items: Array<{ company: string; title: string; status: string }> };
    expect(listed.items[0]).toMatchObject({ company: "飞书", title: "产品实习", status: "saved" });
  });

  it("returns a useful 400 for invalid input", async () => {
    const { base } = await start();
    const response = await fetch(`${base}/api/tools/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "job", data: { status: "maybe" } }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { detail: string }).detail).toContain("status");
  });

  it("maps core error codes to HTTP status", async () => {
    const { base } = await start({ search: () => null });
    const missing = await fetch(`${base}/api/tools/get`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "job", id: 404 }),
    });
    expect(missing.status).toBe(404);
    const unconfigured = await fetch(`${base}/api/tools/web_search`, { method: "POST", body: JSON.stringify({ query: "飞书" }) });
    expect(unconfigured.status).toBe(501);
    expect(await unconfigured.json()).toMatchObject({ code: "not_configured" });
    const broken = await fetch(`${base}/api/tools/list`, { method: "POST", body: "{nope" });
    expect(broken.status).toBe(400);
  });

  it("pairs the hosted web app over CORS + PNA with a one-time code and shares the same store", async () => {
    const webOrigin = "https://offeru.avabbbb.com";
    const { base } = await start();
    const pairCode = (server as unknown as { offeruRuntime?: { mintPairCode?: () => string } })?.offeruRuntime?.mintPairCode?.();
    expect(pairCode).toBeTruthy();

    // Preflight allows the hosted web origin, Private Network Access, pairing and Authorization headers.
    const preflight = await fetch(`${base}/api/tools/overview`, {
      method: "OPTIONS",
      headers: { Origin: webOrigin },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(webOrigin);
    expect(preflight.headers.get("access-control-allow-private-network")).toBe("true");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("X-OfferU-Pairing");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Authorization");

    // Unpaired web requests to data endpoints are rejected.
    const denied = await fetch(`${base}/api/tools/overview`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: webOrigin },
      body: "{}",
    });
    expect(denied.status).toBe(403);

    // Trading the one-time pair code succeeds from the hosted web origin and cannot be replayed.
    const paired = await fetch(`${base}/api/ui/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: webOrigin },
      body: JSON.stringify({ code: pairCode }),
    });
    expect(paired.status).toBe(200);
    const { token, pairing_token } = await paired.json() as { token: string; pairing_token: string };
    expect(token).toBeTruthy();
    expect(pairing_token).toBeTruthy();

    const replay = await fetch(`${base}/api/ui/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: webOrigin },
      body: JSON.stringify({ code: pairCode }),
    });
    expect(replay.status).toBe(403);

    // Paired web requests read/write the same SQLite database and reach the local Agent board.
    const saved = await fetch(`${base}/api/tools/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: webOrigin, "X-OfferU-Pairing": pairing_token },
      body: JSON.stringify({ type: "memory", data: { kind: "note", title: "网页直连本机" } }),
    });
    expect(saved.status).toBe(200);
    const listed = await fetch(`${base}/api/tools/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "memory" }),
    }).then((response) => response.json()) as { items: Array<{ title: string }> };
    expect(listed.items[0]?.title).toBe("网页直连本机");

    const board = await fetch(`${base}/api/agent-board`, {
      headers: { Origin: webOrigin, "X-OfferU-Pairing": pairing_token },
    });
    expect(board.status).toBe(200);
  });

  it("blocks DNS rebinding Host headers on /mcp and /api/pairing and never mounts /llm-proxy", async () => {
    const { base } = await start();
    const { port } = new URL(base);
    const badHost = (path: string, method = "GET") => new Promise<number>((resolve, reject) => {
      import("node:http").then(({ request }) => {
        const req = request({ hostname: "127.0.0.1", port: Number(port), path, method, headers: { Host: "evil.example" } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end();
      }).catch(reject);
    });
    expect(await badHost("/mcp", "POST")).toBe(403);
    expect(await badHost("/api/pairing", "GET")).toBe(403);
    expect(await badHost("/api/health", "GET")).toBe(403);
    // v2 dropped companion /llm-proxy.
    const proxyRes = await fetch(`${base}/llm-proxy`, { method: "POST" });
    expect([404, 405]).toContain(proxyRes.status);
  });
});

// G1 #14 / #15：端口被占时给出明确原因并以固定退出码退出；/api/health 如实返回启动恢复结果。
describe("startup recovery and port conflicts", () => {
  it("/api/health：恢复失败时报 degraded，并列出失败项（不带错误原文）", async () => {
    const record: StartupRecovery = { status: "ok", checks: {}, failed_checks: [] };
    await trackStartupRecovery(record, "career_tasks", Promise.resolve([]));
    await trackStartupRecovery(record, "agent_runs", Promise.reject(new TypeError("secret path /Users/x")));
    store = new SqliteCoreStore(":memory:");
    const body = await (await createApp({ store, runtime: "node", storage: "sqlite", startupRecovery: record }).request("/api/health")).json() as { startup_recovery?: StartupRecovery };
    // 旧代码：Node 的 /api/health 不返回 startup_recovery，「部分后台恢复未完成」横幅永远不会出现。
    expect(body.startup_recovery).toEqual({ status: "degraded", checks: { career_tasks: { status: "ok" }, agent_runs: { status: "failed", error_id: "TypeError" } }, failed_checks: ["agent_runs"] });
    expect(JSON.stringify(body)).not.toContain("secret path");
  });
  it("端口被占：以退出码 98 退出，stderr 带 Address already in use 标记和原因", async () => {
    const blocker = createServer();
    await new Promise<void>((done) => blocker.listen(0, "127.0.0.1", done));
    const dir = mkdtempSync(join(tmpdir(), "offeru-port-"));
    const env = { ...process.env, OFFERU_DATA_DIR: dir, OFFERU_DB_PATH: join(dir, "offeru.db"), OFFERU_TS_PORT: String((blocker.address() as AddressInfo).port), NODE_NO_WARNINGS: "1" };
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { cwd: resolve(__dirname, ".."), env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const code = await new Promise<number | null>((done) => child.on("exit", done)).finally(() => blocker.close());
    // 旧代码：未处理的 EADDRINUSE 直接崩溃（退出码 1，栈里只有小写的 address already in use）。
    expect(code).toBe(EXIT_PORT_IN_USE);
    expect(stderr).toContain("Address already in use");
    expect(stderr).toContain("已被占用");
  }, 60_000);
});
