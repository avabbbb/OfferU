// Turn a declarative BoardSiteProfile into a JobSourceAdapter. The service
// already checks consent/enable; this adapter checks login cookies, captures
// the list XHR, applies risk codes/pacing and returns waiting_user_action.

import {
  type AcquisitionRunContext,
  type AdapterFetchInput,
  type AdapterFetchResult,
  type JobSourceAdapter,
  type RawJob,
} from "@offeru/core";

import type { BoardBrowserSidecar, BoardPage } from "./sidecar";
import type { BoardSiteProfile } from "./types";

export interface LoginStateBoardAdapterOptions {
  sidecar: BoardBrowserSidecar;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  pageTimeoutMs?: number;
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export class LoginStateBoardAdapter implements JobSourceAdapter {
  readonly id;
  readonly label;
  readonly capabilities;

  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly pageTimeoutMs: number;

  constructor(
    private readonly profile: BoardSiteProfile,
    private readonly options: LoginStateBoardAdapterOptions,
  ) {
    this.id = profile.source_id;
    this.label = profile.label;
    this.capabilities = {
      hires: ["intern", "campus", "experienced", "any"] as const,
      coverage: "national" as const,
      supports_keywords: true,
      supports_pagination: true,
      max_pages: profile.max_pages,
      requests_per_minute: 2,
    };
    this.sleep = options.sleep ?? sleepDefault;
    this.random = options.random ?? Math.random;
    this.pageTimeoutMs = Math.max(5_000, options.pageTimeoutMs ?? 45_000);
  }

  ready(): boolean {
    return Boolean(this.profile);
  }

  async fetch(input: AdapterFetchInput, ctx: AcquisitionRunContext): Promise<AdapterFetchResult> {
    return this.options.sidecar.withPage(this.profile.source_id, async (page) => {
      const login = await this.loginState(page);
      if (login) return login;

      const items: RawJob[] = [];
      const seen = new Set<string>();
      let pageNo = this.decodeCursor(input);
      const lastPage = Math.min(this.profile.max_pages, pageNo + this.profile.max_pages - 1);
      let hasMore = false;

      for (; pageNo <= lastPage; pageNo += 1) {
        if (ctx.signal?.aborted) throw new Error("采集已取消");
        if (pageNo > 1) await this.sleep(this.delay());
        const url = this.profile.search_url({
          keyword: input.keywords[0] ?? "",
          location: input.location,
          page: pageNo,
          hire_type: input.hire_type,
        });
        const responsePromise = page.waitForResponse(
          (response) => this.profile.list_url_pattern.test(response.url()),
          { timeout: this.pageTimeoutMs },
        ).catch(() => null);
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: this.pageTimeoutMs });
        } catch {
          const classified = await this.classifyPage(page);
          return classified ?? { status: "partial", items, warnings: ["页面打开失败"], cursor: this.encodeCursor(input, pageNo) };
        }
        const response = this.profile.list_mode === "xhr_json"
          ? await responsePromise
          : await Promise.race([responsePromise, page.waitForTimeout(2_000).then(() => null)]);
        if (!response) {
          const classified = await this.classifyPage(page);
          if (classified) return classified;
          if (this.profile.field_map.parse_html) {
            const html = await page.content().catch(() => "");
            try {
              const parsed = this.profile.field_map.parse_html(html, { pageUrl: page.url(), keyword: input.keywords[0] ?? "" });
              for (const item of parsed.items) {
                const key = item.source_job_id ?? item.url;
                if (seen.has(key) || !this.matches(item, input)) continue;
                seen.add(key);
                items.push(item);
                if (items.length >= input.max_results) break;
              }
              hasMore = parsed.has_more && parsed.items.length > 0;
              if (parsed.items.length > 0) {
                if (items.length >= input.max_results || !hasMore) break;
                continue;
              }
            } catch {
              // Fall through to the partial warning below.
            }
          }
          return { status: "partial", items, warnings: ["没有等到列表响应，可能被验证页拦截"], cursor: this.encodeCursor(input, pageNo) };
        }

        const risk = await this.risk(response, page);
        if (risk) {
          return {
            status: "waiting_user_action",
            items,
            action_required: [{
              source: this.profile.source_id,
              kind: risk,
              message: risk === "login_required"
                ? `${this.profile.label}登录已失效，请重新登录后再继续。`
                : `${this.profile.label}触发了验证/风控，已停止该来源。`,
              login_url: this.profile.login_url,
              ...(risk === "risk_locked"
                ? { cooldown_minutes: this.profile.pacing.risk_cooldown_minutes }
                : {}),
            }],
            cursor: this.encodeCursor(input, pageNo),
          };
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          return { status: "partial", items, warnings: ["列表响应不是 JSON"], cursor: this.encodeCursor(input, pageNo) };
        }
        const parsed = this.profile.field_map.parse_list(payload, { pageUrl: response.url(), keyword: input.keywords[0] ?? "" });
        for (const item of parsed.items) {
          const key = item.source_job_id ?? item.url;
          if (seen.has(key)) continue;
          if (!this.matches(item, input)) continue;
          seen.add(key);
          items.push(item);
          if (items.length >= input.max_results) break;
        }
        hasMore = parsed.has_more && parsed.items.length > 0;
        if (items.length >= input.max_results || !hasMore) break;
      }

      return { status: "completed", items: items.slice(0, input.max_results), cursor: hasMore ? this.encodeCursor(input, pageNo + 1) : null };
    }, { cookieNames: this.profile.login_check.cookie_names, signal: ctx.signal });
  }

  private async loginState(page: BoardPage): Promise<AdapterFetchResult | null> {
    const cookies = await page.cookies();
    const names = new Set(cookies.map((cookie) => cookie.name));
    const loggedIn = this.profile.login_check.cookie_match === "all"
      ? this.profile.login_check.cookie_names.every((name) => names.has(name))
      : this.profile.login_check.cookie_names.some((name) => names.has(name));
    if (loggedIn) return null;
    return {
      status: "waiting_user_action",
      items: [],
      action_required: [{
        source: this.profile.source_id,
        kind: "login_required",
        message: `${this.profile.label}还没有登录：请打开登录入口完成扫码/登录后再继续。`,
        login_url: this.profile.login_url,
      }],
    };
  }

  private async risk(response: { url(): string; status(): number; text(): Promise<string> }, page: BoardPage): Promise<"login_required" | "verification_required" | "risk_locked" | null> {
    if (this.profile.risk_codes.http_statuses.includes(response.status())) return "risk_locked";
    if (this.profile.risk_codes.url_patterns.some((pattern) => pattern.test(response.url()))) return "verification_required";
    const body = await response.text();
    try {
      const detected = this.profile.risk_codes.detect_in_payload?.(JSON.parse(body));
      if (detected?.hit) return detected.kind ?? "risk_locked";
    } catch {
      // Non-JSON body: fall through to string checks.
    }
    for (const code of this.profile.risk_codes.api_codes) {
      if (body.includes(`"code":${code}`) || body.includes(`"code":"${code}"`) || body.includes(`"code": "${code}"`)) {
        return "risk_locked";
      }
    }
    if (this.profile.risk_codes.dom_selectors.length) {
      const html = await page.content().catch(() => "");
      const domHit = (await Promise.all(this.profile.risk_codes.dom_selectors.map(async (selector) => {
        try {
          return page.hasSelector ? await page.hasSelector(selector) : this.htmlHasSelector(html, selector);
        } catch {
          return false;
        }
      }))).some(Boolean);
      if (domHit) return "verification_required";
    }
    return null;
  }

  private htmlHasSelector(html: string, selector: string): boolean {
    const needle = selector.replace(/^[.#]/u, "").trim();
    return Boolean(needle) && html.includes(needle);
  }

  private async classifyPage(page: BoardPage): Promise<AdapterFetchResult | null> {
    const cookies = await page.cookies();
    const names = new Set(cookies.map((cookie) => cookie.name));
    const loggedIn = this.profile.login_check.cookie_match === "all"
      ? this.profile.login_check.cookie_names.every((name) => names.has(name))
      : this.profile.login_check.cookie_names.some((name) => names.has(name));
    const url = page.url();
    const html = await page.content().catch(() => "");
    // A verify/risk page is not a dead login: classify it first so the caller can
    // ask the user to finish the challenge and persists the source cooldown.
    const domHit = (await Promise.all(this.profile.risk_codes.dom_selectors.map(async (selector) => {
      try {
        return page.hasSelector ? await page.hasSelector(selector) : this.htmlHasSelector(html, selector);
      } catch {
        return false;
      }
    }))).some(Boolean);
    const risky = this.profile.risk_codes.url_patterns.some((pattern) => pattern.test(url))
      || domHit
      || this.profile.risk_codes.text_patterns?.some((pattern) => pattern.test(html));
    if (risky) {
      return {
        status: "waiting_user_action",
        items: [],
        action_required: [{
          source: this.profile.source_id,
          kind: "verification_required",
          message: `${this.profile.label}触发了验证/风控，已停止该来源。`,
          login_url: this.profile.login_url,
        }],
      };
    }
    const loggedOut = !loggedIn
      || this.profile.login_check.logged_out_url_patterns.some((pattern) => pattern.test(url))
      || this.profile.login_check.logged_out_selectors.some((selector) => this.htmlHasSelector(html, selector));
    if (loggedOut) {
      return {
        status: "waiting_user_action",
        items: [],
        action_required: [{
          source: this.profile.source_id,
          kind: "login_required",
          message: `${this.profile.label}登录已失效，请重新登录后再继续。`,
          login_url: this.profile.login_url,
        }],
      };
    }
    return null;
  }

  private cursorQuery(input: AdapterFetchInput): { q: string; l: string } {
    return { q: input.keywords.join("\u0000"), l: input.location };
  }

  private encodeCursor(input: AdapterFetchInput, page: number): string {
    return JSON.stringify({ ...this.cursorQuery(input), p: page });
  }

  private decodeCursor(input: AdapterFetchInput): number {
    if (!input.cursor) return 1;
    try {
      const parsed = JSON.parse(input.cursor) as { q?: string; l?: string; p?: number };
      const current = this.cursorQuery(input);
      if (parsed.q === current.q && parsed.l === current.l && Number.isInteger(parsed.p)) {
        return Math.max(1, Math.min(this.profile.max_pages, parsed.p!));
      }
    } catch {
      // Legacy plain-number cursor.
      const page = Number(input.cursor);
      if (Number.isInteger(page)) return Math.max(1, Math.min(this.profile.max_pages, page));
    }
    return 1;
  }

  private delay(): number {
    const min = Math.max(1_000, this.profile.pacing.min_delay_ms);
    const max = Math.max(min, this.profile.pacing.max_delay_ms);
    return Math.round(min + this.random() * (max - min));
  }

  private matches(job: RawJob, input: AdapterFetchInput): boolean {
    const keywords = input.keywords.map((keyword) => keyword.toLowerCase().replace(/\s+/g, "")).filter(Boolean);
    if (keywords.length) {
      const haystack = `${job.title}\n${job.jd ?? ""}\n${job.company}`.toLowerCase().replace(/\s+/g, "");
      if (!keywords.some((keyword) => haystack.includes(keyword))) return false;
    }
    if (input.location && job.location) {
      const target = input.location.toLowerCase().replace(/\s+/g, "").replace(/(?:市|省)$/u, "");
      const parts = job.location.toLowerCase().split(/[、,，/|;；]+/u).map((part) => part.replace(/\s+/g, "").replace(/(?:市|省)$/u, ""));
      if (!parts.some((part) => part === target || (part.length > 2 && (part.includes(target) || target.includes(part))))) return false;
    }
    return true;
  }
}
