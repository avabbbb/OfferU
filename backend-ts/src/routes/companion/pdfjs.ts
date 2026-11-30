// Node companion PDF text fallback using Mozilla PDF.js (Apache-2.0, lazy-loaded only when poppler pdftotext
// is absent, e.g. fresh Windows installs). Falls back to pure-TS pdfTextFromBytes if PDF.js fails.

import { CoreError, pdfTextFromBytes } from "@offeru/core";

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
      const joined = pages.join("\n\n").trim();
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
