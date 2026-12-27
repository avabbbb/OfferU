import { beforeEach, describe, expect, it } from "vitest";
import type { CriticalPlanItem, CriticalSmartFillPlan, ScannedField } from "../core/types.js";
import { captureFieldState, FieldOverlay, restoreFieldState } from "./field-overlay.js";

function scanned(element: HTMLElement, fieldId: string): ScannedField {
  return {
    fieldId,
    element,
    cssPath: `#${fieldId}`,
    controlType: element instanceof HTMLTextAreaElement ? "textarea" : "input",
    frameworkHint: "native",
    label: fieldId,
    semanticLabel: fieldId,
    moduleName: "",
    canonicalKey: fieldId,
    placeholder: "",
    name: "",
    options: [],
    isRequired: false,
    nearbyText: "",
    groupSignature: "",
    structuralHash: "",
    qualityScore: 1,
    runtime: { writable: true },
  };
}

function item(field: ScannedField, value: string): CriticalPlanItem {
  return {
    field,
    label: field.label,
    valuePreview: value,
    candidate: {
      fieldId: field.fieldId,
      value,
      confidence: 0.9,
      intent: "name",
      source: "rule",
      occurrenceIndex: 0,
    },
  };
}

function plan(items: CriticalPlanItem[]): CriticalSmartFillPlan {
  return {
    pageUrl: window.location.href,
    createdAt: Date.now(),
    adapterId: "test",
    adapterName: "test",
    adapterConfidence: 1,
    aiUsed: false,
    scannedFields: items.map((entry) => entry.field),
    items,
    skipped: [],
  };
}

function shadow(): ShadowRoot {
  const host = document.getElementById("offeru-ext-field-overlay");
  if (!host?.shadowRoot) throw new Error("overlay not mounted");
  return host.shadowRoot;
}

describe("field overlay", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("captures and restores native inputs", () => {
    const input = document.createElement("input");
    input.value = "原值";
    document.body.appendChild(input);
    const field = scanned(input, "name");
    const before = captureFieldState(field);
    input.value = "新值";
    expect(restoreFieldState(field, before)).toBe(true);
    expect(input.value).toBe("原值");

    const textarea = document.createElement("textarea");
    textarea.value = "旧";
    document.body.appendChild(textarea);
    const textField = scanned(textarea, "intro");
    const textBefore = captureFieldState(textField);
    textarea.value = "新";
    expect(restoreFieldState(textField, textBefore)).toBe(true);
    expect(textarea.value).toBe("旧");

    const select = document.createElement("select");
    select.append(new Option("本科", "bachelor"), new Option("硕士", "master"));
    select.value = "bachelor";
    document.body.appendChild(select);
    const selectField = scanned(select, "degree");
    const selectBefore = captureFieldState(selectField);
    select.value = "master";
    expect(restoreFieldState(selectField, selectBefore)).toBe(true);
    expect(select.value).toBe("bachelor");
  });

  it("shows a chip per field, fills, and undoes", async () => {
    const input = document.createElement("input");
    input.value = "";
    document.body.appendChild(input);
    const field = scanned(input, "name");
    let filled = 0;
    const overlay = new FieldOverlay();

    overlay.show(plan([item(field, "张三")]), {
      onFillField: async () => {
        filled += 1;
        input.value = "张三";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return { ok: true };
      },
      onClose: () => overlay.hide(),
    });

    const root = shadow();
    expect(root.querySelectorAll(".offeru-chip")).toHaveLength(1);
    const fill = root.querySelector<HTMLButtonElement>(".offeru-chip-fill");
    fill?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(filled).toBe(1);
    expect(input.value).toBe("张三");
    expect(root.querySelector(".offeru-chip")?.classList.contains("is-filled")).toBe(true);

    root.querySelector<HTMLButtonElement>(".offeru-chip-undo")?.click();
    expect(input.value).toBe("");
    expect(root.querySelector(".offeru-chip")?.classList.contains("is-filled")).toBe(false);
    overlay.hide();
  });

  it("captures and restores cross-realm iframe controls", () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const frameDoc = iframe.contentDocument!;
    frameDoc.body.innerHTML = `<input id="frame-input" /><textarea id="frame-text"></textarea><select id="frame-select"><option value="">请选择</option><option value="a">A</option></select>`;
    const input = frameDoc.getElementById("frame-input") as HTMLInputElement;
    const textarea = frameDoc.getElementById("frame-text") as HTMLTextAreaElement;
    const select = frameDoc.getElementById("frame-select") as HTMLSelectElement;

    const inputField = scanned(input, "frame-name");
    const inputBefore = captureFieldState(inputField);
    input.value = "跨域值";
    expect(restoreFieldState(inputField, inputBefore)).toBe(true);
    expect(input.value).toBe("");
    input.value = "原值";
    const inputBefore2 = captureFieldState(inputField);
    input.value = "新值";
    expect(restoreFieldState(inputField, inputBefore2)).toBe(true);
    expect(input.value).toBe("原值");

    const textField = scanned(textarea, "frame-text");
    const textBefore = captureFieldState(textField);
    textarea.value = "新文本";
    expect(restoreFieldState(textField, textBefore)).toBe(true);
    expect(textarea.value).toBe("");

    const selectField = scanned(select, "frame-select");
    const selectBefore = captureFieldState(selectField);
    select.value = "a";
    expect(restoreFieldState(selectField, selectBefore)).toBe(true);
    expect(select.value).toBe("");
  });

  it("positions chips and the spotlight with ancestor iframe offsets", () => {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const frameDoc = iframe.contentDocument!;
    frameDoc.body.innerHTML = `<label for="frame-field">姓名</label><input id="frame-field" />`;
    const input = frameDoc.getElementById("frame-field") as HTMLInputElement;
    const field = scanned(input, "frame-field");

    const rectAt = (left: number, top: number, width: number, height: number): DOMRect => ({
      width,
      height,
      top,
      left,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    } as DOMRect);
    iframe.getBoundingClientRect = () => rectAt(100, 50, 800, 600);
    input.getBoundingClientRect = () => rectAt(10, 20, 180, 32);

    const overlay = new FieldOverlay();
    overlay.show(plan([item(field, "张三")]), {
      onFillField: async () => ({ ok: true }),
      onClose: () => overlay.hide(),
    });
    (overlay as unknown as { position: () => void }).position();

    const root = shadow();
    const chip = root.querySelector<HTMLDivElement>(".offeru-chip")!;
    expect(chip.style.transform).toContain("translate(298px, 72px)");

    chip.dispatchEvent(new Event("pointerenter"));
    (overlay as unknown as { position: () => void }).position();
    const spot = root.querySelector<HTMLDivElement>(".offeru-spot")!;
    expect(spot.style.transform).toBe("translate(106px, 66px)");
    expect(spot.style.width).toBe("188px");
    expect(spot.style.height).toBe("40px");
    overlay.hide();
  });
});
