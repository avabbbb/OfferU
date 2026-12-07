import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";
import type { BoardLoginSession } from "../src/routes/board-login";

function session(source: string): BoardLoginSession {
  const view = { source: source as never, logged_in: false, login_url: "https://example.com/login", message: "x" };
  return {
    view: async () => view,
    start: async () => ({ ...view, message: "started" }),
    cancel: async () => ({ ...view, message: "cancelled" }),
    logout: async () => ({ ...view, message: "logged out" }),
  };
}

describe("generic board login route", () => {
  it("returns 501 when the companion does not provide a board login service", async () => {
    const store = new SqliteCoreStore(":memory:");
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const res = await app.request("/api/companion/board-login/boss");
    expect(res.status).toBe(501);
    store.close();
  });

  it("exposes status/start/cancel/logout for all four boards", async () => {
    const store = new SqliteCoreStore(":memory:");
    const boardLogin = vi.fn(async (source: string) => session(source));
    const app = createApp({ store, runtime: "node", storage: "sqlite", boardLogin });
    for (const source of ["boss", "zhilian", "job51", "liepin"]) {
      const status = await app.request(`/api/companion/board-login/${source}`);
      expect(status.status).toBe(200);
      expect((await status.json() as { source: string }).source).toBe(source);
      for (const action of ["start", "cancel", "logout"]) {
        const res = await app.request(`/api/companion/board-login/${source}/${action}`, { method: "POST" });
        expect(res.status).toBe(200);
      }
    }
    expect(boardLogin).toHaveBeenCalledTimes(16);
    store.close();
  });

  it("rejects cross-site login POSTs but accepts the local workbench", async () => {
    const store = new SqliteCoreStore(":memory:");
    const app = createApp({ store, runtime: "node", storage: "sqlite", boardLogin: async (source) => session(source) });
    const evil = await app.request("/api/companion/board-login/boss/start", {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    expect(evil.status).toBe(403);
    const local = await app.request("/api/companion/board-login/boss/start", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:7410" },
    });
    expect(local.status).toBe(200);
    store.close();
  });

  it("rejects unknown sources and actions", async () => {
    const store = new SqliteCoreStore(":memory:");
    const app = createApp({ store, runtime: "node", storage: "sqlite", boardLogin: async (source) => session(source) });
    expect((await app.request("/api/companion/board-login/nope")).status).toBe(400);
    expect((await app.request("/api/companion/board-login/boss/nope", { method: "POST" })).status).toBe(400);
    store.close();
  });
});
