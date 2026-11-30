// Reusable, non-destructive Firefox WebDriver BiDi dev verification client (Node 22+ native WebSocket).
// Key invariants (from real Dogfood failures):
//   1. NEVER calls `session.end` on disconnect — in Firefox BiDi, `session.end` quits the user's browser!
//      Disconnect closes ONLY temporary tabs opened by this client, then closes the WebSocket cleanly.
//   2. Enforces an explicit `allowedHosts` allowlist on every navigation so dev scripts cannot wander onto
//      unauthorized sites or read unrelated personal tabs.

export function deserializeBidiValue(val) {
  if (!val || typeof val !== "object") return val;
  if (val.type === "undefined" || val.type === "null") return null;
  if (val.type === "string" || val.type === "number" || val.type === "boolean") return val.value;
  if (val.type === "array") return (val.value || []).map(deserializeBidiValue);
  if (val.type === "object") {
    const out = {};
    for (const [k, v] of val.value || []) {
      out[typeof k === "string" ? k : deserializeBidiValue(k)] = deserializeBidiValue(v);
    }
    return out;
  }
  return val.value ?? null;
}

export function assertHostAllowed(rawUrl, allowedHosts) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts || allowedHosts.length === 0) return parsed;
  const ok = allowedHosts.some((allowed) => {
    const clean = allowed.toLowerCase();
    return host === clean || host.endsWith(`.${clean}`);
  });
  if (!ok) {
    throw new Error(`BiDi navigation blocked: host "${host}" is not in allowedHosts [${allowedHosts.join(", ")}]`);
  }
  return parsed;
}

/**
 * Connect to Firefox WebDriver BiDi (`ws://127.0.0.1:9223/session`).
 * Accepts an injectable `WebSocketImpl` for deterministic regression testing.
 */
export async function connectFirefoxBidi(options = {}) {
  const wsUrl = options.wsUrl || "ws://127.0.0.1:9223/session";
  const allowedHosts = options.allowedHosts || ["127.0.0.1", "localhost", "offeru.avabbbb.com"];
  const WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
  const timeoutMs = options.timeoutMs ?? 20_000;

  const ws = new WebSocketImpl(wsUrl);
  let seq = 1;
  const pending = new Map();
  const openedTabs = new Set();

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(`${msg.error}: ${msg.message}`));
      else resolve(msg.result);
    }
  });

  const send = (method, params = {}, callTimeout = timeoutMs) =>
    new Promise((resolve, reject) => {
      if (method === "session.end") {
        reject(new Error("Refusing to call session.end: it shuts down the user's Firefox session."));
        return;
      }
      const reqId = seq++;
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`BiDi timeout on ${method}`));
      }, callTimeout);
      pending.set(reqId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      ws.send(JSON.stringify({ id: reqId, method, params }));
    });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("BiDi WS open timeout")), 6000);
    ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("BiDi WS connection failed")); }, { once: true });
  });

  const session = await send("session.new", { capabilities: {} });

  return {
    sessionId: session?.sessionId ?? null,
    send,
    async listUserContexts() {
      const res = await send("browser.getUserContexts", {});
      return (res.userContexts || []).map((c) => c.userContext);
    },
    async openTab(url, userContext = "default") {
      assertHostAllowed(url, allowedHosts);
      const { context } = await send("browsingContext.create", {
        type: "tab",
        ...(userContext && userContext !== "default" ? { userContext } : {}),
      });
      openedTabs.add(context);
      await send("browsingContext.navigate", { context, url, wait: "interactive" });
      return context;
    },
    async closeTab(context) {
      openedTabs.delete(context);
      try { await send("browsingContext.close", { context }); } catch { /* ignore already closed */ }
    },
    async evalInTab(context, functionDeclaration) {
      const res = await send("script.callFunction", {
        functionDeclaration,
        target: { context },
        awaitPromise: true,
        resultOwnership: "none",
      });
      if (res.type === "exception") throw new Error(res.exceptionDetails?.text || "BiDi JS exception");
      return deserializeBidiValue(res.result);
    },
    async screenshot(context) {
      const res = await send("browsingContext.captureScreenshot", { context });
      return res?.data ? Buffer.from(res.data, "base64") : null;
    },
    /** Non-destructive disconnect: closes ONLY temporary tabs opened by this client, NEVER calls session.end. */
    async disconnect() {
      for (const ctx of [...openedTabs]) {
        try { await send("browsingContext.close", { context: ctx }); } catch { /* ignore */ }
        openedTabs.delete(ctx);
      }
      ws.close();
    },
  };
}
