import {
  callCoreTool,
  syncUserTimeZoneFromStore,
  nowIso,
  todayIso,
  TOOL_NAMES,
  ALL_TOOL_SPECS,
  type CoreStore,
  type HttpFetch,
  type LlmClient,
  type MailClient,
  type SearchClient,
  type JobAcquisitionToolDeps,
  type ToolDeps,
  type ToolHandler,
} from "@offeru/core";

/**
 * What a runtime gives the shared tools. HTTP (/api/tools) and the CLI all
 * build one and dispatch through @offeru/core callCoreTool, so the three surfaces
 * list and run exactly the same tools (TOOL_NAMES).
 *
 * - llm / search are read per call (the user may change their key at any time).
 * - companion: Node-only handlers (read_file, find_files); absent on the Worker,
 *   where those tools answer CoreError("unsupported").
 */
export type ToolRuntime = {
  store: CoreStore;
  llm?: () => LlmClient | null;
  search?: () => SearchClient | null;
  fetch?: HttpFetch;
  /** Companion-only headless SPA renderer fallback for thin JS-heavy public pages. */
  spaRender?: ToolDeps["spaRender"];
  jobAcquisition?: JobAcquisitionToolDeps | null;
  companion?: {
    handlers: Record<string, ToolHandler>;
    readFile?: ToolDeps["readFile"];
  };
  /** Uploads for resume HTML & BYOA multimodal assets (photo / logos / images). */
  files?: ToolDeps["files"];
  /** Bundled school-emblem PNG loader so BYOA tools can materialize official logos in 1 call. */
  schoolLogos?: ToolDeps["schoolLogos"];
  /** A4 page count of resume HTML (companion renderer). */
  measure?: ToolDeps["measure"];
  /** Shared chat conversations store (share_byoa_turn). */
  conversations?: ToolDeps["conversations"];
  /** 100-node concurrent Canvas batch runner (run_canvas_batch). */
  runCanvasBatch?: ToolDeps["runCanvasBatch"];
  /** Resume → PDF file (companion): export_resume_pdf and draft_email's attachment. */
  exportResumePdf?: ToolDeps["exportResumePdf"];
  /** The connected mailbox (companion), read per call; absent = no mail on this runtime (web / Worker). */
  mail?: () => MailClient | null;
};

/** GET /api/tools — same shape as Python: {name, description, input: JSON schema}. */
export const TOOL_LIST = ALL_TOOL_SPECS.map((spec) => ({ name: spec.name, description: spec.description, input: spec.inputSchema }));
export { TOOL_NAMES };

const isStore = (value: ToolRuntime | CoreStore): value is CoreStore => typeof (value as CoreStore).transaction === "function";

/**
 * The one place a runtime's capabilities become ToolDeps. HTTP, the CLI and the
 * built-in Agent all build their deps here, so a capability wired for one surface
 * (PDF export, page measuring) is never silently missing on another.
 */
export function toolDeps(
  runtime: ToolRuntime,
  actor: string,
  signal?: AbortSignal,
  callId?: string,
  conversationId?: string,
  runId?: string,
): ToolDeps {
  return {
    store: runtime.store,
    ctx: { actor, now: nowIso(), today: todayIso() },
    llm: runtime.llm?.() ?? null,
    search: runtime.search?.() ?? null,
    fetch: runtime.fetch,
    spaRender: runtime.spaRender ?? null,
    jobAcquisition: runtime.jobAcquisition ?? null,
    conversationId,
    runId,
    readFile: runtime.companion?.readFile,
    files: runtime.files ?? null,
    schoolLogos: runtime.schoolLogos ?? null,
    measure: runtime.measure ?? null,
    conversations: runtime.conversations ?? null,
    runCanvasBatch: runtime.runCanvasBatch ?? null,
    exportResumePdf: runtime.exportResumePdf,
    mail: runtime.mail ? runtime.mail() : undefined,
    signal,
    callId,
  };
}

/**
 * Run one tool. `actor` is who is calling: "你" (the user, workbench default),
 * an agent's name, or "agent". Only "你" may confirm memories or move a job backwards.
 */
export async function callTool(name: string, rawArgs: unknown, runtime: ToolRuntime | CoreStore, actor = "你", signal?: AbortSignal): Promise<unknown> {
  const rt = isStore(runtime) ? { store: runtime } : runtime;
  await syncUserTimeZoneFromStore(rt.store); // 档案时区先于 ctx.today / now 生效（CLI、MCP、HTTP、Agent 同一条路）
  return callCoreTool(name, rawArgs ?? {}, toolDeps(rt, actor, signal), rt.companion?.handlers ?? {});
}
