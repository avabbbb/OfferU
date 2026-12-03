// Node companion PDF text fallback using Mozilla PDF.js (Apache-2.0, lazy-loaded only when poppler pdftotext
// is absent, e.g. fresh Windows installs). Falls back to pure-TS pdfTextFromBytes if PDF.js fails.

import { CoreError, pdfTextFromBytes } from "@offeru/core";

const CJK_OR_PUNCT = /([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])[ \t]+([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])/g;
const KANGXI_RE = /[\u2F00-\u2FDF]/g;
// CJK Radicals Supplement (U+2E80–U+2EFF) commonly emitted by macOS PingFang / Chrome / Notion PDFs
// that Unicode NFKC intentionally leaves untouched (e.g. `⻆` U+2EC6 -> `角`, `⻅` -> `见`, `⻓` -> `长`).
const CJK_RADICAL_SUPP: Record<string, string> = {
  "⺟": "母", "⺠": "民", "⺫": "目", "⺬": "示", "⺮": "竹", "⺶": "羊", "⺷": "羊", "⺹": "老",
  "⺼": "月", "⺽": "臼", "⻁": "虎", "⻂": "衣", "⻃": "西", "⻄": "西", "⻅": "见", "⻆": "角",
  "⻇": "角", "⻉": "贝", "⻋": "车", "⻐": "金", "⻓": "长", "⻒": "长", "⻔": "门", "⻕": "谷",
  "⻗": "雨", "⻘": "青", "⻙": "韦", "⻚": "页", "⻛": "风", "⻜": "飞", "⻝": "食", "⻠": "食",
  "⻢": "马", "⻣": "骨", "⻤": "鬼", "⻥": "鱼", "⻦": "鸟", "⻧": "卤", "⻨": "麦", "⻩": "黄",
  "⻪": "麦", "⻫": "齐", "⻬": "齐", "⻭": "齿", "⻮": "齿", "⻯": "龙", "⻰": "龙", "⻱": "龟",
  "⻳": "龟",
};
const CJK_RADICAL_SUPP_RE = new RegExp(`[${Object.keys(CJK_RADICAL_SUPP).join("")}]`, "g");

/**
 * Normalize PDF.js extracted text for Notion / macOS / Chrome-printed Chinese PDFs:
 * 1) Maps Kangxi Radicals (U+2F00–U+2FDF) and CJK Radicals Supplement (U+2E80–U+2EFF, e.g. `⻆`→`角`)
 *    to canonical CJK ideographs without mangling Chinese full-width punctuation (`，：｜`);
 * 2) Collapses spurious single spaces inserted between adjacent CJK glyphs/punctuation while keeping English word spaces intact.
 */
export function normalizePdfExtractedText(raw: string): string {
  let out = raw
    .replace(KANGXI_RE, (ch) => ch.normalize("NFKC"))
    .replace(CJK_RADICAL_SUPP_RE, (ch) => CJK_RADICAL_SUPP[ch] ?? ch);
  // Two passes catch consecutive separated characters like `个 ⼈ ⽹ 站` -> `个人网站`.
  out = out.replace(CJK_OR_PUNCT, "$1$2").replace(CJK_OR_PUNCT, "$1$2");
  return out.replace(/[ \t]+\n/g, "\n").trim();
}

export async function extractNodePdfText(bytes: Uint8Array): Promise<string> {
  if (!bytes.length) throw new CoreError("文件是空的");
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: bytes.slice(),
      useSystemFonts: true,
      disableFontFace: true,
    });
    try {
      const doc = await task.promise;
      const pages: string[] = [];
      for (let p = 1; p <= doc.numPages; p += 1) {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        let lastY: number | null = null;
        const lines: string[] = [];
        let cur: string[] = [];
        for (const raw of content.items) {
          const item = raw as { str?: string; transform?: number[] };
          if (typeof item.str !== "string") continue;
          const y = Math.round(item.transform?.[5] ?? 0);
          if (lastY !== null && Math.abs(y - lastY) > 4) {
            if (cur.length) lines.push(cur.join(" ").trim());
            cur = [];
          }
          if (item.str.trim()) cur.push(item.str);
          lastY = y;
        }
        if (cur.length) lines.push(cur.join(" ").trim());
        const pageText = lines.join("\n").trim();
        if (pageText) pages.push(pageText);
      }
      const joined = normalizePdfExtractedText(pages.join("\n\n"));
      if (!joined) {
        throw new CoreError("这份 PDF 没有可提取的文字层（可能是纯扫描图片），建议截图发给 Agent 识图或另存为可选中文字的 PDF", "invalid");
      }
      return joined;
    } finally {
      await task.destroy().catch(() => undefined);
    }
  } catch (err) {
    if (err instanceof CoreError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/password/i.test(msg)) {
      throw new CoreError("这份 PDF 有密码保护，请先解除密码后再上传", "invalid");
    }
    return pdfTextFromBytes(bytes);
  }
}
