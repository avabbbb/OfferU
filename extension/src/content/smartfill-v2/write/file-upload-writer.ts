// File upload component handling (semi-automated + explicit DataTransfer upload)
import type { ScannedField } from "../core/types.js";
import { simulateChange, simulateInput } from "./event-simulator.js";
import { verifyFileUpload } from "./verifier.js";
import { ownerDocumentOf, ownerWindowOf, tagNameOf } from "../shared/dom-utils.js";

export { verifyFileUpload };

export interface FileUploadResult {
  automated: boolean;
  verified?: boolean;
  message?: string;
  fallbackDownloadSuggested?: boolean;
}

export type ResumePdfFile = File | { name: string; size?: number; type?: string };

function isFileInput(element: Element | null | undefined): element is HTMLInputElement {
  if (!element || tagNameOf(element) !== "INPUT") return false;
  try {
    return String((element as HTMLInputElement).type || element.getAttribute("type") || "").toLowerCase() === "file";
  } catch {
    return false;
  }
}

function resolveFileInput(
  element: HTMLElement | null | undefined,
  field?: ScannedField | null,
): HTMLInputElement | null {
  const candidates: Array<Element | null | undefined> = [
    element,
    field?.element,
    field?.runtime?.hostElement,
    field?.runtime?.displayInput,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isFileInput(candidate)) return candidate;
    try {
      if (tagNameOf(candidate) === "LABEL") {
        const control = (candidate as HTMLLabelElement).control;
        if (isFileInput(control)) return control;
        const htmlFor = candidate.getAttribute("for");
        if (htmlFor) {
          const byId = ownerDocumentOf(candidate).getElementById(htmlFor);
          if (isFileInput(byId)) return byId;
        }
      }
      const nested = candidate.querySelector('input[type="file"]');
      if (isFileInput(nested)) return nested;
    } catch { /* ignore */ }
  }
  return null;
}

export async function highlightFileUpload(
  element: HTMLElement,
  field: ScannedField,
): Promise<FileUploadResult> {
  if (!element || !element.isConnected) {
    return { automated: false, verified: false, message: "上传组件不可用" };
  }

  try {
    // Add visual indicator near the upload element (inside its own document/realm)
    try { element.scrollIntoView({ block: "center", behavior: "smooth" }); } catch { /* ignore */ }

    const doc = ownerDocumentOf(element);
    const hint = doc.createElement("div");
    hint.className = "smartfill-upload-hint";
    hint.style.cssText =
      "display:inline-block;margin-left:8px;padding:2px 8px;background:#fef3c7;color:#92400e;"
      + "border-radius:4px;font-size:12px;font-weight:500;";
    hint.textContent = "请手动上传";
    hint.setAttribute("data-smartfill-hint", "true");

    const parent = element.parentElement;
    if (parent) {
      parent.style.position = parent.style.position || "relative";
      parent.appendChild(hint);
      // Auto-remove after 30 seconds (best effort; never blocks)
      try {
        setTimeout(() => {
          if (hint.isConnected) hint.remove();
        }, 30000);
      } catch { /* ignore */ }
    }

    return { automated: false, verified: false, message: "文件上传需手动操作，已标记位置" };
  } catch {
    return { automated: false, verified: false, message: "文件上传需手动操作" };
  }
}

interface DataTransferLike {
  items?: { add?: (file: unknown) => void };
  files?: unknown;
}

function createDataTransfer(win: Window & typeof globalThis): DataTransferLike {
  const winRecord = win as unknown as Record<string, unknown>;
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const DataTransferCtor = winRecord.DataTransfer ?? globalRecord.DataTransfer;
  if (typeof DataTransferCtor === "function") {
    try {
      const dt = new (DataTransferCtor as new () => DataTransferLike)();
      if (dt && dt.items && typeof dt.items.add === "function" && dt.files !== undefined) {
        return dt;
      }
    } catch { /* fall through to minimal shim */ }
  }
  const files: unknown[] = [];
  return {
    items: {
      add(file: unknown) {
        files.push(file);
      },
    },
    files,
  };
}

function fallbackResult(
  element: HTMLElement | null | undefined,
  input: HTMLInputElement | null,
  field?: ScannedField | null,
): FileUploadResult {
  const target = element && element.isConnected
    ? element
    : input ?? field?.element ?? null;
  if (target) {
    void highlightFileUpload(target, field ?? ({} as ScannedField));
  }
  return { automated: false, verified: false, fallbackDownloadSuggested: true };
}

/**
 * Explicit user-triggered PDF upload. Injects a File via DataTransfer, fires
 * input + change, and verifies the page actually kept the file. On any site
 * rejection returns an honest fallback suggestion instead of faking success.
 */
export async function uploadResumeFile(
  element: HTMLElement | null | undefined,
  field: ScannedField | null | undefined,
  pdfFile: ResumePdfFile,
): Promise<FileUploadResult> {
  const input = resolveFileInput(element, field);
  const fileName = String((pdfFile as { name?: unknown })?.name || "");
  if (!input || !input.isConnected || !fileName) {
    return fallbackResult(element, input, field);
  }

  try {
    const win = ownerWindowOf(input);
    const dt = createDataTransfer(win);
    try {
      dt.items?.add?.(pdfFile);
    } catch {
      return fallbackResult(element, input, field);
    }

    let assigned = false;
    try {
      (input as HTMLInputElement).files = (dt.files ?? null) as FileList;
      assigned = true;
    } catch {
      assigned = false;
    }
    if (!assigned) {
      return fallbackResult(element, input, field);
    }

    simulateInput(input, "");
    simulateChange(input);

    if (!verifyFileUpload(input, fileName)) {
      return fallbackResult(element, input, field);
    }
    return { automated: true, verified: true };
  } catch {
    return fallbackResult(element, input, field);
  }
}

export function cleanUploadHints(root: Document = document): void {
  const visit = (doc: Document, depth: number): void => {
    doc.querySelectorAll("[data-smartfill-hint]").forEach((el) => el.remove());
    if (depth <= 0) return;
    doc.querySelectorAll("iframe, frame").forEach((frame) => {
      try {
        const child = (frame as HTMLIFrameElement).contentDocument;
        if (child) visit(child, depth - 1);
      } catch { /* cross-origin */ }
    });
  };
  visit(root, 2);
}

export const __FileUploadWriterInternals = {
  resolveFileInput,
  createDataTransfer,
  verifyFileUpload,
};
