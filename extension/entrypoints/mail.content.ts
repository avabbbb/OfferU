import { startWebmail } from "../src/mail/webmail-content";

// 只在这几个邮箱网页运行（和 src/mail/providers 的 hosts 一致，mail-providers.test.ts 校验）。
export default defineContentScript({
  matches: ["https://mail.google.com/*", "https://mail.qq.com/*", "https://wx.mail.qq.com/*", "https://mail.163.com/*"],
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
