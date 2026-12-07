// Shared headless Chromium pool for public browser sources (Feishu, Moka) and
// later the login-state board sidecar. One lazy browser process, one page per
// task, always closed after use. Direct HTTP adapters never touch this pool.

import { CoreError } from "@offeru/core";

export interface PoolPage {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: (arg: any) => Promise<T>, arg?: unknown): Promise<T>;
  close(): Promise<void>;
}

type BrowserLike = {
  newPage(options?: Record<string, unknown>): Promise<PoolPage>;
  close(): Promise<void>;
};

type ChromiumLike = {
  launch(options?: Record<string, unknown>): Promise<BrowserLike>;
};

export interface BrowserPool {
  withPage<T>(fn: (page: PoolPage) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const LAUNCH_ERROR = "本机没有可用的 Chromium：装 Chrome / Edge，并在 backend-ts 里 npm install playwright-core";

export class PlaywrightBrowserPool implements BrowserPool {
  private browser: BrowserLike | null = null;
  private launching: Promise<BrowserLike> | null = null;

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
    if (this.browser) return this.browser;
    if (!this.launching) {
      this.launching = this.launch().then((browser) => {
        this.browser = browser;
        return browser;
      }).finally(() => {
        this.launching = null;
      });
    }
    return this.launching;
  }

  async withPage<T>(fn: (page: PoolPage) => Promise<T>): Promise<T> {
    const browser = await this.getBrowser();
    const page = await browser.newPage();
    try {
      return await fn(page);
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = null;
    this.launching = null;
    if (browser) await browser.close().catch(() => undefined);
  }
}

let shared: PlaywrightBrowserPool | null = null;

/** Process-wide pool; call close() on shutdown/tests. */
export function sharedBrowserPool(): PlaywrightBrowserPool {
  if (!shared) shared = new PlaywrightBrowserPool();
  return shared;
}
