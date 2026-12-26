// 导出简历：有本机伴侣（装了 Chromium）就下载后端打印的 PDF/PNG；网页版没有打印机（接口回 501），
// PDF 改用浏览器自己的打印——把和预览同一份的 HTML 放进隐藏 iframe 调 window.print()，用户「另存为 PDF」。
import { resumeFileName } from "@offeru/core";

import { bridgeHeaders } from "@/lib/bridge";
import { apiUrl, tool, type Doc, type Profile } from "@/lib/core";
import { resolveStyle } from "@/lib/resumeStyle";

export type ExportOutcome = "downloaded" | "printed";

/** Content-Disposition 里的 filename*（UTF-8）优先，其次 filename。 */
export function dispositionName(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try { return decodeURIComponent(star[1].trim()); } catch { /* 坏编码就用下面的 */ }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1] : fallback;
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 隐藏 iframe 里打印一份完整 HTML；title 是打印对话框里默认的文件名。打印对话框关掉后移除 iframe。 */
export function printHtml(html: string, title = "简历"): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    frame.onload = () => {
      frame.onload = null;
      const win = frame.contentWindow;
      if (!win) { frame.remove(); reject(new Error("浏览器不让打印")); return; }
      try {
        win.document.title = title;
        win.addEventListener("afterprint", () => window.setTimeout(() => frame.remove(), 0), { once: true });
        win.focus();
        win.print();
        resolve();
      } catch (error) {
        frame.remove();
        reject(error);
      }
    };
    frame.srcdoc = html;
    document.body.appendChild(frame);
  });
}

export interface SchoolLogoHit {
  school_name: string;
  file: string;
  url: string;
}

/** Shared POST /api/resume/render helper (preview, template thumbnails, and browser print share one path + bridgeHeaders). */
export async function renderResumeHtml(payload: { resume: unknown; body?: string; style: unknown }): Promise<string> {
  const res = await fetch(apiUrl("/api/resume/render"), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...bridgeHeaders() },
    body: JSON.stringify(payload),
    redirect: "error",
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text;
    try { detail = String(JSON.parse(text).detail ?? text); } catch { /* plain text error */ }
    throw new Error(detail || `渲染失败（${res.status}）`);
  }
  return text;
}

export async function searchSchoolLogos(query: string): Promise<SchoolLogoHit[]> {
  const res = await fetch(apiUrl("/api/resume/assets/school-logos?q=" + encodeURIComponent(query)), {
    headers: bridgeHeaders(),
    redirect: "error",
  });
  if (!res.ok) throw new Error(await res.text());
  const body: unknown = await res.json();
  return body && typeof body === "object" && "items" in body && Array.isArray(body.items) ? (body.items as SchoolLogoHit[]) : [];
}

export async function uploadResumeLogo(file: File): Promise<{ name: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(apiUrl("/api/resume/logo"), {
    method: "POST",
    body: form,
    headers: bridgeHeaders(),
    redirect: "error",
  });
  if (!res.ok) throw new Error(await res.text());
  const body: unknown = await res.json();
  if (!body || typeof body !== "object" || !("name" in body) || typeof body.name !== "string") throw new Error("bad response");
  return { name: body.name };
}

export async function useSchoolLogo(file: string): Promise<{ name: string }> {
  const res = await fetch(apiUrl("/api/resume/assets/school-logos/" + encodeURIComponent(file) + "/use"), {
    method: "POST",
    headers: bridgeHeaders(),
    redirect: "error",
  });
  if (!res.ok) throw new Error(await res.text());
  const body: unknown = await res.json();
  if (!body || typeof body !== "object" || !("name" in body) || typeof body.name !== "string") throw new Error("bad response");
  return { name: body.name };
}

/** 网页版的 PDF：取简历记录和档案，走 POST /api/resume/render（和预览、和伴侣打印的是同一份 HTML），交给浏览器打印。 */
async function printDoc(docId: number): Promise<void> {
  const [{ record: doc }, profileRes] = await Promise.all([
    tool<{ record: Doc }>("get", { type: "doc", id: docId }),
    tool<{ record: Profile | null }>("get", { type: "profile" }).catch(() => ({ record: null })),
  ]);
  const profile = profileRes?.record ?? null;
  const html = await renderResumeHtml({ resume: doc.resume ?? null, body: doc.body ?? "", style: resolveStyle(doc.style, doc.template) });
  // 打印对话框默认文件名和导出的 PDF 一致：档案名 + 简历名去重，缺省回退简历里的姓名。
  const fromFile = resumeFileName(doc as unknown as Record<string, unknown>, profile as unknown as Record<string, unknown> | null)
    .replace(/\.pdf$/i, "").trim();
  const basicsName = ((doc.resume as { basics?: { name?: string } } | null | undefined)?.basics?.name ?? "").trim();
  const title = fromFile && fromFile !== "简历" ? fromFile : basicsName || fromFile || "简历";
  await printHtml(html, title);
}

/**
 * 导出 PDF / PNG。伴侣在：下载它打印的文件。没有打印机（501）：PDF 走浏览器打印，PNG 报错让用户改用 PDF。
 */
export async function exportResume(docId: number, kind: "pdf" | "png"): Promise<ExportOutcome> {
  const res = await fetch(apiUrl(`/api/resume/${docId}/${kind}`), { headers: bridgeHeaders() });
  if (res.ok) {
    saveBlob(await res.blob(), dispositionName(res.headers.get("Content-Disposition"), `resume.${kind}`));
    return "downloaded";
  }
  if (res.status === 501 && kind === "pdf") {
    await printDoc(docId);
    return "printed";
  }
  if (res.status === 501) throw new Error("网页版导不了 PNG，请用「下载 PDF」（浏览器打印另存为 PDF）");
  const payload = await res.json().catch(() => ({}));
  throw new Error(String(payload?.detail || `导出失败（${res.status}）`));
}
