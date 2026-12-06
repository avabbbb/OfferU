// Site-agnostic browser sidecar for login-state boards. One persistent
// profile per source, one page per task, per-source serialization, visible
// login window support, cookie inspection and deterministic cleanup.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CoreError } from "@offeru/core";

import type { BoardSourceId, BoardSiteProfile } from "./types";
import { boardProfileDir, ensureBoardProfileDir, removeBoardProfileDir } from "./profile-dir";

/** A normal installed Chrome/Edge, so login windows are not marked as automated. */
function systemBrowserPath(): string | null {
  const explicit = process.env.OFFERU_CHROME_BIN;
  if (explicit && existsSync(explicit)) return explicit;
  const candidates = process.platform === "win32"
    ? [
      join(process.env.PROGRAMFILES ?? "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
      join(process.env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)", "Google/Chrome/Application/chrome.exe"),
      join(process.env.LOCALAPPDATA ?? "", "Google/Chrome/Application/chrome.exe"),
      join(process.env.PROGRAMFILES ?? "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
      join(process.env["PROGRAMFILES(X86)"] ?? "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  return candidates.find((path) => path && existsSync(path)) ?? null;
}

/** Cookies from the running normal Chrome, via its one-shot CDP port. */
async function liveCookieNames(profileDir: string): Promise<Set<string> | null> {
  const portFile = join(profileDir, "DevToolsActivePort");
  if (!existsSync(portFile)) return null;
  const [port] = readFileSync(portFile, "utf8").split(/\r?\n/);
  if (!port) return null;
  let socket: string | undefined;
  try {
    const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((res) => res.json()) as { webSocketDebuggerUrl?: string };
    socket = version.webSocketDebuggerUrl;
  } catch {
    return null;
  }
  if (!socket) return null;
  return await new Promise<Set<string> | null>((resolve) => {
    const ws = new WebSocket(socket!);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* already closed */ }
      resolve(null);
    }, 2_500);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Network.getAllCookies" }));
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { cookies?: Array<{ name?: string }> } };
        if (message.id !== 1) return;
        clearTimeout(timer);
        ws.close();
        resolve(new Set((message.result?.cookies ?? []).map((cookie) => String(cookie.name ?? "")).filter(Boolean)));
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

export interface BoardCookie {
  name: string;
  value: string;
}

export interface BoardResponse {
  url(): string;
  status(): number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface BoardPage {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  waitForResponse(predicate: (response: BoardResponse) => boolean, options?: { timeout?: number }): Promise<BoardResponse>;
  waitForTimeout(ms: number): Promise<void>;
  cookies(): Promise<BoardCookie[]>;
  url(): string;
  content(): Promise<string>;
}

export interface BoardContext {
  newPage(): Promise<BoardPage>;
  cookies(): Promise<BoardCookie[]>;
  close(): Promise<void>;
}

export interface BoardDriver {
  openPersistent(profileDir: string, options: { headless: boolean }): Promise<BoardContext>;
}

type PlaywrightPage = {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForResponse(predicate: (response: PlaywrightResponse) => boolean, options?: Record<string, unknown>): Promise<PlaywrightResponse>;
  waitForTimeout(ms: number): Promise<void>;
  url(): string;
  content(): Promise<string>;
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
  close(): Promise<void>;
};
type PlaywrightChromium = {
  launchPersistentContext(profileDir: string, options?: Record<string, unknown>): Promise<PlaywrightContext>;
};

const NO_BROWSER = "本机没有可用的 Chromium：装 Chrome / Edge，并在 backend-ts 里 npm install playwright-core";

export class PlaywrightBoardDriver implements BoardDriver {
  async openPersistent(profileDir: string, options: { headless: boolean }): Promise<BoardContext> {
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
        };
      },
      cookies: () => ctx.cookies(),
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
  private readonly locks = new Map<BoardSourceId, Promise<unknown>>();
  private readonly loginContexts = new Map<BoardSourceId, BoardContext>();
  private readonly loginProcesses = new Map<BoardSourceId, ChildProcess>();
  private readonly useSystemBrowser: boolean;

  constructor(
    private readonly dataDir: string,
    options: { driver?: BoardDriver } = {},
  ) {
    this.driver = options.driver ?? new PlaywrightBoardDriver();
    // Test/fake drivers keep the Playwright login path; the real companion opens a normal Chrome.
    this.useSystemBrowser = options.driver === undefined;
  }

  private runExclusive<T>(source: BoardSourceId, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(source) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.locks.set(source, next);
    return next.finally(() => {
      if (this.locks.get(source) === next) this.locks.delete(source);
    });
  }

  async withPage<T>(source: BoardSourceId, fn: (page: BoardPage) => Promise<T>, options: { headless?: boolean } = {}): Promise<T> {
    return this.runExclusive(source, async () => {
      await this.closeLoginWindow(source);
      const dir = ensureBoardProfileDir(this.dataDir, source);
      const context = await this.driver.openPersistent(dir, { headless: options.headless ?? false });
      try {
        const page = await context.newPage();
        return await fn(page);
      } finally {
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
        child.once("exit", () => {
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
    if (this.loginProcesses.has(profile.source_id)) {
      const live = await liveCookieNames(boardProfileDir(this.dataDir, profile.source_id)).catch(() => null);
      if (live?.size) names = live;
    }
    if (!names.size) names = cookieNamesFromProfile(this.dataDir, profile.source_id);
    const matched = profile.login_check.cookie_match === "all"
      ? profile.login_check.cookie_names.every((name) => names.has(name))
      : profile.login_check.cookie_names.some((name) => names.has(name));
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
    removeBoardProfileDir(this.dataDir, source);
  }

  async closeAll(): Promise<void> {
    for (const source of new Set([...this.loginContexts.keys(), ...this.loginProcesses.keys()])) {
      await this.closeLoginWindow(source);
    }
  }
}
