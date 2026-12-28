// Collection transport for login-state boards: launch the user's real Chrome with
// an isolated profile, then speak a deliberately small CDP subset (Page/Network/DOM).
// We never enable Runtime, so no console/stack probes and no utility-world script
// injection are added to the page. The browser is the same one the user logs in with.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { systemBrowserPath } from "./system-browser";
import type { BoardContext, BoardCookie, BoardDriver, BoardOpenPersistentOptions, BoardPage, BoardResponse } from "./driver-types";

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/** Minimal WebSocket surface the connection needs; injectable so tests can fake a dying browser. */
export type CdpSocket = {
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
};

const SOCKET_OPEN = 1;
/** Upper bound for any single CDP command. A wedged browser must fail a command, never hang it. */
export const CDP_COMMAND_TIMEOUT_MS = 30_000;

export class CdpConnection {
  private readonly ws: CdpSocket;
  private nextId = 0;
  private closedError: Error | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private readonly closeListeners = new Set<(error: Error) => void>();

  constructor(url: string, options: { socket?: (url: string) => CdpSocket; commandTimeoutMs?: number } = {}) {
    this.ws = options.socket ? options.socket(url) : (new WebSocket(url) as unknown as CdpSocket);
    this.commandTimeoutMs = options.commandTimeoutMs ?? CDP_COMMAND_TIMEOUT_MS;
    // Any way the socket dies settles every in-flight command, so no caller waits on a dead browser.
    this.ws.onclose = () => this.fail(new Error("CDP connection closed"));
  }

  private readonly commandTimeoutMs: number;

  get pendingCount(): number {
    return this.pending.size;
  }

  get closed(): boolean {
    return this.closedError !== null;
  }

  async ready(): Promise<void> {
    const install = () => {
      this.ws.onerror = () => this.fail(new Error("CDP connection error"));
      this.ws.onmessage = (event) => {
        let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown> };
        try {
          message = JSON.parse(String(event.data)) as typeof message;
        } catch {
          return;
        }
        if (message.id && this.pending.has(message.id)) {
          const pending = this.pending.get(message.id)!;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(message.error.message || "CDP command failed"));
          else pending.resolve(message.result);
          return;
        }
        if (message.method) {
          for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {});
        }
      };
    };
    if (this.closedError) throw this.closedError;
    if (this.ws.readyState === SOCKET_OPEN) {
      install();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const offClose = this.onClose(reject);
      this.ws.onopen = () => { offClose(); resolve(); };
      this.ws.onerror = () => { offClose(); reject(new Error("CDP WebSocket failed to open")); };
    });
    install();
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = this.commandTimeoutMs): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (cause) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  /** Called once when the connection dies (or immediately if it already has). */
  onClose(listener: (error: Error) => void): () => void {
    if (this.closedError) {
      listener(this.closedError);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    try { this.ws.close(); } catch { /* already closed */ }
    this.fail(new Error("CDP connection closed"));
  }

  private fail(error: Error): void {
    if (this.closedError) return;
    this.closedError = error;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const listener of [...this.closeListeners]) listener(error);
    this.closeListeners.clear();
    this.listeners.clear();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPort(profileDir: string, child: ChildProcess, timeoutMs = 15_000): Promise<number> {
  const portFile = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Chrome exited before opening its debug port");
    if (existsSync(portFile)) {
      const [port] = readFileSync(portFile, "utf8").split(/\r?\n/);
      if (port) return Number(port);
    }
    await sleep(120);
  }
  throw new Error("Chrome debug port did not open");
}

async function pageTarget(port: number): Promise<{ webSocketDebuggerUrl?: string; url?: string }> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((res) => res.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
      const page = targets.find((target) => target.type === "page");
      if (page?.webSocketDebuggerUrl) return page;
    } catch {
      // Chrome is still starting.
    }
    await sleep(150);
  }
  throw new Error("Chrome did not expose a page target");
}

function quoteCookies(cookies: BoardCookie[]): Array<Record<string, unknown>> {
  return cookies.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    ...(cookie.domain ? { domain: cookie.domain } : {}),
    ...(cookie.path ? { path: cookie.path } : {}),
    ...(typeof cookie.expires === "number" ? { expires: cookie.expires } : {}),
    ...(cookie.httpOnly ? { httpOnly: true } : {}),
    ...(cookie.secure ? { secure: true } : {}),
    ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
  }));
}

export class NativeCdpPage implements BoardPage {
  private lastUrl = "about:blank";
  private readonly finished = new Set<string>();
  private readonly waiters = new Map<string, Array<() => void>>();
  private readonly meta = new Map<string, { url: string; status: number; mimeType: string }>();
  private readonly bodies = new Map<string, string>();

  constructor(
    private readonly conn: CdpConnection,
    initialUrl: string,
  ) {
    this.lastUrl = initialUrl || "about:blank";
    this.conn.on("Page.frameNavigated", (params) => {
      const frame = params.frame as { url?: string; parentId?: string } | undefined;
      if (frame && !frame.parentId && frame.url) this.lastUrl = frame.url;
    });
    this.conn.on("Network.responseReceived", (params) => {
      const requestId = String((params as { requestId?: string }).requestId ?? "");
      const response = (params as { response?: { url?: string; status?: number; mimeType?: string } }).response;
      if (requestId && response?.url) {
        this.meta.set(requestId, { url: response.url, status: Number(response.status ?? 0), mimeType: response.mimeType ?? "" });
      }
    });
    this.conn.on("Network.loadingFinished", (params) => {
      const requestId = String((params as { requestId?: string }).requestId ?? "");
      if (!requestId) return;
      this.finished.add(requestId);
      const meta = this.meta.get(requestId);
      if (meta && /json/i.test(meta.mimeType) && !this.bodies.has(requestId)) {
        void this.conn.send<{ body?: string; base64Encoded?: boolean }>("Network.getResponseBody", { requestId })
          .then((result) => {
            if (!result?.body) return;
            this.bodies.set(requestId, result.base64Encoded ? Buffer.from(result.body, "base64").toString("utf8") : result.body);
          })
          .catch(() => undefined);
      }
      for (const resolve of this.waiters.get(requestId) ?? []) resolve();
      this.waiters.delete(requestId);
    });
  }

  async goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown> {
    const timeout = options?.timeout ?? 30_000;
    let settle = () => undefined as void;
    const loaded = new Promise<void>((resolve) => {
      const timer = setTimeout(() => settle(), timeout);
      const off = this.conn.on("Page.loadEventFired", () => settle());
      const offClose = this.conn.onClose(() => settle());
      settle = () => { clearTimeout(timer); off(); offClose(); resolve(); };
    });
    let result: { errorText?: string; frameId?: string };
    try {
      result = await this.conn.send<{ errorText?: string; frameId?: string }>("Page.navigate", { url }, timeout);
    } catch (cause) {
      settle();
      throw cause;
    }
    if (result?.errorText) { settle(); throw new Error(result.errorText); }
    await loaded;
    if (this.conn.closed) throw new Error("CDP connection closed");
    return result;
  }

  async waitForResponse(predicate: (response: BoardResponse) => boolean, options?: { timeout?: number }): Promise<BoardResponse> {
    const timeout = options?.timeout ?? 45_000;
    return await new Promise<BoardResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        offClose();
        reject(new Error("timed out waiting for list response"));
      }, timeout);
      const offClose = this.conn.onClose((error) => {
        clearTimeout(timer);
        off();
        reject(error);
      });
      const off = this.conn.on("Network.responseReceived", (params) => {
        const response = (params as { response?: { url?: string; status?: number } }).response;
        const requestId = String((params as { requestId?: string }).requestId ?? "");
        if (!response?.url || !requestId) return;
        const candidate = this.response(requestId, response.url, Number(response.status ?? 0));
        if (!predicate(candidate)) return;
        clearTimeout(timer);
        off();
        offClose();
        resolve(candidate);
      });
    });
  }

  private response(requestId: string, url: string, status: number): BoardResponse {
    const body = async (): Promise<string> => {
      const cached = this.bodies.get(requestId);
      if (cached !== undefined) return cached;
      if (!this.finished.has(requestId)) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, 10_000);
          const offClose = this.conn.onClose(() => done());
          function done() { clearTimeout(timer); offClose(); resolve(); }
          const list = this.waiters.get(requestId) ?? [];
          list.push(done);
          this.waiters.set(requestId, list);
        });
      }
      try {
        const result = await this.conn.send<{ body?: string; base64Encoded?: boolean }>("Network.getResponseBody", { requestId });
        if (!result?.body) return "";
        const text = result.base64Encoded ? Buffer.from(result.body, "base64").toString("utf8") : result.body;
        this.bodies.set(requestId, text);
        return text;
      } catch (cause) {
        // Chrome may have evicted an older response body; let the parser fall back
        // to its partial/SSR path instead of failing the whole source.
        console.warn("[native-cdp] response body unavailable", requestId, cause instanceof Error ? cause.message : cause);
        return "";
      }
    };
    return {
      url: () => url,
      status: () => status,
      json: async () => JSON.parse(await body()) as unknown,
      text: body,
    };
  }

  async waitForTimeout(ms: number): Promise<void> {
    await sleep(ms);
  }

  async cookies(): Promise<BoardCookie[]> {
    const result = await this.conn.send<{ cookies?: BoardCookie[] }>("Network.getAllCookies");
    return (result?.cookies ?? []).map((cookie) => ({ ...cookie, name: String(cookie.name), value: String(cookie.value) }));
  }

  url(): string {
    return this.lastUrl;
  }

  async content(): Promise<string> {
    const document = await this.conn.send<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: 1 });
    const nodeId = document?.root?.nodeId;
    if (!nodeId) return "";
    const html = await this.conn.send<{ outerHTML?: string }>("DOM.getOuterHTML", { nodeId });
    return html?.outerHTML ?? "";
  }

  async hasSelector(selector: string): Promise<boolean> {
    try {
      const document = await this.conn.send<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: 1 });
      const nodeId = document?.root?.nodeId;
      if (!nodeId) return false;
      const found = await this.conn.send<{ nodeId?: number }>("DOM.querySelector", { nodeId, selector });
      return Boolean(found?.nodeId);
    } catch {
      // Navigation can invalidate the document between the two DOM calls.
      return false;
    }
  }

  async waitForSelector(selector: string, timeoutMs = 10_000, intervalMs = 200): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const pollMs = Math.max(1, intervalMs);
    for (;;) {
      const remaining = deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, remaining));
      });
      try {
        const found = await Promise.race([this.hasSelector(selector), timedOut]);
        if (found) return true;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(pollMs, left));
      if (Date.now() >= deadline) return false;
    }
  }
}

class NativeCdpContext implements BoardContext {
  constructor(
    private readonly conn: CdpConnection,
    private readonly page: NativeCdpPage,
    private readonly child: ChildProcess,
  ) {}

  async newPage(): Promise<BoardPage> {
    return this.page;
  }

  async cookies(): Promise<BoardCookie[]> {
    return this.page.cookies();
  }

  async addCookies(cookies: BoardCookie[]): Promise<void> {
    await this.conn.send("Network.setCookies", { cookies: quoteCookies(cookies) });
  }

  async close(): Promise<void> {
    try { await this.conn.send("Browser.close", {}, 5_000); } catch { /* already closing */ }
    this.conn.close();
    await sleep(300);
    if (this.child.exitCode === null) {
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(this.child.pid), "/T", "/F"], { stdio: "ignore" });
        else this.child.kill("SIGTERM");
      } catch { /* already gone */ }
    }
  }
}

export class NativeCdpBoardDriver implements BoardDriver {
  async openPersistent(profileDir: string, options: BoardOpenPersistentOptions): Promise<BoardContext> {
    const profile = resolve(profileDir);
    const chrome = systemBrowserPath();
    if (!chrome) throw new Error("本机没有可用的 Chrome / Edge");
    const args = [
      `--user-data-dir=${profile}`,
      "--profile-directory=Default",
      "--remote-debugging-port=0",
      "--disable-extensions",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,900",
      ...(options.headless ? ["--headless=new"] : []),
      "about:blank",
    ];
    // A stale port file from a crashed window would point at a dead port.
    rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
    const child = spawn(chrome, args, { stdio: "ignore" });
    try {
      const port = await waitForPort(profile, child);
      const target = await pageTarget(port);
      const conn = new CdpConnection(target.webSocketDebuggerUrl!);
      await conn.ready();
      await conn.send("Page.enable");
      await conn.send("Network.enable", {
        maxTotalBufferSize: 100_000_000,
        maxResourceBufferSize: 20_000_000,
      });
      const blocked = (options.blockedUrlPatterns ?? []).map((pattern) => pattern.trim()).filter(Boolean);
      if (blocked.length > 0) await conn.send("Network.setBlockedURLs", { urls: blocked });
      await conn.send("DOM.enable");
      const page = new NativeCdpPage(conn, target.url ?? "about:blank");
      return new NativeCdpContext(conn, page, child);
    } catch (cause) {
      if (child.exitCode === null) {
        try {
          if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
          else child.kill("SIGTERM");
        } catch { /* already gone */ }
      }
      throw cause;
    }
  }
}
