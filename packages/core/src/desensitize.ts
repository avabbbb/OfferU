// PII masking before text leaves for a cloud LLM — port of
// backend/app/agents/desensitize.py. Placeholders carry a per-call or per-run
// nonce so they can never collide with text the model writes on its own.
//
// PiiSessionVault keeps one stable nonce per Agent run and caches masked
// messages by reference (WeakMap), delivering:
//   1. Byte-for-byte identical masked prefix across turns (preserving LLM KV Prompt Cache!)
//   2. O(1) incremental masking per turn instead of O(T^2) full-session JSON stringify/parse.

import type { ChatMessage } from "./llm";

const PHONE_CN = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const PHONE_FORMATTED = /(?<!\d)(?:\+?86[ \t.-]?)?1[3-9]\d(?:[ \t.-]?\d){8}(?!\d)/g;
const PHONE_INTL = /\+\d{1,3}[\s-]?\d{6,14}/g;
const PHONE_INTL_REDACT = /\+\d{1,3}[ \t-]?\d{6,14}/g;
const EMAIL = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const EMAIL_REDACT = /[A-Za-z0-9._%+\-\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff10-\uff19\uff21-\uff5a]+(?:@|＠)[A-Za-z0-9\-\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff10-\uff19\uff21-\uff5a]+[.．][A-Za-z\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff21-\uff5a]{2,}/g;
const ID_CARD = /(?<!\d)\d{17}[\dXx](?!\d)/g;
const BANK_CARD = /(?<!\d)\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{0,3}(?!\d)/g;
// Fast single-pass pre-check: skips all 5 regex passes on clean text (zero allocation).
const QUICK_PII = /@|\+\d|\d{11}|\d{4}\s\d{4}/;
// Models often drop the brackets / underscores around a placeholder.
const LOOSE = /\[?_{0,3}PII_([A-Z]+)_(\d+)_([0-9a-f]{8})_{0,3}\]?/g;

export type PiiMapping = Record<string, string>;

function nonce(): string {
  const bytes = new Uint8Array(4);
  const cryptoApi = (globalThis as { crypto?: { getRandomValues(array: Uint8Array): Uint8Array } }).crypto;
  if (cryptoApi) cryptoApi.getRandomValues(bytes);
  else for (let i = 0; i < 4; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function desensitize(text: string): { text: string; mapping: PiiMapping } {
  if (!text || !QUICK_PII.test(text)) return { text, mapping: {} };
  const vault = new PiiSessionVault();
  return { text: vault.maskText(text), mapping: vault.mapping };
}

/**
 * Irreversible PII masking for user-visible text (notifications, previews).
 * The reversible desensitize/restore vault above is for LLM input; this
 * function never keeps a mapping and deliberately does not touch the vault.
 */
export function redactPii(text: string): string {
  if (!text) return text;
  let out = text.replace(PHONE_FORMATTED, "[REDACTED_PHONE]");
  out = out.replace(PHONE_INTL_REDACT, "[REDACTED_PHONE]");
  out = out.replace(PHONE_CN, "[REDACTED_PHONE]");
  if (!out.includes("@") && !out.includes("＠")) return out;
  return out.replace(EMAIL_REDACT, "[REDACTED_EMAIL]");
}

export function restore(text: string, mapping: PiiMapping): string {
  if (!text) return text;
  const entries = Object.entries(mapping);
  if (!entries.length) return text;
  let result = text;
  for (const [placeholder, original] of entries) {
    if (result.includes(placeholder)) result = result.split(placeholder).join(original);
  }
  if (!result.includes("PII_")) return result;
  const keys = new Map<string, string>();
  for (const [placeholder, original] of entries) {
    const match = new RegExp(`^${LOOSE.source}$`).exec(placeholder);
    if (match) keys.set(match.slice(1).join("|"), original);
  }
  if (!keys.size) return result;
  return result.replace(LOOSE, (whole, kind: string, index: string, tag: string) => keys.get([kind, index, tag].join("|")) ?? whole);
}

/**
 * Per-run incremental PII masking vault.
 * Uses a single stable random nonce per run so earlier conversation turns stay
 * byte-for-byte identical across turns (preserving LLM prompt KV cache), while
 * masking each message at most once in O(|new message|) time and memory.
 */
export class PiiSessionVault {
  readonly mapping: PiiMapping = {};
  private readonly reverse = new Map<string, string>();
  private readonly counter: Record<string, number> = { phone: 0, email: 0, id: 0, bank: 0 };
  private readonly tag = nonce();
  private readonly messageCache = new WeakMap<ChatMessage, ChatMessage>();
  private hasEntries = false;

  maskText(text: string): string {
    if (!text || !QUICK_PII.test(text)) return text;
    const replace = (prefix: string) => (original: string) => {
      const existing = this.reverse.get(original);
      if (existing) return existing;
      this.counter[prefix] += 1;
      const placeholder = `[__PII_${prefix.toUpperCase()}_${this.counter[prefix]}_${this.tag}__]`;
      this.reverse.set(original, placeholder);
      this.mapping[placeholder] = original;
      this.hasEntries = true;
      return placeholder;
    };
    let result = text.replace(ID_CARD, replace("id"));
    result = result.replace(EMAIL, replace("email"));
    result = result.replace(PHONE_INTL, replace("phone"));
    result = result.replace(PHONE_CN, replace("phone"));
    result = result.replace(BANK_CARD, replace("bank"));
    return result;
  }

  maskMessage(message: ChatMessage): ChatMessage {
    const cached = this.messageCache.get(message);
    if (cached) return cached;

    let changed = false;
    let nextContent = message.content;
    if (typeof message.content === "string") {
      const masked = this.maskText(message.content);
      if (masked !== message.content) {
        nextContent = masked;
        changed = true;
      }
    } else if (Array.isArray(message.content)) {
      let partsChanged = false;
      const nextParts = message.content.map((part) => {
        if (part.type !== "text") return part;
        const masked = this.maskText(part.text);
        if (masked === part.text) return part;
        partsChanged = true;
        return { ...part, text: masked };
      });
      if (partsChanged) {
        nextContent = nextParts;
        changed = true;
      }
    }

    let nextToolCalls = message.tool_calls;
    if (message.tool_calls?.length) {
      let callsChanged = false;
      const mapped = message.tool_calls.map((call) => {
        const maskedArgs = this.maskText(call.function.arguments);
        if (maskedArgs === call.function.arguments) return call;
        callsChanged = true;
        return { ...call, function: { ...call.function, arguments: maskedArgs } };
      });
      if (callsChanged) {
        nextToolCalls = mapped;
        changed = true;
      }
    }

    const result = changed
      ? { ...message, content: nextContent, ...(nextToolCalls ? { tool_calls: nextToolCalls } : {}) }
      : message;
    this.messageCache.set(message, result);
    return result;
  }

  maskMessages(messages: readonly ChatMessage[]): ChatMessage[] {
    const out = new Array<ChatMessage>(messages.length);
    for (let i = 0; i < messages.length; i += 1) {
      out[i] = this.maskMessage(messages[i]);
    }
    return out;
  }

  restoreText(text: string): string {
    if (!this.hasEntries || !text) return text;
    return restore(text, this.mapping);
  }
}
