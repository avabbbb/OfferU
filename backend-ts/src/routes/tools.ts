import type { Hono } from "hono";
import { AgentConversations } from "@offeru/core";

import { jsonBody, type AppDeps, type AppEnv } from "../app-context";
import { callTool, TOOL_LIST, type ToolRuntime } from "../tools";

/** The runtime pieces of AppDeps the shared tools use. */
export function toolRuntime(deps: AppDeps): ToolRuntime {
  return {
    store: deps.store,
    llm: deps.llm,
    search: deps.search,
    fetch: deps.fetch,
    spaRender: deps.spaRender ?? null,
    jobAcquisition: deps.jobAcquisition ?? null,
    companion: deps.companion,
    files: deps.files ?? null,
    schoolLogos: deps.schoolLogos ?? null,
    measure: deps.renderer ? (html) => deps.renderer!.pageCount(html) : null,
    conversations: deps.agentRuns ? new AgentConversations(deps.agentRuns) : null,
    runCanvasBatch: deps.canvasBatch ?? null,
    exportResumePdf: deps.exportResumePdf,
    mail: deps.mail ? () => deps.mail!.client() : undefined,
  };
}

/**
 * The workbench calls the same tools as agents (Python main.py /api/tools).
 * GET  /api/tools        → {tools: [{name, description, input}]}
 * POST /api/tools/{name} → the tool's result; expected errors → {detail, code} via app.onError.
 * A disconnect aborts long tools (evaluate_jobs stops between jobs).
 */
export function registerTools(app: Hono<AppEnv>): void {
  app.get("/api/tools", (c) => c.json({ tools: TOOL_LIST }));

  const NOTIFY_TOOLS = new Set(["save", "add_job", "evaluate_jobs", "career_goal", "promote_memory", "delete", "import_media_asset", "set_resume_media"]);

  app.post("/api/tools/:name{[a-z_]+}", async (c) => {
    const name = c.req.param("name");
    const args = await jsonBody(c);
    const deps = c.get("deps");
    const result = await callTool(name, args ?? {}, toolRuntime(deps), c.get("actor"), c.req.raw.signal);
    if (NOTIFY_TOOLS.has(name)) deps.autonomyScheduler?.notifyRecordChange(`tool:${name}`);
    return c.json(result as object);
  });
}
