import { startWebmail } from "../src/mail/webmail-content";

// 只在这几个邮箱网页运行（和 src/mail/providers 的 hosts 一致，mail-providers.test.ts 校验）。
export default defineContentScript({
  matches: [
    "https://mail.google.com/*",
    "https://mail.qq.com/*",
    "https://wx.mail.qq.com/*",
    "https://mail.163.com/*",
    "https://outlook.live.com/*",
    "https://outlook.office.com/*",
    "https://outlook.office365.com/*",
  ],
  runAt: "document_idle",
  main() {
    try {
      startWebmail(window, {
        send: (message) =>
          new Promise((resolve) => {
            chrome.runtime.sendMessage(message, (response) => {
              void chrome.runtime.lastError;
              resolve(response as Record<string, unknown> | undefined);
            });
          }),
        onMessage: (listener) => {
          chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
            const out = listener(message);
            if (out === undefined) return false;
            if (out && typeof (out as Promise<unknown>).then === "function") {
              (out as Promise<unknown>).then(sendResponse, () => sendResponse({ ok: false, error: "扫描邮箱页失败" }));
              return true;
            }
            sendResponse(out);
            return false;
          });
        },
      });
    } catch {
      // extension context gone (reloaded)
    }
  },
});
