// Site-agnostic browser sidecar for login-state boards. One persistent
// profile per source, one page per task, per-source serialization, visible
// login window support, cookie inspection and deterministic cleanup.

import { CoreError } from "@offeru/core";

import type { BoardSourceId, BoardSiteProfile } from "./types";
import { ensureBoardProfileDir, removeBoardProfileDir } from "./profile-dir";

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

  constructor(
    private readonly dataDir: string,
    options: { driver?: BoardDriver } = {},
  ) {
    this.driver = options.driver ?? new PlaywrightBoardDriver();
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
      const login = this.loginContexts.get(source);
      if (login) {
        this.loginContexts.delete(source);
        await login.close().catch(() => undefined);
      }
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
      const previous = this.loginContexts.get(profile.source_id);
      if (previous) await previous.close().catch(() => undefined);
      const dir = ensureBoardProfileDir(this.dataDir, profile.source_id);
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
    if (!context) {
      return { source: profile.source_id, logged_in: null, login_url: profile.login_url, message: "登录窗口未打开" };
    }
    const cookies = await context.cookies();
    const names = new Set(cookies.map((cookie) => cookie.name));
    const matched = profile.login_check.cookie_match === "all"
      ? profile.login_check.cookie_names.every((name) => names.has(name))
      : profile.login_check.cookie_names.some((name) => names.has(name));
    return {
      source: profile.source_id,
      logged_in: matched,
      login_url: profile.login_url,
      message: matched ? "已检测到登录 Cookie" : "还没有检测到登录 Cookie",
    };
  }

  async cancelLogin(source: BoardSourceId): Promise<void> {
    const context = this.loginContexts.get(source);
    this.loginContexts.delete(source);
    if (context) await context.close().catch(() => undefined);
  }

  async logout(source: BoardSourceId): Promise<void> {
    await this.cancelLogin(source);
    removeBoardProfileDir(this.dataDir, source);
  }

  async closeAll(): Promise<void> {
    for (const source of [...this.loginContexts.keys()]) await this.cancelLogin(source);
  }
}
