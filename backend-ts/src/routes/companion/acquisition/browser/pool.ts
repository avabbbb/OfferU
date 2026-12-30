// Shared headless Chromium pool for public browser sources (Feishu, Moka), the companion
// SPA fallback renderer and the login-state board sidecar. One lazy browser process, one
// page per task, always closed after use, bounded concurrency (max 2), crash recovery via
// isConnected(), and abortable queueing.

import { CoreError } from "@offeru/core";

/** Bounded concurrent pages (SPA renders + acquisition pages) in one companion process. */
export const MAX_CONCURRENT_SPA = 2;

export interface PoolRoute {
  request(): { url(): string; resourceType?(): string; isNavigationRequest?(): boolean };
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

export type PoolRouteHandler = (route: PoolRoute) => void | Promise<void>;

export interface PoolPage {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: (arg: any) => T | Promise<T>, arg?: unknown): Promise<T>;
  route?(pattern: string | RegExp, handler: PoolRouteHandler): Promise<unknown> | unknown;
  close(): Promise<void>;
}

type BrowserLike = {
  newPage(options?: Record<string, unknown>): Promise<PoolPage>;
  close(): Promise<void>;
  isConnected?(): boolean;
};

type ChromiumLike = {
  launch(options?: Record<string, unknown>): Promise<BrowserLike>;
};

export interface BrowserPool {
  withPage<T>(fn: (page: PoolPage) => Promise<T>, options?: { signal?: AbortSignal }): Promise<T>;
  close(): Promise<void>;
}

type SemaphoreWaiter = {
  wake(): void;
  abort(cause: unknown): void;
};

const LAUNCH_ERROR = "本机没有可用的 Chromium：装 Chrome / Edge，并在 backend-ts 里 npm install playwright-core";

export class PlaywrightBrowserPool implements BrowserPool {
  private browser: BrowserLike | null = null;
  private launching: Promise<BrowserLike> | null = null;
  private generation = 0;
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(private readonly maxConcurrent: number = MAX_CONCURRENT_SPA) {}

  private async launch(): Promise<BrowserLike> {
    let chromium: ChromiumLike;
    try {
      const moduleName = "playwright-core";
      chromium = ((await import(/* @vite-ignore */ moduleName)) as { chromium: ChromiumLike }).chromium;
    } catch {
      throw new CoreError(LAUNCH_ERROR, "unsupported");
    }
    for (const channel of ["chrome", "msedge"]) {
      try {
        return await chromium.launch({ channel, headless: true });
      } catch {
        // Try the next installed browser.
      }
    }
    try {
      return await chromium.launch({ headless: true });
    } catch {
      throw new CoreError(LAUNCH_ERROR, "unsupported");
    }
  }

  private async getBrowser(): Promise<BrowserLike> {
    if (this.browser) {
      if (this.browser.isConnected?.() === false) this.browser = null;
      else return this.browser;
    }
    if (!this.launching) {
      const generation = this.generation;
      this.launching = this.launch().then(async (browser) => {
        if (generation !== this.generation) {
          await browser.close().catch(() => undefined);
          throw new Error("浏览器池已关闭");
        }
        this.browser = browser;
        return browser;
      }).finally(() => {
        if (generation === this.generation) this.launching = null;
      });
    }
    return this.launching;
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Error("浏览器渲染已取消"));
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let onAbort: (() => void) | null = null;
      const entry: SemaphoreWaiter = {
        wake: () => {
          if (onAbort && signal) signal.removeEventListener("abort", onAbort);
          this.active += 1;
          resolve();
        },
        abort: (cause: unknown) => {
          if (onAbort && signal) signal.removeEventListener("abort", onAbort);
          const index = this.waiters.indexOf(entry);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(cause);
        },
      };
      if (signal) {
        onAbort = () => entry.abort(new Error("浏览器渲染已取消"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(entry);
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    while (this.active < this.maxConcurrent && this.waiters.length > 0) {
      this.waiters.shift()!.wake();
    }
  }

  async withPage<T>(fn: (page: PoolPage) => Promise<T>, options: { signal?: AbortSignal } = {}): Promise<T> {
    await this.acquire(options.signal);
    try {
      const browser = await this.getBrowser();
      const page = await browser.newPage();
      try {
        return await fn(page);
      } finally {
        await page.close().catch(() => undefined);
      }
    } finally {
      this.release();
    }
  }

  async close(): Promise<void> {
    this.generation += 1;
    const browser = this.browser;
    const launching = this.launching;
    this.browser = null;
    this.launching = null;
    const pending = this.waiters.splice(0);
    for (const waiter of pending) waiter.abort(new Error("浏览器池已关闭"));
    if (browser) await browser.close().catch(() => undefined);
    if (launching) await launching.then((late) => late.close()).catch(() => undefined);
  }
}

let shared: PlaywrightBrowserPool | null = null;

/** Process-wide pool; call close() on shutdown/tests. */
export function sharedBrowserPool(): PlaywrightBrowserPool {
  if (!shared) shared = new PlaywrightBrowserPool();
  return shared;
}
