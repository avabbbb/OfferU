import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LOCAL_BRIDGE_BASE,
  bridgeActive,
  bridgeAuthToken,
  bridgeBase,
  bridgeHeaders,
  connectLocalBridge,
  connectLocalBridgeInput,
  disconnectLocalBridge,
  hasSavedBridgeToken,
  pairLocalBridgeWithCode,
  parseBridgeBaseFromSearch,
  parseBridgeInput,
  probeLocalBridge,
  restoreLocalBridge,
} from "./bridge";

describe("local bridge", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    disconnectLocalBridge();
  });

  afterEach(() => {
    disconnectLocalBridge();
    window.localStorage.clear();
    globalThis.fetch = originalFetch;
  });

  it("parses pair URLs, /api/pairing JSON, short codes, and raw tokens", () => {
    expect(parseBridgeInput("https://offeru.avabbbb.com/#/pair/AbCdEf123456_xyz")).toEqual({ kind: "code", value: "AbCdEf123456_xyz" });
    expect(parseBridgeInput("http://127.0.0.1:8766/#/pair/uIZd2JClSvK-7uUi")).toEqual({ kind: "code", value: "uIZd2JClSvK-7uUi" });
    expect(parseBridgeInput('{"token":"long-token-value-12345678901234567890","backend":"http://127.0.0.1:8766"}')).toEqual({
      kind: "token",
      value: "long-token-value-12345678901234567890",
    });
    expect(parseBridgeInput("uIZd2JClSvK-7uUi")).toEqual({ kind: "code", value: "uIZd2JClSvK-7uUi" });
    expect(parseBridgeInput("raw-pairing-token-123456789012345678901234")).toEqual({
      kind: "token",
      value: "raw-pairing-token-123456789012345678901234",
    });
  });

  it("pairs with a one-time code, verifies overview, and persists tokens", async () => {
    const mockFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/api/ui/pair")) {
        return new Response(JSON.stringify({ token: "auth-tok", pairing_token: "pair-tok-12345678901234567890" }), { status: 200 });
      }
      if (url.endsWith("/api/tools/overview")) {
        return new Response(JSON.stringify({ stage: "not_started" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "ok", version: "0.2.0" }), { status: 200 });
    });
    globalThis.fetch = mockFetch as never;

    await pairLocalBridgeWithCode("uIZd2JClSvK-7uUi");
    expect(bridgeActive()).toBe(true);
    expect(bridgeHeaders()).toEqual({ "X-OfferU-Pairing": "pair-tok-12345678901234567890" });
    expect(bridgeAuthToken()).toBe("auth-tok");
    expect(hasSavedBridgeToken()).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith("http://127.0.0.1:8766/api/ui/pair", expect.objectContaining({ method: "POST" }));
  });

  it("restores saved bridge token when companion is running and clears it on 403", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as never;
    await connectLocalBridge("saved-token-12345678901234567890");
    // Simulate a fresh page load where memory state resets but localStorage remains.
    window.localStorage.setItem("offeru.local_bridge_token", "saved-token-12345678901234567890");
    expect(await restoreLocalBridge()).toBe(true);
    expect(bridgeActive()).toBe(true);

    // Token rotated -> 403 clears saved storage so the user is prompted to re-pair.
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ detail: "forbidden" }), { status: 403 })) as never;
    expect(await restoreLocalBridge()).toBe(false);
    expect(bridgeActive()).toBe(false);
    expect(hasSavedBridgeToken()).toBe(false);
  });

  it("connectLocalBridgeInput accepts a pasted full pair URL", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/api/ui/pair")) {
        return new Response(JSON.stringify({ token: "tok-123456789012345678901234" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as never;

    await connectLocalBridgeInput("https://offeru.avabbbb.com/#/pair/AbCdEf123456_xyz");
    expect(bridgeActive()).toBe(true);
  });

  it("supports custom loopback ports in URLs, hash params, JSON, and persists/restores them", async () => {
    expect(parseBridgeInput("http://127.0.0.1:18768/#/pair/AbCdEf123456_xyz")).toEqual({
      kind: "code",
      value: "AbCdEf123456_xyz",
      base: "http://127.0.0.1:18768",
    });
    expect(parseBridgeInput("http://127.0.0.1:18763/#/pair/AbCdEf123456_xyz?port=18766")).toEqual({
      kind: "code",
      value: "AbCdEf123456_xyz",
      base: "http://127.0.0.1:18766",
    });
    expect(parseBridgeInput("https://offeru.avabbbb.com/#/pair/AbCdEf123456_xyz?companion=http://localhost:18769")).toEqual({
      kind: "code",
      value: "AbCdEf123456_xyz",
      base: "http://localhost:18769",
    });
    expect(parseBridgeInput('{"token":"tok-123456789012345678901234","backend":"http://127.0.0.1:18768"}')).toEqual({
      kind: "token",
      value: "tok-123456789012345678901234",
      base: "http://127.0.0.1:18768",
    });
    expect(parseBridgeBaseFromSearch("", "#/pair/AbCdEf123456_xyz?port=18766")).toBe("http://127.0.0.1:18766");
    expect(parseBridgeBaseFromSearch("?companion=https://evil.example", "")).toBeNull();
    expect(parseBridgeBaseFromSearch("?port=99999", "")).toBeNull();

    // Reject arbitrary remote companion or invalid port
    await expect(connectLocalBridgeInput("https://offeru.avabbbb.com/#/pair/AbCdEf123456_xyz?companion=https://evil.example")).rejects.toThrow();
    await expect(connectLocalBridgeInput('{"token":"tok-123456789012345678901234","backend":"https://evil.example"}')).rejects.toThrow();
    await expect(connectLocalBridge("tok-123456789012345678901234", { base: "https://evil.example" })).rejects.toThrow();
    expect(bridgeBase()).toBe(LOCAL_BRIDGE_BASE);

    const mockFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/api/ui/pair")) return new Response(JSON.stringify({ token: "auth-18768", pairing_token: "pair-18768" }), { status: 200 });
      if (url.endsWith("/api/tools/overview")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(JSON.stringify({ status: "ok", service: "OfferU", runtime: "node", version: "0.2.0" }), { status: 200 });
    });
    globalThis.fetch = mockFetch as never;

    await connectLocalBridgeInput("http://127.0.0.1:18768/#/pair/AbCdEf123456_xyz");
    expect(bridgeBase()).toBe("http://127.0.0.1:18768");
    expect(mockFetch).toHaveBeenCalledWith("http://127.0.0.1:18768/api/ui/pair", expect.anything());

    // Restore remembers custom port
    expect(await restoreLocalBridge()).toBe(true);
    expect(bridgeBase()).toBe("http://127.0.0.1:18768");

    // P2-A1-01: explicit :8766 URL/JSON overrides previously paired custom port :18768
    await connectLocalBridgeInput("http://127.0.0.1:8766/#/pair/AbCdEf123456_xyz");
    expect(bridgeBase()).toBe("http://127.0.0.1:8766");
    expect(mockFetch).toHaveBeenCalledWith("http://127.0.0.1:8766/api/ui/pair", expect.anything());

    // Probe accepts explicit custom loopback port
    const probed = await probeLocalBridge(1000, "http://127.0.0.1:18769");
    expect(probed).toEqual({ available: true, version: "0.2.0", base: "http://127.0.0.1:18769" });
    expect(mockFetch).toHaveBeenCalledWith("http://127.0.0.1:18769/api/health", expect.anything());
  });
});
