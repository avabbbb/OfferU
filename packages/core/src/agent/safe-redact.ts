// Irreversible redaction for user-visible Agent output (conversation messages,
// background notifications, audit previews). Unlike desensitize.ts (a
// reversible PII vault for LLM input), this never keeps a mapping.
//
// P2-22: deterministic machine ids are held out before the phone/email/secret
// passes, so an id such as group-result:...:13800138000 or batch-2026... is
// not mistaken for a phone number. Only the real id grammars are held; a
// token-shaped prefix followed by sk-/Bearer/@/phone stays visible to the
// secret passes, so a secret cannot hide behind it.
//
// Inputs are JSON-like values. Valid JSON strings are redacted structurally
// only when something changed; clean JSON round-trips unchanged. Map/Set/
// Headers/Error are not part of the notification payload contract and should
// be converted at the notifier boundary. Bare arrays of numbers are not
// treated as phones (a job id and a phone are indistinguishable there).

import { redactPii } from "../desensitize";
import { redactSecrets } from "./run-state";

// Real id grammars from run-state.ts / background-tasks.ts / the Python
// reference: run_<16 hex>, bgt_<12 hex>, conv_<12 hex>, conv_job_<id>_<12 hex>,
// entry_<24 hex>, input_<32 hex>, acq_<32 hex>, batch-<14 digits>-<4 chars>,
// group-result:<plan hex>:<group hex>, confirm-<12 hex>.
const MACHINE_TOKEN =
  /(?<![A-Za-z0-9])(?:group-result:[0-9a-fA-F]{1,64}:[0-9a-fA-F]{1,64}|(?:bg_notify|job-acquisition-notify):v\d+:(?:bgt|acq)_[0-9a-fA-F]{8,64}|confirm-[0-9a-fA-F]{12}|conv_job_[0-9]+_[0-9a-fA-F]{8,64}|acq-[0-9a-fA-F]{8,64}-[a-z0-9]{1,16}|batch-[0-9]{8,}-[0-9a-zA-Z_]{1,16}|(?:bgt|run|conv|req|entry|acq|bg|input|evt|task|turn|plan|group|node|proposal|draft|case|audit|outcome|receipt)_[0-9a-fA-F]{6,64})(?![A-Za-z0-9@])/g;

// Normalize a key to snake_case and match whole word segments. This catches
// db_password / githubToken / GITHUB_TOKEN / batch-..._token / cookie_header
// without over-matching tokenizer / public_key / secretary.
const SENSITIVE_WORDS = [
  "api_key",
  "apikey",
  "authorization",
  "proxy_authorization",
  "password",
  "passwd",
  "pass",
  "passphrase",
  "pwd",
  "secret",
  "token",
  "jwt",
  "cookie",
  "cookies",
  "set_cookie",
  "setcookie",
  "wt_2",
  "zp_stoken",
  "lt_auth",
  "unique_key",
  "uniquekey",
  "inited_user",
  "acw_sc_v_2",
  "acw_tc",
  "zp_passport",
  "51_job",
  "x_api_key",
  "client_secret",
  "secret_key",
  "private_key",
  "access_key",
  "accesskey",
  "clientsecret",
  "secretkey",
  "privatekey",
  "credential",
  "access_token",
  "refresh_token",
  "auth_token",
  "session_token",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "sessiontoken",
  "sessionid",
  "session",
  "sid",
  "phpsessid",
  "jsessionid",
  "csrf",
  "xsrf",
  "code_verifier",
  "codeverifier",
  "auth",
  "bearer",
];

// Compact/versioned forms: PGPASSWORD, newpassword, appsecret, apitoken,
// passwordv2, secretkeyv2, AccessKeyId. The suffix allowlist keeps tokenizer /
// secretary / passwordless / public_key non-sensitive.
const SENSITIVE_COMPACT = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "secretkey",
  "privatekey",
  "accesskey",
  "apikey",
  "token",
  "credential",
  "sessionid",
  "codeverifier",
  "authorization",
];
const COMPACT_SUFFIX = /^(?:v\d+|hash|value|id|\d+)?$/;

const BENIGN_WORDS = new Set([
  "count",
  "total",
  "status",
  "expiry",
  "expires",
  "ttl",
  "length",
  "len",
  "enabled",
  "type",
  "mode",
  "method",
  "policy",
  "usage",
  "name",
  "label",
]);

const SENSITIVE_HEADER = /^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|api-key|x-auth-token)$/i;
// Only header-like key names are matched, so "error: Cookie: ..." does not
// consume the nested Cookie line. Markdown emphasis between key and colon is
// accepted ("**Cookie**: ...").
const HEADER_KEY = String.raw`(?:[A-Za-z0-9_.-]*[_-])?(?:cookies?|setcookie|authorization)(?:[_-]header)?`;
const DECORATED_HEADER = new RegExp(String.raw`\b(${HEADER_KEY})(\s*[*\x60]*\s*[：:]\s*)([^\r\n]*)`, "gi");
const INLINE_HEADER = new RegExp(String.raw`\b(${HEADER_KEY})(\s*[*\x60]*\s*[＝=]\s*)([^\r\n]*)`, "gi");
const BASIC_INLINE = /\bBasic\s+([A-Za-z0-9+/]{4,}={0,2})/gi;
// Human-readable labels: "API key", "Secret Access Key", "Session ID",
// "Code Verifier", "Authorization Header", "**password**", "password[0]",
// "[token]", "user[password]". Bounded so long token runs stay linear.
const KEY_DOTS = String.raw`(?:\.[A-Za-z0-9_.-]{1,80})*`;
const KEY_WORD = String.raw`[A-Za-z0-9_.-]{1,80}(?:\[[A-Za-z0-9_.-]{0,80}\])?` + KEY_DOTS;
const KEY_FIRST = String.raw`(?:\[[A-Za-z0-9_.-]{1,80}\]` + KEY_DOTS
  + String.raw`|[*\x60]{0,4}[A-Za-z_][A-Za-z0-9_.-]{0,80}(?:\[[A-Za-z0-9_.-]{0,80}\])?` + KEY_DOTS + String.raw`)`;
const KEY_PHRASE = KEY_FIRST + String.raw`(?:[ \t\u3000*\x60]{1,4}` + KEY_WORD + String.raw`){0,3}[*\x60]{0,4}`;
const KEY_VALUE = new RegExp(
  String.raw`((` + KEY_PHRASE + String.raw`)["']?\s*[=:：＝]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic|Digest|Negotiate)\s+[^\r\n]+|[^\r\n,;}\]]+)`,
  "g",
);
const QUOTED_KEY_VALUE = /(["'])([A-Za-z0-9_. -]{1,80})\1\s*([=:：＝])\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;}\]]+)/g;
const CURLY_KEY_VALUE = /[“「『]([A-Za-z0-9_. -]{1,80})[”」』]\s*([=:：＝])\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;}\]]+)/g;
const URL_CREDENTIAL = /(\b[a-z][a-z0-9+.-]*:\/\/(?:[^/\s:@]*):)([^@\s/]+)(@)/gi;

const hold = (index: number) => `\u0000MR${index}\u0000`;
const HELD = /\u0000MR\d+\u0000/;
const PHONE_VALUE_WORDS = new Set(["number", "value", "phone", "mobile", "tel", "telephone"]);

function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Za-z])([0-9])/g, "$1_$2")
    .replace(/([0-9])([A-Za-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function singular(part: string): string {
  return part.endsWith("s") ? part.slice(0, -1) : part;
}

function keyVariants(key: string): string[][] {
  const parts = normalizeKey(key).split("_").filter(Boolean);
  if (!parts.length) return [];
  const variants = [parts];
  const one = parts.map(singular);
  if (one.some((part, index) => part !== parts[index])) variants.push(one);
  return variants;
}

function isBenignKey(key: string): boolean {
  return normalizeKey(key).split("_").filter(Boolean).some((part) => BENIGN_WORDS.has(part));
}

function isSensitiveKey(key: string): boolean {
  if (isBenignKey(key)) return false;
  const segmentHit = keyVariants(key).some((parts) => SENSITIVE_WORDS.some((word) => {
    const wanted = word.split("_");
    for (let index = 0; index <= parts.length - wanted.length; index += 1) {
      if (wanted.every((part, offset) => parts[index + offset] === part)) return true;
    }
    return false;
  }));
  if (segmentHit) return true;
  const compact = normalizeKey(key).replace(/_/g, "");
  return SENSITIVE_COMPACT.some((base) => {
    const index = compact.lastIndexOf(base);
    if (index < 0) return false;
    return COMPACT_SUFFIX.test(compact.slice(index + base.length));
  });
}

function isPhoneKey(key: string): boolean {
  if (isBenignKey(key)) return false;
  if (/手机|电话|联系方式/.test(key)) return true;
  const phoneParts = new Set(["phone", "mobile", "tel", "telephone"]);
  return keyVariants(key).some((parts) => parts.some((part) => phoneParts.has(part)));
}

function isPhoneValueKey(key: string): boolean {
  return normalizeKey(key).split("_").filter(Boolean).some((part) => PHONE_VALUE_WORDS.has(part));
}

function isHeaderLikeKey(key: string): boolean {
  if (isBenignKey(key)) return false;
  const parts = normalizeKey(key).split("_").filter(Boolean);
  const last = parts[parts.length - 1] || "";
  if (last === "cookie" || last === "cookies" || last === "setcookie" || last === "authorization") return true;
  return parts.includes("header")
    && (parts.includes("cookie") || parts.includes("cookies") || parts.includes("authorization"));
}

function protectable(token: string, after: string): boolean {
  if (token.length > 160 || token.includes("=") || after.startsWith("=")) return false;
  // A batch/acq suffix of "sk"/"bearer"/... is a secret marker, not an id.
  return !/(?:^|[-_])(?:sk|bearer|basic|digest|negotiate)$/i.test(token);
}

function holdMachineTokens(text: string): { text: string; tokens: string[] } {
  const tokens: string[] = [];
  const held = text.replace(MACHINE_TOKEN, (match: string, offset: number) => {
    const after = text.slice(offset + match.length, offset + match.length + 1);
    const rest = text.slice(offset + match.length);
    const continuation = rest.match(/^[A-Za-z0-9_.-]*/)?.[0] ?? "";
    if (!protectable(match, after) || isSensitiveKey(match + continuation)) return match;
    const index = tokens.push(match) - 1;
    return hold(index);
  });
  return { text: held, tokens };
}

function redactHeaders(text: string): string {
  const replaceLine = (match: string, key: string, separator: string, value: string) => {
    if (!isHeaderLikeKey(key)) return match;
    const held = value.match(/\u0000MR\d+\u0000/g) ?? [];
    return `${key}${separator}[REDACTED]${held.length ? ` ${held.join(" ")}` : ""}`;
  };
  let out = text.replace(DECORATED_HEADER, replaceLine);
  out = out.replace(INLINE_HEADER, replaceLine);
  return out;
}

function redactUrlCredentials(text: string): string {
  return text.replace(URL_CREDENTIAL, "$1[REDACTED]$3");
}

function looksLikeBasic(token: string): boolean {
  if (!/[A-Z]/.test(token) && !/[0-9]/.test(token)) return false;
  const decode = (globalThis as { atob?: (value: string) => string }).atob;
  if (!decode) return false;
  try {
    const padded = token + "=".repeat((4 - (token.length % 4)) % 4);
    // A real Basic credential decodes to "user:password"; prose such as
    // "Authentication" does not contain a colon.
    return decode(padded).includes(":");
  } catch {
    return false;
  }
}

function redactBasic(text: string): string {
  return text.replace(BASIC_INLINE, (match, token: string) => {
    if (!looksLikeBasic(token)) return match;
    return "Basic [REDACTED]";
  });
}

function replaceQuotedValue(match: string, key: string, rawValue: string): string {
  if (!isSensitiveKey(key)) return match;
  const quote = rawValue.startsWith('"') && rawValue.endsWith('"')
    ? '"'
    : rawValue.startsWith("'") && rawValue.endsWith("'")
      ? "'"
      : "";
  const inner = quote ? rawValue.slice(1, -1) : rawValue;
  if (HELD.test(inner) && inner.replace(/\u0000MR\d+\u0000/g, "").trim() === "") return match;
  return `${match.slice(0, match.length - rawValue.length)}${quote}[REDACTED]${quote}`;
}

function redactQuotedAssignments(text: string): string {
  return text
    .replace(QUOTED_KEY_VALUE, (match, _quote: string, key: string, _separator: string, rawValue: string) =>
      replaceQuotedValue(match, key, rawValue))
    .replace(CURLY_KEY_VALUE, (match, key: string, _separator: string, rawValue: string) =>
      replaceQuotedValue(match, key, rawValue));
}

function redactInlineAssignments(text: string, depth = 0): string {
  if (depth > 32) return text;
  text = redactQuotedAssignments(text);
  return text.replace(
    KEY_VALUE,
    (match, prefix: string, key: string, rawValue: string, offset: number, whole: string) => {
      if (!isSensitiveKey(key)) {
        // A non-sensitive label (error:, body:, ...) must not swallow the
        // credential nested in its value: rescan the value.
        return `${prefix}${redactInlineAssignments(rawValue, depth + 1)}`;
      }
      const quote = rawValue.startsWith('"') && rawValue.endsWith('"')
        ? '"'
        : rawValue.startsWith("'") && rawValue.endsWith("'")
          ? "'"
          : "";
      const inner = quote ? rawValue.slice(1, -1) : rawValue;
      // Header lines are already redacted; do not turn [REDACTED] into [REDACTED]].
      if ((quote && inner === "[REDACTED]") || (!quote && (rawValue === "[REDACTED" || rawValue === "[REDACTED]"))) {
        return match;
      }
      // Keep a value that is only held machine ids; otherwise redact the whole
      // value, even if a machine id is mixed with a real secret.
      if (HELD.test(inner) && inner.replace(/\u0000MR\d+\u0000/g, "").trim() === "") {
        return match;
      }
      if (!quote) {
        const after = whole.slice(offset + match.length, offset + match.length + 1);
        if ((after === "}" || after === "]" || after === ",")
          && /^(?:-?\d+(?:\.\d+)?|true|false|null)$/.test(rawValue)) {
          return `${prefix}null`;
        }
      }
      return `${prefix}${quote}[REDACTED]${quote}`;
    },
  );
}

function redactJsonLike(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const redacted = safeRedact(parsed);
    // Clean JSON keeps its exact formatting and big integers.
    if (redacted === parsed) return text;
    return JSON.stringify(redacted);
  } catch {
    return null;
  }
}

/** Redact one free-text string, preserving deterministic machine ids. */
export function safeRedactText(text: string): string {
  if (!text) return text;
  const asJson = redactJsonLike(text);
  if (asJson !== null) return asJson;
  const held = holdMachineTokens(text);
  let out = redactHeaders(held.text);
  out = redactUrlCredentials(out);
  out = redactInlineAssignments(out);
  out = redactSecrets(out);
  out = redactBasic(out);
  out = redactPii(out);
  for (let index = 0; index < held.tokens.length; index += 1) {
    out = out.split(hold(index)).join(held.tokens[index]);
  }
  return out;
}

function isOnlyMachineToken(value: string): boolean {
  const matches = value.match(MACHINE_TOKEN);
  if (!matches || matches.length !== 1) return false;
  return matches[0] === value;
}

function redactValue(value: unknown, seen: Set<object>, phoneContext = false): unknown {
  if (typeof value === "string") return safeRedactText(value);
  if (typeof value === "number") return phoneContext ? "[REDACTED_PHONE]" : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    let pairOut: string[] | null = null;
    if (value.length >= 2 && value.length % 2 === 0 && value.every((item) => typeof item === "string")) {
      const candidate = value.slice() as string[];
      let pairChanged = false;
      for (let index = 0; index < candidate.length; index += 2) {
        const name = candidate[index];
        if (SENSITIVE_HEADER.test(name.trim()) || isSensitiveKey(name)) {
          const nextValue = isOnlyMachineToken(candidate[index + 1]) ? candidate[index + 1] : "[REDACTED]";
          if (nextValue !== candidate[index + 1]) {
            candidate[index + 1] = nextValue;
            pairChanged = true;
          }
        }
      }
      if (pairChanged) pairOut = candidate;
    }
    seen.add(value);
    let changed = pairOut !== null;
    const out: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const item = pairOut ? pairOut[index] : value[index];
      const next = redactValue(item, seen, phoneContext);
      if (next !== item) changed = true;
      out.push(next);
    }
    seen.delete(value);
    return changed ? out : value;
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const obj = value as Record<string, unknown>;
    // Header pair objects such as {name:"Cookie", value:"SID=..."} or
    // {header_name:"Set-Cookie", header_value:"..."}. Names/values may be
    // capitalized and X-Auth-Token counts as sensitive.
    const headerNameKeys = new Set(["name", "header", "key", "header_name", "headername"]);
    const valueKeys = new Set([
      "value",
      "header_value",
      "headervalue",
      "val",
      "values",
      "raw",
      "raw_value",
      "contents",
      "content",
      "body",
      "data",
      "text",
      "payload",
    ]);
    const headerCandidates = Object.entries(obj)
      .filter(([key]) => headerNameKeys.has(normalizeKey(key)))
      .map(([, item]) => item)
      .filter((item): item is string => typeof item === "string");
    const headerPair = headerCandidates.some((candidate) => {
      const name = candidate.trim();
      return SENSITIVE_HEADER.test(name) || isSensitiveKey(name);
    });
    const entries: Array<[string, unknown]> = [];
    let changed = false;
    for (const [key, item] of Object.entries(obj)) {
      const safeKey = safeRedactText(key);
      if (safeKey !== key) changed = true;
      let next: unknown;
      const keyIsPhone = isPhoneKey(key);
      if (headerPair && valueKeys.has(normalizeKey(key))) {
        next = typeof item === "string" && isOnlyMachineToken(item) ? item : "[REDACTED]";
      } else if (isSensitiveKey(key) && !(typeof item === "string" && isOnlyMachineToken(item))) {
        next = "[REDACTED]";
      } else if (typeof item === "number") {
        next = keyIsPhone || (phoneContext && isPhoneValueKey(key)) ? "[REDACTED_PHONE]" : item;
      } else {
        next = redactValue(item, seen, !isBenignKey(key) && (phoneContext || keyIsPhone));
      }
      if (next !== item) changed = true;
      entries.push([safeKey, next]);
    }
    seen.delete(value);
    // fromEntries creates __proto__ as an own data property, not a prototype.
    return changed ? Object.fromEntries(entries) : value;
  }
  return value;
}

/**
 * Recursively redact a JSON-like value. Returns the original reference when
 * nothing changed (same structural-sharing rule as redactSecrets).
 */
export function safeRedact<T>(value: T): T {
  return redactValue(value, new Set<object>()) as T;
}
