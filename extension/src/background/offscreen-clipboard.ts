import { safeExtensionError } from "../lib/safe-error.js";
import type { ClipboardCopyResponse, Message } from "../types.js";

const OFFSCREEN_CLIPBOARD_DOCUMENT = "offscreen/clipboard.html";
const OFFSCREEN_WRITE_TIMEOUT_MS = 10000;

let creatingOffscreenDocument: Promise<void> | null = null;
const pendingClipboardRequests = new Map<string, (result: ClipboardCopyResponse) => void>();

function buildOffscreenRequestId(): string {
  return `offscreen-clip-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function getOffscreenApi(): {
  createDocument: (options: {
    url: string;
    reasons: string[];
    justification: string;
  }) => Promise<void>;
} | null {
  return (chrome as typeof chrome & {
    offscreen?: {
      createDocument: (options: {
        url: string;
        reasons: string[];
        justification: string;
      }) => Promise<void>;
    };
  }).offscreen || null;
}

async function hasOffscreenDocument(documentUrl: string): Promise<boolean> {
  const runtimeWithContexts = chrome.runtime as typeof chrome.runtime & {
    getContexts?: (options: {
      contextTypes?: string[];
      documentUrls?: string[];
    }) => Promise<Array<{ contextType?: string; documentUrl?: string }>>;
  };

  if (!runtimeWithContexts.getContexts) {
    return false;
  }

  const contexts = await runtimeWithContexts.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [documentUrl],
  });

  return contexts.length > 0;
}

async function ensureOffscreenClipboardDocument(): Promise<void> {
  const offscreenApi = getOffscreenApi();
  if (!offscreenApi) {
    throw new Error("当前浏览器不支持 offscreen 剪贴板能力");
  }

  const documentUrl = chrome.runtime.getURL(OFFSCREEN_CLIPBOARD_DOCUMENT);
  if (await hasOffscreenDocument(documentUrl)) {
    return;
  }

  if (!creatingOffscreenDocument) {
    creatingOffscreenDocument = offscreenApi
      .createDocument({
        url: OFFSCREEN_CLIPBOARD_DOCUMENT,
        reasons: ["CLIPBOARD"],
        justification: "Write exported resume image to clipboard from extension context",
      })
      .finally(() => {
        creatingOffscreenDocument = null;
      });
  }

  await creatingOffscreenDocument;
}

function waitForOffscreenResult(requestId: string): Promise<ClipboardCopyResponse> {
  return new Promise<ClipboardCopyResponse>((resolve) => {
    const timer = setTimeout(() => {
      pendingClipboardRequests.delete(requestId);
      resolve({ ok: false, error: "离屏复制超时" });
    }, OFFSCREEN_WRITE_TIMEOUT_MS);

    pendingClipboardRequests.set(requestId, (result) => {
      clearTimeout(timer);
      pendingClipboardRequests.delete(requestId);
      resolve(result);
    });
  });
}

export function resolveOffscreenClipboardResult(requestId: string, result: ClipboardCopyResponse): void {
  const resolver = pendingClipboardRequests.get(requestId);
  if (resolver) {
    resolver(result);
  }
}

export async function copyImageToClipboardViaOffscreen(imageUrl: string): Promise<ClipboardCopyResponse> {
  if (!imageUrl) {
    return { ok: false, error: "缺少图片地址" };
  }

  try {
    await ensureOffscreenClipboardDocument();

    const requestId = buildOffscreenRequestId();
    const waitResult = waitForOffscreenResult(requestId);

    chrome.runtime.sendMessage({
      type: "OFFSCREEN_WRITE_IMAGE",
      requestId,
      imageUrl,
    } as Message);

    return await waitResult;
  } catch (error: unknown) {
    return { ok: false, error: safeExtensionError(error, "离屏复制失败") };
  }
}
