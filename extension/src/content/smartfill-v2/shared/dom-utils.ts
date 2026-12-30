export function escapeCssIdentifier(value: string): string {
  const text = String(value || "");
  const css = typeof globalThis !== "undefined"
    ? (globalThis as unknown as { CSS?: { escape?: (input: string) => string } }).CSS
    : undefined;
  if (css?.escape) return css.escape(text);

  return text
    .replace(/\0/g, "\uFFFD")
    .replace(/^-?\d/, (match) => `\\3${match.slice(-1)} `)
    .replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`);
}

export function escapeCssString(value: string): string {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\a ")
    .replace(/\r/g, "\\d ")
    .replace(/\f/g, "\\c ");
}

// --- Cross-realm DOM helpers ------------------------------------------------
// Elements can live in same-origin iframes (a different JS realm). Never rely on
// top-level `document` / `window` or `instanceof HTMLInputElement` for them.

export function ownerDocumentOf(node: Node | null | undefined): Document {
  if (!node) return document;
  try {
    const doc = node.ownerDocument;
    if (doc) return doc;
    if (node.nodeType === 9) return node as Document;
  } catch { /* ignore */ }
  return document;
}

export function ownerWindowOf(node: Node | null | undefined): Window & typeof globalThis {
  try {
    const win = ownerDocumentOf(node).defaultView;
    if (win) return win as Window & typeof globalThis;
  } catch { /* ignore */ }
  return window;
}

export function tagNameOf(element: Element | null | undefined): string {
  try {
    return String(element?.tagName || "").toUpperCase();
  } catch {
    return "";
  }
}

export function isTagElement(
  element: Element | null | undefined,
  tag: "INPUT" | "TEXTAREA" | "SELECT",
): element is HTMLElement {
  return tagNameOf(element) === tag;
}

export function isHtmlElement(node: unknown): node is HTMLElement {
  if (!node || typeof node !== "object") return false;
  try {
    return (node as Node).nodeType === 1 && typeof (node as Element).tagName === "string";
  } catch {
    return false;
  }
}

/** Dispatch an event constructed by the element's own realm. */
export function dispatchRealmEvent(
  element: Element,
  type: string,
  init?: { bubbles?: boolean; cancelable?: boolean },
): boolean {
  const win = ownerWindowOf(element) as Window & typeof globalThis;
  const EventCtor = (win as unknown as { Event?: typeof Event }).Event ?? Event;
  try {
    return element.dispatchEvent(new EventCtor(type, init));
  } catch {
    try {
      return element.dispatchEvent(new Event(type, init));
    } catch {
      return false;
    }
  }
}

export function getOwnPropertySetter(
  element: Element,
  constructorName: "HTMLInputElement" | "HTMLTextAreaElement" | "HTMLSelectElement",
  property: string,
): ((value: unknown) => void) | null {
  const win = ownerWindowOf(element) as unknown as Record<string, { prototype?: object } | undefined>;
  const ctor = win[constructorName] as { prototype?: object } | undefined;
  const proto = ctor?.prototype ?? (globalThis as unknown as Record<string, { prototype?: object }>)[constructorName]?.prototype;
  if (!proto) return null;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(proto, property);
    if (descriptor?.set) return descriptor.set.bind(element) as (value: unknown) => void;
  } catch { /* ignore */ }
  return null;
}
