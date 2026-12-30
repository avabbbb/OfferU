// Zero-dependency WOFF/TTF decoder for Shixiseng's icon font.
//
// Shixiseng obfuscates Chinese characters by swapping them into the Unicode
// private-use area (U+E000–U+F8FF) and shipping a rotating WOFF font whose
// `cmap` maps those PUA codepoints to glyph ids and whose `post` table carries
// names like `uni56DB` / `uni30`. We parse those tables with `node:zlib`
// (no font library) and build PUA codepoint -> decoded character maps.

import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

const PUA_START = 0xe000;
const PUA_END = 0xf8ff;
const WOFF_SIGNATURE = 0x774f4646; // 'wOFF'
const SFNT_SIGNATURES = new Set([
  0x00010000, // TrueType outlines
  0x74727565, // 'true'
  0x4f54544f, // 'OTTO' (CFF)
]);
const POST_VERSION_2 = 0x00020000;
const MAX_FONT_TABLE_BYTES = 32 * 1024 * 1024;
const SITE_ORIGIN = "https://www.shixiseng.com";

function u16(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 2 > data.length) throw new Error("字体数据越界");
  return (data[offset] << 8) | data[offset + 1];
}

function i16(data: Uint8Array, offset: number): number {
  const value = u16(data, offset);
  return value & 0x8000 ? value - 0x10000 : value;
}

function u32(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > data.length) throw new Error("字体数据越界");
  return data[offset] * 0x1000000 + (data[offset + 1] << 16) + (data[offset + 2] << 8) + data[offset + 3];
}

function latin1(data: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || length < 0 || offset + length > data.length) throw new Error("字体数据越界");
  return Buffer.from(data.buffer, data.byteOffset + offset, length).toString("latin1");
}

function ascii(data: Uint8Array, offset: number, length: number): string {
  return latin1(data, offset, length);
}

function readTables(data: Uint8Array): Map<string, Uint8Array> {
  if (data.length < 12) throw new Error("无效的字体文件");
  const signature = u32(data, 0);
  const tables = new Map<string, Uint8Array>();

  if (signature === WOFF_SIGNATURE) {
    if (data.length < 44) throw new Error("无效的 WOFF 字体");
    const numTables = u16(data, 12);
    let directoryOffset = 44;
    for (let index = 0; index < numTables; index += 1) {
      if (directoryOffset + 20 > data.length) throw new Error("WOFF 表目录损坏");
      const tag = ascii(data, directoryOffset, 4);
      const tableOffset = u32(data, directoryOffset + 4);
      const compLength = u32(data, directoryOffset + 8);
      const origLength = u32(data, directoryOffset + 12);
      directoryOffset += 20;
      if (tableOffset + compLength > data.length) throw new Error(`WOFF 表 ${tag} 越界`);
      if (origLength > MAX_FONT_TABLE_BYTES) throw new Error(`WOFF 表 ${tag} 过大`);
      const raw = data.subarray(tableOffset, tableOffset + compLength);
      if (compLength < origLength) {
        let inflated: Uint8Array;
        try {
          inflated = new Uint8Array(inflateSync(raw, { maxOutputLength: MAX_FONT_TABLE_BYTES }));
        } catch {
          throw new Error(`WOFF 表 ${tag} 解压失败`);
        }
        if (inflated.length > MAX_FONT_TABLE_BYTES) throw new Error(`WOFF 表 ${tag} 过大`);
        tables.set(tag, inflated);
      } else {
        tables.set(tag, raw);
      }
    }
    return tables;
  }

  if (SFNT_SIGNATURES.has(signature)) {
    const numTables = u16(data, 4);
    let directoryOffset = 12;
    for (let index = 0; index < numTables; index += 1) {
      if (directoryOffset + 16 > data.length) throw new Error("SFNT 表目录损坏");
      const tag = ascii(data, directoryOffset, 4);
      const tableOffset = u32(data, directoryOffset + 8);
      const length = u32(data, directoryOffset + 12);
      directoryOffset += 16;
      if (tableOffset + length > data.length) throw new Error(`SFNT 表 ${tag} 越界`);
      tables.set(tag, data.subarray(tableOffset, tableOffset + length));
    }
    return tables;
  }

  throw new Error("不支持的字体格式");
}

function parseCmapFormat4(table: Uint8Array, offset: number, output: Map<number, number>): void {
  const segCount = u16(table, offset + 6) / 2;
  if (!Number.isInteger(segCount) || segCount <= 0) return;
  const endCodes = offset + 14;
  const startCodes = endCodes + segCount * 2 + 2;
  const deltas = startCodes + segCount * 2;
  const rangeOffsets = deltas + segCount * 2;
  if (rangeOffsets + segCount * 2 > table.length) throw new Error("cmap Format 4 越界");

  for (let index = 0; index < segCount; index += 1) {
    const end = u16(table, endCodes + index * 2);
    const start = u16(table, startCodes + index * 2);
    if (start === 0xffff || start > end) continue;
    const delta = i16(table, deltas + index * 2);
    const rangeOffset = u16(table, rangeOffsets + index * 2);
    const from = Math.max(start, PUA_START);
    const to = Math.min(end, PUA_END);
    if (from > to) continue;

    for (let codepoint = from; codepoint <= to; codepoint += 1) {
      let glyphId: number;
      if (rangeOffset === 0) {
        glyphId = (codepoint + delta) & 0xffff;
      } else {
        const glyphAddress = rangeOffsets + index * 2 + rangeOffset + (codepoint - start) * 2;
        if (glyphAddress + 2 > table.length) continue;
        glyphId = u16(table, glyphAddress);
        if (glyphId !== 0) glyphId = (glyphId + delta) & 0xffff;
      }
      if (glyphId !== 0) output.set(codepoint, glyphId);
    }
  }
}

function parseCmapFormat12(table: Uint8Array, offset: number, output: Map<number, number>): void {
  if (offset + 16 > table.length) throw new Error("cmap Format 12 越界");
  const numGroups = u32(table, offset + 12);
  if (numGroups > 100000) throw new Error("cmap Format 12 分组过多");
  for (let index = 0; index < numGroups; index += 1) {
    const position = offset + 16 + index * 12;
    if (position + 12 > table.length) break;
    const start = u32(table, position);
    const end = u32(table, position + 4);
    const startGlyph = u32(table, position + 8);
    if (start > end) continue;
    const from = Math.max(start, PUA_START);
    const to = Math.min(end, PUA_END);
    if (from > to) continue;
    for (let codepoint = from; codepoint <= to; codepoint += 1) {
      const glyphId = startGlyph + (codepoint - start);
      if (glyphId > 0 && glyphId <= 0xffff) output.set(codepoint, glyphId);
    }
  }
}

function parseCmap(table: Uint8Array): Map<number, number> {
  if (table.length < 4) throw new Error("cmap 表损坏");
  const numTables = u16(table, 2);
  const glyphs = new Map<number, number>();
  const seenOffsets = new Set<number>();
  for (let index = 0; index < numTables; index += 1) {
    const record = 4 + index * 8;
    if (record + 8 > table.length) break;
    const offset = u32(table, record + 4);
    if (seenOffsets.has(offset)) continue;
    seenOffsets.add(offset);
    if (offset + 2 > table.length) continue;
    const format = u16(table, offset);
    if (format === 4) parseCmapFormat4(table, offset, glyphs);
    else if (format === 12) parseCmapFormat12(table, offset, glyphs);
  }
  return glyphs;
}

function parsePostNames(table: Uint8Array): string[] {
  if (table.length < 34) return [];
  if (u32(table, 0) !== POST_VERSION_2) return [];
  const numGlyphs = u16(table, 32);
  const indexEnd = 34 + numGlyphs * 2;
  if (indexEnd > table.length) throw new Error("post 表损坏");
  const customCounts: number[] = [];
  let maxCustom = -1;
  for (let index = 0; index < numGlyphs; index += 1) {
    const nameIndex = u16(table, 34 + index * 2);
    customCounts.push(nameIndex);
    if (nameIndex >= 258) maxCustom = Math.max(maxCustom, nameIndex - 258);
  }
  const customNames: string[] = [];
  let position = indexEnd;
  for (let index = 0; index <= maxCustom; index += 1) {
    if (position >= table.length) {
      customNames.push("");
      continue;
    }
    const length = table[position];
    position += 1;
    if (position + length > table.length) {
      customNames.push("");
      position = table.length;
      continue;
    }
    customNames.push(ascii(table, position, length));
    position += length;
  }
  return customCounts.map((nameIndex) => {
    if (nameIndex >= 258) return customNames[nameIndex - 258] ?? "";
    return "";
  });
}

function safeCodePoint(codepoint: number): string {
  if (!Number.isFinite(codepoint) || codepoint < 0 || codepoint > 0x10ffff) return "";
  if (codepoint >= 0xd800 && codepoint <= 0xdfff) return "";
  try {
    return String.fromCodePoint(codepoint);
  } catch {
    return "";
  }
}

function charFromGlyphName(name: string): string {
  if (!name) return "";
  // Real live glyph names are variable length: `uni30`, `uni58`, `uni4c`,
  // as well as standard `uni4E00`. Parse the hex suffix as the codepoint.
  const uni = /^uni([0-9A-Fa-f]{2,6})$/.exec(name);
  if (uni) return safeCodePoint(Number.parseInt(uni[1], 16));
  const u = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (u) return safeCodePoint(Number.parseInt(u[1], 16));
  if (name.length === 1) {
    const codepoint = name.codePointAt(0) ?? 0;
    if (codepoint >= 0x21 && codepoint <= 0x7e) return name;
  }
  return "";
}

/** Parse a WOFF or raw sfnt TTF/OTF font and map PUA codepoints to characters. */
export function decodeWoffToPuaMap(fontBytes: Uint8Array): Map<number, string> {
  const tables = readTables(fontBytes);
  const cmap = tables.get("cmap");
  if (!cmap) throw new Error("字体缺少 cmap 表");
  const post = tables.get("post");
  const output = new Map<number, string>();
  if (!post) return output;
  const names = parsePostNames(post);
  if (!names.length) return output;
  const glyphs = parseCmap(cmap);
  for (const [codepoint, glyphId] of glyphs) {
    if (codepoint < PUA_START || codepoint > PUA_END) continue;
    const name = names[glyphId] ?? "";
    const decoded = charFromGlyphName(name);
    if (decoded) output.set(codepoint, decoded);
  }
  return output;
}

const fontMapCache = new Map<string, Map<number, string>>();
let fontMapCompiles = 0;
let fontMapHits = 0;

/** SHA-256 over the WOFF bytes; `?rand=` query strings never enter the key. */
export function fontContentHash(fontBytes: Uint8Array): string {
  return createHash("sha256").update(fontBytes).digest("hex");
}

/** Compile and cache by font content hash (never by the rotating `?rand=` URL). */
export function decodeWoffToPuaMapCached(fontBytes: Uint8Array): Map<number, string> {
  const hash = fontContentHash(fontBytes);
  const cached = fontMapCache.get(hash);
  if (cached) {
    fontMapHits += 1;
    return cached;
  }
  const decoded = decodeWoffToPuaMap(fontBytes);
  fontMapCache.set(hash, decoded);
  fontMapCompiles += 1;
  return decoded;
}

export function resetFontCacheForTests(): void {
  fontMapCache.clear();
  fontMapCompiles = 0;
  fontMapHits = 0;
}

export function fontCacheStatsForTests(): { entries: number; compiles: number; hits: number } {
  return { entries: fontMapCache.size, compiles: fontMapCompiles, hits: fontMapHits };
}

function resolveProviderUrl(raw: string, baseUrl: string): string | null {
  try {
    const url = new URL(raw.trim(), baseUrl);
    if (url.protocol !== "https:" || url.origin !== SITE_ORIGIN) return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Extract the `@font-face { font-family: myFont; src: url(...) }` URL. */
export function extractFontUrl(html: string, baseUrl: string = SITE_ORIGIN): string | null {
  if (!html) return null;
  const blocks = html.matchAll(/@font-face\s*\{([^}]*)\}/gi);
  for (const match of blocks) {
    const body = match[1] ?? "";
    const familyMatch = /font-family\s*:\s*(['"]?)([^;'"}]+)\1/i.exec(body);
    if (!familyMatch) continue;
    if (familyMatch[2].trim() !== "myFont") continue;
    const urlMatch = /url\(\s*(['"]?)([^'")]+)\1\s*\)/i.exec(body);
    if (!urlMatch) continue;
    return resolveProviderUrl(urlMatch[2], baseUrl);
  }
  return null;
}

const HEX_ENTITY = /&(?:amp;)?#x([0-9a-fA-F]{2,6});?/gi;
const DEC_ENTITY = /&(?:amp;)?#(\d{2,7});?/g;

/** True when any private-use-area character survived decoding. */
export function hasPuaChar(text: string): boolean {
  return /[\uE000-\uF8FF]/.test(text);
}

/**
 * Decode HTML text and PUA obfuscation:
 * - single-encoded `&#xNNNN;` / semicolon-less `&#xNNNN`
 * - double-encoded `&amp;#xNNNN;`
 * - literal PUA characters left by the HTML parser or raw attributes
 * Unknown PUA glyphs are preserved (never silently dropped) so callers can
 * detect `font_decode_failed` and drop the affected item.
 */
export function decodeShixisengText(
  text: string,
  fontMap?: ReadonlyMap<number, string> | null,
): string {
  if (!text) return "";
  let output = String(text)
    .replace(HEX_ENTITY, (whole, hex: string) => {
      const decoded = safeCodePoint(Number.parseInt(hex, 16));
      return decoded || whole;
    })
    .replace(DEC_ENTITY, (whole, decimal: string) => {
      const decoded = safeCodePoint(Number.parseInt(decimal, 10));
      return decoded || whole;
    });
  if (fontMap && fontMap.size > 0) {
    output = output.replace(/[\uE000-\uF8FF]/g, (char) => {
      const codepoint = char.codePointAt(0);
      if (codepoint === undefined) return char;
      return fontMap.get(codepoint) ?? char;
    });
  }
  return output.replace(/\s+/g, " ").trim();
}
