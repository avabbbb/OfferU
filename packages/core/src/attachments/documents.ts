// Cross-runtime pure-TypeScript document text extractors (DOCX + PDF).
// Zero node:* / React / DOM imports: runs identically in browsers (local-web),
// Cloudflare Workers, and Node 22+ (companion fallback when poppler is absent).

import { CoreError } from "../types";
import { zipEntries, zipRead, ZipError } from "./zip";
import { pptxText } from "./pptx";

const MAX_DOC_TEXT = 30_000;
const MAX_PDF_INFLATE_BYTES = 32 * 1024 * 1024;
const MAX_DOCX_XML_BYTES = 20 * 1024 * 1024;

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
const unescapeXml = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const num = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(num) && num >= 0 && num <= 0x10ffff ? String.fromCodePoint(num) : whole;
    }
    return XML_ENTITIES[code] ?? whole;
  });

function paragraphText(xml: string): string {
  let out = "";
  for (const match of xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>/g)) {
    out += match[1] !== undefined ? unescapeXml(match[1]) : match[2] === "tab" ? "\t" : "\n";
  }
  return out;
}

/** Pure-TS .docx → text (OOXML zip + word/document.xml, paragraphs + tables). */
export async function docxTextFromBytes(bytes: Uint8Array): Promise<string> {
  let entries;
  try {
    entries = zipEntries(bytes);
  } catch (error) {
    if (error instanceof ZipError) throw new CoreError("这个 Word 文件打不开（不是 .docx 或已损坏）");
    throw error;
  }
  const docEntry = entries.find((e) => e.name === "word/document.xml");
  if (!docEntry) throw new CoreError("这个 Word 文件打不开（缺少正文 word/document.xml）");
  if (docEntry.size > MAX_DOCX_XML_BYTES) throw new CoreError("这个 Word 文件正文过大，无法在浏览器中读取");
  const raw = await zipRead(bytes, docEntry);
  const xml = new TextDecoder("utf-8", { fatal: false }).decode(raw);
  const body = xml.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, "");
  const paragraphs = [...body.matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/g)].map((m) => paragraphText(m[1] ?? ""));
  let text = paragraphs.join("\n");
  for (const table of xml.matchAll(/<w:tbl\b[\s\S]*?<\/w:tbl>/g)) {
    for (const row of table[0].matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
      const cells = [...row[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)].map((cell) =>
        [...cell[0].matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/g)].map((p) => paragraphText(p[1] ?? "")).join("\n"),
      );
      text += "\n" + cells.join(" | ");
    }
  }
  const cleaned = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!cleaned) throw new CoreError("这个 Word 文件里没有可提取的文字内容");
  return cleaned;
}

// ---------- Pure-TS PDF text extraction (Web DecompressionStream + ToUnicode CMap) ----------

function bytesToLatin1(bytes: Uint8Array): string {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
  }
  return out;
}

async function inflateStream(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === "undefined") return null;
  for (const format of ["deflate", "deflate-raw"] as const) {
    try {
      const stream = new Blob([data as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream(format));
      const reader = stream.getReader();
      const parts: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_PDF_INFLATE_BYTES) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        parts.push(value);
      }
      const merged = new Uint8Array(total);
      let at = 0;
      for (const p of parts) {
        merged.set(p, at);
        at += p.length;
      }
      return merged;
    } catch {
      // Try next inflate framing
    }
  }
  return null;
}

function decodeHexToUnicode(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    // UTF-16BE decoding (standard for PDF ToUnicode targets & Chinese resumes)
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      if (code >= 0xd800 && code <= 0xdbff && i + 3 < bytes.length) {
        const low = (bytes[i + 2] << 8) | bytes[i + 3];
        if (low >= 0xdc00 && low <= 0xdfff) {
          out += String.fromCodePoint(0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00));
          i += 2;
          continue;
        }
      }
      if (code !== 0xfeff && code !== 0) out += String.fromCharCode(code);
    }
    return out;
  }
  return bytesToLatin1(bytes);
}

interface CMapTable {
  map: Map<string, string>;
  keyHexLengths: number[];
}

function parseToUnicodeCMap(text: string): CMapTable | null {
  if (!text.includes("beginbfchar") && !text.includes("beginbfrange")) return null;
  const map = new Map<string, string>();
  const lenSet = new Set<number>();

  // beginbfchar ... endbfchar
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const src = pair[1].toUpperCase();
      const dst = decodeHexToUnicode(pair[2]);
      if (dst) {
        map.set(src, dst);
        lenSet.add(src.length);
      }
    }
  }

  // beginbfrange ... endbfrange
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const content = block[1];
    // Array form: <start> <end> [<u1> <u2> ...]
    for (const arrMatch of content.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([\s\S]*?)\]/g)) {
      const start = parseInt(arrMatch[1], 16);
      const end = parseInt(arrMatch[2], 16);
      const hexLen = arrMatch[1].length;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end - start > 4096) continue;
      const targets = [...arrMatch[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((m) => m[1]);
      for (let i = 0; i <= end - start && i < targets.length; i++) {
        const key = (start + i).toString(16).toUpperCase().padStart(hexLen, "0");
        const dst = decodeHexToUnicode(targets[i]);
        if (dst) {
          map.set(key, dst);
          lenSet.add(hexLen);
        }
      }
    }
    // Sequential form: <start> <end> <dstStart>
    for (const seqMatch of content.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const start = parseInt(seqMatch[1], 16);
      const end = parseInt(seqMatch[2], 16);
      const hexLen = seqMatch[1].length;
      const dstHex = seqMatch[3];
      if (!Number.isFinite(start) || !Number.isFinite(end) || end - start > 4096) continue;
      const dstBase = parseInt(dstHex, 16);
      if (!Number.isFinite(dstBase)) continue;
      for (let i = 0; i <= end - start; i++) {
        const key = (start + i).toString(16).toUpperCase().padStart(hexLen, "0");
        const nextDstHex = (dstBase + i).toString(16).padStart(dstHex.length, "0");
        const dst = decodeHexToUnicode(nextDstHex);
        if (dst) {
          map.set(key, dst);
          lenSet.add(hexLen);
        }
      }
    }
  }

  if (!map.size) return null;
  return { map, keyHexLengths: [...lenSet].sort((a, b) => b - a) };
}

function decodePdfLiteralString(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n") { bytes.push(10); i++; continue; }
      if (next === "r") { bytes.push(13); i++; continue; }
      if (next === "t") { bytes.push(9); i++; continue; }
      if (next === "b") { bytes.push(8); i++; continue; }
      if (next === "f") { bytes.push(12); i++; continue; }
      if (next === "(" || next === ")" || next === "\\") { bytes.push(next.charCodeAt(0)); i++; continue; }
      if (next === "\r" || next === "\n") {
        if (next === "\r" && raw[i + 2] === "\n") i += 2;
        else i += 1;
        continue;
      }
      if (next >= "0" && next <= "7") {
        let oct = next;
        if (i + 2 < raw.length && raw[i + 2] >= "0" && raw[i + 2] <= "7") oct += raw[i + 2];
        if (oct.length === 2 && i + 3 < raw.length && raw[i + 3] >= "0" && raw[i + 3] <= "7") oct += raw[i + 3];
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
    }
    bytes.push(raw.charCodeAt(i) & 0xff);
  }
  const u8 = new Uint8Array(bytes);
  // UTF-16BE BOM inside literal string
  if (u8.length >= 2 && u8[0] === 0xfe && u8[1] === 0xff) {
    let hex = "";
    for (let i = 2; i < u8.length; i++) hex += u8[i].toString(16).padStart(2, "0");
    return decodeHexToUnicode(hex);
  }
  return bytesToLatin1(u8);
}

function decodePdfHexString(hexRaw: string, cmaps: readonly CMapTable[]): string {
  const hex = hexRaw.replace(/\s+/g, "").toUpperCase();
  if (!hex) return "";
  // Try ToUnicode CMap lookup across extracted CMap tables (highest hit rate wins)
  let bestOut = "";
  let bestHits = 0;
  for (const cmap of cmaps) {
    let out = "";
    let hits = 0;
    let at = 0;
    while (at < hex.length) {
      let matched = false;
      for (const kLen of cmap.keyHexLengths) {
        if (at + kLen <= hex.length) {
          const val = cmap.map.get(hex.slice(at, at + kLen));
          if (val !== undefined) {
            out += val;
            hits += 1;
            at += kLen;
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        at += 2;
      }
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestOut = out;
    }
  }
  if (bestHits > 0) return bestOut;
  // UTF-16BE BOM <FEFF...>
  if (hex.startsWith("FEFF")) return decodeHexToUnicode(hex.slice(4));
  // Fallback: ASCII/Latin1 bytes if printable, else UTF-16BE
  const bytes = new Uint8Array(Math.floor(hex.length / 2));
  let printableAscii = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
    bytes[i] = b;
    if ((b >= 32 && b <= 126) || b === 9 || b === 10 || b === 13) printableAscii += 1;
  }
  if (bytes.length > 0 && printableAscii / bytes.length >= 0.85) return bytesToLatin1(bytes);
  return decodeHexToUnicode(hex);
}

/** Extract readable text from one decompressed PDF content stream. */
function extractTextFromContentStream(streamText: string, cmaps: readonly CMapTable[]): string {
  if (!streamText.includes("BT") || !streamText.includes("ET")) return "";
  const lines: string[] = [];
  let current = "";
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) lines.push(trimmed);
    current = "";
  };

  for (const bt of streamText.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
    const block = bt[1];
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      // Skip whitespace & comments
      if (ch === "%") {
        while (i < block.length && block[i] !== "\n" && block[i] !== "\r") i++;
        continue;
      }
      if (/\s/.test(ch)) { i++; continue; }

      // Literal string (...) followed by Tj / ' / "
      if (ch === "(") {
        let depth = 1;
        let j = i + 1;
        while (j < block.length && depth > 0) {
          if (block[j] === "\\") { j += 2; continue; }
          if (block[j] === "(") depth++;
          else if (block[j] === ")") depth--;
          j++;
        }
        const lit = block.slice(i + 1, j - 1);
        const rest = block.slice(j, j + 12);
        if (/^\s*(?:Tj|'|")/.test(rest)) {
          if (/^\s*['"]/.test(rest)) flush();
          current += decodePdfLiteralString(lit);
        }
        i = j;
        continue;
      }

      // Hex string <...> followed by Tj / ' / "
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end < 0) break;
        const hex = block.slice(i + 1, end);
        const rest = block.slice(end + 1, end + 13);
        if (/^\s*(?:Tj|'|")/.test(rest)) {
          if (/^\s*['"]/.test(rest)) flush();
          current += decodePdfHexString(hex, cmaps);
        }
        i = end + 1;
        continue;
      }

      // Array [...] TJ
      if (ch === "[") {
        let j = i + 1;
        let arrText = "";
        while (j < block.length && block[j] !== "]") {
          if (block[j] === "(") {
            let depth = 1;
            let k = j + 1;
            while (k < block.length && depth > 0) {
              if (block[k] === "\\") { k += 2; continue; }
              if (block[k] === "(") depth++;
              else if (block[k] === ")") depth--;
              k++;
            }
            arrText += decodePdfLiteralString(block.slice(j + 1, k - 1));
            j = k;
          } else if (block[j] === "<" && block[j + 1] !== "<") {
            const end = block.indexOf(">", j + 1);
            if (end < 0) break;
            arrText += decodePdfHexString(block.slice(j + 1, end), cmaps);
            j = end + 1;
          } else if (block[j] === "-" || (block[j] >= "0" && block[j] <= "9")) {
            let k = j + 1;
            while (k < block.length && /[\d.]/.test(block[k])) k++;
            const kern = Number(block.slice(j, k));
            if (Number.isFinite(kern) && kern <= -180 && arrText && !arrText.endsWith(" ")) arrText += " ";
            j = k;
          } else {
            j++;
          }
        }
        const after = block.slice(j + 1, j + 12);
        if (/^\s*TJ\b/.test(after)) current += arrText;
        i = j + 1;
        continue;
      }

      // Text positioning line-break hints: T*, Td, TD, Tm
      const opMatch = /^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(Td|TD)\b/.exec(block.slice(i, i + 40));
      if (opMatch) {
        const ty = Number(opMatch[2]);
        if (Math.abs(ty) >= 4) flush();
        else if (current && !current.endsWith(" ")) current += " ";
        i += opMatch[0].length;
        continue;
      }
      if (block.startsWith("T*", i) && !/[A-Za-z0-9]/.test(block[i + 2] ?? "")) {
        flush();
        i += 2;
        continue;
      }
      const tmMatch = /^(?:-?\d+(?:\.\d+)?\s+){5}-?\d+(?:\.\d+)?\s+Tm\b/.exec(block.slice(i, i + 80));
      if (tmMatch) {
        flush();
        i += tmMatch[0].length;
        continue;
      }

      i++;
    }
    flush();
  }
  return lines.join("\n");
}

/**
 * Pure-TS PDF → text extractor for browsers (local-web) and companion fallback without poppler.
 * Decodes FlateDecode & raw streams, ToUnicode CMaps (Chinese + Latin resumes), and BT/ET blocks.
 */
export async function pdfTextFromBytes(bytes: Uint8Array): Promise<string> {
  const head = bytesToLatin1(bytes.subarray(0, Math.min(bytes.length, 1024)));
  if (!head.includes("%PDF-")) throw new CoreError("这个文件不是有效的 PDF", "invalid");

  const rawLatin = bytesToLatin1(bytes);
  if (/\/Encrypt\b/.test(rawLatin)) {
    throw new CoreError("这个 PDF 有密码保护，请先取消密码再上传", "invalid");
  }

  const decodedStreams: string[] = [];
  const cmaps: CMapTable[] = [];

  // Scan all PDF stream ... endstream blocks
  const streamRe = /<<([\s\S]{0,4000}?)>>\s*stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = streamRe.exec(rawLatin)) !== null) {
    const dict = match[1];
    const dataStart = match.index + match[0].length;
    const endIdx = rawLatin.indexOf("endstream", dataStart);
    if (endIdx < 0) break;
    let dataEnd = endIdx;
    while (dataEnd > dataStart && (bytes[dataEnd - 1] === 0x0a || bytes[dataEnd - 1] === 0x0d)) dataEnd--;
    const slice = bytes.subarray(dataStart, dataEnd);
    streamRe.lastIndex = endIdx + 9;

    // Skip image/font binary streams that obviously cannot hold text or ToUnicode CMaps
    if (/\/Subtype\s*\/Image\b/.test(dict) || /\/Length1\b/.test(dict)) continue;

    let decodedBytes: Uint8Array | null = slice;
    if (/\/FlateDecode\b/.test(dict)) {
      decodedBytes = await inflateStream(slice);
      if (!decodedBytes) continue;
    } else if (/\/(?:DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode|ASCII85Decode|LZWDecode)\b/.test(dict)) {
      continue;
    }

    const streamText = bytesToLatin1(decodedBytes);
    const cmap = parseToUnicodeCMap(streamText);
    if (cmap) {
      cmaps.push(cmap);
      continue;
    }
    if (streamText.includes("BT") && streamText.includes("ET")) {
      decodedStreams.push(streamText);
    }
  }

  const chunks: string[] = [];
  for (const s of decodedStreams) {
    const extracted = extractTextFromContentStream(s, cmaps);
    if (extracted.trim()) chunks.push(extracted.trim());
  }

  const joined = chunks
    .join("\n\n")
    .replace(/\u0000/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!joined) {
    throw new CoreError("这份 PDF 没有可提取的文字层（可能是纯扫描图片），建议截图发给 Agent 识别或粘贴简历文字", "invalid");
  }
  return joined;
}

/** Unified pure-TS document reader for .pdf / .docx / .pptx / .txt / .md (browser + Node). */
export async function extractDocumentText(
  filename: string,
  bytes: Uint8Array,
  pdfReader?: (data: Uint8Array) => Promise<string>,
): Promise<{ text: string; truncated: boolean }> {
  const dot = filename.lastIndexOf(".");
  const suffix = dot > 0 ? filename.slice(dot).toLowerCase() : "";
  let text: string;
  if (suffix === ".pdf") text = await (pdfReader ? pdfReader(bytes) : pdfTextFromBytes(bytes));
  else if (suffix === ".docx") text = await docxTextFromBytes(bytes);
  else if (suffix === ".pptx") text = await pptxText(bytes);
  else if ([".txt", ".md", ".markdown"].includes(suffix)) text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  else throw new CoreError("只支持 PDF、Word（.docx）、PPTX、txt 和 md");

  const cleaned = text.replace(/\n{3,}/g, "\n\n").trim();
  const chars = Array.from(cleaned);
  return {
    text: chars.length <= MAX_DOC_TEXT ? cleaned : chars.slice(0, MAX_DOC_TEXT).join(""),
    truncated: chars.length > MAX_DOC_TEXT,
  };
}
