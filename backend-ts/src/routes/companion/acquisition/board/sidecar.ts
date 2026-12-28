// Site-agnostic browser sidecar for login-state boards. One persistent
// profile per source, one page per task, per-source serialization, visible
// login window support, cookie inspection and deterministic cleanup.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CoreError } from "@offeru/core";

import type { BoardContext, BoardCookie, BoardDriver, BoardOpenPersistentOptions, BoardPage, BoardResponse } from "./driver-types";
import type { BoardSourceId, BoardSiteProfile } from "./types";
import { boardProfileDir, ensureBoardProfileDir, removeBoardProfileDir } from "./profile-dir";
export type { BoardContext, BoardCookie, BoardDriver, BoardPage, BoardResponse } from "./driver-types";
import { systemBrowserPath } from "./system-browser";
import { NativeCdpBoardDriver } from "./native-cdp-driver";

// Tokens issued by the site's own JS must be refreshed by the live page, never
// restored from an old login snapshot (BOSS __zp_stoken__, 51job WAF cookies).
const DYNAMIC_COOKIE = /^(?:__zp_|zp_stoken|acw_tc|acw_sc__v2|ssxmod_|sensorsdata|HMACCOUNT|Hm_|sajssdk)/i;

/** Login cookies only ever belong to the board's own site; anything else Chrome holds is not ours to keep. */
export const BOARD_COOKIE_DOMAINS: Record<BoardSourceId, string> = {
  boss: "zhipin.com",
  zhilian: "zhaopin.com",
  job51: "51job.com",
  liepin: "liepin.com",
};

/** Earlier builds wrote a plaintext snapshot here; it is removed on sight and never written again. */
export const LEGACY_COOKIE_FILE = "offeru-cookies.json";

export function isPersistableBoardCookie(source: BoardSourceId, cookie: BoardCookie): boolean {
  if (!cookie?.name || typeof cookie.value !== "string" || DYNAMIC_COOKIE.test(cookie.name)) return false;
  const domain = (cookie.domain ?? "").replace(/^\./, "").toLowerCase();
  const base = BOARD_COOKIE_DOMAINS[source];
  return domain === base || domain.endsWith(`.${base}`);
}

function purgeLegacyCookieFile(dir: string): void {
  try { rmSync(join(dir, LEGACY_COOKIE_FILE), { force: true }); } catch { /* best effort */ }
}

/** Cookies from the running normal Chrome, via its one-shot CDP port. */
async function liveCookies(profileDir: string): Promise<BoardCookie[] | null> {
  const portFile = join(profileDir, "DevToolsActivePort");
  if (!existsSync(portFile)) return null;
  const [port] = readFileSync(portFile, "utf8").split(/\r?\n/);
  if (!port) return null;
  let socket: string | undefined;
  try {
    // Network.getAllCookies is a page-target method; /json/version only exposes the browser target.
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((res) => res.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find((target) => target.type === "page" && /^https?:/i.test(target.url ?? "")) ?? targets.find((target) => target.type === "page");
    socket = page?.webSocketDebuggerUrl;
  } catch {
    return null;
  }
  if (!socket) return null;
  return await new Promise<BoardCookie[] | null>((resolve) => {
    const ws = new WebSocket(socket!);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* already closed */ }
      resolve(null);
    }, 2_500);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Network.getAllCookies" }));
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          id?: number;
          result?: { cookies?: Array<{ name?: string; value?: string; domain?: string; path?: string; expires?: number; httpOnly?: boolean; secure?: boolean; sameSite?: string }> };
        };
        if (message.id !== 1) return;
        clearTimeout(timer);
        ws.close();
        const cookies = (message.result?.cookies ?? [])
          .filter((cookie) => cookie.name && typeof cookie.value === "string")
          .map((cookie): BoardCookie => ({
            name: String(cookie.name),
            value: String(cookie.value),
            ...(cookie.domain ? { domain: cookie.domain } : {}),
            ...(cookie.path ? { path: cookie.path } : {}),
            ...(typeof cookie.expires === "number" && cookie.expires > 0 ? { expires: cookie.expires } : {}),
            ...(cookie.httpOnly ? { httpOnly: true } : {}),
            ...(cookie.secure ? { secure: true } : {}),
            ...(cookie.sameSite === "Strict" || cookie.sameSite === "Lax" || cookie.sameSite === "None" ? { sameSite: cookie.sameSite } : {}),
          }));
        resolve(cookies.length ? cookies : null);
      } catch {
        clearTimeout(timer);
        resolve(null);
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
  });
}

function cookieNamesFromProfile(dataDir: string, source: BoardSourceId): Set<string> {
  const dir = boardProfileDir(dataDir, source);
  const files = [join(dir, "Default", "Network", "Cookies"), join(dir, "Default", "Cookies")];
  for (const file of files) {
    if (!existsSync(file)) continue;
    let tempDir: string | null = null;
    try {
      // Chrome may hold the live DB open; read a snapshot instead of touching the profile file.
      tempDir = mkdtempSync(join(tmpdir(), "offeru-cookies-"));
      const copy = join(tempDir, "Cookies");
      copyFileSync(file, copy);
      for (const suffix of ["-wal", "-shm"]) if (existsSync(file + suffix)) copyFileSync(file + suffix, copy + suffix);
      const db = new DatabaseSync(copy, { readOnly: true });
      try {
        const rows = db.prepare("SELECT name FROM cookies").all() as Array<{ name?: unknown }>;
        return new Set(rows.map((row) => String(row.name ?? "")).filter(Boolean));
      } finally {
        db.close();
      }
    } catch {
      // Locked or encrypted DB; status falls back to the in-memory login context.
    } finally {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  }
  return new Set();
}


type PlaywrightPage = {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForResponse(predicate: (response: PlaywrightResponse) => boolean, options?: Record<string, unknown>): Promise<PlaywrightResponse>;
  waitForTimeout(ms: number): Promise<void>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  url(): string;
  content(): Promise<string>;
  locator(selector: string): { count(): Promise<number> };
};
type PlaywrightResponse = {
  url(): string;
  status(): number;
  json(): Promise<unknown>;
  text(): Promise<string>;
};
type PlaywrightContext = {
  pages(): PlaywrightPage[];
  newPage(): Promise<PlaywrightPage>;
  cookies(): Promise<BoardCookie[]>;
  addCookies(cookies: BoardCookie[]): Promise<void>;
  close(): Promise<void>;
};
type PlaywrightChromium = {
  launchPersistentContext(profileDir: string, options?: Record<string, unknown>): Promise<PlaywrightContext>;
};

const NO_BROWSER = "本机没有可用的 Chromium：装 Chrome / Edge，并在 backend-ts 里 npm install playwright-core";

export class PlaywrightBoardDriver implements BoardDriver {
  async openPersistent(profileDir: string, options: BoardOpenPersistentOptions): Promise<BoardContext> {
    // Playwright's persistent context accepts the blockedUrlPatterns field for contract parity;
    // the verified-BOSS read-only pull runs on NativeCdpBoardDriver which applies CDP Network.setBlockedURLs.
    void options.blockedUrlPatterns;
    let chromium: PlaywrightChromium;
    try {
      const moduleName = "playwright-core";
      chromium = ((await import(/* @vite-ignore */ moduleName)) as { chromium: PlaywrightChromium }).chromium;
    } catch {
      throw new CoreError(NO_BROWSER, "unsupported");
    }
    let context: PlaywrightContext | null = null;
    for (const channel of ["chrome", "msedge"]) {
      try {
        context = await chromium.launchPersistentContext(profileDir, {
          channel,
          headless: options.headless,
          args: ["--disable-extensions"],
          viewport: { width: 1280, height: 900 },
        });
        break;
      } catch {
        // Try the next installed browser.
      }
    }
    if (!context) throw new CoreError(NO_BROWSER, "unsupported");
    const ctx = context;
    return {
      async newPage() {
        const page = ctx.pages()[0] ?? await ctx.newPage();
        return {
          goto: (url, opts) => page.goto(url, opts as Record<string, unknown>),
          waitForResponse: (predicate, opts) => page.waitForResponse(predicate, opts as Record<string, unknown>),
          waitForTimeout: (ms) => page.waitForTimeout(ms),
          cookies: () => ctx.cookies(),
          url: () => page.url(),
          content: () => page.content(),
          hasSelector: async (selector) => (await page.locator(selector).count()) > 0,
          waitForSelector: async (selector, timeoutMs) => {
            if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
              return (await page.locator(selector).count()) > 0;
            }
            try {
              await page.waitForSelector(selector, timeoutMs === undefined ? undefined : { timeout: timeoutMs });
              return true;
            } catch {
              return false;
            }
          },
        };
      },
      cookies: () => ctx.cookies(),
      addCookies: (cookies) => ctx.addCookies(cookies),
      close: () => ctx.close(),
    };
  }
}

export interface BoardLoginView {
  source: BoardSourceId;
  logged_in: boolean | null;
  login_url: string;
  message: string;
}

export class BoardBrowserSidecar {
  private readonly driver: BoardDriver;
  private readonly driverFor?: (source: BoardSourceId) => BoardDriver | undefined;
  private readonly locks = new Map<BoardSourceId, Promise<unknown>>();
  private readonly loginContexts = new Map<BoardSourceId, BoardContext>();
  private readonly loginProcesses = new Map<BoardSourceId, ChildProcess>();
  private readonly captureTimers = new Map<BoardSourceId, ReturnType<typeof setInterval>>();
  // Session cookies (51job keeps its login in one) that Chrome drops when the login window closes.
  // Held in this process only: never written to disk, gone on restart or logout.
  private readonly sessionCookies = new Map<BoardSourceId, BoardCookie[]>();
  private readonly useSystemBrowser: boolean;

  constructor(
    private readonly dataDir: string,
    options: { driver?: BoardDriver; driverFor?: (source: BoardSourceId) => BoardDriver | undefined } = {},
  ) {
    this.driver = options.driver ?? new NativeCdpBoardDriver();
    this.driverFor = options.driverFor;
    // Test/fake drivers keep the Playwright login path; the real companion opens a normal Chrome.
    this.useSystemBrowser = options.driver === undefined;
    for (const source of Object.keys(BOARD_COOKIE_DOMAINS) as BoardSourceId[]) {
      purgeLegacyCookieFile(boardProfileDir(dataDir, source));
    }
  }

  /** Login capture hands cookies here; only this board's own non-dynamic cookies are kept, in memory. */
  rememberCookies(source: BoardSourceId, cookies: readonly BoardCookie[]): void {
    const keep = cookies.filter((cookie) => isPersistableBoardCookie(source, cookie));
    if (keep.length) this.sessionCookies.set(source, keep.map((cookie) => ({ ...cookie })));
  }

  /** Test/diagnostic view of what this process holds for a board (names only, no values). */
  rememberedCookieNames(source: BoardSourceId): string[] {
    return (this.sessionCookies.get(source) ?? []).map((cookie) => cookie.name);
  }

  private runExclusive<T>(source: BoardSourceId, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(source) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.locks.set(source, next);
    return next.finally(() => {
      if (this.locks.get(source) === next) this.locks.delete(source);
    });
  }

  async withPage<T>(
    source: BoardSourceId,
    fn: (page: BoardPage) => Promise<T>,
    options: { headless?: boolean; cookieNames?: readonly string[]; signal?: AbortSignal; blockedUrlPatterns?: readonly string[] } = {},
  ): Promise<T> {
    return this.runExclusive(source, async () => {
      if (options.signal?.aborted) throw new Error("采集已取消");
      await this.closeLoginWindow(source);
      const dir = ensureBoardProfileDir(this.dataDir, source);
      purgeLegacyCookieFile(dir);
      const driver = this.driverFor?.(source) ?? this.driver;
      const openOptions: BoardOpenPersistentOptions = { headless: options.headless ?? false };
      if (options.blockedUrlPatterns && options.blockedUrlPatterns.length > 0) {
        openOptions.blockedUrlPatterns = [...options.blockedUrlPatterns];
      }
      const context = await driver.openPersistent(dir, openOptions);
      const wanted = options.cookieNames ? new Set(options.cookieNames) : null;
      const live = await context.cookies().catch(() => []);
      const liveNames = new Set(live.map((cookie) => cookie.name));
      const saved = (this.sessionCookies.get(source) ?? []).filter((cookie) => isPersistableBoardCookie(source, cookie)
        && !liveNames.has(cookie.name)
        && (!wanted || wanted.has(cookie.name)));
      if (saved.length && context.addCookies) await context.addCookies(saved).catch(() => undefined);
      // Cancellation closes the browser at once and frees this source's lock; the
      // abandoned fn can only fail against a dead page, it can no longer hold the lock.
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          void context.close().catch(() => undefined);
          reject(new Error("采集已取消"));
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
      aborted.catch(() => undefined);
      try {
        const page = await context.newPage();
        return await Promise.race([fn(page), aborted]);
      } finally {
        if (onAbort) options.signal?.removeEventListener("abort", onAbort);
        await context.close().catch(() => undefined);
      }
    });
  }

  async startLogin(profile: BoardSiteProfile): Promise<BoardLoginView> {
    return this.runExclusive(profile.source_id, async () => {
      await this.closeLoginWindow(profile.source_id);
      const dir = ensureBoardProfileDir(this.dataDir, profile.source_id);
      const system = this.useSystemBrowser ? systemBrowserPath() : null;
      if (system) {
        // Login is the user's own browser session: no automation flags, so BOSS/EdgeOne
        // do not bounce the tab to about:blank or refuse their checkbox.
        const child = spawn(system, [
          `--user-data-dir=${dir}`,
          "--profile-directory=Default",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-extensions",
          "--remote-debugging-port=0",
          profile.login_url,
        ], { stdio: "ignore" });
        this.loginProcesses.set(profile.source_id, child);
        // 51job keeps its login in a session cookie; snapshot every few seconds so closing
        // the window does not lose the login we just detected.
        const timer = setInterval(() => {
          void liveCookies(dir)
            .then((cookies) => { if (cookies?.length) this.rememberCookies(profile.source_id, cookies); })
            .catch(() => undefined);
        }, 3_000);
        this.captureTimers.set(profile.source_id, timer);
        child.once("exit", () => {
          clearInterval(timer);
          this.captureTimers.delete(profile.source_id);
          if (this.loginProcesses.get(profile.source_id) === child) this.loginProcesses.delete(profile.source_id);
        });
        return {
          source: profile.source_id,
          logged_in: null,
          login_url: profile.login_url,
          message: "已打开系统 Chrome 登录窗口；登录完成后关闭窗口即可",
        };
      }
      const context = await this.driver.openPersistent(dir, { headless: false });
      try {
        const page = await context.newPage();
        await page.goto(profile.login_url, { waitUntil: "domcontentloaded", timeout: 60_000 });
        this.loginContexts.set(profile.source_id, context);
        return { source: profile.source_id, logged_in: null, login_url: profile.login_url, message: "已打开登录窗口，请在浏览器里完成登录" };
      } catch (cause) {
        await context.close().catch(() => undefined);
        throw cause;
      }
    });
  }

  async status(profile: BoardSiteProfile): Promise<BoardLoginView> {
    const context = this.loginContexts.get(profile.source_id);
    let names = new Set<string>();
    if (context) {
      try {
        names = new Set((await context.cookies()).map((cookie) => cookie.name));
      } catch {
        // Window was closed without our cancel; fall back to the profile on disk.
      }
    }
    let live: BoardCookie[] | null = null;
    if (this.loginProcesses.has(profile.source_id)) {
      live = await liveCookies(boardProfileDir(this.dataDir, profile.source_id)).catch(() => null);
      if (live?.length) names = new Set(live.map((cookie) => cookie.name));
    }
    if (!names.size) {
      const remembered = this.rememberedCookieNames(profile.source_id);
      names = remembered.length ? new Set(remembered) : cookieNamesFromProfile(this.dataDir, profile.source_id);
    }
    const matched = profile.login_check.cookie_match === "all"
      ? profile.login_check.cookie_names.every((name) => names.has(name))
      : profile.login_check.cookie_names.some((name) => names.has(name));
    if (matched && live?.length) this.rememberCookies(profile.source_id, live);
    const open = Boolean(context) || this.loginProcesses.has(profile.source_id);
    return {
      source: profile.source_id,
      logged_in: matched,
      login_url: profile.login_url,
      message: matched
        ? "已检测到登录 Cookie"
        : open
          ? "登录窗口已打开；登录后关闭窗口，再刷新状态"
          : "还没有检测到登录 Cookie",
    };
  }

  private async closeLoginWindow(source: BoardSourceId): Promise<void> {
    const dir = boardProfileDir(this.dataDir, source);
    const live = this.loginProcesses.has(source)
      ? await liveCookies(dir).catch(() => null)
      : null;
    if (live?.length) this.rememberCookies(source, live);
    const timer = this.captureTimers.get(source);
    if (timer) clearInterval(timer);
    this.captureTimers.delete(source);
    const context = this.loginContexts.get(source);
    this.loginContexts.delete(source);
    if (context) await context.close().catch(() => undefined);
    const child = this.loginProcesses.get(source);
    this.loginProcesses.delete(source);
    if (child?.pid && child.exitCode === null) {
      try {
        if (process.platform === "win32") {
          execFileSync("taskkill", ["/PID", String(child.pid), "/T"], { stdio: "ignore" });
          await new Promise((resolve) => setTimeout(resolve, 800));
          if (child.exitCode === null) child.kill();
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // Already gone.
      }
    }
  }

  async cancelLogin(source: BoardSourceId): Promise<void> {
    await this.closeLoginWindow(source);
  }

  async logout(source: BoardSourceId): Promise<void> {
    await this.closeLoginWindow(source);
    this.sessionCookies.delete(source);
    removeBoardProfileDir(this.dataDir, source);
  }

  async closeAll(): Promise<void> {
    for (const source of new Set([...this.loginContexts.keys(), ...this.loginProcesses.keys()])) {
      await this.closeLoginWindow(source);
    }
  }
}
