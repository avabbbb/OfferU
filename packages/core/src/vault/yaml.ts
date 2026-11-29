// The YAML subset OfferU vault frontmatter needs: what we write, and what Obsidian,
// people and Agents typically write back (block maps / lists, flow [..] {..}, quoted
// and plain scalars, | and > block scalars, comments). No anchors, tags or multi-docs.
// Pure TypeScript, no dependencies: the browser, the companion and the CLI share it.

export class YamlError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(`第 ${line} 行：${message}`);
    this.name = "YamlError";
    this.line = line;
  }
}

type Line = { no: number; indent: number; text: string };

const NUMBER = /^[-+]?(?:\d+|\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const RESERVED_WORDS = /^(?:~|null|true|false|yes|no|on|off|y|n|\.nan|[-+]?\.inf)$/i;

// ---------- emit ----------

/** Can this string be written without quotes and read back as the same string by any YAML 1.1/1.2 parser? */
function plainSafe(value: string): boolean {
  if (!value || value !== value.trim()) return false;
  if (/[\u0000-\u001f\u007f\u2028\u2029\ufeff]/.test(value)) return false;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(value)) return false;
  if (value.includes(": ") || value.includes(" #") || value.endsWith(":")) return false;
  if (RESERVED_WORDS.test(value) || NUMBER.test(value)) return false;
  // YAML 1.1 sexagesimal / octal / hex lookalikes (12:30, 0o17, 0x1F)
  if (/^[-+]?[\d_]+(?::[\d_]+)+(?:\.\d*)?$/.test(value) || /^0[xob]/i.test(value)) return false;
  return true;
}

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return plainSafe(value) ? value : JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  // Objects and lists of objects: JSON is valid YAML flow and round-trips exactly.
  return JSON.stringify(value);
}

const isScalar = (value: unknown) => typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/** Top-level mapping → frontmatter text (no --- fences). Lists of scalars are block lists (Obsidian's own style). */
export function emitYaml(data: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const name = /^[A-Za-z_][\w-]*$/.test(key) ? key : JSON.stringify(key);
    if (Array.isArray(value) && value.length && value.every(isScalar)) {
      lines.push(`${name}:`);
      for (const item of value) lines.push(`  - ${scalar(item)}`);
    } else {
      lines.push(`${name}: ${scalar(value)}`);
    }
  }
  return lines.join("\n");
}

// ---------- parse ----------

function resolvePlain(text: string): unknown {
  if (text === "" || text === "~" || /^null$/i.test(text)) return null;
  if (/^(?:true|yes|on)$/i.test(text)) return true;
  if (/^(?:false|no|off)$/i.test(text)) return false;
  if (NUMBER.test(text)) {
    const number = Number(text);
    if (Number.isFinite(number) && (!/^[-+]?\d+$/.test(text) || Number.isSafeInteger(number))) return number;
  }
  return text;
}

/** Strip a trailing ` # comment` that is outside quotes. */
function stripComment(text: string): string {
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text;
}

function doubleQuoted(text: string, line: number): string {
  try {
    return JSON.parse(text.replace(/\\\//g, "/").replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1").replace(/\t/g, "\\t")) as string;
  } catch {
    throw new YamlError(`双引号字符串写法不对：${text.slice(0, 40)}`, line);
  }
}

function singleQuoted(text: string, line: number): string {
  if (!text.endsWith("'") || text.length < 2) throw new YamlError(`单引号没有闭合：${text.slice(0, 40)}`, line);
  return text.slice(1, -1).replace(/''/g, "'");
}

/** Split flow content at top-level commas, respecting quotes and nesting. */
function splitFlow(body: string, line: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) throw new YamlError("括号或引号没有闭合", line);
  parts.push(body.slice(start));
  return parts.map((part) => part.trim()).filter((part, index, all) => part !== "" || index < all.length - 1);
}

function flowKey(item: string, line: number): [string, string] {
  if (item.startsWith('"')) {
    const end = item.search(/(?<!\\)"\s*:/);
    if (end < 0) throw new YamlError(`映射项缺少冒号：${item}`, line);
    return [doubleQuoted(item.slice(0, end + 1), line), item.slice(item.indexOf(":", end) + 1).trim()];
  }
  if (item.startsWith("'")) {
    const end = item.search(/'\s*:/);
    if (end < 0) throw new YamlError(`映射项缺少冒号：${item}`, line);
    return [singleQuoted(item.slice(0, end + 1), line), item.slice(item.indexOf(":", end) + 1).trim()];
  }
  const colon = item.search(/:(\s|$)/);
  if (colon < 0) throw new YamlError(`映射项缺少冒号：${item}`, line);
  return [item.slice(0, colon).trim(), item.slice(colon + 1).trim()];
}

function parseFlow(text: string, line: number): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // YAML flow with plain items: [实习, 前端] / {a: 1}
  }
  const open = text[0];
  const close = open === "[" ? "]" : "}";
  if (!text.endsWith(close)) throw new YamlError(`${open} 没有闭合`, line);
  const items = splitFlow(text.slice(1, -1), line);
  if (open === "[") return items.map((item) => parseScalar(item, line));
  const out: Record<string, unknown> = {};
  for (const item of items) {
    const [key, value] = flowKey(item, line);
    out[key] = parseScalar(value, line);
  }
  return out;
}

function parseScalar(raw: string, line: number): unknown {
  const text = raw.trim();
  if (text.startsWith('"')) return doubleQuoted(text, line);
  if (text.startsWith("'")) return singleQuoted(text, line);
  if (text.startsWith("[") || text.startsWith("{")) return parseFlow(text, line);
  if (/^[&*!]/.test(text)) throw new YamlError(`不支持锚点、引用或标签：${text.slice(0, 20)}`, line);
  return resolvePlain(stripComment(text));
}

class Parser {
  private index = 0;

  constructor(private readonly lines: Line[], private readonly raw: string[]) {}

  private peek(): Line | undefined {
    return this.lines[this.index];
  }

  parseDocument(): Record<string, unknown> {
    const first = this.peek();
    if (!first) return {};
    if (first.indent !== 0) throw new YamlError("顶层不能缩进", first.no);
    const value = this.parseBlock(0);
    const rest = this.peek();
    if (rest) throw new YamlError("缩进不对", rest.no);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new YamlError("frontmatter 要是「键: 值」的映射", first.no);
    return value as Record<string, unknown>;
  }

  private parseBlock(indent: number): unknown {
    const first = this.peek()!;
    return first.text === "-" || first.text.startsWith("- ") ? this.parseSeq(indent) : this.parseMap(indent);
  }

  private parseSeq(indent: number): unknown[] {
    const out: unknown[] = [];
    for (let line = this.peek(); line && line.indent === indent && (line.text === "-" || line.text.startsWith("- ")); line = this.peek()) {
      const rest = line.text.slice(1).trim();
      if (!rest) {
        this.index += 1;
        const next = this.peek();
        out.push(next && next.indent > indent ? this.parseBlock(next.indent) : null);
      } else if (/^[^"'[{][^:]*:(\s|$)/.test(rest) || /^["'][^"']*["']\s*:(\s|$)/.test(rest)) {
        // "- key: value" starts a mapping whose keys sit two columns in
        const inner = indent + line.text.length - line.text.slice(1).trimStart().length;
        this.lines[this.index] = { ...line, indent: inner, text: rest };
        out.push(this.parseMap(inner));
      } else {
        this.index += 1;
        out.push(this.valueAfter(rest, indent, line.no));
      }
    }
    return out;
  }

  private parseMap(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (let line = this.peek(); line && line.indent === indent; line = this.peek()) {
      if (line.text === "-" || line.text.startsWith("- ")) throw new YamlError("这里应该是「键: 值」，不是列表项", line.no);
      const [key, rest] = this.splitKey(line);
      if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(`键 ${key} 重复`, line.no);
      this.index += 1;
      if (!rest) {
        const next = this.peek();
        if (next && next.indent > indent) out[key] = this.parseBlock(next.indent);
        else if (next && next.indent === indent && (next.text === "-" || next.text.startsWith("- "))) out[key] = this.parseSeq(indent);
        else out[key] = null;
      } else {
        out[key] = this.valueAfter(rest, indent, line.no);
      }
    }
    const stray = this.peek();
    if (stray && stray.indent > indent) throw new YamlError("缩进不对", stray.no);
    return out;
  }

  private splitKey(line: Line): [string, string] {
    const text = line.text;
    let keyEnd: number;
    let key: string;
    if (text.startsWith('"') || text.startsWith("'")) {
      const q = text[0];
      let i = 1;
      for (; i < text.length; i += 1) {
        if (q === '"' && text[i] === "\\") i += 1;
        else if (text[i] === q && !(q === "'" && text[i + 1] === "'")) break;
        else if (q === "'" && text[i] === "'") i += 1;
      }
      key = q === '"' ? doubleQuoted(text.slice(0, i + 1), line.no) : singleQuoted(text.slice(0, i + 1), line.no);
      keyEnd = text.indexOf(":", i + 1);
      if (keyEnd < 0 || text.slice(i + 1, keyEnd).trim()) throw new YamlError("键后面要有冒号", line.no);
    } else {
      keyEnd = text.search(/:(\s|$)/);
      if (keyEnd <= 0) throw new YamlError(`缺少「键: 值」的冒号：${text.slice(0, 40)}`, line.no);
      key = text.slice(0, keyEnd).trim();
    }
    return [key, stripComment(text.slice(keyEnd + 1).trim())];
  }

  /** The value after "key:" or "- ": block scalar, multi-line flow / quoted / plain, or a one-line scalar. */
  private valueAfter(rest: string, indent: number, no: number): unknown {
    const block = /^([|>])([+-]?)\d*$/.exec(rest);
    if (block) return this.blockScalar(block[1] as "|" | ">", block[2], indent);
    let text = rest;
    // Continuation lines (more indented) of a flow collection, a quoted string or a plain scalar.
    const unbalanced = () => {
      if (text.startsWith("[") || text.startsWith("{")) {
        try { splitFlow(text, no); return false; } catch { return true; }
      }
      if (text.startsWith('"')) return text.length < 2 || !/(?<!\\)"$/.test(text);
      if (text.startsWith("'")) return text.length < 2 || !text.endsWith("'");
      return false;
    };
    const plain = !/^["'[{]/.test(text);
    for (let next = this.peek(); next && next.indent > indent && (unbalanced() || plain); next = this.peek()) {
      text += (plain ? " " : text.startsWith('"') || text.startsWith("'") ? " " : "") + next.text;
      this.index += 1;
    }
    return parseScalar(text, no);
  }

  private blockScalar(style: "|" | ">", chomp: string, indent: number): string {
    // Block scalars read the raw lines (blank lines and comments-looking text are content).
    const parentNo = this.lines[this.index - 1].no;
    const collected: string[] = [];
    let contentIndent = -1;
    let rawNo = parentNo + 1;
    for (; rawNo <= this.raw.length; rawNo += 1) {
      const rawLine = this.raw[rawNo - 1];
      if (!rawLine.trim()) {
        collected.push("");
        continue;
      }
      const lineIndent = rawLine.length - rawLine.trimStart().length;
      if (lineIndent <= indent) break;
      if (contentIndent < 0) contentIndent = lineIndent;
      if (lineIndent < contentIndent) break;
      collected.push(rawLine.slice(contentIndent));
    }
    // Drop the parsed lines we consumed.
    while (this.peek() && this.peek()!.no < rawNo) this.index += 1;
    let trailing = 0;
    while (collected.length && collected[collected.length - 1] === "") {
      collected.pop();
      trailing += 1;
    }
    let text = style === "|"
      ? collected.join("\n")
      : collected.reduce((acc, line, i) => (i === 0 ? line : line === "" ? `${acc}\n` : acc.endsWith("\n") || acc === "" ? acc + line : `${acc} ${line}`), "");
    if (chomp === "+") text += "\n".repeat(trailing + 1);
    else if (chomp !== "-" && collected.length) text += "\n";
    return text;
  }
}

/** Parse frontmatter text (between the --- fences) into a mapping. Throws YamlError with a 1-based line. */
export function parseYaml(text: string, firstLine = 1): Record<string, unknown> {
  const raw = text.replace(/\r\n?/g, "\n").split("\n");
  const lines: Line[] = [];
  raw.forEach((rawLine, i) => {
    const no = i + 1;
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) return;
    const lead = /^[ \t]*/.exec(rawLine)![0];
    if (lead.includes("\t")) throw new YamlError("缩进不能用 Tab，请用空格", no + firstLine - 1);
    lines.push({ no, indent: lead.length, text: rawLine.slice(lead.length).trimEnd() });
  });
  try {
    return new Parser(lines, raw).parseDocument();
  } catch (cause) {
    if (cause instanceof YamlError && firstLine !== 1) throw new YamlError(cause.message.replace(/^第 \d+ 行：/, ""), cause.line + firstLine - 1);
    throw cause;
  }
}

export type Frontmatter = { data: Record<string, unknown> | null; body: string };

/**
 * Split a Markdown file into frontmatter + body. No leading `---` line means no frontmatter.
 * The body loses the blank line we write after the fence and its trailing whitespace.
 */
export function splitFrontmatter(text: string): Frontmatter {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!/^---[ \t]*\n/.test(normalized)) return { data: null, body: normalized.trim() };
  const lines = normalized.split("\n");
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
  if (end < 0) throw new YamlError("frontmatter 缺少结束的 ---", 1);
  const data = parseYaml(lines.slice(1, end).join("\n"), 2);
  const body = lines.slice(end + 1).join("\n").replace(/^\n/, "").trimEnd();
  return { data, body };
}

export function joinFrontmatter(data: Record<string, unknown>, body: string): string {
  const head = `---\n${emitYaml(data)}\n---\n`;
  return body.trim() ? `${head}\n${body.trimEnd()}\n` : head;
}
