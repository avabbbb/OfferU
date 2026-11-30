import { describe, expect, it } from "vitest";

import { assertHostAllowed, connectFirefoxBidi, deserializeBidiValue } from "../../scripts/dev/firefox-bidi.mjs";

class FakeBidiWebSocket {
  static instances: FakeBidiWebSocket[] = [];
  sent: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  closed = false;
  private listeners = new Map<string, Set<(ev: { data?: string }) => void>>();

  constructor(public url: string) {
    FakeBidiWebSocket.instances.push(this);
    queueMicrotask(() => this.emit("open", {}));
  }

  addEventListener(type: string, fn: (ev: { data?: string }) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  private emit(type: string, ev: { data?: string }) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  send(raw: string) {
    const msg = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> };
    this.sent.push(msg);
    const result = msg.method === "session.new"
      ? { sessionId: "sess-1" }
      : msg.method === "browsingContext.create"
        ? { context: "tab-temp-1" }
        : {};
    queueMicrotask(() => this.emit("message", { data: JSON.stringify({ id: msg.id, type: "success", result }) }));
  }

  close() {
    this.closed = true;
  }
}

describe("reusable Firefox WebDriver BiDi dev client", () => {
  it("enforces host allowlist and never calls session.end on disconnect", async () => {
    FakeBidiWebSocket.instances = [];
    expect(() => assertHostAllowed("https://evil.example/steal", ["offeru.avabbbb.com", "127.0.0.1"])).toThrow("not in allowedHosts");
    expect(assertHostAllowed("https://offeru.avabbbb.com/#/", ["offeru.avabbbb.com"]).hostname).toBe("offeru.avabbbb.com");

    const client = await connectFirefoxBidi({
      WebSocketImpl: FakeBidiWebSocket as unknown as typeof WebSocket,
      allowedHosts: ["offeru.avabbbb.com", "127.0.0.1"],
    });
    const ws = FakeBidiWebSocket.instances[0];

    await expect(client.openTab("https://untrusted.example/")).rejects.toThrow("not in allowedHosts");
    const tab = await client.openTab("http://127.0.0.1:4173/#/");
    expect(tab).toBe("tab-temp-1");
    await expect(client.send("session.end", {})).rejects.toThrow("session.end");

    await client.disconnect();
    expect(ws.closed).toBe(true);
    expect(ws.sent.map((m) => m.method)).toEqual([
      "session.new",
      "browsingContext.create",
      "browsingContext.navigate",
      "browsingContext.close",
    ]);
    expect(ws.sent.some((m) => m.method === "session.end")).toBe(false);
  });

  it("deserializes nested BiDi remote values cleanly", () => {
    expect(deserializeBidiValue({
      type: "object",
      value: [
        ["ok", { type: "boolean", value: true }],
        ["items", { type: "array", value: [{ type: "number", value: 3 }, { type: "string", value: "a" }] }],
      ],
    })).toEqual({ ok: true, items: [3, "a"] });
  });
});
