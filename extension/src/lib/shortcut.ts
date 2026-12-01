export interface ShortcutSettings {
  settings: string;
}

export const DEFAULT_SHORTCUT_SETTINGS: ShortcutSettings = {
  settings: "Alt+O",
};

const MODIFIER_ONLY_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

export function normalizeShortcutKey(rawKey: string): string {
  const lowered = rawKey.trim().toLowerCase();
  if (!lowered) return "";
  if (lowered === " ") return "Space";
  if (lowered === "escape") return "Esc";
  if (lowered === "arrowup") return "Up";
  if (lowered === "arrowdown") return "Down";
  if (lowered === "arrowleft") return "Left";
  if (lowered === "arrowright") return "Right";
  if (lowered.length === 1) return lowered.toUpperCase();
  if (/^f\d{1,2}$/.test(lowered)) return lowered.toUpperCase();
  return rawKey.trim();
}

export function normalizeShortcutString(rawShortcut: string): string {
  if (!rawShortcut) return "";

  const parts = rawShortcut
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);

  const modifierSet = new Set<string>();
  let keyPart = "";

  for (const part of parts) {
    const lowered = part.toLowerCase();
    if (lowered === "ctrl" || lowered === "control") {
      modifierSet.add("Ctrl");
      continue;
    }
    if (lowered === "alt" || lowered === "option") {
      modifierSet.add("Alt");
      continue;
    }
    if (lowered === "shift") {
      modifierSet.add("Shift");
      continue;
    }
    if (lowered === "meta" || lowered === "cmd" || lowered === "command") {
      modifierSet.add("Meta");
      continue;
    }
    keyPart = normalizeShortcutKey(part);
  }

  if (!keyPart) return "";

  const ordered: string[] = [];
  if (modifierSet.has("Ctrl")) ordered.push("Ctrl");
  if (modifierSet.has("Alt")) ordered.push("Alt");
  if (modifierSet.has("Shift")) ordered.push("Shift");
  if (modifierSet.has("Meta")) ordered.push("Meta");
  ordered.push(keyPart);
  return ordered.join("+");
}

export function shortcutFromKeyboardEvent(event: KeyboardEvent): string {
  if (MODIFIER_ONLY_KEYS.has(event.key)) return "";

  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Meta");
  parts.push(normalizeShortcutKey(event.key));
  return normalizeShortcutString(parts.join("+"));
}
