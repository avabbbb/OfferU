import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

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

function startFakeOpenAiServer(): Promise<{
  port: number;
  received: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;
  close: () => Promise<void>;
}> {
  const received: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      received.push({
        method: req.method || "",
        url: req.url || "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if ((req.url || "").endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": "req-models-1", "Set-Cookie": "secret=1" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "deepseek-v4.1-flash" }] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": "req-chat-1", "Set-Cookie": "secret=1" });
      res.end(JSON.stringify({ id: "cmpl-1", object: "chat.completion", choices: [{ message: { role: "assistant", content: "ok" } }] }));
    });
  });
  return new Promise((resolvePromise, rejectPromise) => {
    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolvePromise({
        port,
        received,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

async function waitForHttp(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // Vite dev server still starting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      done();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    try { child.kill(); } catch { clearTimeout(timer); done(); }
  });
}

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

describe("Vite dev /llm-proxy middleware", () => {
  it("proxies allowlisted loopback fake OpenAI server and enforces policy", async () => {
    const fake = await startFakeOpenAiServer();
    const frontendDir = resolve(__dirname, "../../frontend");
    const viteBin = resolve(frontendDir, "node_modules/vite/bin/vite.js");
    const devPort = 18763;
    const devOrigin = `http://127.0.0.1:${devPort}`;
    const child = spawn(
      process.execPath,
      [viteBin, "--mode", "local-web", "--host", "127.0.0.1", "--port", String(devPort), "--strictPort"],
      {
        cwd: frontendDir,
        env: { ...process.env, LLM_PROXY_EXTRA_HOSTS: `127.0.0.1:${fake.port}` },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr?.on("data", (d) => { stderr += d.toString(); });
    try {
      await waitForHttp(`${devOrigin}/`, 25_000).catch((err) => {
        throw new Error(`${err.message}\nvite stderr: ${stderr.slice(-500)}`);
      });

      const chatRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "POST",
        headers: {
          Origin: devOrigin,
          "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port}/v1/chat/completions`,
          Authorization: "Bearer sk-vite-test",
          "X-Opencode-Session": "sess-vite-1",
          "Content-Type": "application/json",
          Cookie: "should=not-forward",
        },
        body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get("content-type")).toContain("application/json");
      expect(chatRes.headers.get("set-cookie")).toBeNull();
      expect(chatRes.headers.get("x-request-id")).toBe("req-chat-1");
      expect(await chatRes.json()).toMatchObject({ id: "cmpl-1" });
      expect(fake.received[0].headers["x-opencode-session"]).toBe("sess-vite-1");
      expect(fake.received[0].headers.authorization).toBe("Bearer sk-vite-test");
      expect(fake.received[0].headers.cookie).toBeUndefined();

      const modelsRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "GET",
        headers: {
          Origin: devOrigin,
          "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port}/v1/models`,
          Authorization: "Bearer sk-vite-test",
        },
      });
      expect(modelsRes.status).toBe(200);
      expect(await modelsRes.json()).toMatchObject({ data: [{ id: "deepseek-v4.1-flash" }] });

      const evilRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "POST",
        headers: { Origin: devOrigin, "X-OfferU-LLM-URL": "https://evil.example/v1/chat/completions", "Content-Type": "application/json" },
        body: "{}",
      });
      expect(evilRes.status).toBe(403);

      const badOriginRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "POST",
        headers: { Origin: "https://evil.example", "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port}/v1/chat/completions` },
        body: "{}",
      });
      expect(badOriginRes.status).toBe(403);

      const wrongPortRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "POST",
        headers: { Origin: devOrigin, "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port + 1}/v1/chat/completions` },
        body: "{}",
      });
      expect(wrongPortRes.status).toBe(403);

      const badGetRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "GET",
        headers: { Origin: devOrigin, "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port}/v1/chat/completions` },
      });
      expect(badGetRes.status).toBe(405);

      const tooBigRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "POST",
        headers: {
          Origin: devOrigin,
          "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port}/v1/chat/completions`,
          "Content-Type": "application/json",
        },
        body: "x".repeat(LLM_PROXY_MAX_BODY_BYTES + 1),
      });
      expect(tooBigRes.status).toBe(413);

      // Aborted mid-body POST upload must NOT crash the Vite dev server (unhandled rejection regression).
      await new Promise<void>((done) => {
        const abortedReq = http.request({
          hostname: "127.0.0.1",
          port: devPort,
          path: "/llm-proxy",
          method: "POST",
          headers: {
            Origin: devOrigin,
            "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port}/v1/chat/completions`,
            "Content-Type": "application/json",
            "Content-Length": "1024",
          },
        });
        abortedReq.on("error", () => { /* expected client abort */ });
        abortedReq.write('{"partial":');
        setTimeout(() => {
          abortedReq.destroy();
          done();
        }, 50);
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(child.exitCode).toBeNull();

      const afterAbortRes = await fetch(`${devOrigin}/llm-proxy`, {
        method: "POST",
        headers: {
          Origin: devOrigin,
          "X-OfferU-LLM-URL": `http://127.0.0.1:${fake.port}/v1/chat/completions`,
          Authorization: "Bearer sk-vite-test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "after abort" }] }),
      });
      expect(afterAbortRes.status).toBe(200);
      expect(await afterAbortRes.json()).toMatchObject({ id: "cmpl-1" });
    } finally {
      await stopChild(child);
      await fake.close();
    }
  }, 35_000);
});
