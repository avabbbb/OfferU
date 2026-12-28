import { sleep } from "../../../lib/async.js";
// Multi-stage write recovery strategies
import type {
  FieldSnapshotRecord,
  RestoreFieldSnapshotsResult,
  ScannedField,
  RecoveryStep,
} from "../core/types.js";
import { setNativeValue, simulateChange, simulateClick, simulateInput } from "./event-simulator.js";
import { normalizeText } from "../shared/text-utils.js";
import { WRITE } from "../shared/constants.js";
import {
  escapeCssString,
  ownerDocumentOf,
  ownerWindowOf,
  tagNameOf,
} from "../shared/dom-utils.js";
import { isHardBlockedElement, isHardBlockedField } from "../core/critical-plan.js";

interface RecoveryOptions {
  enableCssPathRecovery?: boolean;
  enableMetadataRefind?: boolean;
  enableEditScopeRecovery?: boolean;
  enableSpecializedControlRetry?: boolean;
}

export async function writeWithRecovery(
  field: ScannedField,
  value: string,
  writeFn: (f: ScannedField) => Promise<boolean>,
  options?: RecoveryOptions,
): Promise<{ success: boolean; recoveryPath: RecoveryStep[]; effectiveField: ScannedField }> {
  const recoveryPath: RecoveryStep[] = [];
  let effectiveField = { ...field };

  // Step 1: DIRECT - try writing to the original element
  recoveryPath.push("direct");
  if (await writeFn(effectiveField)) {
    return { success: true, recoveryPath, effectiveField };
  }

  // Step 2: CSS_PATH - re-find element via stored CSS path (inside its own document/realm)
  if (options?.enableCssPathRecovery !== false && field.cssPath) {
    recoveryPath.push("cssPath");
    try {
      const doc = ownerDocumentOf(field.element);
      const found = doc.querySelector(field.cssPath) as HTMLElement | null;
      if (found && found.isConnected) {
        effectiveField = { ...field, element: found };
        if (await writeFn(effectiveField)) {
          return { success: true, recoveryPath, effectiveField };
        }
      }
    } catch { /* selector parse error */ }
  }

  // Step 3: METADATA_REFIND - search by label/name/placeholder
  if (options?.enableMetadataRefind !== false) {
    recoveryPath.push("metadata-refind");
    const found = await refindFieldByMetadata(field);
    if (found) {
      effectiveField = { ...field, element: found };
      if (await writeFn(effectiveField)) {
        return { success: true, recoveryPath, effectiveField };
      }
    }
  }

  // Step 4: OPEN_EDIT_SCOPE - click edit buttons in parent containers
  if (options?.enableEditScopeRecovery !== false) {
    recoveryPath.push("open-edit-scope");
    const expanded = await expandEditScope(field.element);
    if (expanded) {
      const found = await refindFieldByMetadata(field);
      if (found) {
        effectiveField = { ...field, element: found };
        if (await writeFn(effectiveField)) {
          return { success: true, recoveryPath, effectiveField };
        }
      }
    }
  }

  // Step 5: SPECIALIZED_CONTROL - mark as needing special handling
  if (options?.enableSpecializedControlRetry !== false) {
    recoveryPath.push("specialized-control");
  }

  return { success: false, recoveryPath, effectiveField };
}

async function refindFieldByMetadata(field: ScannedField): Promise<HTMLElement | null> {
  const label = normalizeText(field.semanticLabel || field.label);
  const placeholder = normalizeText(field.placeholder);
  const name = normalizeText(field.name);
  const doc = ownerDocumentOf(field.element);

  // Search for elements with matching label/placeholder/name inside the field's document
  const candidates = doc.querySelectorAll(
    "input:not([type=hidden]), textarea, select, [contenteditable=true], [role=combobox]",
  );

  let best: HTMLElement | null = null;
  let bestScore = 0;

  for (const c of candidates) {
    const el = c as HTMLElement;
    if (!isElementVisible(el)) continue;

    const elLabel = normalizeText(
      (el as HTMLInputElement).placeholder
      || el.getAttribute("aria-label")
      || el.getAttribute("name")
      || el.id
      || "",
    );

    let score = 0;
    if (label && elLabel === label) score += 50;
    if (label && elLabel.includes(label)) score += 30;
    if (placeholder && elLabel === placeholder) score += 40;
    if (name && elLabel === name) score += 30;

    const nearbyLabel = findNearbyLabel(el);
    if (label && nearbyLabel && nearbyLabel.includes(label)) score += 25;

    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }

  return bestScore >= 30 ? best : null;
}

async function expandEditScope(element: HTMLElement): Promise<boolean> {
  const editLabels = ["编辑", "修改", "edit", "expand", "展开"];
  const container = element.closest("[class*=card], [class*=item], [class*=section]");
  if (!container) return false;

  const buttons = container.querySelectorAll("button, [role=button], a.btn");
  for (const btn of buttons) {
    const text = (btn.textContent || "").trim().toLowerCase();
    if (editLabels.some((l) => text.includes(l))) {
      try {
        simulateClick(btn as HTMLElement);
        await sleep(200);
        return true;
      } catch { /* ignore */ }
    }
  }
  return false;
}

function isElementVisible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findNearbyLabel(element: HTMLElement): string | null {
  const id = element.id;
  if (id) {
    const doc = ownerDocumentOf(element);
    const label = doc.querySelector(`label[for="${escapeCssString(id)}"]`);
    if (label) return normalizeText(label.textContent || "");
  }
  const wrappingLabel = element.closest("label");
  if (wrappingLabel) return normalizeText(wrappingLabel.textContent || "").replace(element.textContent || "", "");
  return null;
}

// ===== Full-mode snapshots & undo =====

const OFFERU_MARK_ATTRS = [
  "data-offeru-filled",
  "data-offeru-field-id",
  "data-offeru-label",
  "data-offeru-module",
  "data-offeru-group",
  "data-offeru-structure",
];

function clearOfferuMarkers(element: HTMLElement): void {
  for (const attr of OFFERU_MARK_ATTRS) {
    try { element.removeAttribute(attr); } catch { /* ignore */ }
  }
}

function snapshotElement(snapshot: FieldSnapshotRecord): HTMLElement | null {
  return (snapshot as { element?: HTMLElement }).element
    ?? (snapshot as { field?: { element?: HTMLElement } }).field?.element
    ?? null;
}

/** Best-effort label text from the element itself and its associated <label>. */
function elementOwnLabel(element: HTMLElement): string {
  const parts: string[] = [];
  for (const attr of ["aria-label", "name", "id", "placeholder"]) {
    const value = element.getAttribute(attr);
    if (value) parts.push(value);
  }
  try {
    const doc = ownerDocumentOf(element);
    if (element.id) {
      const label = doc.querySelector(`label[for="${escapeCssString(element.id)}"]`);
      if (label?.textContent) parts.push(label.textContent);
    }
    const wrapping = element.closest("label");
    if (wrapping?.textContent) parts.push(wrapping.textContent);
  } catch { /* ignore */ }
  return parts.join(" ");
}

/** Defense-in-depth for undo: never restore password/file/sensitive controls. */
function isHardBlockedSnapshotElement(element: HTMLElement): boolean {
  if (isHardBlockedElement(element)) return true;
  const labelText = elementOwnLabel(element).trim();
  if (!labelText) return false;
  const tag = tagNameOf(element);
  const synthetic = {
    element,
    controlType: "",
    label: labelText,
    semanticLabel: labelText,
    name: element.getAttribute("name") || "",
    placeholder: element.getAttribute("placeholder") || "",
    ...(tag ? {} : {}),
  } as unknown as ScannedField;
  return isHardBlockedField(synthetic);
}

export function captureFieldSnapshots(fields: readonly ScannedField[]): FieldSnapshotRecord[] {
  const snapshots: FieldSnapshotRecord[] = [];
  const seen = new Set<HTMLElement>();
  for (const field of fields) {
    const element = field?.element;
    if (!element || !element.isConnected || seen.has(element)) continue;
    // Never snapshot hard-blocked fields: undo must not touch password/file/sensitive controls.
    if (isHardBlockedField(field) || isHardBlockedSnapshotElement(element)) continue;
    seen.add(element);
    const tagName = tagNameOf(element);
    const type = tagName === "INPUT"
      ? String((element as HTMLInputElement).type || "").toLowerCase()
      : "";
    if (tagName === "INPUT" && type === "checkbox") {
      snapshots.push({
        fieldId: field.fieldId,
        element,
        tagName,
        kind: "checkbox",
        value: String((element as HTMLInputElement).value ?? ""),
        checked: Boolean((element as HTMLInputElement).checked),
        frameIndex: field.frameIndex,
      });
    } else if (tagName === "INPUT" && type === "radio") {
      snapshots.push({
        fieldId: field.fieldId,
        element,
        tagName,
        kind: "radio",
        value: String((element as HTMLInputElement).value ?? ""),
        checked: Boolean((element as HTMLInputElement).checked),
        frameIndex: field.frameIndex,
      });
    } else if (tagName === "INPUT") {
      snapshots.push({
        fieldId: field.fieldId,
        element,
        tagName,
        kind: "input",
        value: String((element as HTMLInputElement).value ?? ""),
        frameIndex: field.frameIndex,
      });
    } else if (tagName === "TEXTAREA") {
      snapshots.push({
        fieldId: field.fieldId,
        element,
        tagName,
        kind: "textarea",
        value: String((element as HTMLTextAreaElement).value ?? ""),
        frameIndex: field.frameIndex,
      });
    } else if (tagName === "SELECT") {
      const select = element as HTMLSelectElement;
      snapshots.push({
        fieldId: field.fieldId,
        element,
        tagName,
        kind: "select",
        value: String(select.value ?? ""),
        selectedIndex: select.selectedIndex,
        frameIndex: field.frameIndex,
      });
    } else if ((element as HTMLElement).isContentEditable) {
      snapshots.push({
        fieldId: field.fieldId,
        element,
        tagName,
        kind: "editable",
        value: String(element.innerText || element.textContent || ""),
        text: String(element.innerText || element.textContent || ""),
        frameIndex: field.frameIndex,
      });
    } else {
      snapshots.push({
        fieldId: field.fieldId,
        element,
        tagName,
        kind: "other",
        value: typeof (element as { value?: unknown }).value === "string"
          ? String((element as { value?: string }).value)
          : String(element.textContent || ""),
        frameIndex: field.frameIndex,
      });
    }
  }
  return snapshots;
}

function setNativeChecked(element: HTMLElement, checked: boolean): void {
  try {
    const win = ownerWindowOf(element) as unknown as {
      HTMLInputElement?: typeof HTMLInputElement;
    };
    const proto = win.HTMLInputElement?.prototype ?? HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "checked");
    if (descriptor?.set) {
      descriptor.set.call(element, checked);
      return;
    }
  } catch { /* ignore */ }
  try {
    (element as HTMLInputElement).checked = checked;
  } catch { /* ignore */ }
}

function restoreOneSnapshot(snapshot: FieldSnapshotRecord): boolean {
  const element = snapshotElement(snapshot);
  if (!element || !element.isConnected) return false;
  if (isHardBlockedSnapshotElement(element)) return false;

  const tagName = tagNameOf(element);
  const expectedValue = typeof snapshot.value === "string"
    ? snapshot.value
    : typeof snapshot.text === "string"
      ? snapshot.text
      : "";

  if (tagName === "INPUT") {
    const input = element as HTMLInputElement;
    const type = String(input.type || "").toLowerCase();
    setNativeValue(input, expectedValue);
    if (type === "checkbox" || type === "radio") {
      const expectedChecked = snapshot.checked ?? false;
      setNativeChecked(input, expectedChecked);
      simulateChange(input);
      if (Boolean(input.checked) !== expectedChecked) return false;
      return true;
    }
    simulateInput(input, expectedValue);
    simulateChange(input);
    return String(input.value ?? "") === expectedValue;
  }

  if (tagName === "TEXTAREA") {
    const textarea = element as HTMLTextAreaElement;
    setNativeValue(textarea, expectedValue);
    simulateInput(textarea, expectedValue);
    simulateChange(textarea);
    return String(textarea.value ?? "") === expectedValue;
  }

  if (tagName === "SELECT") {
    const select = element as HTMLSelectElement;
    let applied = false;
    const desiredIndex = snapshot.selectedIndex;
    if (
      typeof desiredIndex === "number"
      && desiredIndex >= 0
      && desiredIndex < select.options.length
      && select.options[desiredIndex]?.value === expectedValue
    ) {
      select.selectedIndex = desiredIndex;
      applied = true;
    }
    if (!applied) {
      if (expectedValue === "") {
        const emptyIndex = Array.from(select.options).findIndex((option) => option.value === "");
        if (emptyIndex >= 0) {
          select.selectedIndex = emptyIndex;
        } else if (
          typeof desiredIndex === "number"
          && desiredIndex >= 0
          && desiredIndex < select.options.length
        ) {
          select.selectedIndex = desiredIndex;
        } else {
          select.value = "";
        }
      } else {
        setNativeValue(select, expectedValue);
      }
    }
    simulateInput(select, expectedValue);
    simulateChange(select);
    return String(select.value ?? "") === expectedValue;
  }

  if ((element as HTMLElement).isContentEditable) {
    element.textContent = expectedValue;
    simulateInput(element, expectedValue);
    simulateChange(element);
    return String(element.textContent || "") === expectedValue;
  }

  if (typeof (element as { value?: unknown }).value === "string") {
    setNativeValue(element as unknown as HTMLInputElement, expectedValue);
    simulateInput(element, expectedValue);
    simulateChange(element);
    return String((element as { value?: string }).value ?? "") === expectedValue;
  }

  return false;
}

/**
 * Restore captured field snapshots (including empty strings). Never throws;
 * reports `restored === true` only when every snapshot was applied and read back.
 */
export function restoreFieldSnapshots(
  snapshots: readonly FieldSnapshotRecord[] | null | undefined,
): RestoreFieldSnapshotsResult {
  const candidates = Array.isArray(snapshots) ? snapshots : [];
  const list: FieldSnapshotRecord[] = [];
  let skipped = 0;
  for (const snapshot of candidates) {
    const element = snapshotElement(snapshot);
    if (element && isHardBlockedSnapshotElement(element)) {
      // Legacy/crafted snapshots for password/file/sensitive fields are left untouched.
      skipped += 1;
      continue;
    }
    list.push(snapshot);
  }
  const failed: RestoreFieldSnapshotsResult["failed"] = [];
  let restoredCount = 0;
  for (const snapshot of list) {
    const fieldId = String(snapshot?.fieldId || "");
    try {
      if (restoreOneSnapshot(snapshot)) {
        restoredCount++;
        const element = snapshotElement(snapshot);
        if (element) clearOfferuMarkers(element);
      } else {
        failed.push({ fieldId, reason: "restore_failed" });
      }
    } catch (error) {
      failed.push({
        fieldId,
        reason: error instanceof Error ? error.message : "restore_failed",
      });
    }
  }
  return {
    restored: failed.length === 0 && restoredCount === list.length,
    total: list.length,
    restoredCount,
    ...(skipped ? { skipped } : {}),
    failed,
  };
}

export const __RecoveryInternals = {
  refindFieldByMetadata,
  expandEditScope,
  captureFieldSnapshots,
  restoreFieldSnapshots,
};
