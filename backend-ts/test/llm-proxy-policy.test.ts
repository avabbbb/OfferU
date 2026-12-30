import {
  FORWARD_REQUEST_HEADERS,
  FORWARD_RESPONSE_HEADERS,
  LLM_PROXY_MAX_BODY_BYTES,
  PROVIDER_PRESETS,
  RELAY_PATH_HOSTS,
  relayAllowed,
  relayHosts,
  validateLlmProxyTarget,
} from "@offeru/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import worker from "../src/worker";

const WORKER_ORIGIN = "https://offeru.example.workers.dev";
const WORKER_ENV = {
  ASSETS: { fetch: async (request: Request) => new Response(`asset ${new URL(request.url).pathname}`) },
};

afterEach(() => vi.unstubAllGlobals());

describe("OpenCode Go preset", () => {
  it("exposes OpenCode Go with inference/go endpoint and deepseek-v4.1-flash", () => {
    const preset = PROVIDER_PRESETS.find((item) => item.id === "opencode-go" || item.id === "opencode");
    expect(preset).toBeDefined();
    expect(preset?.name).toBe("OpenCode Go");
    expect(preset?.default_base_url).toBe("https://opencode.ai/inference/go/openai/v1");
    expect(preset?.website_url).toBe("https://opencode.ai");
    expect(preset?.models.some((model) => model.id === "deepseek-v4.1-flash")).toBe(true);
    expect(preset?.tiers).toMatchObject({
      fast: "deepseek-v4.1-flash",
      standard: "deepseek-v4.1-flash",
      premium: "deepseek-v4.1-flash",
    });
  });
});

describe("shared pure-TS llm-proxy-policy", () => {
  it("exports header allowlists, body limit, and OpenCode path rules", () => {
    expect(FORWARD_REQUEST_HEADERS).toContain("authorization");
    expect(FORWARD_REQUEST_HEADERS).toContain("x-api-key");
    expect(FORWARD_REQUEST_HEADERS).toContain("x-opencode-session");
    expect(FORWARD_REQUEST_HEADERS).toContain("anthropic-version");
    expect(FORWARD_REQUEST_HEADERS).toContain("anthropic-beta");
    expect(FORWARD_REQUEST_HEADERS).toContain("content-type");
    expect(FORWARD_REQUEST_HEADERS).toContain("accept");
    expect(FORWARD_RESPONSE_HEADERS).toEqual(["content-type", "cache-control", "retry-after", "x-request-id", "request-id"]);
    expect(LLM_PROXY_MAX_BODY_BYTES).toBe(8 * 1024 * 1024);
    expect(RELAY_PATH_HOSTS).toEqual({ "opencode.ai": ["/zen/", "/inference/"] });
  });

  it("keeps opencode.ai path-restricted even with OpenCode Go in PROVIDER_PRESETS", () => {
    expect(relayHosts().has("opencode.ai")).toBe(false);
    expect(relayHosts().has("api.anthropic.com")).toBe(true);
    expect(relayAllowed(new URL("https://opencode.ai/inference/go/openai/v1/chat/completions"))).toBe(true);
    expect(relayAllowed(new URL("https://opencode.ai/zen/v1/chat/completions"))).toBe(true);
    expect(relayAllowed(new URL("https://opencode.ai/auth/login"))).toBe(false);
    expect(relayAllowed(new URL("https://evil.opencode.ai/zen/v1/chat/completions"))).toBe(false);
  });

  it("validates method, URL, protocol, credentials, and host allowlist", () => {
    expect(validateLlmProxyTarget("https://opencode.ai/inference/go/openai/v1/chat/completions", "POST")).toMatchObject({ ok: true });
    expect(validateLlmProxyTarget("https://opencode.ai/inference/go/openai/v1/models", "GET")).toMatchObject({ ok: true });
    expect(validateLlmProxyTarget("https://evil.example/v1/chat/completions", "POST")).toMatchObject({ ok: false, status: 403 });
    expect(validateLlmProxyTarget("https://opencode.ai/auth/login", "POST")).toMatchObject({ ok: false, status: 403 });
    expect(validateLlmProxyTarget("https://opencode.ai/inference/go/openai/v1/chat/completions", "GET")).toMatchObject({ ok: false, status: 405 });
    expect(validateLlmProxyTarget("https://api.deepseek.com/models", "PUT")).toMatchObject({ ok: false, status: 405 });
    expect(validateLlmProxyTarget("", "POST")).toMatchObject({ ok: false, status: 400 });
    expect(validateLlmProxyTarget("https://user:pass@api.deepseek.com/chat/completions", "POST")).toMatchObject({ ok: false, status: 400 });
    // Worker default: strictly https even if loopback host is listed in extra.
    expect(validateLlmProxyTarget("http://127.0.0.1:18769/v1/chat/completions", "POST", "127.0.0.1:18769")).toMatchObject({ ok: false, status: 400 });
    // Dev mode: loopback http allowed ONLY when explicitly listed in extra.
    expect(validateLlmProxyTarget("http://127.0.0.1:18769/v1/chat/completions", "POST", "", { allowLoopbackHttp: true })).toMatchObject({ ok: false, status: 403 });
    expect(validateLlmProxyTarget("http://127.0.0.1:18769/v1/chat/completions", "POST", "127.0.0.1:18769", { allowLoopbackHttp: true })).toMatchObject({ ok: true });
    expect(validateLlmProxyTarget("http://127.0.0.1:19999/v1/chat/completions", "POST", "127.0.0.1:18769", { allowLoopbackHttp: true })).toMatchObject({ ok: false, status: 403 });
    expect(validateLlmProxyTarget("http://localhost:18769/v1/chat/completions", "POST", "localhost:18769", { allowLoopbackHttp: true })).toMatchObject({ ok: true });
    expect(validateLlmProxyTarget("http://[::1]:18769/v1/chat/completions", "POST", "[::1]:18769", { allowLoopbackHttp: true })).toMatchObject({ ok: true });
    expect(validateLlmProxyTarget("http://127.0.0.1:18769/v1/chat/completions", "POST", "127.0.0.1", { allowLoopbackHttp: true })).toMatchObject({ ok: true });
    expect(validateLlmProxyTarget("http://evil.example/v1/chat/completions", "POST", "evil.example", { allowLoopbackHttp: true })).toMatchObject({ ok: false, status: 400 });
  });
});

describe("Worker uses shared policy", () => {
  it("forwards x-opencode-session, rejects evil/auth paths, non-/models GET, and http loopback", async () => {
    const upstream = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"ok":true}', { headers: { "content-type": "application/json", "set-cookie": "a=b" } }));
    vi.stubGlobal("fetch", upstream);

    const ok = await worker.fetch(new Request(`${WORKER_ORIGIN}/llm-proxy`, {
      method: "POST",
      headers: {
        Origin: WORKER_ORIGIN,
        "X-OfferU-LLM-URL": "https://opencode.ai/inference/go/openai/v1/chat/completions",
        Authorization: "Bearer sk-user",
        "X-Opencode-Session": "sess-worker-1",
        "Content-Type": "application/json",
        Cookie: "session=drop",
      },
      body: "{}",
    }), WORKER_ENV);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toBeNull();
    const sent = new Headers(upstream.mock.calls[0][1]?.headers);
    expect(sent.get("x-opencode-session")).toBe("sess-worker-1");
    expect(sent.get("cookie")).toBeNull();

    const evil = await worker.fetch(new Request(`${WORKER_ORIGIN}/llm-proxy`, {
      method: "POST",
      headers: { Origin: WORKER_ORIGIN, "X-OfferU-LLM-URL": "https://evil.example/v1/chat/completions" },
      body: "{}",
    }), WORKER_ENV);
    expect(evil.status).toBe(403);

    const authPath = await worker.fetch(new Request(`${WORKER_ORIGIN}/llm-proxy`, {
      method: "POST",
      headers: { Origin: WORKER_ORIGIN, "X-OfferU-LLM-URL": "https://opencode.ai/auth/login" },
      body: "{}",
    }), WORKER_ENV);
    expect(authPath.status).toBe(403);

    const badGet = await worker.fetch(new Request(`${WORKER_ORIGIN}/llm-proxy`, {
      method: "GET",
      headers: { Origin: WORKER_ORIGIN, "X-OfferU-LLM-URL": "https://opencode.ai/inference/go/openai/v1/chat/completions" },
    }), WORKER_ENV);
    expect(badGet.status).toBe(405);

    const loopback = await worker.fetch(new Request(`${WORKER_ORIGIN}/llm-proxy`, {
      method: "POST",
      headers: { Origin: WORKER_ORIGIN, "X-OfferU-LLM-URL": "http://127.0.0.1:18769/v1/chat/completions" },
      body: "{}",
    }), { ...WORKER_ENV, LLM_PROXY_EXTRA_HOSTS: "127.0.0.1:18769" });
    expect(loopback.status).toBe(400);
  });
});
