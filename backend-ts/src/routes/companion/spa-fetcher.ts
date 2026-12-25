// Companion-only headless SPA fallback renderer for fetch_page (D02).
// Security-hardened: DNS lookup verifies every resolved IP is public BEFORE navigation,
// page.route("**\\/*") blocks heavy assets and every private/loopback subrequest (so a public
// page can never use Chromium to hit local /mcp), wait via domcontentloaded + fast text-length
// settle instead of 12s networkidle, bounded by pool concurrency (max 2) and caller signal.

import { lookup } from "node:dns/promises";
import { isPublicHttpUrl, type SpaRenderer } from "@offeru/core";

import { sharedBrowserPool, type BrowserPool, type PoolPage, type PoolRoute } from "./acquisition/browser/pool";

export interface CompanionSpaRendererOptions {
  /** Injectable pool for tests (defaults to sharedBrowserPool()). */
  pool?: BrowserPool;
  /** Hard cap for one render (clamped to 1–8s). */
  timeoutMs?: number;
  /** Test harness ONLY: hostnames allowed to resolve to loopback/private addresses. */
  allowHostsForTest?: readonly string[];
  /** Injectable DNS resolver for unit tests. */
  resolveHost?: (hostname: string) => Promise<Array<{ address: string }>>;
}

export const SPA_RENDERER_DEFAULT_TIMEOUT_MS = 7000;
const SPA_RENDERER_MAX_TIMEOUT_MS = 8000;
const SETTLE_MIN_CHARS = 250;
const SETTLE_POLL_MS = 150;
const BLOCKED_RESOURCE_TYPES = new Set(["image", "media", "font", "stylesheet"]);

function stripBrackets(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "");
}

function hostOf(url: string): string {
  try {
    return stripBrackets(new URL(url).hostname);
  } catch {
    return "";
  }
}

/** True for loopback/private/unspecified literal hosts (localhost, *.localhost, RFC1918, IPv6 ULA/link-local, ::1, ::ffff:*). */
function isLiteralPrivateHost(host: string): boolean {
  const clean = stripBrackets(host);
  if (!clean) return true;
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(clean)) return !isPublicHttpUrl(`http://${clean}/`);
  if (clean.includes(":")) return !isPublicHttpUrl(`http://[${clean}]/`);
  return false;
}

function isPrivateResolvedIp(address: string): boolean {
  const clean = stripBrackets(String(address ?? "").trim());
  if (!clean) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(clean)) return !isPublicHttpUrl(`http://${clean}/`);
  return !isPublicHttpUrl(`http://[${clean}]/`);
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("SPA 渲染已取消"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("SPA 渲染已取消"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

function installRouteGuard(page: PoolPage, targetUrl: string, testHosts: ReadonlySet<string>): void {
  if (typeof page.route !== "function") return;
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return;
  }
  let mainAllowed = false;
  void page.route("**/*", async (route: PoolRoute) => {
    try {
      const request = route.request();
      const requestUrl = request.url();
      const parsed = new URL(requestUrl);
      const resourceType = String(request.resourceType?.() ?? "");
      if (BLOCKED_RESOURCE_TYPES.has(resourceType)) {
        await route.abort();
        return;
      }
      const isMainNavigation = Boolean(request.isNavigationRequest?.()) && !mainAllowed && parsed.origin === target.origin;
      if (isMainNavigation) {
        mainAllowed = true;
        await route.continue();
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        await route.abort();
        return;
      }
      const host = stripBrackets(parsed.hostname);
      if (isLiteralPrivateHost(host)) {
        // Explicit test-harness exception: same-origin resources of an allowHostsForTest host.
        if (testHosts.has(host) && parsed.origin === target.origin) {
          await route.continue();
          return;
        }
        await route.abort();
        return;
      }
      if (!isPublicHttpUrl(requestUrl)) {
        await route.abort();
        return;
      }
      await route.continue();
    } catch {
      await route.abort().catch(() => undefined);
    }
  });
}

/** Create the companion SPA renderer injected as ToolDeps.spaRender. */
export function createCompanionSpaRenderer(options: CompanionSpaRendererOptions = {}): SpaRenderer {
  const pool = options.pool ?? sharedBrowserPool();
  const defaultTimeoutMs = Math.min(
    Math.max(options.timeoutMs ?? SPA_RENDERER_DEFAULT_TIMEOUT_MS, 1000),
    SPA_RENDERER_MAX_TIMEOUT_MS,
  );
  const testHosts = new Set((options.allowHostsForTest ?? []).map(stripBrackets));
  const resolveHost = options.resolveHost ?? ((hostname: string) => lookup(hostname, { all: true }));

  return async (url, callOptions = {}) => {
    if (!/^https?:\/\//i.test(url)) return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    const host = stripBrackets(parsed.hostname);
    if (!host) return null;
    const allowLoopback = testHosts.has(host);
    if (!allowLoopback) {
      if (!isPublicHttpUrl(url)) return null;
      try {
        const addresses = await resolveHost(host);
        if (!addresses.length || addresses.some((entry) => isPrivateResolvedIp(String(entry.address)))) return null;
      } catch {
        return null;
      }
    }
    const timeoutMs = Math.min(
      Math.max(callOptions.timeoutMs ?? defaultTimeoutMs, 1000),
      SPA_RENDERER_MAX_TIMEOUT_MS,
    );
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callOptions.signal ? AbortSignal.any([callOptions.signal, timeoutSignal]) : timeoutSignal;
    if (signal.aborted) return null;
    try {
      return await pool.withPage(async (page) => {
        installRouteGuard(page, parsed.toString(), testHosts);
        await raceAbort(page.goto(parsed.toString(), {
          waitUntil: "domcontentloaded",
          timeout: Math.max(500, timeoutMs - 100),
        }), signal);
        const deadline = Date.now() + timeoutMs;
        let textLength = 0;
        while (Date.now() < deadline) {
          if (signal.aborted) return null;
          textLength = await page.evaluate(() => {
            const body = (globalThis as { document?: { body?: { innerText?: string } } }).document?.body;
            return String(body?.innerText ?? "").trim().length;
          }).catch(() => 0);
          if (textLength >= SETTLE_MIN_CHARS) break;
          await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
        }
        if (signal.aborted || textLength < 40) return null;
        const html = await page.evaluate(() => {
          const doc = (globalThis as { document?: { documentElement?: { outerHTML?: string } } }).document;
          return String(doc?.documentElement?.outerHTML ?? "");
        }).catch(() => "");
        return html.trim() ? html : null;
      }, { signal });
    } catch {
      return null;
    }
  };
}

/** Exposed for tests: whether a host literal is loopback/private. */
export const __spaFetcherTestHooks = { hostOf, isLiteralPrivateHost, isPrivateResolvedIp };
