// Companion-only verified BOSS read-only in-site activity pull.
// Enforces: platform consent -> per-source enable -> persisted risk lock -> single read-only
// sidecar page with CDP-blocked mutation URLs -> immediate waiting_user_action on login
// expiry / verification / CAPTCHA (0 clicks, 0 evaluate, 0 CAPTCHA bypass).

import { parse, type HTMLElement as HtmlElement } from "node-html-parser";
import {
  BOARD_SYNC_ACTOR,
  BOARD_SYNC_MAX_ITEMS,
  CoreError,
  isRiskLocked,
  nowIso,
  reconcileBoardActivities,
  requireConsent,
  todayIso,
  type AcquisitionStateStore,
  type BoardActivityItem,
  type BoardActivityStatus,
  type BoardPlatform,
  type ConsentStore,
  type CoreStore,
} from "@offeru/core";

import type { BoardActivitySyncResult, BoardActivitySyncService } from "../../app-context";
import { envSourceEnabled } from "./acquisition";
import { BOSS_SITE_PROFILE } from "./acquisition/board/profiles/boss";
import type { BoardBrowserSidecar, BoardCookie, BoardPage } from "./acquisition/board/sidecar";

/** Mutation URL patterns blocked at the CDP transport before any BOSS page script runs. */
export const BOSS_MUTATION_URL_PATTERNS: readonly string[] = [
  "*addFriend*",
  "*send*",
  "*apply*",
  "*deliver*",
  "*submit*",
];

export const BOSS_ACTIVITY_URL = "https://www.zhipin.com/web/geek/chat";
/** Hard single-page cap: one sync opens at most one sidecar page and navigates once. */
export const BOSS_ACTIVITY_MAX_PAGES = 1;

const BOSS_CHECK = BOSS_SITE_PROFILE.login_check;

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function parseStatusText(raw: string): BoardActivityStatus | null {
  const text = raw.trim();
  if (!text) return null;
  if (["greeted", "delivered", "viewed", "replied", "interview", "rejected"].includes(text)) {
    return text as BoardActivityStatus;
  }
  if (/未通过|不合适|已拒绝|拒绝|淘汰|暂不匹配|不匹配/.test(text)) return "rejected";
  if (/面试|约面|面试邀请|发面试/.test(text)) return "interview";
  if (/已回复|回复|新消息|HR.*回|已回/.test(text)) return "replied";
  if (/已读|已查看|查看了|已阅/.test(text)) return "viewed";
  if (/已投递|已送达|送达|投递成功|已交付|已投/.test(text)) return "delivered";
  if (/打招呼|已招呼|已沟通|沟通过|已聊|已发起/.test(text)) return "greeted";
  return null;
}

function isValidIsoDateTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value.trim());
  if (!match) return false;
  const [, year, month, day, hh = "0", mm = "0", ss = "0"] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.getUTCMonth() === Number(month) - 1
    && date.getUTCDate() === Number(day)
    && Number(hh) < 24
    && Number(mm) < 60
    && Number(ss) < 60;
}

function queryFirstText(card: HtmlElement, selectors: readonly string[], maxLength: number): string {
  for (const selector of selectors) {
    const found = card.querySelector(selector);
    const text = cleanText(found?.textContent, maxLength);
    if (text) return text;
  }
  return "";
}

const BOSS_CARD_SELECTORS = [
  ".chat-item",
  ".boss-chat-global-list-item",
  ".user-card",
  ".geek-item",
  ".chat-list-item",
  "[data-board-card]",
] as const;

/**
 * Extract structured BOSS in-site activity records from already-rendered HTML.
 * Purely text/attribute parsing: zero network calls, zero clicks, zero script evaluation.
 */
export function extractBossActivityFromHtml(html: string): BoardActivityItem[] {
  if (!html) return [];
  const root = parse(html);
  const seen = new Set<HtmlElement>();
  const cards: HtmlElement[] = [];
  for (const selector of BOSS_CARD_SELECTORS) {
    for (const card of root.querySelectorAll(selector)) {
      if (seen.has(card)) continue;
      seen.add(card);
      cards.push(card);
    }
  }
  const items: BoardActivityItem[] = [];
  for (const card of cards) {
    const title = cleanText(card.getAttribute("data-title"), 120)
      || queryFirstText(card, [".job-name", ".position-name", ".job-title", ".position-title"], 120);
    const company = cleanText(card.getAttribute("data-company"), 120)
      || queryFirstText(card, [".company-name", ".brand-name", ".company"], 120);
    const statusRaw = cleanText(card.getAttribute("data-status"), 40)
      || queryFirstText(card, [".status-text", ".chat-status", ".state", ".stage"], 40);
    const status = parseStatusText(statusRaw);
    if (!title || !company || !status) continue;
    const hrName = cleanText(card.getAttribute("data-hr-name"), 80)
      || queryFirstText(card, [".hr-name", ".boss-name", ".recruiter-name"], 80);
    const lastMessage = cleanText(card.getAttribute("data-last-message"), 500)
      || queryFirstText(card, [".last-message", ".last-msg", ".message-preview"], 500);
    const rawInterviewAt = cleanText(card.getAttribute("data-interview-at"), 40)
      || queryFirstText(card, [".interview-time", ".interview-at"], 40);
    const interviewAt = rawInterviewAt && isValidIsoDateTime(rawInterviewAt)
      ? rawInterviewAt.replace(" ", "T")
      : undefined;
    const rawUrl = cleanText(card.getAttribute("data-url"), 2000)
      || cleanText(card.querySelector("a[href]")?.getAttribute("href"), 2000);
    const url = /^https?:\/\/\S+$/i.test(rawUrl) ? rawUrl : undefined;
    items.push({
      platform: "boss" as BoardPlatform,
      board_status: status,
      company,
      title,
      ...(url ? { url } : {}),
      ...(hrName ? { hr_name: hrName } : {}),
      ...(lastMessage ? { last_message: lastMessage } : {}),
      ...(interviewAt ? { interview_at: interviewAt } : {}),
    });
    if (items.length >= BOARD_SYNC_MAX_ITEMS) break;
  }
  return items.slice(0, BOARD_SYNC_MAX_ITEMS);
}

function hasBossLogin(cookies: readonly BoardCookie[]): boolean {
  const names = new Set(cookies.filter((cookie) => typeof cookie.value === "string" && cookie.value.length > 0).map((cookie) => cookie.name));
  return BOSS_CHECK.cookie_match === "all"
    ? BOSS_CHECK.cookie_names.every((name) => names.has(name))
    : BOSS_CHECK.cookie_names.some((name) => names.has(name));
}

function classifyBossPage(url: string, html: string): "login_required" | "verification_required" | null {
  if (/verify|security-check|captcha|challenge/i.test(url)) return "verification_required";
  if (/\/web\/user|login|passport|signin/i.test(url)) return "login_required";
  if (/geetest_panel|verify-slider|nc_wrapper|captcha|滑动验证|安全验证|人机验证|请完成验证|验证码/i.test(html)) {
    return "verification_required";
  }
  if (/login-dialog|boss-login|请先登录|登录后查看|扫码登录|立即登录/i.test(html)) return "login_required";
  return null;
}

function waiting(
  kind: "login_required" | "verification_required" | "risk_locked",
  message: string,
  extra: { locked_until?: string } = {},
): BoardActivitySyncResult {
  return {
    ok: false,
    source: "boss",
    status: "waiting_user_action",
    items: [],
    action_required: {
      source: "boss",
      kind,
      message,
      ...(kind === "login_required" ? { login_url: BOSS_SITE_PROFILE.login_url } : {}),
      ...(extra.locked_until ? { locked_until: extra.locked_until } : {}),
    },
    message,
  };
}

export interface BossActivitySyncOptions {
  store: CoreStore;
  sidecar: Pick<BoardBrowserSidecar, "withPage">;
  consent?: ConsentStore | null;
  state?: Pick<AcquisitionStateStore, "get"> | null;
  /** Test seam; defaults to envSourceEnabled("boss") (default-off). */
  sourceEnabled?: () => boolean;
  /** Test seam clock for risk lock checks; ISO string. */
  now?: () => string;
  targetUrl?: string;
}

export function createBossActivitySync(options: BossActivitySyncOptions): BoardActivitySyncService {
  return {
    async sync(): Promise<BoardActivitySyncResult> {
      // Consent first: no platform-consent record => 403 before touching cookies or browser.
      requireConsent(await options.consent?.load() ?? null);
      const enabled = options.sourceEnabled ? options.sourceEnabled() : envSourceEnabled("boss");
      if (!enabled) {
        throw new CoreError("BOSS 直聘还没开启：先在 设置 → 登录态采集 里按站开启", "forbidden");
      }
      const now = options.now ? options.now() : new Date().toISOString();
      const state = options.state ? await options.state.get("boss") : null;
      if (isRiskLocked(state, now)) {
        return waiting("risk_locked", "BOSS 直聘还在风控冷却中，稍后再试。", {
          ...(state?.risk_locked_until ? { locked_until: state.risk_locked_until } : {}),
        });
      }
      const targetUrl = options.targetUrl ?? BOSS_ACTIVITY_URL;
      return options.sidecar.withPage("boss", async (page: BoardPage) => {
        const cookies = await page.cookies();
        if (!hasBossLogin(cookies)) {
          return waiting("login_required", "BOSS 直聘登录已失效，请重新登录后再同步。");
        }
        let navigationFailed = false;
        try {
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
        } catch {
          navigationFailed = true;
        }
        const currentUrl = page.url();
        const html = await page.content().catch(() => "");
        const assessment = classifyBossPage(currentUrl, html);
        if (assessment === "verification_required") {
          return waiting("verification_required", "BOSS 直聘触发了验证/风控，已停止同步；请先在浏览器里手动完成验证。");
        }
        if (assessment === "login_required") {
          return waiting("login_required", "BOSS 直聘登录已失效，请重新登录后再同步。");
        }
        if (navigationFailed && !html) {
          return waiting("login_required", "打开 BOSS 直聘页面失败，请重新登录后再同步。");
        }
        const items = extractBossActivityFromHtml(html).slice(0, BOARD_SYNC_MAX_ITEMS);
        if (!items.length) {
          return {
            ok: true,
            source: "boss",
            status: "completed",
            items: [],
            message: "没有读到新的站内进度",
          };
        }
        const synced = await reconcileBoardActivities(options.store, items, {
          actor: BOARD_SYNC_ACTOR,
          now: nowIso(),
          today: todayIso(),
        });
        return {
          ok: true,
          source: "boss",
          status: "completed",
          items,
          synced,
          message: `已同步 ${items.length} 条 BOSS 站内进度`,
        };
      }, {
        headless: true,
        cookieNames: BOSS_CHECK.cookie_names,
        blockedUrlPatterns: BOSS_MUTATION_URL_PATTERNS,
      });
    },
  };
}
