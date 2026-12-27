import { expect, it, vi } from "vitest";
import { pairExtensionWithCompanion, type PairingWindow } from "./extensionPairing";

const TOKEN = "ingest-token-1234567890abcdef";
const pairing = vi.fn(async () => ({ ok: true, json: async () => ({ token: "p", ingest_token: TOKEN }) }));
/** 假窗口：answer 模拟插件回 ack；不给 answer 就是没装插件。 */
function fakeWindow(origin: string, answer?: (message: Record<string, unknown>) => Record<string, unknown>) {
  const listeners = new Set<(event: MessageEvent) => void>();
  const posted: Array<Record<string, unknown>> = [];
  const win: PairingWindow = {
    location: { origin },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    postMessage: (message) => {
      posted.push(message as Record<string, unknown>);
      const reply = answer?.(message as Record<string, unknown>);
      if (reply) queueMicrotask(() => listeners.forEach((listener) => listener({ origin, data: reply } as MessageEvent)));
    },
  };
  return { win, posted };
}

it("本机页面读 /api/pairing 把 ingest_token 交给插件、确认后算配好；没装插件静默超时；线上网页版不推 token", async () => {
  const local = fakeWindow("http://127.0.0.1:8766", (message) => ({ source: "offeru-ext", type: "ingest-pair-ack", id: message.id, ok: true }));
  expect(await pairExtensionWithCompanion(local.win, pairing)).toBe("paired");
  expect(local.posted[0]).toMatchObject({ source: "offeru-page", type: "ingest-pair", token: TOKEN, serverUrl: "http://127.0.0.1:8766" });
  expect(await pairExtensionWithCompanion(fakeWindow("http://127.0.0.1:8766").win, pairing, 10)).toBe("no_extension");
  const web = fakeWindow("https://offeru.avabbbb.com");
  expect(await pairExtensionWithCompanion(web.win, pairing)).toBe("unavailable");
  expect(web.posted).toEqual([]);
});

it("把 /api/pairing 返回的动态本机端口作为 serverUrl 交给插件，并规范化 localhost", async () => {
  const dynamic = vi.fn(async () => ({ ok: true, json: async () => ({ ingest_token: TOKEN, backend: "http://localhost:18818" }) }));
  const local = fakeWindow("http://127.0.0.1:18818", (message) => ({ source: "offeru-ext", type: "ingest-pair-ack", id: message.id, ok: true }));
  expect(await pairExtensionWithCompanion(local.win, dynamic)).toBe("paired");
  expect(local.posted[0]).toMatchObject({ token: TOKEN, serverUrl: "http://127.0.0.1:18818" });
  // 非本机 backend 不采信，退回本机 API 地址（不是外部地址）
  const unsafe = vi.fn(async () => ({ ok: true, json: async () => ({ ingest_token: TOKEN, backend: "https://evil.example" }) }));
  const page = fakeWindow("http://127.0.0.1:18819", (message) => ({ source: "offeru-ext", type: "ingest-pair-ack", id: message.id, ok: true }));
  expect(await pairExtensionWithCompanion(page.win, unsafe)).toBe("paired");
  expect(page.posted[0]).toMatchObject({ serverUrl: "http://127.0.0.1:8766" });
});
