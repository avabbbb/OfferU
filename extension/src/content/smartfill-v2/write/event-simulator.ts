// Comprehensive event simulation for framework compatibility (cross-realm safe)
import {
  getOwnPropertySetter,
  ownerWindowOf,
  tagNameOf,
} from "../shared/dom-utils.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEventCtor<T> = new (...args: any[]) => T;

function eventCtor<T>(
  element: Element,
  name: "MouseEvent" | "PointerEvent" | "KeyboardEvent" | "FocusEvent" | "InputEvent" | "CompositionEvent" | "Event",
): AnyEventCtor<T> {
  const win = ownerWindowOf(element) as unknown as Record<string, unknown>;
  const ctor = win[name] ?? (globalThis as unknown as Record<string, unknown>)[name];
  return (typeof ctor === "function" ? ctor : Event) as AnyEventCtor<T>;
}

export function simulateMouseEvent(element: HTMLElement, eventType: string): void {
  try {
    const win = ownerWindowOf(element);
    const Ctor = eventCtor<MouseEvent>(element, "MouseEvent");
    const event = new Ctor(eventType, {
      bubbles: true,
      cancelable: true,
      view: win,
      button: 0,
    } as never);
    element.dispatchEvent(event);
  } catch {
    try {
      const Ctor = eventCtor<Event>(element, "Event");
      element.dispatchEvent(new Ctor(eventType, { bubbles: true, cancelable: true } as never));
    } catch { /* ignore */ }
  }
}

export function simulateClick(element: HTMLElement): void {
  try {
    const win = ownerWindowOf(element);
    const rect = element.getBoundingClientRect();
    const clientX = rect.left + Math.max(0, rect.width) / 2;
    const clientY = rect.top + Math.max(0, rect.height) / 2;
    const downOpts: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      view: win,
      button: 0,
      buttons: 1,
      clientX,
      clientY,
      screenX: clientX,
      screenY: clientY,
    };
    const upOpts: MouseEventInit = {
      ...downOpts,
      buttons: 0,
    };
    const clickOpts: MouseEventInit = {
      ...upOpts,
      detail: 1,
    };
    const MouseCtor = eventCtor<MouseEvent>(element, "MouseEvent");
    const PointerCtorRaw = (win as unknown as Record<string, unknown>).PointerEvent;
    try {
      if (typeof PointerCtorRaw === "function") {
        const PointerCtor = PointerCtorRaw as new (type: string, init?: MouseEventInit) => Event;
        element.dispatchEvent(new PointerCtor("pointerdown", downOpts));
      } else {
        throw new Error("no PointerEvent");
      }
    } catch {
      element.dispatchEvent(new MouseCtor("mousedown", downOpts));
    }
    element.dispatchEvent(new MouseCtor("mousedown", downOpts));
    element.dispatchEvent(new MouseCtor("mouseup", upOpts));
    element.dispatchEvent(new MouseCtor("click", clickOpts));
  } catch {
    simulateMouseEvent(element, "mousedown");
    simulateFocus(element);
    simulateMouseEvent(element, "mouseup");
    simulateMouseEvent(element, "click");
  }
}

export function simulateKeydown(element: HTMLElement, key: string): void {
  const specialKeyCodes: Record<string, string> = { Enter: "Enter", Escape: "Escape", Tab: "Tab", Backspace: "Backspace", Delete: "Delete", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", Space: "Space" };
  const code = specialKeyCodes[key] || `Key${key.charAt(0).toUpperCase()}${key.slice(1)}`;
  try {
    const event = new (eventCtor<KeyboardEvent>(element, "KeyboardEvent"))("keydown", {
      bubbles: true,
      cancelable: true,
      key,
      code,
    });
    element.dispatchEvent(event);
  } catch { /* ignore */ }
  try {
    const event = new (eventCtor<KeyboardEvent>(element, "KeyboardEvent"))("keypress", {
      bubbles: true,
      cancelable: true,
      key,
    });
    element.dispatchEvent(event);
  } catch { /* ignore */ }
  try {
    const event = new (eventCtor<KeyboardEvent>(element, "KeyboardEvent"))("keyup", {
      bubbles: true,
      cancelable: true,
      key,
    });
    element.dispatchEvent(event);
  } catch { /* ignore */ }
}

export function simulateFocus(element: HTMLElement): void {
  try {
    element.focus();
  } catch { /* ignore */ }
  try {
    element.dispatchEvent(new (eventCtor<FocusEvent>(element, "FocusEvent"))("focus", { bubbles: false, cancelable: true }));
  } catch { /* ignore */ }
  try {
    element.dispatchEvent(new (eventCtor<FocusEvent>(element, "FocusEvent"))("focusin", { bubbles: true, cancelable: true }));
  } catch { /* ignore */ }
}

export function simulateBlur(element: HTMLElement): void {
  try {
    element.blur();
  } catch { /* ignore */ }
  try {
    element.dispatchEvent(new (eventCtor<FocusEvent>(element, "FocusEvent"))("blur", { bubbles: false, cancelable: true }));
  } catch { /* ignore */ }
  try {
    element.dispatchEvent(new (eventCtor<FocusEvent>(element, "FocusEvent"))("focusout", { bubbles: true, cancelable: true }));
  } catch { /* ignore */ }
}

export function simulateInput(element: HTMLElement, value: string): void {
  try {
    const InputCtor = eventCtor<InputEvent>(element, "InputEvent");
    const event = new InputCtor("input", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: value,
    } as never);
    element.dispatchEvent(event);
  } catch {
    try {
      const EventCtor = eventCtor<Event>(element, "Event");
      element.dispatchEvent(new EventCtor("input", { bubbles: true, cancelable: true } as never));
    } catch { /* ignore */ }
  }
}

export function simulateChange(element: HTMLElement): void {
  try {
    const EventCtor = eventCtor<Event>(element, "Event");
    element.dispatchEvent(new EventCtor("change", { bubbles: true, cancelable: true } as never));
  } catch { /* ignore */ }
}

export function simulateComposition(element: HTMLElement, text?: string): void {
  const data = text || "";
  try {
    const Ctor = eventCtor<CompositionEvent>(element, "CompositionEvent");
    element.dispatchEvent(new Ctor("compositionstart", { bubbles: true, cancelable: true, data }));
    element.dispatchEvent(new Ctor("compositionupdate", { bubbles: true, cancelable: true, data }));
    element.dispatchEvent(new Ctor("compositionend", { bubbles: true, cancelable: true, data }));
  } catch { /* ignore */ }
}

export function setNativeValue(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  const tag = tagNameOf(element).toLowerCase();
  const ctorName = tag === "select"
    ? "HTMLSelectElement"
    : tag === "textarea"
      ? "HTMLTextAreaElement"
      : "HTMLInputElement";
  const setter = getOwnPropertySetter(element, ctorName, "value");
  if (setter) {
    try {
      setter(value);
      return;
    } catch { /* fall through */ }
  }
  try {
    (element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value = value;
  } catch { /* ignore */ }
}

export function clearAndType(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  simulateFocus(element);
  simulateClick(element);

  // Clear existing value
  setNativeValue(element, "");
  simulateInput(element, "");
  simulateChange(element);

  // Set new value using native setter (bypasses React/Vue interceptors)
  setNativeValue(element, value);

  // Dispatch event sequence
  simulateInput(element, value);
  simulateComposition(element);
  simulateChange(element);
  simulateBlur(element);
}

export const __EventSimulatorInternals = {
  setNativeValue,
  simulateInput,
  simulateChange,
};
