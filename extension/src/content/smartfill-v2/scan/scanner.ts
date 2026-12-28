// Field discovery orchestrator
// Query ONLY native controls + ARIA roles, never framework CSS classes
import type { ScannedField } from "../core/types.js";
import type { PageStructureConfig } from "../ats/adapters/adapter.interface.js";
import { expandEditableSections } from "./section-expander.js";
import { extractField, findRepeatItemRoot, resetFieldExtractorCaches } from "./field-extractor.js";
import { deduplicateFields, resetFieldIdCounter } from "./deduplicator.js";
import { resetStructureQueryCache } from "./page-structure-extractor.js";
import { logPipelineStage } from "../shared/logger.js";
import { normalizeText } from "../shared/text-utils.js";
import {
  escapeCssString,
  isHtmlElement,
  ownerDocumentOf,
  ownerWindowOf,
  tagNameOf,
} from "../shared/dom-utils.js";

// Native control elements — includes file inputs (hidden ones only when a visible trigger exists)
const NATIVE_CONTROL_SELECTOR = [
  'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"])',
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="radio"]',
  '[role="checkbox"]',
].join(",");

// Complex component hosts — framework-specific selector/date-picker/cascader containers.
// These are the visible interaction surfaces that users click on; their internal native
// elements (hidden inputs, display inputs) are not directly writable.
const COMPLEX_CONTROL_HOSTS = [
  // Ant Design
  ".ant-select", ".ant-picker", ".ant-cascader-picker", ".ant-radio-wrapper", ".ant-checkbox-wrapper",
  // Element UI
  ".el-select", ".el-date-editor", ".el-cascader", ".el-radio-group", ".el-checkbox-group",
  // Arco Design
  ".arco-select", ".arco-picker", ".arco-cascader",
  // Kuma
  ".kuma-select2", ".kuma-calendar-picker", ".kuma-calendar-picker-input", ".kuma-date-picker",
  // iView
  ".ivu-select", ".ivu-date-picker", ".ivu-cascader",
  // ATSX
  ".atsx-select", ".atsx-picker", ".atsx-cascader",
  // Brick
  ".brick-select", ".brick-date-picker", ".brick-cascader",
  // Fusion Next
  ".next-select", ".next-date-picker", ".next-cascader",
  // Feishu UD / Throne Biz
  ".ud__select", ".ud__picker-dateInput", ".throne-biz-date-range-picker-input", ".ud__cascader",
  // Beisen Phoenix / Bootstrap / custom ATS widgets
  ".phoenix-select", ".phoenix-datePicker", ".phoenix-radio-group",
  ".bootstrap-select", ".selectpicker",
  ".country-input", ".intlTelInput", ".selected-box",
  // Semi Design
  ".semi-select", ".semi-datepicker",
  // TDesign
  ".t-select", ".t-date-picker", ".t-cascader",
  // Generic roles
  '[role="listbox"]',
].join(",");

export interface ScannerOptions {
  adapter?: {
    containerSelector?: string;
    labelSelector?: string;
    sectionSelector?: string;
    sectionExpandSelectors?: Record<string, string>;
    editLabels?: string[];
    supportedFrameworks?: string[];
    pageStructure?: PageStructureConfig;
  };
  labelSelector?: string;
  containerSelector?: string;
  sectionSelector?: string;
  pageStructure?: PageStructureConfig;
  expandSections?: boolean;
  signal?: AbortSignal;
  stats?: { crossOriginIframeCount: number };
}

interface DocumentScope {
  doc: Document;
  scope: ParentNode;
  frameIndex: number;
}

interface CollectedScopes {
  scopes: DocumentScope[];
  crossOriginIframeCount: number;
}

function isDocumentNode(node: ParentNode): node is Document {
  try {
    return (node as Node).nodeType === 9;
  } catch {
    return false;
  }
}

function collectDocumentScopes(
  root: Document | HTMLElement,
  maxDepth = 2,
): CollectedScopes {
  const topDoc = isDocumentNode(root) ? root : ownerDocumentOf(root);
  const scopes: DocumentScope[] = [{ doc: topDoc, scope: root, frameIndex: 0 }];
  const visited = new Set<Document>([topDoc]);
  let nextFrameIndex = 1;
  let crossOriginIframeCount = 0;

  const topOrigin = (() => {
    try {
      return new URL(topDoc.URL || "about:blank").origin;
    } catch {
      return "null";
    }
  })();

  const isCrossOriginSrc = (frame: Element): boolean => {
    try {
      const raw = frame.getAttribute("src");
      if (!raw || raw === "about:blank" || raw.startsWith("javascript:")) return false;
      const frameOrigin = new URL(raw, topDoc.URL || "about:blank").origin;
      return topOrigin !== "null" && frameOrigin !== topOrigin;
    } catch {
      return false;
    }
  };

  const visit = (scope: ParentNode, depth: number): void => {
    if (depth >= maxDepth) return;
    let frames: Element[] = [];
    try {
      frames = Array.from(scope.querySelectorAll("iframe, frame"));
    } catch {
      frames = [];
    }
    for (const frame of frames) {
      if (isCrossOriginSrc(frame)) {
        crossOriginIframeCount += 1;
        continue;
      }
      let childDoc: Document | null = null;
      try {
        childDoc = (frame as HTMLIFrameElement).contentDocument ?? null;
      } catch {
        childDoc = null;
      }
      if (!childDoc) {
        crossOriginIframeCount += 1;
        continue;
      }
      if (visited.has(childDoc)) continue;
      visited.add(childDoc);
      scopes.push({
        doc: childDoc,
        scope: childDoc,
        frameIndex: nextFrameIndex,
      });
      nextFrameIndex += 1;
      visit(childDoc, depth + 1);
    }
  };

  visit(root, 0);
  return { scopes, crossOriginIframeCount };
}

/** Same-origin documents reachable from `root` (depth 0 = root, depth <= 2 iframes). */
export function reachableDocuments(
  root: Document | HTMLElement = document,
  depth = 2,
): Document[] {
  return collectDocumentScopes(root, depth).scopes.map((entry) => entry.doc);
}

export async function scanFields(
  root: Document | HTMLElement = document,
  options?: ScannerOptions,
): Promise<ScannedField[]> {
  resetFieldIdCounter();
  resetStructureQueryCache();
  resetFieldExtractorCaches();
  const { adapter, signal } = options || {};
  if (options?.stats) options.stats.crossOriginIframeCount = 0;

  // Phase 1: Expand dynamic sections
  if (options?.expandSections !== false) {
    logPipelineStage("expand", "展开可编辑区域");
    await expandEditableSections({
      editLabels: adapter?.editLabels,
      sectionExpandSelectors: adapter?.sectionExpandSelectors,
      signal,
    });
  }

  if (signal?.aborted) return [];

  const collected = collectDocumentScopes(root);
  if (options?.stats) {
    options.stats.crossOriginIframeCount = collected.crossOriginIframeCount;
  }

  // Phase 2: Query ONLY native controls (no framework CSS classes)
  logPipelineStage("scan", "扫描表单字段");
  const selector = buildControlSelector(options?.pageStructure || adapter?.pageStructure);
  let elementPairs: Array<{ element: HTMLElement; frameIndex: number }> = [];
  for (const { scope, frameIndex } of collected.scopes) {
    try {
      const nodeList = scope.querySelectorAll(selector);
      for (const node of Array.from(nodeList)) {
        if (isHtmlElement(node)) elementPairs.push({ element: node, frameIndex });
      }
    } catch { /* ignore document query errors */ }
  }

  // Phase 3: Deduplicate by element reference and collapse nested display inputs
  const seenElements = new Set<HTMLElement>();
  elementPairs = elementPairs.filter(({ element }) => {
    if (seenElements.has(element)) return false;
    seenElements.add(element);
    return true;
  });
  const frameIndexByElement = new Map<HTMLElement, number>();
  for (const pair of elementPairs) frameIndexByElement.set(pair.element, pair.frameIndex);
  let elements = preferComplexHosts(elementPairs.map((pair) => pair.element));

  // Phase 4: Filter visible elements (hidden file inputs stay when a visible trigger exists)
  elements = elements.filter((el) => isDiscoverableElement(el));

  if (signal?.aborted) return [];

  // Phase 5: Extract fields with container context
  const extractionOptions = {
    labelSelector: options?.labelSelector || adapter?.labelSelector,
    containerSelector: options?.containerSelector || adapter?.containerSelector,
    sectionSelector: options?.sectionSelector || adapter?.sectionSelector,
    pageStructure: options?.pageStructure || adapter?.pageStructure,
  };

  const extracted: ScannedField[] = [];
  for (const el of elements) {
    if (signal?.aborted) break;
    try {
      const field = extractField(el, extractionOptions);
      if (field) {
        field.frameIndex = frameIndexByElement.get(el) ?? 0;
        attachRuntimeSurface(field, elements);
        extracted.push(field);
      }
    } catch {
      // Skip individual extraction errors
    }
  }

  // Phase 6: Deduplicate and rank
  const scanned = deduplicateFields(extracted);

  // Phase 7: Compute occurrence information for multi-item fields
  // IMPORTANT: Use DOM order (frame index first, then document position) not quality-sorted order
  const domOrdered = sortFieldsInDomOrder(scanned);
  computeOccurrenceInfo(domOrdered);

  logPipelineStage("scan", `扫描完成：${scanned.length} 个字段`, {
    total: elements.length,
    extracted: extracted.length,
    final: scanned.length,
    crossOriginIframes: collected.crossOriginIframeCount,
  });

  return scanned;
}

export function scanFieldsSync(
  root: Document | HTMLElement = document,
  options?: ScannerOptions,
): ScannedField[] {
  resetFieldIdCounter();
  resetStructureQueryCache();
  resetFieldExtractorCaches();
  if (options?.stats) options.stats.crossOriginIframeCount = 0;

  const collected = collectDocumentScopes(root);
  if (options?.stats) {
    options.stats.crossOriginIframeCount = collected.crossOriginIframeCount;
  }

  const selector = buildControlSelector(options?.pageStructure || options?.adapter?.pageStructure);
  let elementPairs: Array<{ element: HTMLElement; frameIndex: number }> = [];
  for (const { scope, frameIndex } of collected.scopes) {
    try {
      const nodes = scope.querySelectorAll(selector);
      for (const node of Array.from(nodes)) {
        if (isHtmlElement(node)) elementPairs.push({ element: node, frameIndex });
      }
    } catch { /* ignore */ }
  }
  const seenElements = new Set<HTMLElement>();
  elementPairs = elementPairs.filter(({ element }) => {
    if (seenElements.has(element)) return false;
    seenElements.add(element);
    return true;
  });
  const frameIndexByElement = new Map<HTMLElement, number>();
  for (const pair of elementPairs) frameIndexByElement.set(pair.element, pair.frameIndex);
  let elements = preferComplexHosts(elementPairs.map((pair) => pair.element));
  elements = elements.filter((el) => isDiscoverableElement(el));

  const extractionOptions = {
    labelSelector: options?.labelSelector || options?.adapter?.labelSelector,
    containerSelector: options?.containerSelector || options?.adapter?.containerSelector,
    sectionSelector: options?.sectionSelector || options?.adapter?.sectionSelector,
    pageStructure: options?.pageStructure || options?.adapter?.pageStructure,
  };

  const extracted: ScannedField[] = [];
  for (const el of elements) {
    try {
      const field = extractField(el, extractionOptions);
      if (field) {
        field.frameIndex = frameIndexByElement.get(el) ?? 0;
        attachRuntimeSurface(field, elements);
        extracted.push(field);
      }
    } catch { /* skip */ }
  }

  const scanned = deduplicateFields(extracted);
  const domOrdered = sortFieldsInDomOrder(scanned);
  computeOccurrenceInfo(domOrdered);
  return scanned;
}

function sortFieldsInDomOrder(fields: ScannedField[]): ScannedField[] {
  return [...fields].sort((a, b) => {
    const frameDiff = (a.frameIndex ?? 0) - (b.frameIndex ?? 0);
    if (frameDiff !== 0) return frameDiff;
    const docA = ownerDocumentOf(a.element);
    const docB = ownerDocumentOf(b.element);
    if (docA !== docB) return 0;
    try {
      const pos = a.element.compareDocumentPosition(b.element);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    } catch { /* ignore */ }
    return 0;
  });
}

function computeOccurrenceInfo(fields: ScannedField[]): void {
  for (const field of fields) {
    field.repeatItemRoot = findRepeatItemRoot(field.element) || undefined;
    const label = normalizeText(field.semanticLabel || field.label);
    field.occurrenceKey = `${field.level1Title || field.moduleName}|${label}`;
  }

  const totals = new Map<string, number>();
  for (const field of fields) {
    const key = field.occurrenceKey || "";
    if (field.repeatGroupIndex) {
      totals.set(key, Math.max(totals.get(key) || 0, field.repeatGroupIndex));
    } else {
      totals.set(key, (totals.get(key) || 0) + 1);
    }
  }

  const counters = new Map<string, number>();
  for (const field of fields) {
    const key = field.occurrenceKey || "";
    const idx = field.repeatGroupIndex || ((counters.get(key) || 0) + 1);
    if (!field.repeatGroupIndex) counters.set(key, idx);
    field.occurrenceIndex = idx;
    field.occurrenceTotal = totals.get(key) || 1;
  }
}

function buildControlSelector(pageStructure?: PageStructureConfig): string {
  const custom = (pageStructure?.customControlSelectors || [])
    .map((s) => s.trim())
    .filter(Boolean);
  return [NATIVE_CONTROL_SELECTOR, COMPLEX_CONTROL_HOSTS, ...custom]
    .filter((s) => s.length > 0)
    .join(",");
}

function preferComplexHosts(elements: HTMLElement[]): HTMLElement[] {
  const elementSet = new Set(elements);
  return elements.filter((element) => {
    const host = findComplexHost(element);
    if (!host || host === element) return true;
    return !elementSet.has(host);
  });
}

function attachRuntimeSurface(field: ScannedField, elements: HTMLElement[]): void {
  const elementSet = new Set(elements);
  const host = findComplexHost(field.element);
  if (host && host === field.element) {
    field.runtime.surfaceRole = "complex-host";
    field.runtime.hostElement = host;
    field.runtime.displayInput = findDisplayInput(host) || undefined;
    field.runtime.hiddenStateInput = findHiddenStateInput(host) || undefined;
    field.runtime.writable = host.getAttribute("aria-disabled") !== "true"
      && !host.classList.contains("disabled")
      && !/\bdisabled\b/i.test(String(host.className || ""));
    return;
  }

  if (host && elementSet.has(host)) {
    const tag = tagNameOf(field.element);
    field.runtime.surfaceRole = "display-input";
    field.runtime.hostElement = host;
    field.runtime.displayInput = tag === "INPUT" || tag === "TEXTAREA"
      ? field.element as HTMLInputElement | HTMLTextAreaElement
      : undefined;
    return;
  }

  field.runtime.surfaceRole = "native";
}

function findComplexHost(element: HTMLElement): HTMLElement | null {
  try {
    return element.closest(COMPLEX_CONTROL_HOSTS) as HTMLElement | null;
  } catch {
    return null;
  }
}

function findDisplayInput(host: HTMLElement): HTMLInputElement | HTMLTextAreaElement | null {
  const selectors = [
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])',
    "textarea",
    '[role="textbox"]',
  ].join(",");
  try {
    const input = host.querySelector(selectors);
    if (input && (tagNameOf(input) === "INPUT" || tagNameOf(input) === "TEXTAREA")) {
      return input as HTMLInputElement | HTMLTextAreaElement;
    }
  } catch { /* ignore */ }
  return null;
}

function findHiddenStateInput(host: HTMLElement): HTMLInputElement | null {
  try {
    const input = host.querySelector('input[type="hidden"]');
    return input && tagNameOf(input) === "INPUT" ? input as HTMLInputElement : null;
  } catch {
    return null;
  }
}

function isFileInputElement(element: HTMLElement): boolean {
  if (tagNameOf(element) !== "INPUT") return false;
  try {
    return String((element as HTMLInputElement).type || element.getAttribute("type") || "").toLowerCase() === "file";
  } catch {
    return false;
  }
}

/** Visible `<label for>` or dropzone wrapper can trigger an otherwise hidden file input. */
function hasVisibleUploadTrigger(element: HTMLElement): boolean {
  if (!isFileInputElement(element)) return false;
  const triggers: HTMLElement[] = [];
  try {
    const id = element.id;
    if (id) {
      const label = ownerDocumentOf(element).querySelector(`label[for="${escapeCssString(id)}"]`);
      if (label && isHtmlElement(label)) triggers.push(label);
    }
    const wrapping = element.closest("label");
    if (wrapping && isHtmlElement(wrapping)) triggers.push(wrapping);
    const wrapper = element.closest(
      '[class*="upload"], [class*="Upload"], [class*="dropzone"], [class*="Dropzone"], '
      + '[class*="drop-zone"], [class*="file-upload"], [data-dropzone], [data-upload-trigger], [role="button"]',
    );
    if (wrapper && wrapper !== element && isHtmlElement(wrapper)) triggers.push(wrapper);
  } catch { /* ignore */ }
  return triggers.some((trigger) => isElementVisible(trigger));
}

function isDiscoverableElement(element: HTMLElement): boolean {
  if (isElementVisible(element)) return true;
  if (isFileInputElement(element)) return hasVisibleUploadTrigger(element);
  return false;
}

function isElementVisible(element: HTMLElement): boolean {
  if (!element || !element.isConnected) return false;
  const style = ownerWindowOf(element).getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  return true;
}

export const __ScannerInternals = {
  NATIVE_CONTROL_SELECTOR,
  COMPLEX_CONTROL_HOSTS,
  buildControlSelector,
  isElementVisible,
  hasVisibleUploadTrigger,
  reachableDocuments,
  preferComplexHosts,
  attachRuntimeSurface,
};
