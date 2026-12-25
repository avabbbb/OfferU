import { describe, expect, it } from "vitest";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

import { openStore } from "../src/store";
import { createApp } from "../src/app";
import { createMcpHttpHandler } from "../src/mcpHttp";

function rawHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("Zero-dependency Streamable HTTP MCP (/mcp)", () => {
  it("handles initialize, tools/list, tools/call (overview), resources/read, and session DELETE over real HTTP", async () => {
    const store = openStore(":memory:");
    const handler = createMcpHttpHandler(store);
    const server = createServer((req, res) => {
      void handler.handle(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/mcp`;

    try {
      // 1. GET probe
      const probeRes = await fetch(url);
      expect(probeRes.status).toBe(200);
      const probe = (await probeRes.json()) as { protocol: string; toolsCount: number };
      expect(probe.protocol).toBe("mcp-streamable-http");
      expect(probe.toolsCount).toBeGreaterThan(10);

      // 2. initialize
      const initRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();
      const initJson = (await initRes.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
      expect(initJson.result.protocolVersion).toBe("2025-03-26");
      expect(initJson.result.serverInfo.name).toBe("offeru-mcp");

      // 3. tools/list
      const listRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId! },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      expect(listJson.result.tools.some((t) => t.name === "overview")).toBe(true);
      expect(listJson.result.tools.some((t) => t.name === "save")).toBe(true);

      // 4. tools/call -> overview
      const callRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId! },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "overview", arguments: {} },
        }),
      });
      const callJson = (await callRes.json()) as { result: { isError: boolean; structuredContent: { stage: string } } };
      expect(callJson.result.isError).toBe(false);
      expect(callJson.result.structuredContent.stage).toBe("not_started");

      // 5. resources/read -> offeru://overview
      const resRead = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId! },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "resources/read",
          params: { uri: "offeru://overview" },
        }),
      });
      const resJson = (await resRead.json()) as { result: { contents: Array<{ uri: string; text: string }> } };
      expect(resJson.result.contents[0].uri).toBe("offeru://overview");
      expect(resJson.result.contents[0].text).toContain("not_started");

      // 6. DELETE session
      const delRes = await fetch(url, {
        method: "DELETE",
        headers: { "Mcp-Session-Id": sessionId! },
      });
      expect(delRes.status).toBe(204);
    } finally {
      await handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("enforces strict Host, Origin (including bridge pairing), Content-Type, and optional Bearer auth", async () => {
    const store = openStore(":memory:");
    let configuredToken = "";
    const pairSecret = "pair-secret-for-mcp-test";
    const handler = createMcpHttpHandler(store, {
      pairingToken: () => pairSecret,
      token: () => configuredToken,
    });
    const server = createServer((req, res) => {
      void handler.handle(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });

    try {
      // Evil Host rejected (DNS rebinding shield)
      const evilHost = await rawHttp(port, "POST", "/mcp", {
        Host: "evil.example",
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(evilHost.status).toBe(403);

      // Evil Origin rejected (POST & OPTIONS)
      const evilOrigin = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(evilOrigin.status).toBe(403);

      const evilOptions = await rawHttp(port, "OPTIONS", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Origin: "https://evil.example",
      });
      expect(evilOptions.status).toBe(403);

      // Hosted bridge Origin WITHOUT X-OfferU-Pairing rejected (even on OPTIONS/GET/POST)
      const bridgeNoPair = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Origin: "https://offeru.avabbbb.com",
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(bridgeNoPair.status).toBe(403);

      const bridgeOptionsNoPair = await rawHttp(port, "OPTIONS", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Origin: "https://offeru.avabbbb.com",
      });
      expect(bridgeOptionsNoPair.status).toBe(403);

      // Hosted bridge Origin WITH valid X-OfferU-Pairing allowed
      const bridgePaired = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Origin: "https://offeru.avabbbb.com",
        "X-OfferU-Pairing": pairSecret,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(bridgePaired.status).toBe(200);
      expect(bridgePaired.headers["access-control-allow-origin"]).toBe("https://offeru.avabbbb.com");

      // Wrong X-OfferU-Pairing rejected
      const bridgeWrongPair = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Origin: "https://offeru.avabbbb.com",
        "X-OfferU-Pairing": "wrong-pair-secret",
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(bridgeWrongPair.status).toBe(403);

      // Loopback & Tauri origins allowed
      for (const origin of ["http://127.0.0.1:5173", "http://localhost:7410", "http://[::1]:18761", "tauri://localhost", "https://tauri.localhost"]) {
        const res = await rawHttp(port, "OPTIONS", "/mcp", {
          Host: `127.0.0.1:${port}`,
          Origin: origin,
        });
        expect(res.status, origin).toBe(204);
        expect(res.headers["access-control-allow-origin"], origin).toBe(origin);
      }

      // Non-JSON Content-Type rejected with 415
      const badCt = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        "Content-Type": "text/plain",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(badCt.status).toBe(415);

      const badCtPrefix = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        "Content-Type": "application/jsonp",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(badCtPrefix.status).toBe(415);

      // No Origin + application/json allowed (CLI/Cursor/Claude/Codex)
      const noOrigin = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(noOrigin.status).toBe(200);

      // Optional Bearer token (constant-time compare on UTF-8 buffers; HTTP headers carry ASCII)
      configuredToken = "mcp-secret-token-2026";
      const missingBearer = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(missingBearer.status).toBe(401);

      const wrongBearer = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Authorization: "Bearer wrong-token",
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(wrongBearer.status).toBe(401);

      const validBearer = await rawHttp(port, "POST", "/mcp", {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${configuredToken}`,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(pingBody)),
      }, pingBody);
      expect(validBearer.status).toBe(200);
    } finally {
      await handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("rejects evil Host header on /api/pairing while allowing loopback hosts and omitted host in Hono tests", async () => {
    const store = openStore(":memory:");
    const app = createApp({
      store,
      runtime: "node",
      storage: "sqlite",
      pairingToken: () => "pair-token-xyz",
    });
    try {
      expect((await app.request("/api/pairing", { headers: { host: "evil.example" } })).status).toBe(403);
      expect((await app.request("/api/pairing", { headers: { host: "127.0.0.1.evil.example:8766" } })).status).toBe(403);
      expect((await app.request("/api/pairing", { headers: { host: "127.0.0.1:18761" } })).status).toBe(200);
      expect((await app.request("/api/pairing")).status).toBe(200);
    } finally {
      store.close();
    }
  });
});
