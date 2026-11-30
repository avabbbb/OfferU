import { OFFERU_WEB_ORIGINS, isOfferUOrigin } from "../background/llm-relay.js";

export interface DockGuardDoc {
  title?: string;
  querySelector?: (selector: string) => unknown;
}

/**
 * OfferU 的悬浮「存为岗位 / 网申智填」停靠条只应出现在招聘站点等外部页面，
 * 不应遮挡 OfferU 自身网页（线上 offeru.avabbbb.com 或本机 dev 的 OfferU 页面）。
 * 对本机非 OfferU 测试表单页（如 127.0.0.1 上的 ATS 夹具）依然保留悬浮条。
 */
export function shouldMountFloatingDock(
  loc: { origin: string },
  doc: DockGuardDoc,
): boolean {
  if (OFFERU_WEB_ORIGINS.includes(loc.origin)) return false;
  if (isOfferUOrigin(loc.origin)) {
    const hasMarker = Boolean(doc.querySelector?.('meta[name="offeru-app"]'));
    const hasOfferUTitle = typeof doc.title === "string" && /\bOfferU\b/i.test(doc.title);
    if (hasMarker || hasOfferUTitle) return false;
  }
  return true;
}
