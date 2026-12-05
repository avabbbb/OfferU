import type { Hono } from "hono";

import type { AppEnv } from "../../app-context";
import { registerResumeCompanion } from "./resume";
import { registerDataFolderCompanion } from "./data-folder";
import { registerBoardLogin } from "./acquisition/board/login-session-route";

/**
 * Node-only route modules (disk, local Chromium, IMAP...). The Node entry (server.ts) calls this after createApp;
 * the Worker never imports this file. One import + one line per domain, like routes/index.ts.
 */
export function registerCompanionRoutes(app: Hono<AppEnv>): void {
  registerResumeCompanion(app);
  registerDataFolderCompanion(app);
  registerBoardLogin(app);
}
