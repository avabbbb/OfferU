import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { openStore } from "../src/store";
import { createMcpHttpHandler } from "../src/mcpHttp";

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
});
