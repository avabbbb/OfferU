// Generic visible login window for the four login-state boards. Registered
// only by the Node companion; the shared Worker app answers 501 because
// AppDeps.boardLogin is absent.

import type { Hono } from "hono";
import { CoreError } from "@offeru/core";

import type { AppEnv, BoardLoginSource, BoardLoginSession } from "../../../../app-context";

const SOURCES = new Set<BoardLoginSource>(["boss", "zhilian", "job51", "liepin"]);
const ACTIONS = ["start", "cancel", "logout"] as const;

function sourceOf(value: string): BoardLoginSource {
  if (!SOURCES.has(value as BoardLoginSource)) throw new CoreError("source 只能是 boss / zhilian / job51 / liepin");
  return value as BoardLoginSource;
}

export type { BoardLoginSession };

export function registerBoardLogin(app: Hono<AppEnv>): void {
  app.get("/api/companion/board-login/:source", async (c) => {
    const deps = c.get("deps");
    if (!deps.boardLogin) throw new CoreError("登录态采集只在本机 OfferU 里可用", "unsupported");
    return c.json(await (await deps.boardLogin(sourceOf(c.req.param("source")))).view());
  });

  app.post("/api/companion/board-login/:source/:action", async (c) => {
    const deps = c.get("deps");
    if (!deps.boardLogin) throw new CoreError("登录态采集只在本机 OfferU 里可用", "unsupported");
    const action = c.req.param("action");
    if (!(ACTIONS as readonly string[]).includes(action)) throw new CoreError("action 只能是 start / cancel / logout");
    const session = await deps.boardLogin(sourceOf(c.req.param("source")));
    const view = action === "start" ? await session.start() : action === "cancel" ? await session.cancel() : await session.logout();
    return c.json(view);
  });
}
