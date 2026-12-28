// 逐字段填写浮层：灰色预览 + 单项「填入」+ 批量 + 逐项撤销。
// 只挂一个 Shadow DOM 宿主，不往表单 DOM 插节点；字段位置用 getBoundingClientRect 跟随。
import type { CriticalPlanItem, CriticalSmartFillPlan, ScannedField } from "../core/types.js";
import { readCurrentFieldValue } from "../core/critical-plan.js";
import { setNativeValue as applyNativeElementValue } from "../write/event-simulator.js";
import {
  dispatchRealmEvent,
  ownerDocumentOf,
  ownerWindowOf,
  tagNameOf,
} from "../shared/dom-utils.js";

export type FieldFillResult = { ok: boolean; message?: string };

export interface FieldOverlayHandlers {
  onFillField: (item: CriticalPlanItem) => Promise<FieldFillResult>;
  onRestoreField?: (item: CriticalPlanItem, value: string) => Promise<boolean>;
  onClose: () => void;
}

export type FieldSnapshot =
  | { kind: "input"; type: string; value: string; checked: boolean }
  | { kind: "textarea"; value: string }
  | { kind: "select"; value: string; index: number }
  | { kind: "editable"; text: string }
  | { kind: "other"; value: string };

interface ChipView {
  item: CriticalPlanItem;
  el: HTMLDivElement;
  fillBtn: HTMLButtonElement;
  undoBtn: HTMLButtonElement;
  stateEl: HTMLSpanElement;
  filled: boolean;
  manual: boolean;
}

const HOST_ID = "offeru-ext-field-overlay";
const CHIP_WIDTH = 264;

interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

/**
 * Map an element's client rect into the top-level viewport by accumulating
 * ancestor `frameElement.getBoundingClientRect()` offsets for same-origin frames.
 */
function getTopLevelRect(element: HTMLElement): ViewportRect {
  const own = element.getBoundingClientRect();
  let left = own.left;
  let top = own.top;
  const width = own.width;
  const height = own.height;
  let doc: Document | null = ownerDocumentOf(element);
  let guard = 0;
  while (doc && doc !== document && guard < 10) {
    let frame: Element | null = null;
    try {
      frame = doc.defaultView?.frameElement ?? null;
    } catch {
      frame = null;
    }
    if (!frame) break;
    const frameRect = frame.getBoundingClientRect();
    left += frameRect.left;
    top += frameRect.top;
    doc = frame.ownerDocument ?? null;
    guard += 1;
  }
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  applyNativeElementValue(element, value);
  dispatchRealmEvent(element, "input", { bubbles: true });
  dispatchRealmEvent(element, "change", { bubbles: true });
}

function setNativeChecked(element: HTMLInputElement, checked: boolean): void {
  try {
    const win = ownerWindowOf(element) as unknown as { HTMLInputElement?: typeof HTMLInputElement };
    const proto = win.HTMLInputElement?.prototype ?? Object.getPrototypeOf(element);
    const setter = Object.getOwnPropertyDescriptor(proto, "checked")?.set;
    if (setter) setter.call(element, checked);
    else element.checked = checked;
  } catch {
    try { element.checked = checked; } catch { /* ignore */ }
  }
  dispatchRealmEvent(element, "change", { bubbles: true });
}

export function captureFieldState(field: ScannedField): FieldSnapshot {
  const element = field.element;
  const tag = tagNameOf(element);
  if (tag === "INPUT") {
    const input = element as HTMLInputElement;
    return { kind: "input", type: input.type, value: input.value, checked: input.checked };
  }
  if (tag === "TEXTAREA") {
    return { kind: "textarea", value: (element as HTMLTextAreaElement).value };
  }
  if (tag === "SELECT") {
    const select = element as HTMLSelectElement;
    return { kind: "select", value: select.value, index: select.selectedIndex };
  }
  if (element.isContentEditable) {
    return { kind: "editable", text: element.innerText || element.textContent || "" };
  }
  return { kind: "other", value: readCurrentFieldValue(field) };
}

export function restoreFieldState(field: ScannedField, snapshot: FieldSnapshot): boolean {
  const element = field.element;
  const tag = tagNameOf(element);
  try {
    if (snapshot.kind === "input" && tag === "INPUT") {
      const input = element as HTMLInputElement;
      setNativeValue(input, snapshot.value);
      if (snapshot.type === "checkbox" || snapshot.type === "radio") {
        setNativeChecked(input, snapshot.checked);
      }
      return true;
    }
    if (snapshot.kind === "textarea" && tag === "TEXTAREA") {
      setNativeValue(element as HTMLTextAreaElement, snapshot.value);
      return true;
    }
    if (snapshot.kind === "select" && tag === "SELECT") {
      const select = element as HTMLSelectElement;
      applyNativeElementValue(select, snapshot.value);
      if (select.value !== snapshot.value) {
        select.selectedIndex = snapshot.index >= 0 ? snapshot.index : -1;
      } else if (snapshot.value === "" && snapshot.index >= 0 && select.selectedIndex !== snapshot.index) {
        const candidate = select.options[snapshot.index];
        if (candidate && candidate.value === "") select.selectedIndex = snapshot.index;
      }
      dispatchRealmEvent(select, "input", { bubbles: true });
      dispatchRealmEvent(select, "change", { bubbles: true });
      return true;
    }
    if (snapshot.kind === "editable" && element.isContentEditable) {
      try { element.focus({ preventScroll: true }); } catch { /* ignore */ }
      let replaced = false;
      try {
        const doc = ownerDocumentOf(element);
        replaced = Boolean(doc.execCommand?.("selectAll", false, undefined) && doc.execCommand?.("insertText", false, snapshot.text));
      } catch {
        replaced = false;
      }
      if (!replaced) {
        element.textContent = snapshot.text;
        dispatchRealmEvent(element, "input", { bubbles: true });
      }
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function sourceLabel(item: CriticalPlanItem): string {
  if (item.candidate.source === "ai") return "AI";
  if (item.candidate.source === "field-map") return "字段映射";
  return "档案";
}

function previewText(item: CriticalPlanItem): string {
  const value = item.valuePreview || item.candidate.value;
  if (!value) return "（空）";
  return value.length > 34 ? `${value.slice(0, 34)}…` : value;
}

function createChip(item: CriticalPlanItem): ChipView {
  const el = document.createElement("div");
  el.className = "offeru-chip";
  el.dataset.fieldId = item.field.fieldId;

  const main = document.createElement("div");
  main.className = "offeru-chip-main";

  const label = document.createElement("div");
  label.className = "offeru-chip-label";
  label.textContent = item.label || item.field.label || "字段";

  const preview = document.createElement("div");
  preview.className = "offeru-chip-preview";
  const prefix = item.field.controlType === "select" || item.field.controlType === "radio"
    ? "将选择："
    : "将填写：";
  preview.textContent = prefix + previewText(item);

  const source = document.createElement("span");
  source.className = "offeru-chip-source";
  source.textContent = sourceLabel(item);
  preview.appendChild(source);

  main.append(label, preview);

  const fillBtn = document.createElement("button");
  fillBtn.type = "button";
  fillBtn.className = "offeru-chip-fill";
  fillBtn.dataset.action = "fill";
  fillBtn.textContent = "填入";

  const undoBtn = document.createElement("button");
  undoBtn.type = "button";
  undoBtn.className = "offeru-chip-undo";
  undoBtn.dataset.action = "undo";
  undoBtn.textContent = "撤销";
  undoBtn.hidden = true;

  const stateEl = document.createElement("span");
  stateEl.className = "offeru-chip-state";

  el.append(main, fillBtn, undoBtn, stateEl);
  // 预览只是提示；点卡片本身也可以填入，但按钮是主入口。
  el.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest(".offeru-chip-fill")) return;
    if (target.closest(".offeru-chip-undo")) return;
    fillBtn.click();
  });

  return { item, el, fillBtn, undoBtn, stateEl, filled: false, manual: false };
}

function snapshotValue(snapshot: FieldSnapshot): string {
  if (snapshot.kind === "input" || snapshot.kind === "textarea" || snapshot.kind === "select" || snapshot.kind === "other") {
    return snapshot.value;
  }
  return snapshot.text;
}

export class FieldOverlay {
  private host: HTMLDivElement | null = null;
  private root: ShadowRoot | null = null;
  private plan: CriticalSmartFillPlan | null = null;
  private handlers: FieldOverlayHandlers | null = null;
  private chips = new Map<string, ChipView>();
  private snapshots = new Map<string, FieldSnapshot>();
  private toolbarTitle: HTMLSpanElement | null = null;
  private fillAllBtn: HTMLButtonElement | null = null;
  private undoAllBtn: HTMLButtonElement | null = null;
  private spot: HTMLDivElement | null = null;
  private progress: HTMLDivElement | null = null;
  /** Field the highlight sits behind: the chip under the pointer, or the field being written. */
  private active: string | null = null;
  private busy = false;
  private rafId = 0;
  private readonly onViewportChange = () => this.schedulePosition();

  isVisible(): boolean {
    return this.host !== null;
  }

  show(plan: CriticalSmartFillPlan, handlers: FieldOverlayHandlers): void {
    this.hide();
    this.plan = plan;
    this.handlers = handlers;

    const host = document.createElement("div");
    host.id = HOST_ID;
    host.style.cssText = [
      "all: initial",
      "position: fixed",
      "inset: 0",
      "z-index: 2147483647",
      "pointer-events: none",
      "display: block",
    ].join(";");
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    // v3 Glass（docs/design/visual-system.md）：磨砂浮层 + 墨黑胶囊主按钮 + 浅底圆点状态。
    // 当前字段背后有一块高光（.offeru-spot），在字段之间平移变形而不是每次重画（Inspora「fluid tooltip」）。
    // Shadow DOM 读不到网页版的 Token，这里在 :host 上按 design-tokens.css 抄一份用到的。
    style.textContent = `
      :host {
        all: initial;
        --ink: #1d1d1f; --text-2: #52555d; --text-3: #70737b;
        --glass: rgba(255,255,255,.94); --field: rgba(15,23,42,.04);
        --capsule-shadow: 0 0 0 .5px rgba(15,23,42,.065), 0 1px 2px rgba(15,23,42,.05), 0 3px 8px -2px rgba(15,23,42,.05);
        /* 圆角 / 阴影与网页版 design-tokens.css v3.2 同名同值 */
        --ou-radius-control: 10px; --ou-radius-card: 12px; --ou-radius-floating: 14px;
        --ou-elev-menu: 0 0 0 1.5px #23252a, 0 4px 0 rgba(32,34,38,.14), 0 16px 32px -8px rgba(32,34,38,.14);
        --ou-shadow-card-raised: 0 0 0 1.5px #23252a, 0 3px 0 rgba(32,34,38,.10);
        --ou-elev-2-hover: 0 0 0 1.5px #23252a, 0 4px 0 rgba(32,34,38,.16);
        --green-bg: #e0f5e8; --green-dot: #42b872; --green-text: #1c6538;
        --red-bg: #ffe5e5; --red-dot: #ef6b6b; --red-text: #a32c2c;
        --fast: 120ms; --base: 200ms; --glide: 300ms;
        --ease: cubic-bezier(.2,0,0,1); --spring: cubic-bezier(.2,.9,.25,1.2);
        --font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      @media (prefers-reduced-motion: reduce) { :host { --fast: 0ms; --base: 0ms; --glide: 0ms; } }
      .offeru-spot {
        position: fixed; left: 0; top: 0; width: 0; height: 0; box-sizing: border-box;
        border-radius: var(--ou-radius-card); background: rgba(201,214,242,.22);
        box-shadow: 0 0 0 4px rgba(201,214,242,.6), 0 8px 24px rgba(60,50,80,.08);
        opacity: 0; pointer-events: none;
        transition: transform var(--glide) var(--spring), width var(--glide) var(--spring),
          height var(--glide) var(--spring), opacity var(--base) var(--ease);
      }
      .offeru-spot.is-on { opacity: 1; }
      .offeru-toolbar {
        position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
        display: flex; align-items: center; gap: 6px;
        padding: 6px 6px 6px 16px; border-radius: var(--ou-radius-floating);
        background: var(--glass); -webkit-backdrop-filter: blur(24px) saturate(170%); backdrop-filter: blur(24px) saturate(170%);
        box-shadow: inset 0 1px 0 rgba(255,255,255,.7), var(--ou-elev-menu);
        color: var(--ink); font: 13px/1.4 var(--font);
        pointer-events: auto; max-width: calc(100vw - 24px);
        animation: offeru-rise var(--glide) var(--spring) both;
      }
      .offeru-toolbar-info { display: flex; flex-direction: column; gap: 5px; margin-right: 8px; min-width: 120px; }
      .offeru-toolbar-title { color: var(--ink); font-weight: 600; white-space: nowrap; }
      .offeru-progress { display: flex; gap: 3px; }
      .offeru-progress i {
        flex: 1; height: 4px; min-width: 6px; border-radius: 999px; background: rgba(60,50,80,.1);
        transition: background-color var(--base) var(--ease);
      }
      .offeru-progress i.is-filled { background: var(--green-dot); }
      .offeru-progress i.is-failed { background: var(--red-dot); }
      .offeru-progress i.is-busy { background: var(--ink); animation: offeru-pulse 900ms var(--ease) infinite alternate; }
      .offeru-toolbar button {
        font: inherit; font-weight: 600; border: 0; border-radius: var(--ou-radius-control); padding: 7px 14px; cursor: pointer;
        background: transparent; color: var(--text-2);
        transition: background-color var(--fast) var(--ease), transform var(--fast) var(--ease), box-shadow var(--fast) var(--ease);
      }
      .offeru-toolbar button:hover:not(:disabled) { background: #fff; color: var(--ink); box-shadow: var(--capsule-shadow); }
      .offeru-toolbar button:active:not(:disabled) { transform: scale(.96); }
      .offeru-toolbar button.primary { background: var(--ink); color: #fff; }
      .offeru-toolbar button.primary:hover:not(:disabled) { background: #000; color: #fff; }
      .offeru-toolbar button:disabled { opacity: .4; cursor: default; }
      .offeru-chip {
        position: fixed; left: 0; top: 0; width: ${CHIP_WIDTH}px; box-sizing: border-box;
        display: flex; align-items: center; gap: 8px;
        padding: 8px 8px 8px 12px; border-radius: var(--ou-radius-card);
        background: var(--glass); -webkit-backdrop-filter: blur(24px) saturate(170%); backdrop-filter: blur(24px) saturate(170%);
        box-shadow: inset 0 1px 0 rgba(255,255,255,.7), var(--ou-shadow-card-raised);
        color: var(--ink); font: 12px/1.4 var(--font);
        pointer-events: auto; cursor: pointer;
        transition: transform var(--glide) var(--spring), box-shadow var(--base) var(--ease);
      }
      .offeru-chip { animation: offeru-pop var(--glide) var(--spring) both; animation-delay: calc(var(--i, 0) * 35ms); }
      .offeru-chip.is-active { box-shadow: inset 0 1px 0 rgba(255,255,255,.7), var(--ou-elev-2-hover); }
      .offeru-chip-main { min-width: 0; flex: 1; }
      .offeru-chip-label { color: var(--text-3); font-size: 11px; margin-bottom: 1px; }
      .offeru-chip-preview { color: var(--ink); font-weight: 500; overflow-wrap: anywhere; }
      .offeru-chip-source {
        display: inline-block; margin-left: 6px; padding: 0 7px; border-radius: 999px; background: var(--field);
        color: var(--text-2); font-size: 10px; font-weight: 500; white-space: nowrap; vertical-align: 1px;
      }
      .offeru-chip-fill, .offeru-chip-undo {
        flex: none; font: inherit; font-size: 11px; font-weight: 600; line-height: 1;
        padding: 7px 11px; border: 0; border-radius: 999px; cursor: pointer;
        transition: background-color var(--fast) var(--ease), transform var(--fast) var(--ease);
      }
      .offeru-chip-fill { background: var(--ink); color: #fff; }
      .offeru-chip-fill:hover:not(:disabled) { background: #000; }
      .offeru-chip-undo { background: #fff; color: var(--text-2); box-shadow: var(--capsule-shadow); }
      .offeru-chip-fill:active:not(:disabled), .offeru-chip-undo:active:not(:disabled) { transform: scale(.94); }
      .offeru-chip-fill:disabled, .offeru-chip-undo:disabled { opacity: .4; cursor: default; }
      .offeru-chip-state:empty { display: none; }
      .offeru-chip-state {
        flex: none; max-width: 80px; padding: 2px 8px 2px 15px; border-radius: 999px; position: relative;
        background: var(--field); color: var(--text-2); font-size: 11px; font-weight: 600;
      }
      .offeru-chip-state::before {
        content: ""; position: absolute; left: 6px; top: 50%; width: 5px; height: 5px; margin-top: -2.5px;
        border-radius: 50%; background: currentColor; opacity: .7;
      }
      .offeru-chip.is-filled .offeru-chip-state { background: var(--green-bg); color: var(--green-text); animation: offeru-pop var(--base) var(--spring); }
      .offeru-chip.is-failed .offeru-chip-state { background: var(--red-bg); color: var(--red-text); }
      @keyframes offeru-pop { from { opacity: 0; scale: .92; } to { opacity: 1; scale: 1; } }
      @keyframes offeru-rise { from { opacity: 0; translate: 0 10px; } to { opacity: 1; translate: 0 0; } }
      @keyframes offeru-pulse { from { opacity: .45; } to { opacity: 1; } }
    `;
    root.appendChild(style);

    this.spot = document.createElement("div");
    this.spot.className = "offeru-spot";
    root.appendChild(this.spot);

    const toolbar = document.createElement("div");
    toolbar.className = "offeru-toolbar";
    const info = document.createElement("div");
    info.className = "offeru-toolbar-info";
    this.toolbarTitle = document.createElement("span");
    this.toolbarTitle.className = "offeru-toolbar-title";
    this.progress = document.createElement("div");
    this.progress.className = "offeru-progress";
    for (let index = 0; index < plan.items.length; index += 1) this.progress.appendChild(document.createElement("i"));
    info.append(this.toolbarTitle, this.progress);
    this.fillAllBtn = document.createElement("button");
    this.fillAllBtn.type = "button";
    this.fillAllBtn.className = "primary";
    this.fillAllBtn.dataset.action = "fill-all";
    this.fillAllBtn.textContent = "填写本页";
    this.undoAllBtn = document.createElement("button");
    this.undoAllBtn.type = "button";
    this.undoAllBtn.dataset.action = "undo-all";
    this.undoAllBtn.textContent = "撤销全部";
    this.undoAllBtn.disabled = true;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.dataset.action = "close";
    closeBtn.textContent = "关闭";
    toolbar.append(info, this.fillAllBtn, this.undoAllBtn, closeBtn);
    root.appendChild(toolbar);

    for (const [index, item] of plan.items.entries()) {
      const chip = createChip(item);
      chip.el.style.setProperty("--i", String(index));
      chip.el.addEventListener("pointerenter", () => this.setActive(item.field.fieldId));
      chip.el.addEventListener("pointerleave", () => this.setActive(null));
      const fieldId = item.field.fieldId;
      this.snapshots.set(fieldId, captureFieldState(item.field));
      chip.fillBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        void this.fillOne(item);
      });
      chip.undoBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (this.busy) return;
        void this.undoOne(item);
      });
      this.chips.set(fieldId, chip);
      root.appendChild(chip.el);
    }

    this.fillAllBtn.addEventListener("click", () => void this.fillAll());
    this.undoAllBtn.addEventListener("click", () => void this.undoAll());
    closeBtn.addEventListener("click", () => this.handlers?.onClose());

    (document.documentElement || document.body).appendChild(host);
    this.host = host;
    this.root = root;
    this.updateToolbar();
    window.addEventListener("scroll", this.onViewportChange, true);
    window.addEventListener("resize", this.onViewportChange, true);
    this.position();
    this.schedulePosition();
  }

  hide(): void {
    window.removeEventListener("scroll", this.onViewportChange, true);
    window.removeEventListener("resize", this.onViewportChange, true);
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.host?.remove();
    this.host = null;
    this.root = null;
    this.plan = null;
    this.handlers = null;
    this.chips.clear();
    this.snapshots.clear();
    this.toolbarTitle = null;
    this.spot = null;
    this.progress = null;
    this.active = null;
    this.fillAllBtn = null;
    this.undoAllBtn = null;
    this.busy = false;
  }

  private schedulePosition(): void {
    if (!this.host || this.rafId) return;
    if (typeof requestAnimationFrame !== "function") {
      this.position();
      return;
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.position();
    });
  }

  private position(): void {
    if (!this.host) return;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    for (const chip of this.chips.values()) {
      const element = chip.item.field.element;
      if (!element?.isConnected) {
        chip.el.style.display = "none";
        continue;
      }
      const rect = getTopLevelRect(element);
      const visible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < viewportHeight
        && rect.right > 0 && rect.left < viewportWidth;
      if (!visible) {
        chip.el.style.display = "none";
        continue;
      }
      chip.el.style.display = "flex";
      let left = rect.right + 8;
      if (left + CHIP_WIDTH > viewportWidth - 8) {
        left = rect.left - CHIP_WIDTH - 8;
      }
      left = Math.max(8, Math.min(viewportWidth - CHIP_WIDTH - 8, left));
      const top = Math.max(8, Math.min(viewportHeight - 72, rect.top + Math.min(8, Math.max(0, rect.height / 2 - 14))));
      chip.el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    }
    this.positionSpot();
  }

  private setActive(fieldId: string | null): void {
    if (this.active === fieldId) return;
    this.active = fieldId;
    for (const [id, chip] of this.chips) chip.el.classList.toggle("is-active", id === fieldId);
    this.positionSpot();
  }

  private positionSpot(): void {
    if (!this.spot) return;
    const element = this.active ? this.chips.get(this.active)?.item.field.element : null;
    const rect = element?.isConnected ? getTopLevelRect(element) : null;
    if (!rect || rect.width === 0 || rect.height === 0) {
      this.spot.classList.remove("is-on");
      return;
    }
    const pad = 4;
    this.spot.style.transform = `translate(${Math.round(rect.left - pad)}px, ${Math.round(rect.top - pad)}px)`;
    this.spot.style.width = `${Math.round(rect.width + pad * 2)}px`;
    this.spot.style.height = `${Math.round(rect.height + pad * 2)}px`;
    this.spot.classList.add("is-on");
  }

  private updateProgress(): void {
    if (!this.progress) return;
    const marks = Array.from(this.progress.children);
    Array.from(this.chips.values()).forEach((chip, index) => {
      const mark = marks[index];
      if (!mark) return;
      mark.classList.toggle("is-filled", chip.filled);
      mark.classList.toggle("is-failed", !chip.filled && chip.el.classList.contains("is-failed"));
      mark.classList.toggle("is-busy", !chip.filled && chip.stateEl.textContent === "填写中…");
    });
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    for (const chip of this.chips.values()) {
      chip.fillBtn.disabled = busy || chip.filled;
      chip.undoBtn.disabled = busy || !chip.filled || chip.manual;
    }
    if (this.fillAllBtn) this.fillAllBtn.disabled = busy;
    if (this.undoAllBtn) {
      this.undoAllBtn.disabled = busy || !Array.from(this.chips.values()).some((chip) => chip.filled);
    }
  }

  private updateToolbar(): void {
    if (!this.toolbarTitle) return;
    const total = this.chips.size;
    const filled = Array.from(this.chips.values()).filter((chip) => chip.filled).length;
    this.toolbarTitle.textContent = filled > 0
      ? `OfferU · 已填 ${filled}/${total} 项`
      : `OfferU · 本页可填 ${total} 项`;
    if (this.undoAllBtn) this.undoAllBtn.disabled = this.busy || filled === 0;
    this.updateProgress();
  }

  private async fillOne(item: CriticalPlanItem): Promise<void> {
    if (this.busy) return;
    const chip = this.chips.get(item.field.fieldId);
    if (!chip || chip.filled || !this.handlers) return;
    this.setBusy(true);
    chip.stateEl.textContent = "填写中…";
    this.setActive(item.field.fieldId);
    this.updateProgress();
    try {
      const result = await this.handlers.onFillField(item);
      if (result.ok) {
        chip.filled = true;
        chip.manual = false;
        chip.el.classList.add("is-filled");
        chip.stateEl.textContent = "已填";
        chip.fillBtn.hidden = true;
        chip.undoBtn.hidden = false;
      } else {
        chip.el.classList.add("is-failed");
        chip.stateEl.textContent = result.message || "失败";
      }
    } catch (error) {
      chip.el.classList.add("is-failed");
      chip.stateEl.textContent = error instanceof Error ? error.message : "失败";
    } finally {
      this.setBusy(false);
      this.updateToolbar();
      this.schedulePosition();
    }
  }

  private async fillAll(): Promise<void> {
    if (this.busy || !this.plan) return;
    this.setBusy(true);
    if (this.toolbarTitle) this.toolbarTitle.textContent = `OfferU · 正在填写 0/${this.chips.size}`;
    let done = 0;
    for (const chip of Array.from(this.chips.values())) {
      if (chip.filled) {
        done += 1;
        continue;
      }
      const item = chip.item;
      chip.stateEl.textContent = "填写中…";
      this.setActive(item.field.fieldId);
      this.updateProgress();
      try {
        const result = await this.handlers?.onFillField(item);
        if (result?.ok) {
          chip.filled = true;
          chip.el.classList.add("is-filled");
          chip.stateEl.textContent = "已填";
          chip.fillBtn.hidden = true;
          chip.undoBtn.hidden = false;
        } else {
          chip.el.classList.add("is-failed");
          chip.stateEl.textContent = result?.message || "失败";
        }
      } catch {
        chip.el.classList.add("is-failed");
        chip.stateEl.textContent = "失败";
      }
      done += 1;
      this.updateProgress();
      if (this.toolbarTitle) this.toolbarTitle.textContent = `OfferU · 正在填写 ${done}/${this.chips.size}`;
    }
    this.setActive(null);
    this.setBusy(false);
    this.updateToolbar();
    this.schedulePosition();
  }

  private async undoOne(item: CriticalPlanItem): Promise<void> {
    const chip = this.chips.get(item.field.fieldId);
    const snapshot = this.snapshots.get(item.field.fieldId);
    if (!chip || !snapshot || !chip.filled || chip.manual) return;
    let restored = restoreFieldState(item.field, snapshot);
    if (!restored && this.handlers?.onRestoreField) {
      restored = await this.handlers.onRestoreField(item, snapshotValue(snapshot));
    }
    if (!restored) {
      chip.manual = true;
      chip.undoBtn.disabled = true;
      chip.stateEl.textContent = "需手动撤销";
      return;
    }
    chip.filled = false;
    chip.manual = false;
    chip.el.classList.remove("is-filled", "is-failed");
    chip.fillBtn.hidden = false;
    chip.undoBtn.hidden = true;
    chip.stateEl.textContent = "";
    this.updateToolbar();
    this.schedulePosition();
  }

  private async undoAll(): Promise<void> {
    if (this.busy) return;
    this.setBusy(true);
    for (const chip of Array.from(this.chips.values())) {
      await this.undoOne(chip.item);
    }
    this.setBusy(false);
    this.updateToolbar();
  }
}
