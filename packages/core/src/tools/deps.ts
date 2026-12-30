import type { AgentConversations } from "../agent/run-state";
import type { BackgroundTask } from "../agent/background-tasks";
import type { AcquisitionInput, AcquisitionSource, AcquisitionSourceId, HireCategory } from "../agent/job-acquisition";
import type { LlmClient } from "../llm";
import type { MailClient } from "../mail/account";
import type { FileSource, FileStore } from "../resume/render";
import type { CoreContext, CoreStore } from "../types";
import type { HttpFetch, SearchClient, SpaRenderer } from "./net";

export interface JobAcquisitionToolDeps {
  sources(): AcquisitionSource[];
  enqueue(input: AcquisitionInput & { conversationId?: string; runId?: string }): Promise<BackgroundTask>;
  status(input: { task_id?: string; conversationId?: string; limit?: number }): Promise<unknown>;
  /** Omit source_ids for auto routing; returns the chosen sources. */
  route?(input: { hire_type: HireCategory; include_login_sources: boolean; keywords: string[]; location: string; max_results: number }): Promise<AcquisitionSourceId[]>;
  /** Whether the user has agreed to the login-gated collection risk terms. */
  consent?(): boolean | Promise<boolean>;
  /** Resume/cancel a waiting acquisition task; the conversation is checked when provided. */
  control?(input: { task_id: string; action: "resume" | "cancel"; conversationId?: string }): Promise<unknown>;
}

/**
 * Everything a tool may need, injected by the runtime. Browser: IndexedDB
 * store + BYOK LlmClient + global fetch. Node companion: SQLite store + the
 * configured LlmClient/search + local file helpers. Worker: no store writes.
 * A missing capability makes the tools that need it fail with
 * CoreError(code="unsupported") instead of crashing.
 */
export type ToolDeps = {
  store: CoreStore;
  ctx: CoreContext;
  llm?: LlmClient | null;
  fetch?: HttpFetch;
  /** Companion-only headless SPA renderer fallback for JS-heavy public pages; absent on web / Worker. */
  spaRender?: SpaRenderer | null;
  search?: SearchClient | null;
  /** Caller disconnected / cancelled: long tools (evaluate) stop between jobs. */
  signal?: AbortSignal;
  /** Local file text (companion only): split_resume({path}) uses it. */
  readFile?: (path: string) => Promise<{ path: string; text: string; truncated: boolean }>;
  /** Resume PDF export (resume domain): draft_email attaches it when present. */
  exportResumePdf?: (docId: number, name: string) => Promise<{ path: string }>;
  /** Uploaded files (photos / school logos / BYOA multimodal assets). FileStore enables writes. */
  files?: FileStore | FileSource | null;
  /** Bundled school-emblem PNG loader (0001.png …) so BYOA agents can bind official logos in 1 call. */
  schoolLogos?: ((file: string) => Promise<Uint8Array | null>) | null;
  /** A4 page count of resume HTML (companion Playwright): tailor_resume & measure_resume_page use it. */
  measure?: ((html: string) => Promise<number | null>) | null;
  /** Shared chat conversation store (SQLite / IndexedDB): share_byoa_turn writes directly into /chat. */
  conversations?: AgentConversations | null;
  /** 100-node concurrent Canvas batch runner injected by backend-ts (zero circular deps). */
  runCanvasBatch?: ((input: Record<string, unknown>) => Promise<Record<string, unknown>>) | null;
  /**
   * The connected mailbox (mail tool). undefined = this runtime has no mail (web / Worker → unsupported);
   * null = desktop, but no account connected yet (not_configured).
   */
  mail?: MailClient | null;
  /** Agent tool call id: a stable operation key for the write a tool makes (resume dedupe). */
  callId?: string;
  /** Current conversation/run for tools that enqueue conversation-bound work. */
  conversationId?: string;
  runId?: string;
  /**
   * Internal host flag (never in any tool schema / HTTP / CLI / MCP input): the Agent host sets
   * this for full-permission runs and user-approved high-risk cards so save may overwrite the
   * original master resume. Raw callers leave it unset and get 403 from operations.
   */
  allowMasterResumeOverwrite?: boolean;
  /** Companion-only job acquisition adapter; absent = unsupported on web / Worker. */
  jobAcquisition?: JobAcquisitionToolDeps | null;
};
