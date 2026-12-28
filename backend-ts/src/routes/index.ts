import type { Hono } from "hono";

import type { AppEnv } from "../app-context";
import { registerResearch } from "./research";
import { registerTools } from "./tools";
import { registerResume } from "./resume";
import { registerAgent } from "./agent";
import { registerAgentCanvas } from "./agent-canvas";
import { registerAgentBoard } from "./agent-board";
import { registerData } from "./data";
import { registerConfig } from "./config";
import { registerSync } from "./sync";
import { registerInterviews } from "./interviews";
import { registerAgentExtras } from "./agent-extras";
import { registerMail } from "./mail";
import { registerCareerOs } from "./career-os";
import { registerExtension } from "./extension";
import { registerBoardFollowup } from "./board-followup";

/**
 * Route modules, one per migrated domain. Each workstream owns its own module
 * file and folder and adds exactly one import + one line below, so parallel
 * branches merge without touching each other's code.
 *
 * Rules for a module:
 * - export `register(app)`; mount under the same /api/... paths the Python
 *   backend serves so the frontend does not change.
 * - business rules live in packages/core (runtime-agnostic, no node:*);
 *   the route only parses input, calls core, and returns JSON.
 * - throw CoreError(message, code) for expected failures; app.onError maps it.
 * - read deps via c.get("deps"); never import node:* in a route that must run
 *   on the Worker. Node-only routes go under routes/companion/.
 */
export function registerRoutes(app: Hono<AppEnv>): void {
  registerResearch(app);
  registerTools(app);
  registerResume(app);
  registerAgent(app);
  registerAgentCanvas(app);
  registerData(app);
  registerAgentBoard(app);
  registerConfig(app);
  registerSync(app);
  registerInterviews(app);
  registerAgentExtras(app);
  registerMail(app);
  registerCareerOs(app);
  registerExtension(app);
  registerBoardFollowup(app);

  // /api/acquisition/* is companion-only (routes/companion/acquisition-config.ts).
  // Web/Worker honestly answer 501 instead of 404; a node app continues to any
  // companion handlers registered after createApp().
  app.all("/api/acquisition/*", async (c, next) => {
    if (c.get("deps").runtime === "node") return next();
    return c.json({ detail: "岗位采集配置只在本机 OfferU 里可用", code: "unsupported" }, 501);
  });
}
