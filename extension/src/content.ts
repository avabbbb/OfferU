// =============================================
// OfferU Extension — Content Script
// =============================================
// 悬浮入口：存为岗位抽屉入口 + smartfill 网申智填
// =============================================

/// <reference types="chrome" />

import { scanFields, scanFieldsSync } from "./content/smartfill-v2/scan/scanner.js";
import {
  applyCriticalSmartFillPlan,
  applyFullSmartFillPlan,
  prepareCriticalSmartFillPlan,
  prepareFullSmartFillPlan,
  restoreFieldSnapshots,
} from "./content/smartfill-v2/pipeline.js";
import { captureFieldSnapshots } from "./content/smartfill-v2/write/recovery.js";
import { uploadResumeFile } from "./content/smartfill-v2/write/file-upload-writer.js";
import { pickResumeUploadField } from "./content/smartfill-v2/write/file-upload-picker.js";
import { detectSubmissionReceipt, observeSubmissionReceipts, type SubmissionCandidate } from "./content/smartfill-v2/submit/receipt-detector.js";
import { detectBoardPlatform, readBoardActivities } from "./content/board-activity-reader.js";
import { PendingFieldHighlighter } from "./content/smartfill-v2/ui/highlighter.js";
import { FieldOverlay } from "./content/smartfill-v2/ui/field-overlay.js";
import { writeBatch } from "./content/smartfill-v2/write/writer.js";
import { setDebugEnabled, logDebug as logSmartFillDebug } from "./content/smartfill-v2/shared/logger.js";
import type { CriticalPlanItem, CriticalSmartFillPlan, FieldSnapshotRecord, FullSmartFillPlan, ScannedField } from "./content/smartfill-v2/core/types.js";
import { safeExtensionError } from "./lib/safe-error.js";
import { escapeHtml } from "./lib/html.js";
import {
  DEFAULT_SHORTCUT_SETTINGS,
  normalizeShortcutString,
  shortcutFromKeyboardEvent as eventToShortcut,
  type ShortcutSettings,
} from "./lib/shortcut.js";
import {
  DEFAULT_UI_THEME,
  SHORTCUT_SETTINGS_KEY,
  UI_SETTINGS_KEY as POPUP_UI_SETTINGS_KEY,
  type UiTheme,
} from "./lib/storage-keys.js";
import {
  showToast as showSaveToast,
  snapshotPage,
  type PageSnapshot,
  type SavePageResult,
} from "./background/save-page-job.js";
import { installLlmBridge } from "./content/llm-bridge.js";
import { installMailBridge, serveLocalWebBridgeRuntimeMessage, type LocalWebBridgeWindow } from "./content/mail-bridge.js";
import { shouldMountFloatingDock } from "./content/dock-guard.js";
import { isOfferUOrigin } from "./background/llm-relay.js";

const OFFERU_TOAST_ID = "offeru-ext-toast";
const FLOATING_DOCK_ID = "offeru-ext-floating-dock";
const FLOATING_DOCK_STORAGE_KEY = "offeru-ext-floating-dock-state-v1";
const PAGE_DRAWER_HOST_ID = "offeru-ext-page-drawer";
const DRAWER_CLOSE_REASON_BUTTON = "close-button";

type DockSide = "left" | "right" | "top" | "bottom";
type DrawerTab = "cart" | "resumes" | "settings";

interface DrawerController {
  open: (tab: DrawerTab) => void;
  close: () => void;
  toggle: (tab?: DrawerTab) => void;
  isOpen: () => boolean;
}

interface FloatingDockState {
  side: DockSide;
  top: number;
  expanded: boolean;
  edgeDocked: boolean;
  left?: number;
}

interface PopupUiSettings {
  theme?: UiTheme;
}

const DOCK_COMPACT_WIDTH = 200;
const DOCK_COMPACT_HEIGHT = 44;
const DOCK_EXPANDED_WIDTH = 260;
const DOCK_EXPANDED_HEIGHT = 50;
const DOCK_PANEL_WIDTH = 260;
const DOCK_PANEL_HEIGHT = 208;
const EDGE_DOCK_LENGTH_REDUCTION = 30;
const EDGE_DOCK_SIDE_WIDTH = Math.max(60, Math.round(DOCK_COMPACT_WIDTH / 2) - EDGE_DOCK_LENGTH_REDUCTION);
const EDGE_DOCK_SIDE_HEIGHT = DOCK_COMPACT_HEIGHT;
const EDGE_DOCK_TOP_BOTTOM_WIDTH = Math.max(60, Math.round(DOCK_COMPACT_WIDTH / 2) - EDGE_DOCK_LENGTH_REDUCTION);
const EDGE_DOCK_TOP_BOTTOM_HEIGHT = DOCK_COMPACT_HEIGHT;
// 浮动坞 44–50px 高：按网页版规则（高于约 40px 不做胶囊）用 12px 浮层圆角
const DOCK_RADIUS = 12;
const EDGE_DOCK_TOP_BOTTOM_RADIUS = DOCK_RADIUS;
const DOCK_EDGE_SNAP_DISTANCE = 56;
const DOCK_RIGHT_GAP = 16;

let drawerController: DrawerController | null = null;

function showToast(message: string, isError = false): void {
  const existing = document.getElementById(OFFERU_TOAST_ID);
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.id = OFFERU_TOAST_ID;
  toast.textContent = message;
  toast.style.position = "fixed";
  toast.style.top = "16px";
  toast.style.right = "16px";
  toast.style.zIndex = "2147483647";
  toast.style.padding = "10px 14px";
  toast.style.borderRadius = "8px";
  toast.style.background = isError ? "#b91c1c" : "#0f172a";
  toast.style.color = "#f8fafc";
  toast.style.fontSize = "13px";
  toast.style.boxShadow = "0 8px 20px rgba(0,0,0,0.25)";
  toast.style.maxWidth = "340px";
  document.body.appendChild(toast);

  window.setTimeout(() => toast.remove(), 2000);
}

function buildDrawerUrl(tab: DrawerTab): string {
  const query = new URLSearchParams({ tab, embed: "drawer" });
  return chrome.runtime.getURL(`popup.html?${query.toString()}`);
}

function ensurePageDrawer(): DrawerController {
  if (drawerController) return drawerController;

  const stale = document.getElementById(PAGE_DRAWER_HOST_ID);
  if (stale) {
    stale.remove();
  }

  const host = document.createElement("div");
  host.id = PAGE_DRAWER_HOST_ID;
  host.style.setProperty("position", "fixed", "important");
  host.style.setProperty("inset", "0", "important");
  host.style.setProperty("z-index", "2147483647", "important");
  host.style.setProperty("pointer-events", "none", "important");
  host.style.setProperty("display", "block", "important");
  host.style.setProperty("visibility", "visible", "important");
  host.style.setProperty("opacity", "1", "important");
  host.style.setProperty("isolation", "isolate", "important");

  const root = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = `
    .drawer-shell {
      position: fixed;
      inset: 0;
      pointer-events: none;
    }
    .drawer-panel {
      position: absolute;
      width: min(392px, calc(100vw - 12px));
      height: min(566px, calc(100vh - 12px));
      background: #f7f8fc;
      box-shadow: 0 18px 38px rgba(2, 6, 23, 0.28);
      --drawer-x: 0px;
      --drawer-y: 0px;
      --drawer-scale: 0.97;
      transform: translate3d(var(--drawer-x), var(--drawer-y), 0) scale(var(--drawer-scale));
      transform-origin: top left;
      transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
      border-radius: 12px;
      display: none;
      grid-template-rows: minmax(0, 1fr);
      overflow: hidden;
      opacity: 0;
      pointer-events: none;
    }
    .drawer-shell.is-visible .drawer-panel {
      display: grid;
      pointer-events: auto;
    }
    .drawer-frame {
      width: 100%;
      height: 100%;
      border: 0;
      background: #f4f6fb;
      pointer-events: auto;
    }
    .drawer-shell.is-open .drawer-panel {
      opacity: 1;
      --drawer-scale: 1;
    }
    .drawer-shell.is-dragging .drawer-panel {
      transition: opacity 0.18s ease;
    }
  `;

  const shell = document.createElement("div");
  shell.className = "drawer-shell";
  shell.innerHTML = `
    <aside class="drawer-panel" role="dialog" aria-label="OfferU 功能弹窗" aria-modal="false">
      <iframe class="drawer-frame" title="OfferU Drawer" loading="eager" allow="clipboard-write"></iframe>
    </aside>
  `;

  const iframe = shell.querySelector("iframe") as HTMLIFrameElement;
  const panel = shell.querySelector(".drawer-panel") as HTMLElement;
  const PANEL_MARGIN = 10;
  let isOpen = false;
  let panelX = 0;
  let panelY = 0;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginX = 0;
  let dragOriginY = 0;
  let pendingDragX = 0;
  let pendingDragY = 0;
  let dragRAF = 0;
  let dragging = false;
  let closeTimer = 0;

  function getPanelSize(): { width: number; height: number } {
    return {
      width: Math.max(280, Math.min(392, window.innerWidth - 12)),
      height: Math.max(360, Math.min(566, window.innerHeight - 12)),
    };
  }

  function clampPanelPosition(left: number, top: number): { left: number; top: number } {
    const size = getPanelSize();
    const maxLeft = Math.max(PANEL_MARGIN, window.innerWidth - size.width - PANEL_MARGIN);
    const maxTop = Math.max(PANEL_MARGIN, window.innerHeight - size.height - PANEL_MARGIN);
    return {
      left: Math.max(PANEL_MARGIN, Math.min(left, maxLeft)),
      top: Math.max(PANEL_MARGIN, Math.min(top, maxTop)),
    };
  }

  function applyPanelPosition(left = panelX, top = panelY): void {
    const next = clampPanelPosition(left, top);
    panelX = next.left;
    panelY = next.top;
    panel.style.setProperty("--drawer-x", `${panelX}px`);
    panel.style.setProperty("--drawer-y", `${panelY}px`);
  }

  function placePanelAtDefaultRight(): void {
    const size = getPanelSize();
    const defaultLeft = window.innerWidth - size.width - PANEL_MARGIN;
    const defaultTop = Math.round((window.innerHeight - size.height) / 2);
    applyPanelPosition(defaultLeft, defaultTop);
  }

  function ensurePanelVisible(): void {
    const rect = panel.getBoundingClientRect();
    const tooSmall = rect.width < 120 || rect.height < 120;
    const fullyOutside =
      rect.right < PANEL_MARGIN ||
      rect.left > window.innerWidth - PANEL_MARGIN ||
      rect.bottom < PANEL_MARGIN ||
      rect.top > window.innerHeight - PANEL_MARGIN;

    if (tooSmall || fullyOutside) {
      placePanelAtDefaultRight();
    }
  }

  function stopDragState(): void {
    if (dragRAF) {
      window.cancelAnimationFrame(dragRAF);
      dragRAF = 0;
    }
    dragging = false;
    shell.classList.remove("is-dragging");
  }

  function applyDragFrame(): void {
    dragRAF = 0;
    applyPanelPosition(pendingDragX, pendingDragY);
  }

  function startDrag(clientX: number, clientY: number): void {
    if (!isOpen) return;
    dragging = true;
    dragStartX = clientX;
    dragStartY = clientY;
    dragOriginX = panelX;
    dragOriginY = panelY;
    pendingDragX = panelX;
    pendingDragY = panelY;
    shell.classList.add("is-dragging");
  }

  function moveDrag(clientX: number, clientY: number): void {
    if (!dragging) return;
    pendingDragX = dragOriginX + (clientX - dragStartX);
    pendingDragY = dragOriginY + (clientY - dragStartY);

    if (!dragRAF) {
      dragRAF = window.requestAnimationFrame(applyDragFrame);
    }
  }

  function endDrag(clientX?: number, clientY?: number): void {
    if (!dragging) return;

    if (typeof clientX === "number" && typeof clientY === "number") {
      pendingDragX = dragOriginX + (clientX - dragStartX);
      pendingDragY = dragOriginY + (clientY - dragStartY);
      if (dragRAF) {
        window.cancelAnimationFrame(dragRAF);
        dragRAF = 0;
      }
      applyPanelPosition(pendingDragX, pendingDragY);
    }

    stopDragState();
  }

  const close = (): void => {
    if (!isOpen && !shell.classList.contains("is-visible")) return;

    isOpen = false;
    endDrag();
    shell.classList.remove("is-open");

    if (closeTimer) {
      window.clearTimeout(closeTimer);
      closeTimer = 0;
    }

    closeTimer = window.setTimeout(() => {
      if (isOpen) return;
      shell.classList.remove("is-visible");
    }, 190);
  };

  const open = (tab: DrawerTab): void => {
    const nextUrl = buildDrawerUrl(tab);
    if (iframe.getAttribute("src") !== nextUrl) {
      iframe.setAttribute("src", nextUrl);
    }

    if (closeTimer) {
      window.clearTimeout(closeTimer);
      closeTimer = 0;
    }

    shell.classList.add("is-visible");

    if (!isOpen) {
      placePanelAtDefaultRight();
    } else {
      applyPanelPosition(panelX, panelY);
    }

    isOpen = true;
    window.requestAnimationFrame(() => {
      if (!isOpen) return;
      shell.classList.add("is-open");
      ensurePanelVisible();
    });
  };

  const toggle = (tab: DrawerTab = "cart"): void => {
    if (isOpen) {
      close();
      return;
    }
    open(tab);
  };

  const isDrawerOpen = (): boolean => isOpen;

  const drawerOrigin = (() => {
    try {
      return new URL(chrome.runtime.getURL("")).origin;
    } catch {
      return "";
    }
  })();

  window.addEventListener("message", (event) => {
    if (!isOpen) return;
    if (event.source !== iframe.contentWindow) return;
    if (drawerOrigin && event.origin !== drawerOrigin) return;
    const data = event.data as {
      type?: string;
      clientX?: number;
      clientY?: number;
      screenX?: number;
      screenY?: number;
      reason?: string;
      requestId?: string;
    } | null;
    const dragX = typeof data?.screenX === "number" ? data.screenX : data?.clientX;
    const dragY = typeof data?.screenY === "number" ? data.screenY : data?.clientY;

    if (data?.type === "offeru:drawer-focus-request") {
      try {
        window.focus();
      } catch {
        // ignore focus failures and continue with best-effort iframe focus
      }

      try {
        iframe.focus();
      } catch {
        // ignore iframe focus failures
      }

      iframe.contentWindow?.postMessage(
        {
          type: "offeru:drawer-focus-ack",
          requestId: data.requestId,
        },
        drawerOrigin || "*",
      );
      return;
    }

    // 抽屉里点「存为岗位」：页内点击不给 activeTab，由这里直接读页面快照交给后台保存，并在页面上提示结果。
    if (data?.type === "offeru:save-page-request") {
      const requestId = data.requestId;
      const reply = (result: SavePageResult): void => {
        showSaveToast(result.message);
        iframe.contentWindow?.postMessage({ type: "offeru:save-page-result", requestId, ...result }, drawerOrigin || "*");
      };
      let page: PageSnapshot;
      try {
        page = snapshotPage();
      } catch (error) {
        reply({ ok: false, message: "这个页面读不了：" + (error instanceof Error ? error.message : String(error)) });
        return;
      }
      chrome.runtime.sendMessage({ type: "SAVE_PAGE_AS_JOB", page }, (resp?: SavePageResult) => {
        if (chrome.runtime.lastError || !resp) {
          reply({ ok: false, message: "存为岗位失败：" + (chrome.runtime.lastError?.message || "后台无响应") });
          return;
        }
        reply(resp);
      });
      return;
    }

    if (data?.type === "offeru:drawer-close") {
      if (data.reason === DRAWER_CLOSE_REASON_BUTTON) {
        close();
      }
      return;
    }

    if (data?.type === "offeru:drawer-drag-start") {
      if (typeof dragX === "number" && typeof dragY === "number") {
        startDrag(dragX, dragY);
      }
      return;
    }

    if (data?.type === "offeru:drawer-drag-move") {
      if (typeof dragX === "number" && typeof dragY === "number") {
        moveDrag(dragX, dragY);
      }
      return;
    }

    if (data?.type === "offeru:drawer-drag-end") {
      endDrag(dragX, dragY);
    }
  });

  window.addEventListener("resize", () => {
    if (!isOpen) return;
    applyPanelPosition(panelX, panelY);
  });

  document.addEventListener(
    "keydown",
    (event) => {
      if (!isOpen) return;
      if (event.key === "Escape") {
        close();
      }
    },
    true,
  );

  root.appendChild(style);
  root.appendChild(shell);
  (document.body || document.documentElement).appendChild(host);

  drawerController = { open, close, toggle, isOpen: isDrawerOpen };
  return drawerController;
}

function openDrawer(tab: DrawerTab): void {
  try {
    ensurePageDrawer().open(tab);
  } catch {
    chrome.runtime.sendMessage({ type: "OPEN_DRAWER", tab }, (resp: { ok?: boolean }) => {
      if (chrome.runtime.lastError || !resp?.ok) {
        showToast("打开抽屉失败，请重试", true);
      }
    });
  }
}

function toggleDrawer(tab: DrawerTab = "cart"): void {
  try {
    ensurePageDrawer().toggle(tab);
  } catch {
    openDrawer(tab);
  }
}

function openSettingsPage(): void {
  openDrawer("settings");
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

interface ApplySessionView {
  sessionId: string;
  job_id: number;
  company: string;
  title: string;
  url: string;
  resume_id: number | null;
  resume_title: string | null;
  resume_pdf_url: string | null;
  stepCount: number;
  createdAt: number;
  expiresAt: number;
}

interface PendingReceiptEntry {
  receipt: Record<string, unknown>;
  queuedAt: number;
}

const PENDING_RECEIPTS_STORAGE_KEY = "offeruPendingReceiptsV1";

function sendBackgroundMessage<T>(message: unknown): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response: T | undefined) => {
        void chrome.runtime.lastError;
        resolve((response ?? null) as T | null);
      });
    } catch {
      resolve(null);
    }
  });
}

function contentStorageGet(key: string): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([key], (result) => {
        void chrome.runtime.lastError;
        resolve(result?.[key]);
      });
    } catch {
      resolve(undefined);
    }
  });
}

function contentStorageSet(key: string, value: unknown): Promise<void> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set({ [key]: value }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

async function readPendingReceipts(): Promise<PendingReceiptEntry[]> {
  const raw = await contentStorageGet(PENDING_RECEIPTS_STORAGE_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is PendingReceiptEntry => Boolean(
    item && typeof item === "object" && typeof (item as PendingReceiptEntry).receipt === "object",
  ));
}

async function writePendingReceipts(list: PendingReceiptEntry[]): Promise<void> {
  await contentStorageSet(PENDING_RECEIPTS_STORAGE_KEY, list.slice(-10));
}

function createFloatingDock(): void {
  if (document.getElementById(FLOATING_DOCK_ID)) return;

  const host = document.createElement("div");
  host.id = FLOATING_DOCK_ID;
  host.style.position = "fixed";
  host.style.zIndex = "2147483645";
  host.style.top = `${Math.round(window.innerHeight * 0.38)}px`;
  host.style.right = "0px";
  host.style.left = "auto";
  const motionCurve = "cubic-bezier(0.22, 1, 0.36, 1)";
  const hostTransition = `transform 0.22s ${motionCurve}, top 0.18s ${motionCurve}, left 0.18s ${motionCurve}, right 0.18s ${motionCurve}`;
  host.style.transition = hostTransition;
  host.style.willChange = "transform";

  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    .dock {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Microsoft YaHei", sans-serif;
      user-select: none;
      -webkit-user-select: none;
      touch-action: none;
      position: relative;
      width: fit-content;
      --motion: cubic-bezier(0.2, 0, 0, 1);
      --ink: #202226;
      --ink-2: #555861;
      --ink-3: #838792;
      --surface: #ffffff;
      --surface-soft: #f7f4ec;
      --butter: #fff2b2;
      --line: #e6e2d8;
      --shadow-dock: 0 0 0 1.5px #23252a, 0 3px 0 rgba(32, 34, 38, 0.14);
      --shadow-panel: 0 0 0 1.5px #23252a, 0 5px 0 rgba(32, 34, 38, 0.14), 0 18px 36px -8px rgba(32, 34, 38, 0.14);
    }
    .compact {
      all: initial;
      font-family: inherit;
      border: 0;
      border-radius: ${DOCK_RADIUS}px;
      background: var(--surface);
      -webkit-backdrop-filter: saturate(165%) blur(20px);
      backdrop-filter: saturate(165%) blur(20px);
      color: var(--ink);
      width: ${DOCK_COMPACT_WIDTH}px;
      height: ${DOCK_COMPACT_HEIGHT}px;
      padding: 0 12px;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85), var(--shadow-dock);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: width 0.22s var(--motion), height 0.22s var(--motion), padding 0.22s var(--motion), border-radius 0.22s var(--motion), box-shadow 0.22s var(--motion), background 0.22s var(--motion), opacity 0.18s var(--motion);
    }
    .dock.is-muted .compact {
      opacity: 0.78;
    }
    .compact:focus-visible {
      outline: 2px solid var(--ink);
      outline-offset: 2px;
    }
    .compact-inner {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .compact-main {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .brand {
      font-size: 14px;
      font-weight: 650;
      letter-spacing: -0.02em;
      color: var(--ink);
      line-height: 1;
    }
    .compact-actions {
      margin-left: auto;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .mini-btn {
      all: initial;
      width: 28px;
      height: 28px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      background: transparent;
      border: none;
      transition: background-color 0.14s var(--motion), color 0.14s var(--motion);
    }
    .mini-btn:hover {
      background: rgba(15, 23, 42, 0.055);
    }
    .mini-icon {
      font-size: 10px;
      line-height: 1;
      color: var(--ink-2);
    }
    .mini-icon-arrow {
      width: 18px;
      height: 18px;
      fill: none;
      stroke: currentColor;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
    .mini-icon-chevron {
      width: 18px;
      height: 18px;
      fill: none;
      stroke: currentColor;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
      transition: transform 0.18s var(--motion);
    }
    .mini-icon-chevron.is-open {
      transform: rotate(180deg);
    }
    .panel {
      position: absolute;
      top: calc(100% + 8px);
      width: ${DOCK_PANEL_WIDTH}px;
      min-height: 164px;
      border: 0;
      border-radius: ${DOCK_RADIUS}px;
      background: var(--surface);
      -webkit-backdrop-filter: saturate(165%) blur(24px);
      backdrop-filter: saturate(165%) blur(24px);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85), var(--shadow-panel);
      padding: 12px;
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transform: translateY(-6px) scale(0.97);
      transition: opacity 0.2s var(--motion), transform 0.2s var(--motion), visibility 0.2s linear;
    }
    .panel.show {
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
      transform: translateY(0) scale(1);
    }
    .smart-fill-card {
      margin-top: 2px;
      display: grid;
      gap: 8px;
    }
    .smart-fill-btn {
      all: initial;
      font-family: inherit;
      border-radius: 10px;
      min-height: 40px;
      box-sizing: border-box;
      padding: 8px 14px;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: -0.01em;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      border: 0;
      background: var(--ink);
      color: #ffffff;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12), 0 4px 12px -2px rgba(15, 23, 42, 0.16);
      line-height: 1.2;
      text-align: center;
      transition: background-color 0.14s var(--motion), transform 0.14s var(--motion), opacity 0.16s var(--motion);
    }
    .smart-fill-btn:hover:not([disabled]) {
      background: #000000;
    }
    .smart-fill-btn:active:not([disabled]) {
      transform: scale(0.98);
    }
    .smart-fill-btn[disabled] {
      opacity: 0.65;
      cursor: default;
    }
    .smart-fill-btn.is-busy {
      animation: offeruSmartFillBreath 1.15s ease-in-out infinite;
    }
    .smart-fill-link {
      all: initial;
      font-family: inherit;
      cursor: pointer;
      color: var(--ink);
      font-size: 12px;
      font-weight: 550;
      text-align: center;
      line-height: 1.3;
      padding: 4px 8px;
      border-radius: 8px;
      background: var(--surface-soft);
    }
    .smart-fill-link:hover {
      background: rgba(15, 23, 42, 0.08);
    }
    .smart-fill-nav {
      margin-top: 2px;
      display: grid;
      grid-template-columns: auto 1fr auto auto auto;
      gap: 6px;
      align-items: center;
      font-size: 11px;
      color: #4b5563;
    }
    .smart-fill-nav.hidden,
    .smart-fill-link.hidden {
      display: none;
    }
    .smart-fill-nav button {
      all: initial;
      font-family: inherit;
      cursor: pointer;
      border-radius: 8px;
      border: 1px solid #d1d5db;
      padding: 2px 6px;
      font-size: 11px;
      color: #374151;
      background: #fff;
      text-align: center;
      min-width: 20px;
    }
    .smart-fill-nav button.exit {
      min-width: auto;
      padding: 2px 8px;
    }
    .smart-fill-checklist {
      margin-top: 6px;
      border: 1px solid #e5e7eb;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.72);
      max-height: 132px;
      overflow: auto;
      padding: 4px;
      display: grid;
      gap: 4px;
    }
    .smart-fill-checklist.hidden {
      display: none;
    }
    .smart-fill-checklist-item {
      all: initial;
      font-family: inherit;
      cursor: pointer;
      display: block;
      border: 1px solid #fecaca;
      border-radius: 8px;
      background: #fff5f5;
      color: #991b1b;
      padding: 5px 7px;
      font-size: 11px;
      line-height: 1.25;
    }
    .smart-fill-checklist-item[data-resolved="false"] {
      border-color: #fca5a5;
      background: #fef2f2;
      color: #b91c1c;
    }
    .smart-fill-checklist-item .tag {
      font-size: 10px;
      margin-left: 4px;
      color: #dc2626;
    }
    @keyframes offeruSmartFillBreath {
      0% { opacity: 0.72; transform: scale(0.995); }
      50% { opacity: 1; transform: scale(1); }
      100% { opacity: 0.72; transform: scale(0.995); }
    }
    .meta {
      margin-top: 8px;
      font-size: 11px;
      color: #6b7280;
      text-align: left;
      line-height: 1.3;
    }
    .meta.meta-secondary {
      margin-top: 4px;
      color: #4b5563;
    }
    .meta.meta-secondary.ok {
      color: #15803d;
    }
    .meta.meta-secondary.warn {
      color: #b45309;
    }
    .dock.theme-dark .compact {
      background: rgba(28, 28, 28, 0.92);
      color: #f4f4f4;
      box-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.1), 0 8px 24px rgba(0, 0, 0, 0.42);
    }
    .dock.theme-dark .brand {
      color: #f4f4f4;
    }
    .dock.theme-dark .mini-btn {
      background: transparent;
      border: none;
    }
    .dock.theme-dark .mini-btn:hover {
      background: rgba(255, 255, 255, 0.08);
    }
    .dock.theme-dark .mini-icon {
      color: #a2a2a2;
    }
    .dock.theme-dark .panel {
      background: rgba(28, 28, 28, 0.94);
      box-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.1), 0 16px 36px rgba(0, 0, 0, 0.48);
    }
    .dock.theme-dark .action-btn {
      border-color: transparent;
      background: #2c2c2c;
      color: #e7e7e7;
    }
    .dock.theme-dark .action-btn.primary {
      background: #f5f5f5;
      border-color: transparent;
      color: #1d1d1d;
    }
    .dock.theme-dark .smart-fill-btn {
      border: 0;
      background: #f5f5f5;
      color: #1d1d1d;
    }
    .dock.theme-dark .smart-fill-btn:hover:not([disabled]) {
      background: #ffffff;
    }
    .dock.theme-dark .smart-fill-link {
      color: #e7e7e7;
      background: rgba(255, 255, 255, 0.08);
    }
    .dock.theme-dark .smart-fill-nav {
      color: #a2a2a2;
    }
    .dock.theme-dark .smart-fill-nav button {
      border-color: #535353;
      background: #404040;
      color: #e7e7e7;
    }
    .dock.theme-dark .smart-fill-checklist {
      border-color: #535353;
      background: rgba(39, 39, 39, 0.65);
    }
    .dock.theme-dark .smart-fill-checklist-item {
      border-color: #7f1d1d;
      background: #450a0a;
      color: #fecaca;
    }
    .dock.theme-dark .smart-fill-checklist-item[data-resolved="false"] {
      border-color: #b91c1c;
      background: #3f0a0a;
      color: #fca5a5;
    }
    .dock.theme-dark .meta {
      color: #a2a2a2;
    }
    .dock.theme-dark .meta.meta-secondary {
      color: #a2a2a2;
    }
    .dock.theme-dark .meta.meta-secondary.ok {
      color: #4ade80;
    }
    .dock.theme-dark .meta.meta-secondary.warn {
      color: #fbbf24;
    }
    .dock.mode-edge .compact {
      padding: 0 10px;
      background: #ffffff;
      border-color: #ffffff;
      box-shadow: 0 0 0 0.5px rgba(2, 6, 23, 0.06), 0 2px 6px rgba(2, 6, 23, 0.08), 0 10px 24px rgba(2, 6, 23, 0.16);
      opacity: 1;
    }
    .dock.mode-edge.side-left .compact,
    .dock.mode-edge.side-right .compact {
      width: ${EDGE_DOCK_SIDE_WIDTH}px;
      min-width: ${EDGE_DOCK_SIDE_WIDTH}px;
      max-width: ${EDGE_DOCK_SIDE_WIDTH}px;
      height: ${EDGE_DOCK_SIDE_HEIGHT}px;
      min-height: ${EDGE_DOCK_SIDE_HEIGHT}px;
      max-height: ${EDGE_DOCK_SIDE_HEIGHT}px;
    }
    .dock.mode-edge.side-top .compact,
    .dock.mode-edge.side-bottom .compact {
      width: ${EDGE_DOCK_TOP_BOTTOM_WIDTH}px;
      min-width: ${EDGE_DOCK_TOP_BOTTOM_WIDTH}px;
      max-width: ${EDGE_DOCK_TOP_BOTTOM_WIDTH}px;
      height: ${EDGE_DOCK_TOP_BOTTOM_HEIGHT}px;
      min-height: ${EDGE_DOCK_TOP_BOTTOM_HEIGHT}px;
      max-height: ${EDGE_DOCK_TOP_BOTTOM_HEIGHT}px;
    }
    .dock.mode-edge.side-right .compact {
      border-radius: ${DOCK_RADIUS}px 0 0 ${DOCK_RADIUS}px;
      border-right: 0;
    }
    .dock.mode-edge.side-left .compact {
      border-radius: 0 ${DOCK_RADIUS}px ${DOCK_RADIUS}px 0;
      border-left: 0;
    }
    .dock.mode-edge.side-top .compact {
      border-radius: 0 0 ${EDGE_DOCK_TOP_BOTTOM_RADIUS}px ${EDGE_DOCK_TOP_BOTTOM_RADIUS}px;
      border-top: 0;
    }
    .dock.mode-edge.side-bottom .compact {
      border-radius: ${EDGE_DOCK_TOP_BOTTOM_RADIUS}px ${EDGE_DOCK_TOP_BOTTOM_RADIUS}px 0 0;
      border-bottom: 0;
    }
    .dock.mode-edge .compact-main {
      width: 100%;
      justify-content: center;
    }
    .dock.mode-edge .badge,
    .dock.mode-edge .compact-actions {
      display: none;
    }
    .dock.mode-edge .brand {
      font-size: 13px;
      color: var(--ink);
    }
    .dock.mode-edge:hover .compact,
    .dock.mode-edge.mode-dragging .compact {
      opacity: 1;
    }
    .dock.theme-dark.mode-edge .compact {
      background: rgba(28, 28, 28, 0.94);
      box-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.1), 0 6px 18px rgba(0, 0, 0, 0.45);
    }
    .dock.theme-dark.mode-edge .brand {
      color: #f4f4f4;
    }
    .dock.mode-edge.side-left .compact-inner,
    .dock.mode-edge.side-right .compact-inner,
    .dock.mode-edge.side-top .compact-inner,
    .dock.mode-edge.side-bottom .compact-inner {
      flex-direction: row;
    }
    .dock.side-left .compact-inner {
      flex-direction: row-reverse;
    }
    .dock.side-left .compact-actions {
      margin-left: 0;
      margin-right: auto;
    }
    .dock.side-right .compact-inner {
      flex-direction: row;
    }
    .dock.side-right .compact-actions {
      margin-left: auto;
      margin-right: 0;
    }
    .dock.mode-expanded .compact {
      width: ${DOCK_EXPANDED_WIDTH}px;
      height: ${DOCK_EXPANDED_HEIGHT}px;
      border-radius: ${DOCK_RADIUS}px;
      box-shadow: 0 0 0 0.5px rgba(15, 23, 42, 0.06), 0 2px 6px rgba(15, 23, 42, 0.08), 0 16px 36px rgba(15, 23, 42, 0.24);
    }
    .dock.mode-dragging .compact {
      cursor: grabbing;
      box-shadow: 0 12px 30px rgba(15, 23, 42, 0.26);
    }
    .dock.side-left .panel {
      left: 0;
      right: auto;
      transform-origin: left top;
    }
    .dock.side-right .panel {
      right: 0;
      left: auto;
      transform-origin: right top;
    }
    .dock.side-top .panel,
    .dock.side-bottom .panel {
      left: 0;
      right: auto;
      transform-origin: left top;
    }
    .dock.side-bottom .panel {
      top: auto;
      bottom: calc(100% + 16px);
      transform-origin: left bottom;
      transform: translateY(10px) scale(0.94);
    }
    .dock .hidden {
      display: none !important;
    }
    .panel {
      max-height: calc(100vh - 120px);
      overflow-y: auto;
    }
    .apply-context-banner {
      margin-bottom: 8px;
      padding: 8px 10px;
      border-radius: 10px;
      background: var(--butter);
      border: 1px solid rgba(32, 34, 38, 0.12);
      color: var(--ink);
      font-size: 11px;
      line-height: 1.4;
      word-break: break-word;
    }
    .apply-context-banner strong {
      font-weight: 650;
    }
    .smart-fill-btn-secondary {
      background: var(--surface-soft);
      color: var(--ink);
      border: 1px solid var(--line);
      box-shadow: none;
    }
    .smart-fill-btn-secondary:hover:not([disabled]) {
      background: #f0eadb;
    }
    .smart-fill-btn-ghost {
      background: transparent;
      color: var(--ink);
      border: 1px solid var(--line);
      box-shadow: none;
      font-weight: 550;
      min-height: 34px;
    }
    .smart-fill-btn-ghost:hover:not([disabled]) {
      background: rgba(15, 23, 42, 0.05);
    }
    .smart-fill-full-preview {
      margin-top: 8px;
      display: grid;
      gap: 6px;
    }
    .smart-fill-full-preview .inline-actions {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .receipt-bar {
      margin-top: 10px;
      padding: 8px 10px;
      border-radius: 10px;
      border: 1px solid var(--line);
      background: var(--surface-soft);
      display: grid;
      gap: 6px;
      font-size: 11px;
      color: var(--ink-2);
    }
    .receipt-bar .receipt-text {
      color: var(--ink);
      font-weight: 600;
      line-height: 1.35;
    }
    .receipt-bar .smart-fill-btn {
      min-height: 34px;
      font-size: 12px;
    }
    .dock.theme-dark .apply-context-banner {
      background: #3a3420;
      border-color: #5b5133;
      color: #f5e6b8;
    }
    .dock.theme-dark .smart-fill-btn-secondary {
      background: #2c2c2c;
      border-color: #4b4b4b;
      color: #f4f4f4;
    }
    .dock.theme-dark .smart-fill-btn-secondary:hover:not([disabled]) {
      background: #363636;
    }
    .dock.theme-dark .smart-fill-btn-ghost {
      border-color: #4b4b4b;
      color: #f4f4f4;
    }
    .dock.theme-dark .receipt-bar {
      background: #262626;
      border-color: #4b4b4b;
    }
  `;

  const wrap = document.createElement("div");
  wrap.className = "dock side-right";

  const compactBtn = document.createElement("div");
  compactBtn.className = "compact";
  compactBtn.setAttribute("role", "button");
  compactBtn.setAttribute("tabindex", "0");
  compactBtn.setAttribute("aria-label", "OfferU 悬浮入口");
  compactBtn.setAttribute("aria-expanded", "false");
  compactBtn.innerHTML = `
    <span class="compact-inner">
      <span class="compact-main">
        <span class="brand">OfferU</span>
      </span>
      <span class="compact-actions">
        <button class="mini-btn" type="button" data-action="open-drawer" aria-label="打开功能弹窗">
          <svg class="mini-icon mini-icon-arrow" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M8 16L16 8" />
            <path d="M10 8H16V14" />
          </svg>
        </button>
        <button class="mini-btn" type="button" data-action="toggle-panel" aria-label="展开面板">
          <svg class="mini-icon mini-icon-chevron" id="offeruFloatingToggleGlyph" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 9L12 15L18 9" />
          </svg>
        </button>
      </span>
    </span>
  `;

  wrap.appendChild(compactBtn);
  root.appendChild(style);
  root.appendChild(wrap);

  const toggleGlyphEl = root.querySelector("#offeruFloatingToggleGlyph") as HTMLElement | null;
  const pendingHighlighter = new PendingFieldHighlighter();
  const fieldOverlay = new FieldOverlay();

  let panel: HTMLDivElement | null = null;
  let panelController: AbortController | null = null;
  let collectabilityEl: HTMLDivElement | null = null;
  let smartFillBtnEl: HTMLButtonElement | null = null;
  let smartFillLinkEl: HTMLButtonElement | null = null;
  let smartFillNavEl: HTMLDivElement | null = null;
  let smartFillNavIndexEl: HTMLSpanElement | null = null;
  let smartFillChecklistEl: HTMLDivElement | null = null;
  let latestCollectabilityText = "当前页面：检测中";
  let latestCollectabilityTone: "ok" | "warn" = "warn";
  let smartFillBusy = false;
  let smartFillFilledCount = 0;
  let smartFillPendingCount = 0;
  let smartFillStatus: "idle" | "running" | "preview" | "success" | "partial" | "failed" = "idle";
  let smartFillStatusText = "一键智填（关键字段）";
  let smartFillSubText = "";
  let smartFillResetTimer: number | null = null;
  let smartFillLastRunAt = 0;
  let smartFillRunToken = 0;
  let smartFillRunActive = false;
  let smartFillAbortController: AbortController | null = null;
  let smartFillPlan: CriticalSmartFillPlan | null = null;
  let smartFillPreviewMode = false;
  let smartFillChecklistData: Array<{ fieldId: string; title: string; resolved: boolean; reason: string }> = [];

  // Apply session, full-mode preview, undo snapshots, receipt bar & board sync state.
  let applySession: ApplySessionView | null = null;
  let undoSnapshots: FieldSnapshotRecord[] = [];
  let criticalPreviewSnapshots: FieldSnapshotRecord[] = [];
  let fullPlan: FullSmartFillPlan | null = null;
  let fullPreviewMode = false;
  let receiptCandidate: SubmissionCandidate | null = null;
  let receiptContext: {
    job_id: number;
    resume_id: number | null;
    resume_title: string | null;
    company: string;
    title: string;
  } | null = null;
  let receiptSubmitting = false;
  let receiptSuccess = false;
  let receiptObserver: { stop(): void } | null = null;
  let lastReceiptCandidateId = "";
  let applyBoardPlatform = detectBoardPlatform(window.location.href);
  let applyBannerEl: HTMLDivElement | null = null;
  let smartFillStatusEl: HTMLDivElement | null = null;
  let smartFillFullBtnEl: HTMLButtonElement | null = null;
  let smartFillUndoBtnEl: HTMLButtonElement | null = null;
  let smartFillUploadBtnEl: HTMLButtonElement | null = null;
  let smartFillContinueBtnEl: HTMLButtonElement | null = null;
  let smartFillSyncBtnEl: HTMLButtonElement | null = null;
  let uploadStatusEl: HTMLDivElement | null = null;
  let pdfFallbackEl: HTMLAnchorElement | null = null;
  let fullPreviewEl: HTMLDivElement | null = null;
  let fullPreviewTitleEl: HTMLDivElement | null = null;
  let fullChecklistEl: HTMLDivElement | null = null;
  let fullConfirmBtnEl: HTMLButtonElement | null = null;
  let receiptBarEl: HTMLDivElement | null = null;
  let receiptTextEl: HTMLDivElement | null = null;
  let receiptConfirmBtnEl: HTMLButtonElement | null = null;
  let receiptStatusEl: HTMLSpanElement | null = null;

  let expanded = false;
  let edgeDocked = false;
  let side: DockSide = "right";
  let hovering = false;
  let themePreference: UiTheme = DEFAULT_UI_THEME;
  let shortcutSettings: ShortcutSettings = { ...DEFAULT_SHORTCUT_SETTINGS };

  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

  let pointerActive = false;
  let activePointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginX = 0;
  let dragOriginY = 0;
  let pendingDx = 0;
  let pendingDy = 0;
  let dragRAF = 0;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let dragDistance = 0;
  let dragging = false;
  let pendingUndockFromEdge = false;
  let saveTimer: number | null = null;

  function clampTop(top: number): number {
    const rect = host.getBoundingClientRect();
    const edgeHeight = (side === "left" || side === "right")
      ? EDGE_DOCK_SIDE_HEIGHT
      : EDGE_DOCK_TOP_BOTTOM_HEIGHT;
    const baseHeight = edgeDocked ? edgeHeight : DOCK_EXPANDED_HEIGHT;
    const dockHeight = Math.max(baseHeight, rect.height || baseHeight);
    const maxTop = Math.max(6, window.innerHeight - dockHeight - 6);
    return Math.max(6, Math.min(top, maxTop));
  }

  function clampLeft(left: number): number {
    const rect = host.getBoundingClientRect();
    const edgeWidth = (side === "left" || side === "right")
      ? EDGE_DOCK_SIDE_WIDTH
      : EDGE_DOCK_TOP_BOTTOM_WIDTH;
    const baseWidth = edgeDocked ? edgeWidth : DOCK_EXPANDED_WIDTH;
    const dockWidth = Math.max(baseWidth, rect.width || baseWidth);
    const maxLeft = Math.max(0, window.innerWidth - dockWidth);
    return Math.max(0, Math.min(left, maxLeft));
  }

  function readCurrentTop(): number {
    const parsed = Number.parseFloat(host.style.top || "0");
    return Number.isFinite(parsed) ? parsed : 8;
  }

  function readCurrentLeft(): number {
    const parsed = Number.parseFloat(host.style.left || "");
    if (Number.isFinite(parsed)) {
      return parsed;
    }
    return host.getBoundingClientRect().left;
  }

  function getDefaultUndockedLeft(): number {
    return window.innerWidth - (DOCK_EXPANDED_WIDTH + DOCK_RIGHT_GAP);
  }

  function resolveThemeValue(preference: UiTheme): "light" | "dark" {
    if (preference === "system") {
      return darkMedia.matches ? "dark" : "light";
    }
    return preference;
  }

  function applyDockTheme(): void {
    const resolved = resolveThemeValue(themePreference);
    wrap.classList.toggle("theme-dark", resolved === "dark");
  }

  const COLLECTABILITY_CACHE_TTL_MS = 3000;
  let collectabilityCache: { url: string; at: number; result: { text: string; tone: "ok" | "warn" } } | null = null;

  function resolveSmartFillCollectability(force = false): {
    text: string;
    tone: "ok" | "warn";
  } {
    const now = Date.now();
    const currentUrl = window.location.href;
    if (!force && collectabilityCache && collectabilityCache.url === currentUrl && (now - collectabilityCache.at) < COLLECTABILITY_CACHE_TTL_MS) {
      return collectabilityCache.result;
    }
    const fieldCount = scanFieldsSync(document).length;
    const result = fieldCount > 0
      ? {
          text: `当前页面：支持智填（识别到 ${fieldCount} 个字段）`,
          tone: "ok" as const,
        }
      : {
          text: "当前页面：未检测到可填写表单",
          tone: "warn" as const,
        };
    collectabilityCache = { url: currentUrl, at: now, result };
    return result;
  }

  function syncPanelSummaryText(): void {
    if (collectabilityEl) {
      collectabilityEl.textContent = latestCollectabilityText;
      collectabilityEl.classList.toggle("ok", latestCollectabilityTone === "ok");
      collectabilityEl.classList.toggle("warn", latestCollectabilityTone === "warn");
    }
  }

  function clearSmartFillResetTimer(): void {
    if (smartFillResetTimer !== null) {
      window.clearTimeout(smartFillResetTimer);
      smartFillResetTimer = null;
    }
  }

  function syncSmartFillNavigationText(): void {
    if (!smartFillNavIndexEl) return;
    if (smartFillPendingCount <= 0) {
      smartFillNavIndexEl.textContent = "0/0";
      return;
    }
    smartFillNavIndexEl.textContent = `${pendingHighlighter.currentIndex()}/${smartFillPendingCount}`;
  }

  function buildChecklistTitle(field: ScannedField): string {
    const label = (field.semanticLabel || field.label || "未命名字段").trim();
    const moduleName = (field.moduleName || "").trim();
    if (!moduleName) return label;
    return `${moduleName} / ${label}`;
  }

  function resolveChecklistReason(field: ScannedField): string {
    const reason = field.runtime?.failureReason || "no_match";
    // Distinguish: AI/rule match failure vs write success failure
    switch (reason) {
      case "no_match": return "档案中无匹配数据";
      case "write_failed": return "已匹配但写入失败";
      case "write_blocked": return "控件不可写或只读";
      case "existing_value": return "已保护网页中的现有值";
      case "verify_failed": return "写入后未通过校验";
      case "control_not_supported": return "复杂控件待手动补充";
      case "validation_error": return "页面校验未通过";
      case "aborted": return "操作已中止";
      case "not_found": return "控件已从页面移除";
      default: return "待手动确认";
    }
  }

  function buildChecklistDataFromHighlighter(): Array<{ fieldId: string; title: string; resolved: boolean; reason: string }> {
    return pendingHighlighter
      .checklist()
      .map(({ field, resolved }) => ({
        fieldId: field.fieldId,
        title: buildChecklistTitle(field),
        resolved,
        reason: resolveChecklistReason(field),
      }));
  }

  function renderSmartFillChecklist(): void {
    if (!smartFillChecklistEl) return;
    const show = smartFillChecklistData.length > 0 && (smartFillPendingCount > 0 || smartFillPreviewMode);
    smartFillChecklistEl.classList.toggle("hidden", !show);
    if (!show) {
      smartFillChecklistEl.innerHTML = "";
      return;
    }

    smartFillChecklistEl.innerHTML = smartFillChecklistData
      .map((item, index) => {
        const safeTitle = escapeHtml(item.title);
        const safeReason = escapeHtml(item.reason);
        const safeFieldId = escapeHtml(item.fieldId);
        const unresolvedTag = item.resolved ? "" : `<span class="tag">待定位</span>`;
        return `<button class="smart-fill-checklist-item" data-action="smart-fill-focus-item" data-field-id="${safeFieldId}" data-resolved="${item.resolved ? "true" : "false"}">#${index + 1} ${safeTitle}${unresolvedTag}<br/>${safeReason}</button>`;
      })
      .join("");
  }

  function hasBoundResume(): boolean {
    return Boolean(applySession && (applySession.resume_id !== null || applySession.resume_pdf_url));
  }

  function updateSmartFillUi(): void {
    if (!smartFillBtnEl) return;

    smartFillBtnEl.disabled = smartFillBusy || fullPreviewMode;
    smartFillBtnEl.classList.toggle("is-busy", smartFillBusy);
    smartFillBtnEl.textContent = smartFillBusy
      ? `⏸ ${smartFillStatusText}`
      : smartFillStatusText;

    if (smartFillFullBtnEl) {
      smartFillFullBtnEl.disabled = smartFillBusy || fullPreviewMode;
      smartFillFullBtnEl.classList.toggle("is-busy", smartFillBusy && fullPreviewMode);
    }
    if (smartFillUndoBtnEl) {
      smartFillUndoBtnEl.disabled = smartFillBusy || undoSnapshots.length === 0;
      smartFillUndoBtnEl.dataset.hasSnapshots = undoSnapshots.length > 0 ? "true" : "false";
    }
    if (smartFillUploadBtnEl) {
      const show = hasBoundResume();
      smartFillUploadBtnEl.classList.toggle("hidden", !show);
      smartFillUploadBtnEl.disabled = smartFillBusy || !show;
    }
    if (smartFillContinueBtnEl) {
      const show = Boolean(applySession);
      smartFillContinueBtnEl.classList.toggle("hidden", !show);
      smartFillContinueBtnEl.disabled = smartFillBusy || !show;
      smartFillContinueBtnEl.textContent = `继续填写本页（第 ${applySession?.stepCount ?? 1} 步）`;
    }
    if (smartFillSyncBtnEl) {
      const show = Boolean(applyBoardPlatform);
      smartFillSyncBtnEl.classList.toggle("hidden", !show);
      smartFillSyncBtnEl.disabled = smartFillBusy || !show;
    }
    if (applyBannerEl) {
      const showBanner = Boolean(applySession);
      applyBannerEl.classList.toggle("hidden", !showBanner);
      if (applySession) {
        const parts = [
          `${applySession.company || "目标公司"} · ${applySession.title || "目标岗位"}`,
          `简历：${applySession.resume_title || (applySession.resume_id ? `#${applySession.resume_id}` : "未绑定")}`,
        ];
        applyBannerEl.innerHTML = `<strong>正在投递</strong> · ${escapeHtml(parts[0])}<br/>${escapeHtml(parts[1])}`;
        applyBannerEl.dataset.jobId = String(applySession.job_id);
        applyBannerEl.dataset.resumeTitle = applySession.resume_title || "";
      }
    }
    if (smartFillStatusEl) {
      smartFillStatusEl.textContent = smartFillSubText || "先预览再确认 · 不覆盖已填值 · 不自动提交";
    }
    if (fullPreviewEl) {
      fullPreviewEl.classList.toggle("hidden", !fullPreviewMode);
    }

    if (smartFillLinkEl) {
      const showLink = (smartFillPreviewMode && !smartFillBusy) || smartFillPendingCount > 0;
      smartFillLinkEl.classList.toggle("hidden", !showLink);
      smartFillLinkEl.dataset.action = smartFillPreviewMode
        ? "smart-fill-cancel-preview"
        : "smart-fill-focus";
      smartFillLinkEl.textContent = smartFillPreviewMode
        ? "取消本次填写"
        : (smartFillSubText || "查看待补字段 ›");
    }

    if (smartFillNavEl) {
      const showNav = !smartFillPreviewMode && smartFillPendingCount > 0;
      smartFillNavEl.classList.toggle("hidden", !showNav);
      syncSmartFillNavigationText();
    }
    renderSmartFillChecklist();
  }

  function resetSmartFillState(): void {
    clearSmartFillResetTimer();
    smartFillBusy = false;
    smartFillFilledCount = 0;
    smartFillPendingCount = 0;
    smartFillStatus = "idle";
    smartFillStatusText = "一键智填（关键字段）";
    smartFillSubText = "";
    smartFillPlan = null;
    smartFillPreviewMode = false;
    smartFillChecklistData = [];
    criticalPreviewSnapshots = [];
    if (fullPreviewMode) {
      fullPreviewMode = false;
      fullPlan = null;
      if (fullChecklistEl) fullChecklistEl.innerHTML = "";
    }
    pendingHighlighter.clear();
    fieldOverlay.hide();
    updateSmartFillUi();
  }

  function mergeUndoSnapshots(snapshots: readonly FieldSnapshotRecord[]): void {
    for (const snapshot of snapshots) {
      if (!undoSnapshots.some((existing) => existing.fieldId === snapshot.fieldId)) {
        undoSnapshots.push(snapshot);
      }
    }
  }

  function renderFullPreview(plan: FullSmartFillPlan): void {
    if (fullPreviewTitleEl) {
      const skipped = plan.skipped.length;
      fullPreviewTitleEl.textContent = `完整填写预览：将填写 ${plan.items.length} 项${skipped ? `，跳过 ${skipped} 项` : ""}`;
    }
    if (fullChecklistEl) {
      fullChecklistEl.innerHTML = plan.items.map((item, index) => {
        const title = escapeHtml(buildChecklistTitle(item.field));
        const preview = escapeHtml(item.valuePreview || String(item.candidate.value ?? ""));
        return `<div class="smart-fill-checklist-item" data-testid="smartfill-full-item" data-resolved="true">#${index + 1} ${title}<br/>将填写：${preview}</div>`;
      }).join("");
    }
    if (fullConfirmBtnEl) {
      fullConfirmBtnEl.textContent = `确认完整填写 ${plan.items.length} 项`;
      fullConfirmBtnEl.disabled = false;
    }
  }

  async function runSmartFillFlow(): Promise<void> {
    if (smartFillBusy && smartFillAbortController) {
      smartFillAbortController.abort();
      smartFillAbortController = null;
      smartFillBusy = false;
      smartFillRunActive = false;
      smartFillStatus = "idle";
      smartFillStatusText = "已暂停";
      smartFillSubText = "";
      updateSmartFillUi();
      return;
    }

    const now = Date.now();
    if (smartFillBusy || smartFillRunActive) return;
    if (now - smartFillLastRunAt < 800) return;
    smartFillRunToken += 1;
    const runToken = smartFillRunToken;
    smartFillRunActive = true;
    smartFillLastRunAt = now;
    clearSmartFillResetTimer();

    smartFillBusy = true;
    smartFillFilledCount = 0;
    smartFillPendingCount = 0;
    smartFillChecklistData = [];
    pendingHighlighter.clear();
    fieldOverlay.hide();
    smartFillStatus = "running";
    smartFillStatusText = "正在识别页面";
    smartFillSubText = "";
    updateSmartFillUi();

    const slowHintTimer = window.setTimeout(() => {
      if (!smartFillBusy) return;
      smartFillStatusText = "AI 正在分析页面，请稍候…";
      updateSmartFillUi();
    }, 18000);

    smartFillAbortController = new AbortController();

    try {
      const progressHandler = (progress: { detail: string }) => {
        if (runToken !== smartFillRunToken) return;
        smartFillStatusText = progress.detail;
        updateSmartFillUi();
      };

      if (!smartFillPlan) {
        const plan = await prepareCriticalSmartFillPlan({
          signal: smartFillAbortController.signal,
          onProgress: progressHandler,
        });
        if (runToken !== smartFillRunToken) return;
        if (plan.items.length === 0) {
          smartFillStatus = "failed";
          smartFillStatusText = "没有可安全填写的关键字段";
          const existingCount = plan.skipped.filter((item) => item.reason === "existing_value").length;
          smartFillSubText = existingCount > 0
            ? `已保护 ${existingCount} 个网页现有值`
            : "敏感、低置信或非关键字段已跳过";
          smartFillChecklistData = [];
          smartFillPreviewMode = false;
          return;
        }
        smartFillPlan = plan;
        smartFillPreviewMode = true;
        criticalPreviewSnapshots = captureFieldSnapshots(plan.items.map((item) => item.field));
        smartFillStatus = "preview";
        smartFillStatusText = `确认填写 ${plan.items.length} 项`;
        const protectedCount = plan.skipped.filter((item) => (
          item.reason === "existing_value" || item.reason === "sensitive"
        )).length;
        smartFillSubText = protectedCount > 0 ? `已保护或跳过 ${protectedCount} 项` : "不会自动提交";
        smartFillChecklistData = plan.items.map((item) => ({
          fieldId: item.field.fieldId,
          title: buildChecklistTitle(item.field),
          resolved: true,
          reason: `将填写：${item.valuePreview}`,
        }));
        fieldOverlay.show(plan, {
          onFillField: async (item) => {
            try {
              const result = await applyCriticalSmartFillPlan({ ...plan, items: [item] });
              const written = result.outcome.results.find((entry) => entry.fieldId === item.field.fieldId);
              if (written?.verified) {
                mergeUndoSnapshots(criticalPreviewSnapshots.filter((snapshot) => snapshot.fieldId === item.field.fieldId));
                smartFillSubText = `已填写 ${undoSnapshots.length} 项，可随时「全部撤销」`;
                updateSmartFillUi();
                return { ok: true };
              }
              return { ok: false, message: written?.written ? "已写入但未通过回读" : "没写进去" };
            } catch (error) {
              return { ok: false, message: safeExtensionError(error, "填写失败") };
            }
          },
          onRestoreField: async (item, value) => {
            try {
              const results = await writeBatch([item.field], new Map([[item.field.fieldId, { ...item.candidate, value, confidence: 1 }]]), {
                adapterId: plan.adapterId,
                preserveExistingValues: false,
              });
              return Boolean(results[0]?.written);
            } catch {
              return false;
            }
          },
          onClose: () => resetSmartFillState(),
        });
        return;
      }

      const planToApply = smartFillPlan;
      fieldOverlay.hide();
      const result = await applyCriticalSmartFillPlan(planToApply, {
        signal: smartFillAbortController.signal,
        onProgress: progressHandler,
      });
      smartFillPlan = null;
      smartFillPreviewMode = false;
      if (result.outcome.filledCount > 0) mergeUndoSnapshots(criticalPreviewSnapshots);
      criticalPreviewSnapshots = [];

      if (runToken !== smartFillRunToken) return;
      const { outcome } = result;

      smartFillFilledCount = outcome.filledCount;
      smartFillPendingCount = outcome.pendingCount;

      if (result.fields.length === 0) {
        smartFillStatus = "failed";
        smartFillStatusText = "未检测到表单";
        smartFillSubText = "当前页面暂无可填写内容";
        smartFillChecklistData = [];
        pendingHighlighter.clear();
        return;
      }

      if (outcome.pendingCount <= 0) {
        smartFillStatus = "success";
        smartFillStatusText = outcome.skippedCount > 0
          ? `已填写 ${outcome.filledCount} 项｜跳过 ${outcome.skippedCount} 项`
          : `已填写 ${outcome.filledCount} 项`;
        smartFillSubText = outcome.protectedCount > 0
          ? `已保护 ${outcome.protectedCount} 项，页面不会自动提交`
          : "已完成本页智填，不会自动提交";
        smartFillChecklistData = [];
        pendingHighlighter.clear();
        smartFillResetTimer = window.setTimeout(() => {
          resetSmartFillState();
        }, 2000);
        return;
      }

      smartFillStatus = "partial";
      smartFillStatusText = outcome.aiUsed
        ? `已填 ${outcome.filledCount} 项｜待补 ${outcome.pendingCount} 项`
        : `已用规则智填｜待补 ${outcome.pendingCount} 项`;
      smartFillSubText = "查看待补字段 ›";
      pendingHighlighter.setPending(outcome.pendingFields);
      smartFillChecklistData = buildChecklistDataFromHighlighter();
      const unresolvedCount = pendingHighlighter.unresolvedCount();
      const highlightedCount = pendingHighlighter.size();
      smartFillPendingCount = outcome.pendingCount;
      if (smartFillPendingCount <= 0 && highlightedCount > 0) {
        smartFillPendingCount = highlightedCount;
      }
      if (smartFillPendingCount <= 0) {
        smartFillStatus = "success";
        smartFillStatusText = `已填写 ${outcome.filledCount} 项`;
        smartFillSubText = "已完成本页智填";
        smartFillChecklistData = [];
        pendingHighlighter.clear();
        smartFillResetTimer = window.setTimeout(() => {
          resetSmartFillState();
        }, 2000);
        return;
      }
      const suffix = unresolvedCount > 0 ? `（其中 ${unresolvedCount} 项待定位）` : "";
      smartFillStatusText = outcome.aiUsed
        ? `已填 ${outcome.filledCount} 项｜待补 ${smartFillPendingCount} 项${suffix}`
        : `已用规则智填｜待补 ${smartFillPendingCount} 项${suffix}`;
      if (highlightedCount > 0) {
        pendingHighlighter.focusFirst();
      }
    } catch (error: unknown) {
      if (runToken !== smartFillRunToken) return;
      smartFillStatus = "failed";
      const text = safeExtensionError(error, "请求失败");
      if (smartFillPendingCount > 0) {
        smartFillSubText = "查看待补字段 ›";
      } else {
        pendingHighlighter.clear();
        smartFillPendingCount = 0;
        smartFillChecklistData = [];
      }
      if (/档案|profile/i.test(text)) {
        smartFillStatusText = "未读取到档案";
        smartFillSubText = "请检查 OfferU 后端连接";
      } else if (/超时/i.test(text)) {
        smartFillStatusText = "智填超时，请重试";
        smartFillSubText = "";
      } else if (/fetch|网络|连接失败|Failed to fetch/i.test(text)) {
        smartFillStatusText = "AI 服务调用失败";
        smartFillSubText = "请检查网络或 AI 配置";
      } else if (/页面已变化|计划已过期/i.test(text)) {
        smartFillPlan = null;
        smartFillPreviewMode = false;
        smartFillStatusText = "页面已变化，请重新扫描";
        smartFillSubText = "";
      } else if (/Failed to set|Permission denied|read.only/i.test(text)) {
        smartFillStatusText = "部分字段写入失败";
        smartFillSubText = smartFillPendingCount > 0 ? "查看待补字段 ›" : "";
      } else {
        smartFillStatusText = "部分字段未写入";
        smartFillSubText = smartFillPendingCount > 0 ? "查看待补字段 ›" : "";
      }
    } finally {
      smartFillAbortController = null;
      if (runToken === smartFillRunToken) {
        smartFillRunActive = false;
      }
      smartFillBusy = false;
      window.clearTimeout(slowHintTimer);
      updateSmartFillUi();
      void refreshFloatingStatus();
    }
  }

  async function runFullSmartFillFlow(): Promise<void> {
    if (smartFillBusy || smartFillRunActive || fullPreviewMode) return;
    clearSmartFillResetTimer();
    smartFillRunToken += 1;
    const token = smartFillRunToken;
    smartFillBusy = true;
    smartFillStatus = "running";
    smartFillStatusText = "完整填写准备中";
    smartFillSubText = "正在准备完整填写计划…";
    updateSmartFillUi();
    try {
      const plan = await prepareFullSmartFillPlan({
        onProgress: (progress: { detail: string }) => {
          if (token !== smartFillRunToken) return;
          smartFillSubText = progress.detail;
          updateSmartFillUi();
        },
      });
      if (token !== smartFillRunToken) return;
      if (!plan.items.length) {
        smartFillStatus = "failed";
        smartFillStatusText = "没有可填写的字段";
        smartFillSubText = plan.skipped.length
          ? `已跳过 ${plan.skipped.length} 项（敏感、只读或无匹配）`
          : "当前页面暂无可填写内容";
        fullPlan = null;
        fullPreviewMode = false;
        return;
      }
      fullPlan = plan;
      fullPreviewMode = true;
      smartFillStatus = "preview";
      smartFillStatusText = `确认完整填写 ${plan.items.length} 项`;
      smartFillSubText = "先核对预览清单，确认后才会写入，不自动提交";
      renderFullPreview(plan);
    } catch (error: unknown) {
      if (token !== smartFillRunToken) return;
      smartFillStatus = "failed";
      smartFillStatusText = "完整填写准备失败";
      smartFillSubText = safeExtensionError(error, "完整填写准备失败");
    } finally {
      if (token === smartFillRunToken) smartFillBusy = false;
      updateSmartFillUi();
    }
  }

  async function confirmFullSmartFill(): Promise<void> {
    if (!fullPlan || smartFillBusy) return;
    const plan = fullPlan;
    const token = smartFillRunToken;
    smartFillBusy = true;
    if (fullConfirmBtnEl) {
      fullConfirmBtnEl.disabled = true;
      fullConfirmBtnEl.textContent = "正在完整填写…";
    }
    smartFillStatus = "running";
    smartFillStatusText = "正在完整填写";
    smartFillSubText = `正在完整填写 ${plan.items.length} 项…`;
    updateSmartFillUi();
    try {
      const result = await applyFullSmartFillPlan(plan, {
        onProgress: (progress: { detail: string }) => {
          if (token !== smartFillRunToken) return;
          smartFillSubText = progress.detail;
          updateSmartFillUi();
        },
      });
      if (token !== smartFillRunToken) return;
      const snapshots = Array.isArray(result.beforeSnapshots) ? result.beforeSnapshots : plan.beforeSnapshots;
      if (result.outcome.filledCount > 0 || result.outcome.matchedCount > 0) {
        mergeUndoSnapshots(snapshots ?? []);
      }
      fullPlan = null;
      fullPreviewMode = false;
      smartFillFilledCount = result.outcome.filledCount;
      smartFillPendingCount = result.outcome.pendingCount;
      smartFillStatus = "success";
      smartFillStatusText = "一键智填（关键字段）";
      smartFillSubText = `完整填写完成：已填 ${result.outcome.filledCount} 项${result.outcome.skippedCount ? `，跳过 ${result.outcome.skippedCount} 项` : ""}，可点「全部撤销」还原`;
      if (fullChecklistEl) fullChecklistEl.innerHTML = "";
    } catch (error: unknown) {
      if (token !== smartFillRunToken) return;
      if (fullConfirmBtnEl) {
        fullConfirmBtnEl.disabled = false;
        fullConfirmBtnEl.textContent = `确认完整填写 ${plan.items.length} 项`;
      }
      smartFillStatus = "failed";
      smartFillStatusText = "一键智填（关键字段）";
      smartFillSubText = `完整填写失败：${safeExtensionError(error, "完整填写失败")}`;
    } finally {
      if (token === smartFillRunToken) smartFillBusy = false;
      updateSmartFillUi();
    }
  }

  function cancelFullPreview(): void {
    fullPlan = null;
    fullPreviewMode = false;
    if (fullChecklistEl) fullChecklistEl.innerHTML = "";
    smartFillStatus = "idle";
    smartFillStatusText = "一键智填（关键字段）";
    smartFillSubText = "已取消完整填写";
    updateSmartFillUi();
  }

  function undoAllWrites(): void {
    if (smartFillBusy) return;
    if (undoSnapshots.length === 0) {
      smartFillSubText = "没有可撤销的填写";
      updateSmartFillUi();
      return;
    }
    const result = restoreFieldSnapshots(undoSnapshots);
    fieldOverlay.hide();
    pendingHighlighter.clear();
    smartFillPlan = null;
    smartFillPreviewMode = false;
    smartFillPendingCount = 0;
    smartFillChecklistData = [];
    criticalPreviewSnapshots = [];
    if (result.restored) {
      undoSnapshots = [];
      smartFillStatus = "success";
      smartFillStatusText = `已全部撤销 ${result.restoredCount} 项`;
      smartFillSubText = "已还原为填写前的值（空字段恢复为空）";
    } else {
      const failedIds = new Set(result.failed.map((item) => item.fieldId));
      undoSnapshots = undoSnapshots.filter((snapshot) => failedIds.has(snapshot.fieldId));
      smartFillStatus = "partial";
      smartFillStatusText = `已撤销 ${result.restoredCount}/${result.total} 项`;
      smartFillSubText = "部分字段未能还原，请手动检查";
    }
    updateSmartFillUi();
  }

  function setUploadStatus(text: string, result?: "true" | "false" | ""): void {
    if (!uploadStatusEl) return;
    uploadStatusEl.textContent = text;
    uploadStatusEl.dataset.result = result ?? "";
  }

  function showUploadFallback(reason: string): void {
    if (!applySession) return;
    const url = applySession.resume_pdf_url
      || (applySession.resume_id ? `/api/resume/${applySession.resume_id}/pdf` : "");
    if (pdfFallbackEl && url) {
      pdfFallbackEl.href = url;
      pdfFallbackEl.classList.remove("hidden");
      pdfFallbackEl.dataset.resumeId = String(applySession.resume_id ?? "");
    }
    setUploadStatus(reason, "false");
  }

  async function uploadBoundResume(): Promise<void> {
    if (smartFillBusy) return;
    if (!applySession) {
      setUploadStatus("先在本机 OfferU 岗位里点「去官网投递」绑定简历", "false");
      return;
    }
    const session = applySession;
    if (pdfFallbackEl) pdfFallbackEl.classList.add("hidden");
    setUploadStatus("正在读取绑定简历 PDF…");
    let file: File | null = null;
    let fileName = `OfferU_Resume_${session.resume_id ?? "bound"}.pdf`;
    if (session.resume_id) {
      const fetched = await sendBackgroundMessage<{
        ok?: boolean;
        base64?: string;
        fileName?: string;
        contentType?: string;
        error?: string;
      }>({ type: "FETCH_RESUME_PDF", resume_id: session.resume_id });
      if (fetched?.ok && typeof fetched.base64 === "string") {
        try {
          const binary = atob(fetched.base64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          fileName = fetched.fileName || fileName;
          file = new File([bytes], fileName, { type: fetched.contentType || "application/pdf" });
        } catch {
          file = null;
        }
      }
      if (!file) {
        showUploadFallback(`读取绑定简历 PDF 失败：${fetched?.error || "请下载后手动上传"}`);
        return;
      }
    }
    if (!file) {
      showUploadFallback("没有可上传的绑定简历 PDF，请下载后手动上传");
      return;
    }
    try {
      const fields = await scanFields(document, { expandSections: false });
      const fileFields = fields.filter((field) => field.controlType === "file-upload");
      if (fileFields.length === 0) {
        setUploadStatus("当前页未检测到简历上传控件，请下载规范命名 PDF 手动上传", "false");
        return;
      }
      const field = pickResumeUploadField(fileFields);
      if (!field) {
        setUploadStatus("当前页未检测到简历上传控件，请下载规范命名 PDF 手动上传", "false");
        return;
      }
      const result = await uploadResumeFile(field.element, field, file);
      if (result.automated && result.verified) {
        setUploadStatus(`已上传绑定简历 PDF：${fileName}`, "true");
        if (uploadStatusEl) uploadStatusEl.dataset.fileName = fileName;
        return;
      }
      showUploadFallback("上传未通过页面校验，请点下方链接下载规范命名 PDF 手动上传");
    } catch (error: unknown) {
      showUploadFallback(`上传失败：${safeExtensionError(error, "请手动上传简历 PDF")}`);
    }
  }

  async function continueApplyStep(): Promise<void> {
    if (!applySession || smartFillBusy) return;
    const advanced = await sendBackgroundMessage<{ ok?: boolean; session?: ApplySessionView | null }>({
      type: "ADVANCE_APPLY_SESSION_STEP",
      url: window.location.href,
    });
    if (advanced?.ok && advanced.session) {
      applySession = advanced.session;
      updateSmartFillUi();
    }
    await runSmartFillFlow();
  }

  async function syncBoardProgress(): Promise<void> {
    if (smartFillBusy) return;
    const platform = detectBoardPlatform(window.location.href);
    if (!platform) {
      smartFillSubText = "当前页面不是 BOSS / 智联 / 猎聘 / 前程无忧站内页";
      updateSmartFillUi();
      return;
    }
    const read = readBoardActivities(document, { platform, url: window.location.href });
    if (read.records.length === 0) {
      smartFillSubText = "本页未识别到可同步的站内进度卡片";
      if (smartFillSyncBtnEl) smartFillSyncBtnEl.dataset.result = "false";
      updateSmartFillUi();
      return;
    }
    smartFillBusy = true;
    smartFillSubText = `正在同步本页 ${read.records.length} 条站内进度…`;
    updateSmartFillUi();
    const resp = await sendBackgroundMessage<{
      ok?: boolean;
      total?: number;
      created?: number;
      updated?: number;
      unchanged?: number;
      pending_confirmation?: number;
      skipped?: number;
      error?: string;
    }>({ type: "SYNC_BOARD_ACTIVITY", items: read.records });
    smartFillBusy = false;
    if (resp?.ok) {
      const parts = [`已同步本页 ${read.records.length} 条站内进度`];
      if (resp.updated) parts.push(`更新 ${resp.updated}`);
      if (resp.created) parts.push(`新建 ${resp.created}`);
      if (resp.pending_confirmation) parts.push(`待确认 ${resp.pending_confirmation}`);
      smartFillSubText = parts.join("，");
      if (smartFillSyncBtnEl) {
        smartFillSyncBtnEl.dataset.result = "true";
        smartFillSyncBtnEl.dataset.synced = String(read.records.length);
      }
    } else {
      smartFillSubText = `同步失败：${resp?.error || "后台无响应"}`;
      if (smartFillSyncBtnEl) smartFillSyncBtnEl.dataset.result = "false";
    }
    updateSmartFillUi();
  }

  function renderReceiptBar(): void {
    if (!receiptBarEl) return;
    if (!receiptCandidate || !receiptContext) {
      receiptBarEl.classList.add("hidden");
      return;
    }
    receiptBarEl.classList.remove("hidden");
    if (receiptTextEl) {
      receiptTextEl.textContent = receiptContext.resume_title
        ? `已提交？一键记为已投递并绑定《${receiptContext.resume_title}》`
        : "已提交？一键记为已投递";
    }
    if (receiptConfirmBtnEl) {
      receiptConfirmBtnEl.disabled = receiptSubmitting || receiptSuccess;
      if (receiptSuccess) receiptConfirmBtnEl.textContent = "已记为已投递";
      else if (receiptSubmitting) receiptConfirmBtnEl.textContent = "记录中…";
      else receiptConfirmBtnEl.textContent = receiptContext.resume_title
        ? `一键记为已投递并绑定《${receiptContext.resume_title}》`
        : "一键记为已投递";
    }
  }

  function onReceiptCandidate(candidate: SubmissionCandidate): void {
    if (!applySession) return;
    if (candidate.candidateId === lastReceiptCandidateId && receiptCandidate) return;
    lastReceiptCandidateId = candidate.candidateId;
    receiptCandidate = candidate;
    receiptContext = {
      job_id: applySession.job_id,
      resume_id: applySession.resume_id,
      resume_title: applySession.resume_title,
      company: applySession.company,
      title: applySession.title,
    };
    receiptSuccess = false;
    if (receiptStatusEl) {
      receiptStatusEl.textContent = "";
      receiptStatusEl.dataset.result = "";
    }
    renderReceiptBar();
  }

  function startReceiptObserver(): void {
    if (!applySession) return;
    try {
      receiptObserver?.stop();
    } catch { /* ignore */ }
    const options = {
      requireSubmitIntent: false,
      jobId: applySession.job_id,
      company: applySession.company,
      role: applySession.title,
    };
    try {
      const immediate = detectSubmissionReceipt(document, options);
      if (immediate) onReceiptCandidate(immediate);
    } catch { /* ignore */ }
    try {
      receiptObserver = observeSubmissionReceipts(document, (candidate) => {
        onReceiptCandidate(candidate);
      }, options);
    } catch {
      receiptObserver = null;
    }
  }

  async function enqueuePendingReceipt(receipt: Record<string, unknown>): Promise<void> {
    const list = await readPendingReceipts();
    const key = String(receipt.idempotency_key ?? "");
    if (!list.some((item) => String(item.receipt?.idempotency_key ?? "") === key)) {
      list.push({ receipt, queuedAt: Date.now() });
    }
    await writePendingReceipts(list);
  }

  async function sendReceiptWithRuntime(receipt: Record<string, unknown>): Promise<{
    ok?: boolean;
    status?: string;
    job_status?: string;
    applied_resume_id?: number | null;
    error?: string;
  } | null> {
    return sendBackgroundMessage({
      type: "SUBMIT_RECEIPT",
      receipt,
    });
  }

  async function flushPendingReceipts(): Promise<void> {
    const list = await readPendingReceipts();
    if (list.length === 0) return;
    const remaining: PendingReceiptEntry[] = [];
    for (const entry of list) {
      const resp = await sendReceiptWithRuntime(entry.receipt);
      if (!resp?.ok) {
        remaining.push(entry);
      } else if (receiptContext && String(entry.receipt.job_id ?? "") === String(receiptContext.job_id)) {
        receiptSuccess = true;
        if (receiptStatusEl) receiptStatusEl.textContent = "离线回执已补记成功";
        renderReceiptBar();
      }
    }
    await writePendingReceipts(remaining);
  }

  async function confirmReceipt(): Promise<void> {
    if (receiptSubmitting || receiptSuccess || !receiptCandidate || !receiptContext) return;
    receiptSubmitting = true;
    if (receiptStatusEl) receiptStatusEl.dataset.result = "";
    renderReceiptBar();
    const ctx = receiptContext;
    const receipt: Record<string, unknown> = {
      job_id: ctx.job_id,
      applied_resume_id: ctx.resume_id,
      source_url: receiptCandidate.evidence.sourceUrl || window.location.href,
      company: ctx.company || receiptCandidate.evidence.company || "",
      role: ctx.title || receiptCandidate.evidence.role || "",
      ...(receiptCandidate.evidence.applicationId
        ? { application_id: receiptCandidate.evidence.applicationId }
        : {}),
      occurred_at: receiptCandidate.evidence.occurredAt || Date.now(),
      idempotency_key: receiptCandidate.idempotencyKey,
    };
    const resp = await sendReceiptWithRuntime(receipt);
    receiptSubmitting = false;
    if (resp?.ok) {
      receiptSuccess = true;
      if (receiptStatusEl) {
        receiptStatusEl.dataset.result = "true";
        receiptStatusEl.textContent = resp.status === "already-processed"
          ? `此前已记录过（当前状态：${resp.job_status || "已投递"}）`
          : `已记为已投递${ctx.resume_title ? `，绑定《${ctx.resume_title}》` : ""}`;
      }
      applySession = null;
      updateSmartFillUi();
    } else {
      await enqueuePendingReceipt(receipt);
      if (receiptStatusEl) {
        receiptStatusEl.dataset.result = "queued";
        receiptStatusEl.textContent = "后端暂不可用，已存入离线重试队列（稍后自动重试）";
      }
      if (receiptConfirmBtnEl) receiptConfirmBtnEl.dataset.result = "queued";
    }
    renderReceiptBar();
  }

  let sessionRetryDone = false;
  async function loadApplySession(isRetry = false): Promise<void> {
    const resp = await sendBackgroundMessage<{ ok?: boolean; session?: ApplySessionView | null }>({
      type: "GET_APPLY_SESSION",
      url: window.location.href,
    });
    if (resp?.ok && resp.session) {
      applySession = resp.session;
    }
    applyBoardPlatform = detectBoardPlatform(window.location.href);
    updateSmartFillUi();
    if (applySession) {
      startReceiptObserver();
      void flushPendingReceipts();
      return;
    }
    if (!isRetry && !sessionRetryDone) {
      sessionRetryDone = true;
      window.setTimeout(() => { if (!applySession) void loadApplySession(true); }, 900);
    }
  }

  function handlePanelAction(action: string, trigger?: HTMLElement | null): void {
    if (action === "smart-fill") {
      void runSmartFillFlow();
      return;
    }

    if (action === "smart-fill-full") {
      void runFullSmartFillFlow();
      return;
    }

    if (action === "smart-fill-full-confirm") {
      void confirmFullSmartFill();
      return;
    }

    if (action === "smart-fill-full-cancel") {
      cancelFullPreview();
      return;
    }

    if (action === "smart-fill-undo-all") {
      undoAllWrites();
      return;
    }

    if (action === "smart-fill-upload-resume") {
      void uploadBoundResume();
      return;
    }

    if (action === "smart-fill-continue-step") {
      void continueApplyStep();
      return;
    }

    if (action === "smart-fill-sync-board") {
      void syncBoardProgress();
      return;
    }

    if (action === "receipt-confirm") {
      void confirmReceipt();
      return;
    }

    if (action === "smart-fill-cancel-preview") {
      resetSmartFillState();
      return;
    }

    if (action === "smart-fill-focus") {
      pendingHighlighter.focusFirst();
      syncSmartFillNavigationText();
      return;
    }

    if (action === "smart-fill-focus-item") {
      const node = trigger?.closest<HTMLElement>("[data-field-id]") || null;
      const fieldId = node?.dataset.fieldId || "";
      if (smartFillPreviewMode && smartFillPlan) {
        const planned = smartFillPlan.items.find((item) => item.field.fieldId === fieldId);
        if (planned) {
          try {
            planned.field.element.scrollIntoView({ block: "center", behavior: "smooth" });
            planned.field.element.focus({ preventScroll: true });
          } catch { /* detached or non-focusable control */ }
        }
        return;
      }
      const focused = pendingHighlighter.focusByFieldId(fieldId);
      if (!focused) {
        pendingHighlighter.focusFirst();
      }
      syncSmartFillNavigationText();
      return;
    }

    if (action === "smart-fill-prev") {
      pendingHighlighter.focusPrev();
      syncSmartFillNavigationText();
      return;
    }

    if (action === "smart-fill-next") {
      pendingHighlighter.focusNext();
      syncSmartFillNavigationText();
      return;
    }

    if (action === "smart-fill-exit") {
      resetSmartFillState();
      latestCollectabilityText = "当前页面：支持智填";
      latestCollectabilityTone = "ok";
      syncPanelSummaryText();
    }
  }

  function mountPanel(): HTMLDivElement {
    if (panel) {
      syncPanelSummaryText();
      return panel;
    }

    const nextPanel = document.createElement("div");
    nextPanel.className = "panel";
    nextPanel.innerHTML = `
      <div class="apply-context-banner hidden" data-testid="apply-context-banner"></div>
      <div class="smart-fill-card">
        <button class="smart-fill-btn" data-action="smart-fill" data-testid="smartfill-critical" type="button">一键智填（关键字段）</button>
        <button class="smart-fill-btn smart-fill-btn-secondary" data-action="smart-fill-full" data-testid="smartfill-full" type="button">完整填写（含经历与下拉）</button>
        <button class="smart-fill-btn smart-fill-btn-ghost" data-action="smart-fill-undo-all" data-testid="smartfill-undo-all" type="button">全部撤销</button>
        <button class="smart-fill-btn smart-fill-btn-ghost hidden" data-action="smart-fill-upload-resume" data-testid="smartfill-upload-resume" type="button">上传绑定简历 PDF</button>
        <button class="smart-fill-btn smart-fill-btn-ghost hidden" data-action="smart-fill-continue-step" data-testid="smartfill-continue-step" type="button">继续填写本页（第 1 步）</button>
        <button class="smart-fill-btn smart-fill-btn-ghost hidden" data-action="smart-fill-sync-board" data-testid="smartfill-sync-board" type="button">同步本页站内进度</button>
        <button class="smart-fill-link hidden" data-action="smart-fill-focus" type="button">查看待补字段 ›</button>
        <div class="meta meta-secondary" data-testid="smartfill-status-row">先预览再确认 · 不覆盖已填值 · 不自动提交</div>
        <div class="meta meta-secondary" data-testid="smartfill-upload-status" data-result=""></div>
        <a class="smart-fill-link hidden" data-testid="smartfill-resume-pdf-fallback" data-action="smart-fill-download-pdf" href="#" target="_blank" rel="noopener">下载规范命名简历 PDF 手动上传</a>
      </div>
      <div class="smart-fill-full-preview hidden" data-testid="smartfill-full-preview">
        <div class="meta meta-secondary" data-testid="smartfill-full-preview-title"></div>
        <div class="smart-fill-checklist" data-testid="smartfill-full-checklist"></div>
        <div class="inline-actions">
          <button class="smart-fill-btn" data-action="smart-fill-full-confirm" data-testid="smartfill-full-confirm" type="button">确认完整填写</button>
          <button class="smart-fill-link" data-action="smart-fill-full-cancel" data-testid="smartfill-full-cancel" type="button">取消</button>
        </div>
      </div>
      <div class="smart-fill-nav hidden" id="offeruSmartFillNav">
        <span>待补导航</span>
        <span id="offeruSmartFillNavIndex">0/0</span>
        <button type="button" data-action="smart-fill-prev">←</button>
        <button type="button" data-action="smart-fill-next">→</button>
        <button type="button" class="exit" data-action="smart-fill-exit">退出高亮</button>
      </div>
      <div class="smart-fill-checklist hidden" id="offeruSmartFillChecklist"></div>
      <div class="receipt-bar hidden" data-testid="receipt-bar">
        <div class="receipt-text" data-testid="receipt-text">已提交？一键记为已投递</div>
        <button class="smart-fill-btn" data-action="receipt-confirm" data-testid="receipt-confirm" type="button">一键记为已投递</button>
        <span class="meta meta-secondary" data-testid="receipt-status" data-result=""></span>
      </div>
      <div class="meta meta-secondary" id="offeruFloatingCollectability">${latestCollectabilityText}</div>
    `;

    panelController = new AbortController();
    nextPanel.addEventListener(
      "click",
      (event) => {
        const target = event.target as HTMLElement;
        if (target.closest("a[data-action]")) return;
        if (target.closest("[data-action='smart-fill-focus-item']")) {
          const node = target.closest<HTMLElement>("[data-action='smart-fill-focus-item']");
          handlePanelAction("smart-fill-focus-item", node);
          return;
        }
        const actionEl = target.closest<HTMLElement>("[data-action]");
        const action = actionEl?.dataset.action;
        if (!action) return;
        handlePanelAction(action, actionEl);
      },
      { signal: panelController.signal },
    );

    wrap.appendChild(nextPanel);

    panel = nextPanel;
    collectabilityEl = panel.querySelector("#offeruFloatingCollectability") as HTMLDivElement | null;
    applyBannerEl = panel.querySelector('[data-testid="apply-context-banner"]') as HTMLDivElement | null;
    smartFillBtnEl = panel.querySelector('[data-testid="smartfill-critical"]') as HTMLButtonElement | null;
    smartFillFullBtnEl = panel.querySelector('[data-testid="smartfill-full"]') as HTMLButtonElement | null;
    smartFillUndoBtnEl = panel.querySelector('[data-testid="smartfill-undo-all"]') as HTMLButtonElement | null;
    smartFillUploadBtnEl = panel.querySelector('[data-testid="smartfill-upload-resume"]') as HTMLButtonElement | null;
    smartFillContinueBtnEl = panel.querySelector('[data-testid="smartfill-continue-step"]') as HTMLButtonElement | null;
    smartFillSyncBtnEl = panel.querySelector('[data-testid="smartfill-sync-board"]') as HTMLButtonElement | null;
    smartFillStatusEl = panel.querySelector('[data-testid="smartfill-status-row"]') as HTMLDivElement | null;
    uploadStatusEl = panel.querySelector('[data-testid="smartfill-upload-status"]') as HTMLDivElement | null;
    pdfFallbackEl = panel.querySelector('[data-testid="smartfill-resume-pdf-fallback"]') as HTMLAnchorElement | null;
    fullPreviewEl = panel.querySelector('[data-testid="smartfill-full-preview"]') as HTMLDivElement | null;
    fullPreviewTitleEl = panel.querySelector('[data-testid="smartfill-full-preview-title"]') as HTMLDivElement | null;
    fullChecklistEl = panel.querySelector('[data-testid="smartfill-full-checklist"]') as HTMLDivElement | null;
    fullConfirmBtnEl = panel.querySelector('[data-testid="smartfill-full-confirm"]') as HTMLButtonElement | null;
    smartFillLinkEl = panel.querySelector('button.smart-fill-link[data-action="smart-fill-focus"]') as HTMLButtonElement | null;
    smartFillNavEl = panel.querySelector("#offeruSmartFillNav") as HTMLDivElement | null;
    smartFillNavIndexEl = panel.querySelector("#offeruSmartFillNavIndex") as HTMLSpanElement | null;
    smartFillChecklistEl = panel.querySelector("#offeruSmartFillChecklist") as HTMLDivElement | null;
    receiptBarEl = panel.querySelector('[data-testid="receipt-bar"]') as HTMLDivElement | null;
    receiptTextEl = panel.querySelector('[data-testid="receipt-text"]') as HTMLDivElement | null;
    receiptConfirmBtnEl = panel.querySelector('[data-testid="receipt-confirm"]') as HTMLButtonElement | null;
    receiptStatusEl = panel.querySelector('[data-testid="receipt-status"]') as HTMLSpanElement | null;
    syncPanelSummaryText();
    if (fullPreviewMode && fullPlan) renderFullPreview(fullPlan);
    renderReceiptBar();
    updateSmartFillUi();
    return nextPanel;
  }

  function unmountPanel(): void {
    if (!panel) return;

    panelController?.abort();
    panelController = null;

    panel.remove();
    panel = null;
    collectabilityEl = null;
    applyBannerEl = null;
    smartFillBtnEl = null;
    smartFillFullBtnEl = null;
    smartFillUndoBtnEl = null;
    smartFillUploadBtnEl = null;
    smartFillContinueBtnEl = null;
    smartFillSyncBtnEl = null;
    smartFillStatusEl = null;
    uploadStatusEl = null;
    pdfFallbackEl = null;
    fullPreviewEl = null;
    fullPreviewTitleEl = null;
    fullChecklistEl = null;
    fullConfirmBtnEl = null;
    smartFillLinkEl = null;
    smartFillNavEl = null;
    smartFillNavIndexEl = null;
    smartFillChecklistEl = null;
    receiptBarEl = null;
    receiptTextEl = null;
    receiptConfirmBtnEl = null;
    receiptStatusEl = null;
  }

  function currentPeekTransform(): string {
    return "translate3d(0, 0, 0)";
  }

  function renderHostTransform(): void {
    const baseTransform = currentPeekTransform();
    if (dragOffsetX === 0 && dragOffsetY === 0) {
      host.style.transform = baseTransform;
      return;
    }

    host.style.transform = `${baseTransform} translate3d(${dragOffsetX}px, ${dragOffsetY}px, 0)`;
  }

  function updatePeek(): void {
    const edgeOnly = edgeDocked && !expanded && !hovering && !dragging;
    const muted = !hovering && !expanded && !dragging;

    wrap.classList.toggle("mode-edge", edgeOnly);
    wrap.classList.toggle("is-muted", muted);
    compactBtn.setAttribute("aria-label", edgeOnly ? "OfferU 贴边入口" : "OfferU 悬浮入口");
    renderHostTransform();
  }

  function setSide(next: DockSide): void {
    side = next;
    wrap.classList.toggle("side-left", side === "left");
    wrap.classList.toggle("side-right", side === "right");
    wrap.classList.toggle("side-top", side === "top");
    wrap.classList.toggle("side-bottom", side === "bottom");
  }

  function setExpanded(next: boolean, persist = true): void {
    expanded = next;
    wrap.classList.toggle("mode-expanded", expanded);

    if (expanded) {
      const nextPanel = mountPanel();
      nextPanel.classList.add("show");
      void refreshFloatingStatus();
    } else {
      panel?.classList.remove("show");
      unmountPanel();
    }

    compactBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
    if (toggleGlyphEl) {
      toggleGlyphEl.classList.toggle("is-open", expanded);
    }
    updatePeek();
    if (persist) {
      scheduleDockStateSave();
    }
  }

  function getRect(): { x: number; y: number } {
    const rect = host.getBoundingClientRect();
    return { x: rect.left, y: rect.top };
  }

  function moveTo(x: number, y: number): void {
    const safeX = clampLeft(x);
    const safeY = clampTop(y);
    host.style.top = `${safeY}px`;
    host.style.left = `${safeX}px`;
    host.style.right = "auto";
  }

  function dockToEdge(nextSide: DockSide, left: number, top: number): void {
    edgeDocked = true;
    setSide(nextSide);
    if (expanded) {
      setExpanded(false, false);
    }

    if (nextSide === "left" || nextSide === "right") {
      host.style.top = `${clampTop(top)}px`;
      host.style.left = nextSide === "left" ? "0px" : "auto";
      host.style.right = nextSide === "right" ? "0px" : "auto";
      updatePeek();
      return;
    }

    host.style.left = `${clampLeft(left)}px`;
    host.style.right = "auto";
    const edgeHeight = nextSide === "top" || nextSide === "bottom"
      ? EDGE_DOCK_TOP_BOTTOM_HEIGHT
      : EDGE_DOCK_SIDE_HEIGHT;
    host.style.top = nextSide === "top" ? "0px" : `${Math.max(0, window.innerHeight - edgeHeight)}px`;
    updatePeek();
  }

  function undockTo(left: number, top: number): void {
    edgeDocked = false;
    host.style.top = `${clampTop(top)}px`;
    host.style.left = `${clampLeft(left)}px`;
    host.style.right = "auto";
    updatePeek();
  }

  function settleAfterDrag(): void {
    const rect = host.getBoundingClientRect();

    const candidates: Array<{ side: DockSide; gap: number }> = [
      { side: "left", gap: rect.left },
      { side: "right", gap: window.innerWidth - (rect.left + rect.width) },
      { side: "top", gap: rect.top },
      { side: "bottom", gap: window.innerHeight - (rect.top + rect.height) },
    ];
    candidates.sort((a, b) => a.gap - b.gap);

    const nearest = candidates[0];
    if (nearest && nearest.gap <= DOCK_EDGE_SNAP_DISTANCE) {
      dockToEdge(nearest.side, rect.left, rect.top);
    } else {
      undockTo(rect.left, rect.top);
    }

    scheduleDockStateSave();
  }

  function applyDragFrame(): void {
    dragRAF = 0;
    dragOffsetX = pendingDx;
    dragOffsetY = pendingDy;
    renderHostTransform();
  }

  function scheduleDockStateSave(): void {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
    }
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      const nextState: FloatingDockState = {
        side,
        top: readCurrentTop(),
        expanded: false,
        edgeDocked,
        left: readCurrentLeft(),
      };
      chrome.storage.local.set({ [FLOATING_DOCK_STORAGE_KEY]: nextState });
    }, 120);
  }

  async function restoreDockState(): Promise<void> {
    const stored = await new Promise<Partial<FloatingDockState> | null>((resolve) => {
      chrome.storage.local.get([FLOATING_DOCK_STORAGE_KEY], (result) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        const value = result[FLOATING_DOCK_STORAGE_KEY];
        if (!value || typeof value !== "object") {
          resolve(null);
          return;
        }
        resolve(value as Partial<FloatingDockState>);
      });
    });

    if (!stored) {
      const defaultLeft = getDefaultUndockedLeft();
      const defaultTop = Math.round(window.innerHeight * 0.38);
      undockTo(defaultLeft, defaultTop);
      return;
    }

    if (stored.side === "left" || stored.side === "right" || stored.side === "top" || stored.side === "bottom") {
      setSide(stored.side);
    }

    if (typeof stored.top === "number" && Number.isFinite(stored.top)) {
      host.style.top = `${clampTop(stored.top)}px`;
    }

    const top = typeof stored.top === "number" && Number.isFinite(stored.top)
      ? stored.top
      : Math.round(window.innerHeight * 0.38);
    const left = typeof stored.left === "number" && Number.isFinite(stored.left)
      ? stored.left
      : getDefaultUndockedLeft();

    if (stored.edgeDocked) {
      dockToEdge(side, left, top);
    } else {
      undockTo(left, top);
    }

    setExpanded(false, false);
  }

  function finishPointerInteraction(): void {
    if (!pointerActive) return;

    window.removeEventListener("pointermove", handleDragPointerMove, true);
    window.removeEventListener("pointerup", handleDragPointerFinish, true);
    window.removeEventListener("pointercancel", handleDragPointerFinish, true);

    const wasDragging = dragging;

    if (dragRAF) {
      window.cancelAnimationFrame(dragRAF);
      dragRAF = 0;
    }

    if (activePointerId !== null && compactBtn.hasPointerCapture(activePointerId)) {
      compactBtn.releasePointerCapture(activePointerId);
    }

    pointerActive = false;
    activePointerId = null;
    dragging = false;
    pendingUndockFromEdge = false;
    dragDistance = 0;
    host.style.transition = hostTransition;
    wrap.classList.remove("mode-dragging");

    if (wasDragging) {
      const finalLeft = dragOriginX + pendingDx;
      const finalTop = dragOriginY + pendingDy;
      dragOffsetX = 0;
      dragOffsetY = 0;
      renderHostTransform();
      moveTo(finalLeft, finalTop);
      settleAfterDrag();
      return;
    }

    dragOffsetX = 0;
    dragOffsetY = 0;
    updatePeek();
  }

  function handleDragPointerMove(event: PointerEvent): void {
    if (!pointerActive || event.pointerId !== activePointerId) return;

    const dx = event.clientX - dragStartX;
    const dy = event.clientY - dragStartY;
    pendingDx = dx;
    pendingDy = dy;
    dragDistance = Math.hypot(dx, dy);

    if (!dragging && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
      dragging = true;
      if (pendingUndockFromEdge) {
        edgeDocked = false;
        const current = getRect();
        host.style.left = `${clampLeft(current.x)}px`;
        host.style.right = "auto";
        pendingUndockFromEdge = false;
      }
      setExpanded(false);
    }

    if (!dragging) return;

    if (!dragRAF) {
      dragRAF = window.requestAnimationFrame(applyDragFrame);
    }
  }

  function handleDragPointerFinish(event: PointerEvent): void {
    if (event.pointerId !== activePointerId) return;
    finishPointerInteraction();
  }

  async function refreshFloatingStatus(): Promise<void> {
    const collectability = resolveSmartFillCollectability();
    latestCollectabilityText = collectability.text;
    latestCollectabilityTone = collectability.tone;
    syncPanelSummaryText();
  }

  function loadThemePreference(): void {
    chrome.storage.local.get([POPUP_UI_SETTINGS_KEY], (result) => {
      const settings = (result[POPUP_UI_SETTINGS_KEY] || {}) as PopupUiSettings;
      const nextTheme = settings.theme;
      if (nextTheme === "light" || nextTheme === "dark" || nextTheme === "system") {
        themePreference = nextTheme;
      } else {
        themePreference = DEFAULT_UI_THEME;
      }
      applyDockTheme();
    });
  }

  function loadShortcutPreference(): void {
    chrome.storage.local.get([SHORTCUT_SETTINGS_KEY], (result) => {
      const raw = (result[SHORTCUT_SETTINGS_KEY] || {}) as Partial<ShortcutSettings>;
      shortcutSettings = {
        settings: normalizeShortcutString(raw.settings || DEFAULT_SHORTCUT_SETTINGS.settings),
      };
    });
  }

  function handleShortcutAction(action: keyof ShortcutSettings): void {
    if (action === "settings") {
      openSettingsPage();
    }
  }

  function handleShortcutKeydown(event: KeyboardEvent): void {
    if (isEditableTarget(event.target)) return;

    const pressed = eventToShortcut(event);
    if (!pressed) return;

    const settingsShortcut = normalizeShortcutString(shortcutSettings.settings);

    if (pressed === settingsShortcut) {
      event.preventDefault();
      handleShortcutAction("settings");
    }
  }

  darkMedia.addEventListener("change", () => {
    if (themePreference === "system") {
      applyDockTheme();
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;

    if (changes[POPUP_UI_SETTINGS_KEY]) {
      const next = changes[POPUP_UI_SETTINGS_KEY].newValue as PopupUiSettings | undefined;
      const nextTheme = next?.theme;
      if (nextTheme === "light" || nextTheme === "dark" || nextTheme === "system") {
        themePreference = nextTheme;
      } else {
        themePreference = DEFAULT_UI_THEME;
      }
      applyDockTheme();
    }

    if (changes[SHORTCUT_SETTINGS_KEY]) {
      loadShortcutPreference();
    }
  });

  compactBtn.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("button[data-action]")) return;
    if (event.button !== 0) return;
    event.preventDefault();

    pointerActive = true;
    activePointerId = event.pointerId;
    dragging = false;
    dragDistance = 0;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    const pos = getRect();
    dragOriginX = pos.x;
    dragOriginY = pos.y;
    pendingUndockFromEdge = edgeDocked;

    wrap.classList.add("mode-dragging");
    host.style.transition = "none";
    compactBtn.setPointerCapture(event.pointerId);
    window.addEventListener("pointermove", handleDragPointerMove, true);
    window.addEventListener("pointerup", handleDragPointerFinish, true);
    window.addEventListener("pointercancel", handleDragPointerFinish, true);
  });

  compactBtn.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLButtonElement>("button[data-action]")?.dataset.action;
    if (!action) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    if (action === "open-drawer") {
      toggleDrawer("cart");
      return;
    }

    if (action === "toggle-panel") {
      setExpanded(!expanded);
    }
  });

  compactBtn.addEventListener("lostpointercapture", (event) => {
    if (event.pointerId !== activePointerId) return;
    finishPointerInteraction();
  });

  wrap.addEventListener("mouseenter", () => {
    hovering = true;
    updatePeek();
    if (expanded) {
      void refreshFloatingStatus();
    }
  });

  wrap.addEventListener("mouseleave", () => {
    hovering = false;
    updatePeek();
  });

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!expanded) return;
      const eventPath = typeof event.composedPath === "function" ? event.composedPath() : [];
      if (eventPath.includes(host)) return;
      setExpanded(false);
    },
    true,
  );

  window.addEventListener("resize", () => {
    const currentTop = readCurrentTop();
    const currentLeft = readCurrentLeft();
    if (edgeDocked) {
      dockToEdge(side, currentLeft, currentTop);
      return;
    }

    undockTo(currentLeft, currentTop);
  });

  window.addEventListener("beforeunload", () => {
    pendingHighlighter.clear();
  });

  document.addEventListener("keydown", handleShortcutKeydown, true);

  document.body.appendChild(host);

  void restoreDockState();
  loadThemePreference();
  loadShortcutPreference();
  updatePeek();
  void loadApplySession();
  void flushPendingReceipts();
  window.addEventListener("online", () => { void flushPendingReceipts(); });
  // Defer DOM field scanning until the user actually expands the floating panel
  // so idle pages never pay synchronous DOM-walk overhead at page load.
}

function run(): void {
  createFloatingDock();
}

let refreshTimer: number | null = null;

function scheduleRun(): void {
  if (document.getElementById(FLOATING_DOCK_ID)) return;
  if (refreshTimer !== null) {
    window.clearTimeout(refreshTimer);
  }
  refreshTimer = window.setTimeout(() => {
    run();
    refreshTimer = null;
  }, 220);
}

function init(): void {
  if (!shouldMountFloatingDock(window.location, document)) return;
  run();

  // Only watch direct children of document.body (no subtree: true!) so high-frequency
  // SPA / video / streaming DOM mutations inside the page trigger ZERO observer callbacks.
  const observer = new MutationObserver(() => {
    if (!document.getElementById(FLOATING_DOCK_ID)) {
      scheduleRun();
    }
  });

  if (document.body) {
    observer.observe(document.body, { childList: true });
    window.addEventListener("pagehide", () => {
      observer.disconnect();
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    }, { once: true });
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

// OfferU web page only: carry its model calls through the extension instead of the Worker relay.
try {
  installLlmBridge(window, {
    connect: (info) => chrome.runtime.connect(info),
    sendMessage: (message, callback) => chrome.runtime.sendMessage(message, callback),
    lastError: () => chrome.runtime.lastError,
  });
} catch {
  // extension context gone (reloaded); the page keeps using its own fallback
}

// OfferU web page only: hand application emails to the user's webmail tab (compose-fill, never send)
// and receive the mails the user hands over with 「交给 OfferU」.
try {
  installMailBridge(window, {
    sendMessage: (message, callback) => chrome.runtime.sendMessage(message, callback),
    lastError: () => chrome.runtime.lastError,
    onMessage: (listener) => chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!listener(message)) return undefined;
      sendResponse({ ok: true });
      return undefined;
    }),
  });
} catch {
  // extension context gone (reloaded)
}

// OfferU web page only (local-web): background forwards SmartFill profile reads, submission
// receipts and board activity sync here; this content script bridges them to the page window
// where ExtensionMailInbox.tsx handles them via the page's IndexedDB backend.
if (window.top === window && isOfferUOrigin(window.location.origin)) {
  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id) return undefined;
      const pending = serveLocalWebBridgeRuntimeMessage(window as unknown as LocalWebBridgeWindow, message);
      if (!pending) return undefined;
      pending.then(
        (reply) => sendResponse(reply),
        (error) => sendResponse({ ok: false, error: safeExtensionError(error, "网页版 OfferU 桥接失败") }),
      );
      return true;
    });
  } catch {
    // extension context gone (reloaded)
  }
}
