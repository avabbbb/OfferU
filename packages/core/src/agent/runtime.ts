// Assemble an AgentHost from plain dependencies — the one entry point for
// every runtime: the Node companion (SQLite rows), the browser (IndexedDB
// rows, user's own key) and tests (memory rows, fake LLM). Port of
// backend/app/core/agent.py (loop_tools / execute / system_prompt) wired the
// way services/embedded_agent_host.py wires it.
//
// Agent writes go through the same core operations as the user's, with
// actor = AGENT_ACTOR, so the user-only guards apply (the Agent cannot
// confirm a memory or move a job status backwards) and every write lands in
// the change log, undoable.

import { nowIso, todayIso } from "../labels";
import type { LlmClient } from "../llm";
import { LlmConfigError } from "../llm-error-kind";
import { CORE_HANDLERS, callCoreTool, type ToolDeps, type ToolHandler } from "../tools";
import { undoChange } from "../operations";
import { CoreError, type CoreContext, type CoreStore, type Json } from "../types";
import { AgentHost, type AgentHostDeps, type PreparedAttachments, type ResolvedLlm, type RunOptions } from "./host";
import { AGENT_ACTOR, agentSystemPrompt, agentSystemPromptCompiled, type MemoryArm } from "./prompt";
import { AgentConversations, AgentRunState, jobIdFromConversationId, type AgentRunStore } from "./run-state";
import { CORE_TOOL_SPECS, coreToolSpecs, registrySpecs } from "./tool-specs";
import { skillReadTool, toolManualTool } from "./discovery";
import { TOOL_MANUAL_NAME, preflightTool, toolSpec, type ToolSpec } from "../tools";
import { bindAgentTools, type AgentTool } from "./tools";

/** Record tools every runtime has (core/tools.py TOOLS that need no network / files / model). */
export const AGENT_RECORD_TOOLS = ["overview", "search", "list", "get", "save", "delete", "undo", "changes"] as const;

/** ChangeRow.op for one Agent tool call. */
export const toolOpKey = (runId: string, callId: string): string => `${runId}:${callId}`;

export function agentContext(actor = AGENT_ACTOR): CoreContext {
  return { actor, now: nowIso(), today: todayIso() };
}

export interface AgentRuntimeDeps {
  store: CoreStore;
  runs: AgentRunStore;
  /**
   * The model for one run (per-run llm_config_id / reasoning are in options).
   * null = no model configured → the run fails with a "configure a model" error.
   */
  llm(options: RunOptions): ResolvedLlm | LlmClient | null | Promise<ResolvedLlm | LlmClient | null>;
  /**
   * The shared tool registry's runtime (model, search, fetch, local files) for
   * Agent calls. When given, the Agent gets every registry tool this runtime
   * can run (CORE_HANDLERS + `handlers`), executed through callCoreTool with
   * actor = AGENT_ACTOR. Absent: only the record tools (store only).
   */
  toolDeps?: (ctx: CoreContext, call?: { signal?: AbortSignal; callId?: string; conversationId?: string; runId?: string }) => Omit<ToolDeps, "ctx">;
  /** Runtime-specific registry handlers (companion read_file / find_files ...). */
  handlers?: Record<string, ToolHandler>;
  /** More tools from other domains (not in the registry), already bound. */
  extraTools?: () => AgentTool[];
  prepareAttachments?: (message: string, ids: string[]) => Promise<PreparedAttachments>;
  maxConcurrentRuns?: AgentHostDeps["maxConcurrentRuns"];
  /** Test hooks: stream timeouts / retries and context compaction policies (agent/host.ts). */
  streamGuard?: AgentHostDeps["streamGuard"];
  compaction?: AgentHostDeps["compaction"];
  /** Context window per run / default step budget from settings (agent/host.ts). */
  contextWindow?: AgentHostDeps["contextWindow"];
  defaultMaxSteps?: AgentHostDeps["defaultMaxSteps"];
  /** Global default three-tier permission for new conversations. */
  defaultPermissionMode?: AgentHostDeps["defaultPermissionMode"];
  memoryArm?: MemoryArm;
  now?: () => string;
}

function isResolved(value: ResolvedLlm | LlmClient): value is ResolvedLlm {
  return Boolean((value as ResolvedLlm).client && (value as ResolvedLlm).metadata);
}

export function createAgentRuntime(deps: AgentRuntimeDeps): AgentHost {
  const state = new AgentRunState(deps.runs, deps.now);
  const conversations = new AgentConversations(deps.runs, deps.now);
  const handlers = deps.handlers ?? {};
  // A tool whose capability this runtime lacks stays off the Agent's list instead of costing a call that
  // answers "unsupported" (the web build has no PDF exporter and no mailbox).
  const probe = deps.toolDeps?.(agentContext());
  const capable = (name: string) => name in handlers
    || (name === "export_resume_pdf" ? Boolean(probe?.exportResumePdf) : name === "mail" ? probe?.mail !== undefined : true);
  const names = deps.toolDeps
    ? CORE_TOOL_SPECS.map((spec) => spec.name).filter((name) => (name in CORE_HANDLERS || name in handlers) && capable(name))
    : [...AGENT_RECORD_TOOLS];
  const agentSpecs = coreToolSpecs(names);
  const manualSpecs = registrySpecs(names);
  const extraSpecs = (): ToolSpec[] => (deps.extraTools?.() ?? []).map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters as ToolSpec["inputSchema"] }));
  const toolNames = () => [...names, ...extraSpecs().map((spec) => spec.name).filter((name) => !names.includes(name))];
  return new AgentHost({
    store: deps.store,
    state,
    conversations,
    async resolveLlm(options) {
      const picked = await deps.llm(options);
      if (!picked) throw new LlmConfigError("没配模型：请先在设置里填写模型 API Key");
      if (isResolved(picked)) return picked;
      return { client: picked, metadata: { provider: picked.provider || "custom", model: picked.model || "", source: "active_config" } };
    },
    tools() {
      const record = bindAgentTools(agentSpecs, (name, args, call) => {
        // Every change this call writes carries "<run>:<call>", so a resumed run can tell committed calls apart.
        const ctx: CoreContext = { ...agentContext(), ...(call.runId && call.callId ? { op: toolOpKey(call.runId, call.callId) } : {}) };
        const runtime = deps.toolDeps?.(ctx, {
          signal: call.signal,
          callId: call.callId,
          conversationId: call.conversationId,
          runId: call.runId,
        }) ?? { store: deps.store, signal: call.signal, callId: call.callId };
        return callCoreTool(name, args, {
          ...runtime,
          ctx,
          ...(call.allowMasterResumeOverwrite === true ? { allowMasterResumeOverwrite: true } : {}),
        }, handlers);
      }, async (name, args) => {
        const spec = toolSpec(name);
        return spec ? preflightTool(spec, args, deps.store) : null;
      });
      const extra = deps.extraTools?.() ?? [];
      const names = new Set(record.map((tool) => tool.name));
      const manual = toolManualTool(() => [...manualSpecs, ...extraSpecs().filter((spec) => !names.has(spec.name))]);
      const kernel = new Set([TOOL_MANUAL_NAME, "skill_read"]);
      return [...record, ...extra.filter((tool) => !names.has(tool.name) && !kernel.has(tool.name)), manual, skillReadTool(deps.store)];
    },
    async committedChanges(runId, callId) {
      const op = toolOpKey(runId, callId);
      return (await deps.store.changes(1000)).filter((row) => row.op === op).map((row) => row.id).sort((a, b) => a - b);
    },
    systemPrompt: ({ maxSteps, texts, conversationId, permissionMode }) => agentSystemPrompt(deps.store, agentContext(), {
      maxSteps,
      permissionMode,
      memoryArm: deps.memoryArm,
      tools: toolNames(),
      skillTexts: texts,
      activeJobId: jobIdFromConversationId(conversationId),
    }),
    systemPromptCompiled: ({ maxSteps, texts, conversationId, permissionMode }) => agentSystemPromptCompiled(deps.store, agentContext(), {
      maxSteps,
      permissionMode,
      memoryArm: deps.memoryArm,
      tools: toolNames(),
      skillTexts: texts,
      activeJobId: jobIdFromConversationId(conversationId),
    }),
    prepareAttachments: deps.prepareAttachments,
    maxConcurrentRuns: deps.maxConcurrentRuns,
    streamGuard: deps.streamGuard,
    compaction: deps.compaction,
    contextWindow: deps.contextWindow,
    defaultMaxSteps: deps.defaultMaxSteps,
    defaultPermissionMode: deps.defaultPermissionMode,
  });
}

// ---- Agent writes as an "actions" timeline (GET /api/agent/runtime/actions) ----

export interface AgentActionView {
  id: string;
  run_id: string;
  operation: string;
  args: Json;
  summary: string;
  status: "done" | "undone";
  result: Json;
  undoable: boolean;
  delivered: boolean;
  created_at: string;
  decided_at: string | null;
}

/** "chg_<id>" ↔ change id. */
export function actionChangeId(actionId: string): number {
  const match = /^chg_(\d+)$/.exec(String(actionId || ""));
  if (!match) throw new CoreError(`Agent action ${actionId} 不存在`, "not_found");
  return Number(match[1]);
}

/**
 * The core Agent writes directly (undoable) instead of queueing actions, so
 * the timeline is the change log rows written by the Agent actor. Nothing is
 * ever "pending": confirm/reject have nothing to act on.
 */
export async function agentActions(store: CoreStore, filter: { status?: string; limit?: number } = {}): Promise<AgentActionView[]> {
  const limit = Math.max(1, Math.min(Number(filter.limit) || 100, 200));
  const status = String(filter.status || "");
  if (status && status !== "done" && status !== "undone") return [];
  const rows = (await store.changes(Math.min(1000, limit * 5))).filter((row) => row.actor === AGENT_ACTOR);
  const items = rows.map((row): AgentActionView => {
    const operation = row.after === null ? "delete" : "save";
    return {
      id: `chg_${row.id}`,
      run_id: "",
      operation,
      args: { type: row.type, id: row.record_id },
      summary: row.summary,
      status: row.undone_at ? "undone" : "done",
      result: { change_id: row.id, created: row.before === null, deleted: row.after === null },
      undoable: !row.undone_at,
      delivered: true,
      created_at: row.at,
      decided_at: row.undone_at,
    };
  });
  return items.filter((item) => !status || item.status === status).slice(0, limit);
}

/** action_gate.undo_preview: would undoing overwrite a later change to the same record? */
export async function agentActionUndoPreview(store: CoreStore, actionId: string): Promise<{ changed_after: boolean; message: string }> {
  const changeId = actionChangeId(actionId);
  const row = await store.getChange(changeId);
  if (!row || row.actor !== AGENT_ACTOR) throw new CoreError(`Agent action ${actionId} 不存在`, "not_found");
  if (row.undone_at) throw new CoreError("这条改动已经撤销过了", "conflict");
  const later = (await store.changes(1000)).filter((item) => item.id > changeId && item.type === row.type && item.record_id === row.record_id && !item.undone_at);
  return later.length
    ? { changed_after: true, message: `这条记录之后又被改过 ${later.length} 次；需要先撤销更新的改动。` }
    : { changed_after: false, message: "" };
}

/** Undo one Agent write as the user (undo is the user's own action). */
export async function undoAgentAction(store: CoreStore, actionId: string, ctx: CoreContext): Promise<{ ok: boolean; action: AgentActionView | null; result?: Json; errors?: string[] }> {
  const changeId = actionChangeId(actionId);
  const row = await store.getChange(changeId);
  if (!row || row.actor !== AGENT_ACTOR) throw new CoreError(`Agent action ${actionId} 不存在`, "not_found");
  const result = await undoChange(store, { change_id: changeId }, ctx);
  const action = (await agentActions(store, { limit: 200 })).find((item) => item.id === actionId) ?? null;
  return { ok: true, action, result: result as unknown as Json };
}
