// Browser PDF text extraction backed by Mozilla PDF.js (Apache-2.0, lazy-loaded on first PDF upload
// so initial page load stays zero-cost). Handles Chrome/Notion/Word/LaTeX subset CID fonts, Chinese/English
// ToUnicode CMaps, multi-column layouts, tables, and multi-page resumes; falls back to pure-TS pdfTextFromBytes
// only when running inside stripped test runtimes (e.g. jsdom) where PDF.js worker cannot boot.

import { CoreError, pdfTextFromBytes } from "@offeru/core";

interface TextRun {
  str: string;
  x: number;
  y: number;
  w: number;
}

/** Reconstruct readable text lines from PDF.js text items, respecting simple 2-column resume layouts. */
function layoutRunsToText(items: ReadonlyArray<Record<string, unknown>>, pageWidth: number): string {
  const runs: TextRun[] = [];
  for (const item of items) {
    if (typeof item.str !== "string") continue;
    const str = item.str;
    if (!str.trim()) continue;
    const transform = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    runs.push({
      str,
      x: Number(transform[4] ?? 0),
      y: Number(transform[5] ?? 0),
      w: Number(item.width ?? 0),
    });
  }
  if (!runs.length) return "";

  const formatColumn = (col: TextRun[]): string => {
    const sorted = [...col].sort((a, b) => (Math.abs(b.y - a.y) > 4 ? b.y - a.y : a.x - b.x));
    const lines: string[] = [];
    let currentY: number | null = null;
    let current: TextRun[] = [];
    const flush = () => {
      if (!current.length) return;
      current.sort((a, b) => a.x - b.x);
      let line = "";
      for (let i = 0; i < current.length; i++) {
        const cur = current[i];
        if (i > 0) {
          const prev = current[i - 1];
          const gap = cur.x - (prev.x + prev.w);
          const needsSpace = gap > 3 && !/[\u4e00-\u9fa5]$/.test(line) && !/^[\u4e00-\u9fa5]/.test(cur.str);
          if (needsSpace) line += " ";
        }
        line += cur.str;
      }
      if (line.trim()) lines.push(line.trim());
      current = [];
    };
    for (const run of sorted) {
      if (currentY !== null && Math.abs(run.y - currentY) > 4) flush();
      current.push(run);
      currentY = run.y;
    }
    flush();
    return lines.join("\n");
  };

  // Detect 2-column layout (e.g. Notion/Canva sidebar resumes): distinct vertical gutter around 28%-52% width
  if (pageWidth > 300 && runs.length >= 10) {
    const splitX = pageWidth * 0.38;
    const left = runs.filter((r) => r.x + r.w <= splitX + 12);
    const right = runs.filter((r) => r.x >= splitX - 12);
    const spanning = runs.filter((r) => r.x < splitX - 12 && r.x + r.w > splitX + 12);
    if (left.length >= 4 && right.length >= 4 && spanning.length <= 2) {
      const topSpan = spanning.filter((r) => r.y > Math.max(...left.map((x) => x.y), ...right.map((x) => x.y)) - 20);
      const restLeft = left;
      const restRight = right;
      return [formatColumn(topSpan), formatColumn(restLeft), formatColumn(restRight)].filter(Boolean).join("\n\n");
    }
  }

  return formatColumn(runs);
}

let workerConfigured = false;

export async function extractBrowserPdfText(bytes: Uint8Array): Promise<string> {
  if (!bytes.length) throw new CoreError("文件是空的");
  // Fast check for jsdom / unit test environment without real browser Canvas/Worker
  const isJsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent || "");
  if (isJsdom) return pdfTextFromBytes(bytes);

  try {
    const pdfjs = await import("pdfjs-dist");
    if (!workerConfigured) {
      const workerMod = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
      pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
      workerConfigured = true;
    }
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
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const text = layoutRunsToText(content.items as unknown as ReadonlyArray<Record<string, unknown>>, viewport.width);
        if (text) pages.push(text);
      }
      const cjkSpace = /([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])[ \t]+([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])/g;
      const supp: Record<string, string> = {
        "⺟": "母", "⺠": "民", "⺫": "目", "⺬": "示", "⺮": "竹", "⺶": "羊", "⺷": "羊", "⺹": "老",
        "⺼": "月", "⺽": "臼", "⻁": "虎", "⻂": "衣", "⻃": "西", "⻄": "西", "⻅": "见", "⻆": "角",
        "⻇": "角", "⻉": "贝", "⻋": "车", "⻐": "金", "⻓": "长", "⻒": "长", "⻔": "门", "⻕": "谷",
        "⻗": "雨", "⻘": "青", "⻙": "韦", "⻚": "页", "⻛": "风", "⻜": "飞", "⻝": "食", "⻠": "食",
        "⻢": "马", "⻣": "骨", "⻤": "鬼", "⻥": "鱼", "⻦": "鸟", "⻧": "卤", "⻨": "麦", "⻩": "黄",
        "⻪": "麦", "⻫": "齐", "⻬": "齐", "⻭": "齿", "⻮": "齿", "⻯": "龙", "⻰": "龙", "⻱": "龟", "⻳": "龟",
      };
      const suppRe = new RegExp(`[${Object.keys(supp).join("")}]`, "g");
      const joined = pages
        .join("\n\n")
        .replace(/[\u2F00-\u2FDF]/g, (ch) => ch.normalize("NFKC"))
        .replace(suppRe, (ch) => supp[ch] ?? ch)
        .replace(cjkSpace, "$1$2")
        .replace(cjkSpace, "$1$2")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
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
